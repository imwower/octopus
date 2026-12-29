import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  createBrowserBridge,
  createPageCloser,
  forwardBrowserStderr,
  sanitizeBrowserStderrLine,
} from './bridge.mjs';

function fakeCdp(...ids) {
  const pages = new Map(ids.map((id) => [id, 'https://example.invalid/']));
  const acknowledged = new Set();
  const forgotten = [];
  const calls = [];
  const close = createPageCloser(async (method, params) => {
    calls.push([method, params]);
    if (method === 'Target.getTargets') return { targetInfos: [...pages].map(([targetId, url]) => ({ targetId, url, type: 'page' })) };
    if (method === 'Target.createTarget') {
      pages.set('blank', params.url);
      return { targetId: 'blank' };
    }
    assert.equal(method, 'Target.closeTarget');
    // Chromium 可以在目标实际关闭前返回成功；保留旧目标模拟这段时间。
    acknowledged.add(params.targetId);
    assert.ok([...pages.keys()].some((id) => !acknowledged.has(id)), '关闭会退出 Chromium');
    return { success: true };
  }, (id) => forgotten.push(id));
  return { close, calls, forgotten };
}

test('Chrome 关闭唯一页面前创建空白页，不将空白页登记给 worker', async () => {
  const w = fakeCdp('last');
  await assert.rejects(w.close({ page_id: 'missing' }), { code: 'NOT_FOUND' });
  assert.deepEqual(await w.close({ page_id: 'last' }), { closed: true });
  assert.deepEqual(w.calls, [
    ['Target.getTargets', undefined], ['Target.getTargets', undefined],
    ['Target.createTarget', { url: 'about:blank' }], ['Target.closeTarget', { targetId: 'last' }],
  ]);
  assert.deepEqual(w.forgotten, ['last']);
});

test('Chrome 并发关闭最后两页时只为末页补一张空白页', async () => {
  const w = fakeCdp('first', 'last');
  assert.deepEqual(await Promise.all([w.close({ page_id: 'first' }), w.close({ page_id: 'last' })]), [{ closed: true }, { closed: true }]);
  assert.deepEqual(w.calls, [
    ['Target.getTargets', undefined], ['Target.closeTarget', { targetId: 'first' }],
    ['Target.getTargets', undefined], ['Target.createTarget', { url: 'about:blank' }], ['Target.closeTarget', { targetId: 'last' }],
  ]);
});

test('Chromium stderr 脱敏与转发：剥离 URL 路径查询串/Cookie/Token/页面 console，超长截断且洪泛与关流不崩', async () => {
  const cleanDiag = sanitizeBrowserStderrLine(
    '[39:39:1229/101523.456:ERROR:gpu_process_host.cc(991)] GPU process exited unexpectedly: exit_code=139 error_code=5',
  );
  assert.equal(
    cleanDiag,
    '[39:39:1229/101523.456:ERROR:gpu_process_host.cc(991)] GPU process exited unexpectedly: exit_code=139 error_code=5',
  );

  const secretLine = sanitizeBrowserStderrLine(
    'nav failed (https://user:sample_pw@example.com:8443/admin/reset?access_token=sample_tok&code=9#frag) '
    + 'file:///var/lib/private.html https%3A%2F%2Fexample.com%2Fcb%3Ftoken%3Dxyz '
    + 'data:text/html;base64,PHNjcmlwdD4= api_key=sample_api_val password="sample_pass" '
    + 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sgn123456',
  );
  assert.match(secretLine, /\(https:\/\/example\.com:8443\)/);
  assert.match(secretLine, /file:\/\/\[redacted\]/);
  assert.doesNotMatch(secretLine, /sample_pw|admin\/reset|sample_tok|frag|private\.html|PHNjcmlwdD4|sample_api_val|sample_pass|eyJhbGci/);

  const cookieLine = sanitizeBrowserStderrLine('Set-Cookie: sid=raw_cookie_val; Path=/; HttpOnly');
  assert.equal(cookieLine, 'Set-Cookie: [redacted]');

  const pageConsole = sanitizeBrowserStderrLine(
    '[39:39:1229/101525.000:INFO:CONSOLE(42)] "raw secret payload 998877", source: https://example.com/app?jwt=abc (42)',
  );
  assert.equal(pageConsole, '[39:39:1229/101525.000:INFO:CONSOLE(42)] [page console omitted]');

  let clock = 1000;
  const lines = [];
  const stream = new PassThrough();
  forwardBrowserStderr(stream, (line) => lines.push(line), {
    maxLinesPerWindow: 3,
    windowMs: 1000,
    maxLineLength: 80,
    now: () => clock,
  });

  // 分块 UTF-8 + 超长单行（无换行超过缓冲区上限）+ 突发洪泛 + 错误事件 + 关闭冲刷
  stream.write(Buffer.from('[1:ERROR] 渲染器异常：', 'utf8').subarray(0, 14));
  stream.write(Buffer.from('[1:ERROR] 渲染器异常：', 'utf8').subarray(14));
  stream.write('https://example.com/secret?token=hidden\n');
  stream.write(`${'X'.repeat(5000)}\n`);
  for (let i = 0; i < 6; i++) stream.write(`burst line ${i}\n`);
  stream.emit('error', new Error('EPIPE'));
  clock += 1500;
  const ended = new Promise((resolve) => stream.once('end', resolve));
  stream.write('after window https://example.com/p?sid=123');
  stream.end();
  await ended;

  assert.equal(lines[0], '[chromium] [1:ERROR] 渲染器异常：https://example.com');
  assert.ok(lines[1].startsWith('[chromium] XXXXX') && lines[1].endsWith('...[truncated]'));
  assert.equal(lines[2], '[chromium] burst line 0');
  assert.equal(lines[3], '[chromium] ... (5 stderr lines suppressed)');
  assert.equal(lines[4], '[chromium] after window https://example.com');
});

function createFakeChromeProcess(behavior = {}) {
  const child = new EventEmitter();
  const stderr = new PassThrough();
  const cdpIn = new PassThrough();
  const cdpOut = new PassThrough();
  child.stderr = stderr;
  child.stdio = [null, null, null, cdpIn, cdpOut];
  child.exitCode = null;
  child.signalCode = null;
  child.signals = [];
  child.cdpCalls = [];

  const targets = new Map();
  let nextTarget = 1;
  let readyState = behavior.readyState ?? 'complete';

  child.kill = (sig = 'SIGTERM') => {
    child.signals.push(sig);
    if (behavior.ignoreSigterm && sig === 'SIGTERM') return true;
    if (child.exitCode === null && child.signalCode === null) {
      child.signalCode = sig;
      cdpIn.destroy();
      cdpOut.end();
      stderr.end();
      queueMicrotask(() => child.emit('exit', null, sig));
    }
    return true;
  };

  const send = (obj) => {
    if (!cdpOut.destroyed && cdpOut.writable) {
      cdpOut.write(`${JSON.stringify(obj)}\0`);
    }
  };
  child.sendCdp = send;

  let buf = '';
  let controlPlaneWedged = false;
  let answeredReady = false;
  cdpIn.setEncoding('utf8');
  cdpIn.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\0')) !== -1) {
      const msg = JSON.parse(buf.slice(0, idx));
      buf = buf.slice(idx + 1);
      child.cdpCalls.push(msg.method);

      if (behavior.exitBeforeReady && !answeredReady) {
        child.exitCode = 1;
        cdpIn.destroy();
        cdpOut.end();
        stderr.end();
        queueMicrotask(() => child.emit('exit', 1, null));
        return;
      }
      if (behavior.corruptOnMethod === msg.method) {
        cdpOut.write('{not-valid-json\0');
        return;
      }
      if (behavior.closePipeOnMethod === msg.method) {
        cdpOut.end();
        return;
      }
      if (behavior.wedgeAllOnMethod === msg.method) {
        controlPlaneWedged = true;
      }
      if (controlPlaneWedged || behavior.hangMethods?.includes(msg.method)) {
        // 模拟渲染器或控制面假死：控制面或指定请求挂死不回包。
        continue;
      }
      if (msg.method === 'Page.navigate' && behavior.hangNavigateUrls?.includes(msg.params?.url)) {
        continue;
      }

      if (msg.method === 'Target.getTargets') {
        const reply = () => {
          answeredReady = true;
          send({ id: msg.id, result: { targetInfos: [...targets.values()] } });
        };
        if (!answeredReady && behavior.delayReadyMs) setTimeout(reply, behavior.delayReadyMs);
        else reply();
      } else if (msg.method === 'Target.createTarget') {
        const targetId = `page-${nextTarget++}`;
        // 复现 Chromium 新建未提交目标：初始 url/title 为空串。
        targets.set(targetId, { targetId, type: 'page', title: '', url: '' });
        send({ id: msg.id, result: { targetId } });
      } else if (msg.method === 'Target.attachToTarget') {
        send({ id: msg.id, result: { sessionId: `sess-${msg.params.targetId}` } });
      } else if (msg.method === 'Target.closeTarget') {
        targets.delete(msg.params.targetId);
        send({ id: msg.id, result: { success: true } });
      } else if (msg.method === 'Page.enable' || msg.method === 'Page.bringToFront') {
        send({ id: msg.id, result: {} });
      } else if (msg.method === 'Page.navigate') {
        const targetId = msg.sessionId.replace(/^sess-/, '');
        const existing = targets.get(targetId);
        if (existing) {
          existing.url = msg.params.url;
          existing.title = 'Loaded Title';
        }
        send({ id: msg.id, result: { frameId: targetId } });
        if (behavior.closePipeDuringLoad) {
          setTimeout(() => cdpOut.end(), 15);
        } else if (!behavior.skipLoadEvent) {
          queueMicrotask(() => {
            send({ sessionId: msg.sessionId, method: 'Page.loadEventFired', params: { timestamp: 1 } });
          });
        }
      } else if (msg.method === 'Runtime.evaluate') {
        const expr = msg.params.expression;
        if (expr === 'document.readyState') {
          send({ id: msg.id, result: { result: { value: readyState } } });
        } else if (expr.includes('location.href')) {
          const targetId = msg.sessionId.replace(/^sess-/, '');
          const t = targets.get(targetId) ?? { url: 'about:blank', title: '' };
          send({ id: msg.id, result: { result: { value: { url: t.url, title: t.title } } } });
        } else {
          send({ id: msg.id, result: { result: { value: 'focused' } } });
        }
      } else if (msg.method === 'Accessibility.getFullAXTree') {
        send({
          id: msg.id,
          result: {
            nodes: [{ nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Loaded Title' } }],
          },
        });
      } else {
        send({ id: msg.id, result: {} });
      }
    }
  });

  return child;
}

test('控制面或导航初始化假死时快速失败并自动重启自愈，保留持久化目录且清理悬空 Singleton 锁', async (t) => {
  for (const wedgedStage of ['Page.enable', 'Page.navigate']) {
    const profileDir = mkdtempSync(join(tmpdir(), 'octopus-chrome-bridge-test-'));
    t.after(() => rmSync(profileDir, { recursive: true, force: true }));

    mkdirSync(join(profileDir, 'Default'), { recursive: true });
    writeFileSync(join(profileDir, 'Default', 'Cookies'), 'persisted-cookie-db');
    symlinkSync('wedged-host-39', join(profileDir, 'SingletonLock'));
    symlinkSync('123456789', join(profileDir, 'SingletonCookie'));
    writeFileSync(join(profileDir, 'SingletonSocket'), '');

    const logs = [];
    const spawned = [];
    const bridge = createBrowserBridge({
      profileDir,
      opTimeoutMs: 2_000,
      controlTimeoutMs: 60,
      navCommitTimeoutMs: 70,
      navTimeoutMs: 200,
      killGraceMs: 40,
      logLine: (line) => logs.push(line),
      spawnImpl: (_bin, args) => {
        assert.ok(args.includes(`--user-data-dir=${profileDir}`));
        const index = spawned.length;
        const child = index === 0
          ? createFakeChromeProcess({ wedgeAllOnMethod: wedgedStage, ignoreSigterm: true })
          : createFakeChromeProcess();
        spawned.push(child);
        if (index === 0) {
          // 模拟运行期间重新生成悬空单实例锁，核验重启时也会清理。
          symlinkSync('wedged-host-39', join(profileDir, 'SingletonLock'));
          child.stderr.write('[39:89:ERROR:network_service.cc(10)] crashed on https://example.com/secret?token=must_not_leak\n');
        }
        return child;
      },
    });
    t.after(() => bridge.stop());

    await bridge.start();
    assert.equal(spawned.length, 1);

    const t0 = Date.now();
    const first = await bridge.dispatch(JSON.stringify({
      id: 1,
      method: 'new_page',
      params: { url: 'https://example.com/dashboard?token=must_not_leak' },
    }));
    const elapsed = Date.now() - t0;

    assert.equal(first.id, 1);
    assert.equal(first.error?.code, 'BROWSER_RESTARTED');
    assert.ok(elapsed < 800, `应在远早于 2000ms 的控制面时限内快速失败，实际 ${elapsed}ms`);
    // 假死实例已被废弃，catch 分支不得在死实例上追加 closeTarget 造成二次阻塞。
    assert.ok(!spawned[0].cdpCalls.includes('Target.closeTarget'));

    // 下一次调用自动等待重启完成并在同一持久化 profile 上恢复成功。
    const second = await bridge.dispatch(JSON.stringify({
      id: 2,
      method: 'new_page',
      params: { url: 'https://example.com/ok' },
    }));
    assert.equal(second.error, undefined);
    assert.equal(second.result?.url, 'https://example.com/ok');
    assert.equal(second.result?.title, 'Loaded Title');
    assert.equal(spawned.length, 2);
    assert.deepEqual(spawned[0].signals, ['SIGTERM', 'SIGKILL']);

    // 悬空锁均已清理，持久化 profile 数据完好。
    for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      assert.throws(() => lstatSync(join(profileDir, lockName)), { code: 'ENOENT' });
    }
    assert.equal(readFileSync(join(profileDir, 'Default', 'Cookies'), 'utf8'), 'persisted-cookie-db');

    const combinedLogs = logs.join('\n');
    assert.match(combinedLogs, /\[chromium\] \[39:89:ERROR:network_service\.cc\(10\)\] crashed on https:\/\/example\.com/);
    assert.match(combinedLogs, new RegExp(`\\[bridge\\] ERROR recycling chromium: ${wedgedStage} timed out`));
    assert.doesNotMatch(combinedLogs, /must_not_leak|dashboard/);

    await bridge.stop();
  }
});

test('慢页面 waitForLoad 超时只关闭该标签页并返回 TIMEOUT，不误杀健康 Chromium', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'octopus-chrome-slowload-'));
  t.after(() => rmSync(profileDir, { recursive: true, force: true }));

  const spawned = [];
  const bridge = createBrowserBridge({
    profileDir,
    controlTimeoutMs: 80,
    navCommitTimeoutMs: 100,
    navTimeoutMs: 90,
    spawnImpl: () => {
      const child = createFakeChromeProcess({ skipLoadEvent: true, readyState: 'loading' });
      spawned.push(child);
      return child;
    },
  });
  t.after(() => bridge.stop());

  await bridge.start();
  const res = await bridge.dispatch(JSON.stringify({
    id: 10,
    method: 'new_page',
    params: { url: 'https://example.com/slow' },
  }));
  assert.equal(res.error?.code, 'TIMEOUT');
  assert.match(res.error?.message ?? '', /page load timed out/);
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].cdpCalls.includes('Target.closeTarget'));
  assert.deepEqual(spawned[0].signals, []);

  const ping = await bridge.dispatch(JSON.stringify({ id: 11, method: 'ping' }));
  assert.deepEqual(ping, { id: 11, result: { ok: true } });
});

test('CDP 管道断开或损坏帧立即中止在途请求并自愈', async (t) => {
  for (const fault of [
    { closePipeOnMethod: 'Page.navigate' },
    { corruptOnMethod: 'Page.navigate' },
    { closePipeDuringLoad: true },
  ]) {
    const profileDir = mkdtempSync(join(tmpdir(), 'octopus-chrome-pipe-'));
    t.after(() => rmSync(profileDir, { recursive: true, force: true }));

    let count = 0;
    const bridge = createBrowserBridge({
      profileDir,
      controlTimeoutMs: 100,
      navCommitTimeoutMs: 100,
      navTimeoutMs: 5_000,
      killGraceMs: 30,
      logLine: () => {},
      spawnImpl: () => (count++ === 0 ? createFakeChromeProcess(fault) : createFakeChromeProcess()),
    });
    t.after(() => bridge.stop());

    await bridge.start();
    const failed = await bridge.dispatch(JSON.stringify({
      id: 1,
      method: 'new_page',
      params: { url: 'https://example.com/' },
    }));
    assert.equal(failed.error?.code, 'BROWSER_RESTARTED');

    const recovered = await bridge.dispatch(JSON.stringify({
      id: 2,
      method: 'new_page',
      params: { url: 'https://example.com/recovered' },
    }));
    assert.equal(recovered.error, undefined);
    assert.equal(recovered.result?.url, 'https://example.com/recovered');
    assert.equal(count, 2);
  }
});

test('真实脱离进程组自愈：假死父子进程拒收 SIGTERM 时升级 SIGKILL 整组清理且不留孤儿进程', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'octopus-chrome-pgid-'));
  t.after(() => rmSync(profileDir, { recursive: true, force: true }));
  const helperPidFile = join(profileDir, 'helper.pid');

  const wedgedScript = `
    const { spawn } = require('node:child_process');
    const { createReadStream, createWriteStream, writeFileSync } = require('node:fs');
    process.on('SIGTERM', () => {});
    const helper = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: 'ignore' });
    writeFileSync(${JSON.stringify(helperPidFile)}, String(helper.pid));
    const input = createReadStream(null, { fd: 3, encoding: 'utf8' });
    const output = createWriteStream(null, { fd: 4 });
    let answeredFirst = false;
    let buf = '';
    input.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\\0')) !== -1) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (!answeredFirst) {
          answeredFirst = true;
          output.write(JSON.stringify({ id: msg.id, result: { targetInfos: [] } }) + '\\0');
        }
      }
    });
    setInterval(() => {}, 1000);
  `;

  const healthyScript = `
    const { createReadStream, createWriteStream } = require('node:fs');
    const input = createReadStream(null, { fd: 3, encoding: 'utf8' });
    const output = createWriteStream(null, { fd: 4 });
    let buf = '';
    input.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\\0')) !== -1) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        output.write(JSON.stringify({ id: msg.id, result: { targetInfos: [] } }) + '\\0');
      }
    });
  `;

  let launches = 0;
  const bridge = createBrowserBridge({
    profileDir,
    controlTimeoutMs: 80,
    killGraceMs: 60,
    logLine: () => {},
    spawnImpl: (_bin, _args, opts) => {
      const script = launches++ === 0 ? wedgedScript : healthyScript;
      return spawn(process.execPath, ['-e', script], opts);
    },
  });
  t.after(() => bridge.stop());

  await bridge.start();
  for (let i = 0; i < 40 && !existsSync(helperPidFile); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const helperPid = Number(readFileSync(helperPidFile, 'utf8').trim());
  assert.ok(Number.isInteger(helperPid) && helperPid > 0);

  const failedPing = await bridge.dispatch(JSON.stringify({ id: 1, method: 'ping' }));
  assert.equal(failedPing.error?.code, 'BROWSER_RESTARTED');

  const okPing = await bridge.dispatch(JSON.stringify({ id: 2, method: 'ping' }));
  assert.deepEqual(okPing, { id: 2, result: { ok: true } });
  assert.equal(launches, 2);
  assert.throws(() => process.kill(helperPid, 0), { code: 'ESRCH' });

  await bridge.stop();
});

test('P1-1 慢导航与控制面假死解耦：Target.getTargets 健康时 Page.navigate/reload 超时仅回 TIMEOUT 不误杀 Chrome，控制面无响应才重启自愈', async (t) => {
  // (a) 慢站点 Page.navigate / Page.reload 超时，但 Target.getTargets 健康 -> 返回 TIMEOUT，仅关闭失败的新页，保留 Chrome 与既有标签页
  const slowProfile = mkdtempSync(join(tmpdir(), 'octopus-chrome-p1-1a-'));
  t.after(() => rmSync(slowProfile, { recursive: true, force: true }));

  const spawnedSlow = [];
  const slowBridge = createBrowserBridge({
    profileDir: slowProfile,
    controlTimeoutMs: 80,
    healthProbeTimeoutMs: 50,
    navCommitTimeoutMs: 70,
    navTimeoutMs: 300,
    killGraceMs: 40,
    logLine: () => {},
    spawnImpl: () => {
      const child = createFakeChromeProcess({
        hangNavigateUrls: ['https://example.com/slow-ttfb'],
        hangMethods: ['Page.reload'],
      });
      spawnedSlow.push(child);
      return child;
    },
  });
  t.after(() => slowBridge.stop());

  await slowBridge.start();
  const goodTab = await slowBridge.dispatch(JSON.stringify({
    id: 1,
    method: 'new_page',
    params: { url: 'https://example.com/fast' },
  }));
  assert.equal(goodTab.error, undefined);
  const keepPageId = goodTab.result.page_id;

  const slowNav = await slowBridge.dispatch(JSON.stringify({
    id: 2,
    method: 'new_page',
    params: { url: 'https://example.com/slow-ttfb' },
  }));
  assert.equal(slowNav.error?.code, 'TIMEOUT');
  assert.match(slowNav.error?.message ?? '', /Page\.navigate timed out/);
  assert.equal(spawnedSlow.length, 1);
  assert.deepEqual(spawnedSlow[0].signals, []);
  assert.ok(spawnedSlow[0].cdpCalls.includes('Target.closeTarget'));

  const slowReload = await slowBridge.dispatch(JSON.stringify({
    id: 3,
    method: 'navigate',
    params: { page_id: keepPageId, action: 'reload' },
  }));
  assert.equal(slowReload.error?.code, 'TIMEOUT');
  assert.match(slowReload.error?.message ?? '', /Page\.reload timed out/);
  assert.equal(spawnedSlow.length, 1);
  assert.deepEqual(spawnedSlow[0].signals, []);

  // 既有标签页仍然存活可正常访问
  const stillAlive = await slowBridge.dispatch(JSON.stringify({
    id: 4,
    method: 'snapshot',
    params: { page_id: keepPageId },
  }));
  assert.equal(stillAlive.error, undefined);
  assert.equal(stillAlive.result?.url, 'https://example.com/fast');

  // (b) Page.navigate 挂死且独立 Target.getTargets 探针也挂死 -> 判定控制面假死，重启并在下一请求自愈
  const wedgedProfile = mkdtempSync(join(tmpdir(), 'octopus-chrome-p1-1b-'));
  t.after(() => rmSync(wedgedProfile, { recursive: true, force: true }));

  const spawnedWedged = [];
  const wedgedBridge = createBrowserBridge({
    profileDir: wedgedProfile,
    controlTimeoutMs: 80,
    healthProbeTimeoutMs: 45,
    navCommitTimeoutMs: 60,
    navTimeoutMs: 300,
    killGraceMs: 40,
    logLine: () => {},
    spawnImpl: () => {
      const child = spawnedWedged.length === 0
        ? createFakeChromeProcess({ wedgeAllOnMethod: 'Page.navigate' })
        : createFakeChromeProcess();
      spawnedWedged.push(child);
      return child;
    },
  });
  t.after(() => wedgedBridge.stop());

  await wedgedBridge.start();
  const wedgedNav = await wedgedBridge.dispatch(JSON.stringify({
    id: 10,
    method: 'new_page',
    params: { url: 'https://example.com/wedged' },
  }));
  assert.equal(wedgedNav.error?.code, 'BROWSER_RESTARTED');

  const recoveredNav = await wedgedBridge.dispatch(JSON.stringify({
    id: 11,
    method: 'new_page',
    params: { url: 'https://example.com/recovered' },
  }));
  assert.equal(recoveredNav.error, undefined);
  assert.equal(recoveredNav.result?.url, 'https://example.com/recovered');
  assert.equal(spawnedWedged.length, 2);
});

test('P1-2 补起进程就绪前退出不引发后台无限重启风暴，并发请求共享同一在途启动 Promise', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'octopus-chrome-p1-2-'));
  t.after(() => rmSync(profileDir, { recursive: true, force: true }));

  const spawned = [];
  let mode = 'healthy';
  const bridge = createBrowserBridge({
    profileDir,
    controlTimeoutMs: 80,
    killGraceMs: 30,
    logLine: () => {},
    spawnImpl: () => {
      let behavior = {};
      if (mode === 'exit_before_ready') behavior = { exitBeforeReady: true };
      else if (mode === 'slow_ready') behavior = { delayReadyMs: 40 };
      const child = createFakeChromeProcess(behavior);
      spawned.push(child);
      return child;
    },
  });
  t.after(() => bridge.stop());

  await bridge.start();
  assert.equal(spawned.length, 1);

  // 已就绪实例意外崩溃 -> 仅触发 1 次后台自动补起；若替换进程就绪前再次退出，必须收敛停止，不得无限循环重启
  mode = 'exit_before_ready';
  spawned[0].exitCode = 139;
  spawned[0].stdio[3].destroy();
  spawned[0].stdio[4].end();
  spawned[0].emit('exit', 139, null);

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(spawned.length, 2);

  // 3 个并发请求在启动失败时共享同一次在途启动，不排队连续拉起 3 次
  const failedBatch = await Promise.all([
    bridge.dispatch(JSON.stringify({ id: 1, method: 'ping' })),
    bridge.dispatch(JSON.stringify({ id: 2, method: 'ping' })),
    bridge.dispatch(JSON.stringify({ id: 3, method: 'ping' })),
  ]);
  for (const res of failedBatch) assert.equal(res.error?.code, 'BROWSER_UNAVAILABLE');
  assert.equal(spawned.length, 3);

  // 恢复正常但慢就绪：3 个并发请求共享同一个在途 startupPromise，仅拉起 1 个新进程并全部成功
  mode = 'slow_ready';
  const okBatch = await Promise.all([
    bridge.dispatch(JSON.stringify({ id: 4, method: 'ping' })),
    bridge.dispatch(JSON.stringify({ id: 5, method: 'ping' })),
    bridge.dispatch(JSON.stringify({ id: 6, method: 'new_page', params: { url: 'https://example.com/shared' } })),
  ]);
  assert.equal(spawned.length, 4);
  assert.deepEqual(okBatch[0], { id: 4, result: { ok: true } });
  assert.deepEqual(okBatch[1], { id: 5, result: { ok: true } });
  assert.equal(okBatch[2].result?.url, 'https://example.com/shared');
});

test('P1-3 旧进程组未退净前严禁清理 Singleton 锁或双开 Chrome，确认 ESRCH 后再清锁恢复', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'octopus-chrome-p1-3-'));
  t.after(() => rmSync(profileDir, { recursive: true, force: true }));
  mkdirSync(join(profileDir, 'Default'), { recursive: true });
  writeFileSync(join(profileDir, 'Default', 'Cookies'), 'persisted-cookies');

  let oldGroupAlive = true;
  const groupSignals = [];
  const spawned = [];

  const bridge = createBrowserBridge({
    profileDir,
    controlTimeoutMs: 60,
    killGraceMs: 35,
    logLine: () => {},
    killImpl: (targetPid, sig) => {
      if (targetPid === -4100) {
        groupSignals.push(sig);
        if (!oldGroupAlive) {
          throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        }
        return true;
      }
      return process.kill(targetPid, sig);
    },
    spawnImpl: () => {
      const index = spawned.length;
      const child = index === 0
        ? createFakeChromeProcess({ wedgeAllOnMethod: 'Target.createTarget' })
        : createFakeChromeProcess();
      if (index === 0) {
        child.pid = 4100;
        child.detachedGroup = true;
        // 主进程即便已退出，脱离进程组内仍有子进程卡在内核态未退净（未达 ESRCH）
        symlinkSync('active-host-4100', join(profileDir, 'SingletonLock'));
        symlinkSync('987654321', join(profileDir, 'SingletonCookie'));
        writeFileSync(join(profileDir, 'SingletonSocket'), '');
      }
      spawned.push(child);
      return child;
    },
  });
  t.after(() => {
    oldGroupAlive = false;
    return bridge.stop();
  });

  await bridge.start();
  assert.equal(spawned.length, 1);

  // 触发第 1 个实例控制面超时回收；模拟主进程在 SIGKILL 后退出但同 PGID 子进程仍存活
  const wedged = await bridge.dispatch(JSON.stringify({
    id: 1,
    method: 'new_page',
    params: { url: 'https://example.com/a' },
  }));
  assert.equal(wedged.error?.code, 'BROWSER_RESTARTED');
  spawned[0].exitCode = null;
  spawned[0].signalCode = 'SIGKILL';
  spawned[0].emit('exit', null, 'SIGKILL');

  // 等待后台自动回收的 SIGTERM + SIGKILL 宽限期走完
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(groupSignals.includes('SIGTERM'));
  assert.ok(groupSignals.includes('SIGKILL'));
  // 旧 PGID 仍存活：严禁拉起第 2 个 Chrome，且 Singleton* 锁必须原样保留
  assert.equal(spawned.length, 1);
  for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    assert.ok(lstatSync(join(profileDir, lockName)));
  }

  // 旧 PGID 仍未退净时再次请求：先复查并补发信号，确认仍存活则报错拒绝，依旧不删锁不双开
  const signalCountBeforeRetry = groupSignals.filter((s) => s === 'SIGKILL').length;
  const blocked = await bridge.dispatch(JSON.stringify({ id: 2, method: 'ping' }));
  assert.equal(blocked.error?.code, 'BROWSER_UNAVAILABLE');
  assert.ok(groupSignals.filter((s) => s === 'SIGKILL').length > signalCountBeforeRetry);
  assert.equal(spawned.length, 1);
  for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    assert.ok(lstatSync(join(profileDir, lockName)));
  }

  // 旧 PGID 终于完全退净（返回 ESRCH）：下次请求自动清理残留 Singleton* 锁并成功拉起新 Chrome
  oldGroupAlive = false;
  const recovered = await bridge.dispatch(JSON.stringify({
    id: 3,
    method: 'new_page',
    params: { url: 'https://example.com/recovered' },
  }));
  assert.equal(recovered.error, undefined);
  assert.equal(recovered.result?.url, 'https://example.com/recovered');
  assert.equal(spawned.length, 2);
  for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    assert.throws(() => lstatSync(join(profileDir, lockName)), { code: 'ENOENT' });
  }
  assert.equal(readFileSync(join(profileDir, 'Default', 'Cookies'), 'utf8'), 'persisted-cookies');
});
