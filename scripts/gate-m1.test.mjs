// 门禁脚本里不调用模型的部分：参数、前置检查、完整流程的断言和汇总、成败都清理。
// 用假 Claude CLI 经真实的 /mcp 走流程。假 Docker 的浏览器桥按 NDJSON 应答。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';

const script = new URL('gate-m1.mjs', import.meta.url).pathname;
const fakeDocker = new URL('gate-m1-fake-docker.mjs', import.meta.url).pathname;
const fakeClaudeHeader = "import { appendFileSync, readFileSync } from 'node:fs';\nimport { createHash, randomUUID } from 'node:crypto';\nimport { dirname } from 'node:path';\nimport { spawn } from 'node:child_process';\n\nif (process.argv[2] === '--version') console.log('2.1.306');\nelse if (process.argv[2] === 'auth') console.log('{\"loggedIn\":false}');\nelse await fakeClaudeTurn();\n\n";

async function fakeClaudeTurn() {
  for await (const _chunk of process.stdin) { /* 等待本轮信箱通知送达。 */ }
  const option = name => process.argv[process.argv.indexOf(name) + 1];
  const system = option('--append-system-prompt');
  const { url, headers: { Authorization } } = JSON.parse(readFileSync(option('--mcp-config'), 'utf8')).mcpServers.octopus;
  const token = Authorization.slice('Bearer '.length);
  const proxy = new URL(process.env.ANTHROPIC_BASE_URL);
  if (proxy.origin !== new URL(url).origin || !proxy.pathname.startsWith('/ai/') || process.env.ANTHROPIC_AUTH_TOKEN !== token) throw new Error('模型代理配置错误');
  const [, address, channel, chat, main] = /地址 (\S+?)，在频道 (\S+?)。本频道的 chat 是 (\S+?)，main 是 (\S+?)。/.exec(system);
  const role = address.startsWith('chat.') ? 'chat' : address.startsWith('main.') ? 'main' : 'worker';
  appendFileSync(process.env.FAKE_DOCKER_LOG, `turn ${role} ${process.pid}\n`);
  let calls = 0;

  async function rpc(method, params) {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }) });
    return (await response.json()).result;
  }
  async function tool(toolName, toolArgs) {
    calls += 1;
    const result = await rpc('tools/call', { name: toolName, arguments: toolArgs });
    const parsed = JSON.parse(result.content[0].text);
    if (result.isError) throw new Error(`${toolArgs.name ?? toolName} 失败：${result.content[0].text}`);
    return parsed;
  }
  async function cmd(cmdName, cmdArgs) {
    const description = await tool('describe', { name: cmdName });
    if (cmdName.startsWith('browser.') && description.enabled !== true) throw new Error(`${cmdName} 默认应启用`);
    return (await tool('execute', { name: cmdName, arguments: cmdArgs, request_id: randomUUID() })).result;
  }

  await rpc('tools/list', {});
  if (process.env.FAKE_AGENT_HANG === role) {
    if (process.env.FAKE_DOCKER_LATE) {
      const tag = createHash('sha256').update(dirname(dirname(dirname(option('--mcp-config'))))).digest('hex').slice(0, 16);
      const labels = JSON.stringify({ 'octopus.browser': tag });
      spawn(process.execPath, [process.env.FAKE_DOCKER_SCRIPT, '__late', 'browser', String(process.ppid), labels], { detached: true, stdio: 'ignore' }).unref();
      appendFileSync(process.env.FAKE_DOCKER_LOG, `exec ${process.pid}\n`);
    }
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  const { messages } = process.env.FAKE_AGENT_IDLE === role ? { messages: [] } : await cmd('inbox.read', {});
  for (const m of messages) {
    if (role === 'chat' && m.from.startsWith('user:')) {
      await cmd('channel.post', { channel, body: '收到，正在处理。' });
      for (let i = 1; i <= Number(process.env.FAKE_CHANNEL_NOISE ?? 0); i += 1) await cmd('channel.post', { channel, body: `进度 ${i}` });
      await cmd('outbox.send', { ...(m.chain_id ? { chain_id: m.chain_id } : {}), to: main, body: m.body });
    } else if (role === 'chat' && m.from === main) {
      await cmd('channel.post', { channel, body: m.body });
      if (process.env.FAKE_AGENT_AUTH_ERROR_AFTER_RESULT === role) {
        console.log(JSON.stringify({ type: 'result', is_error: true, result: 'invalid_api_key' }));
        return;
      }
    } else if (role === 'main' && m.from === chat) {
      const { address: worker } = await cmd('worker.spawn', { grants: ['browser'] });
      await cmd('outbox.send', { ...(m.chain_id ? { chain_id: m.chain_id } : {}), to: worker, body: '用浏览器服务 chrome 打开 https://example.com 截一张图，把引用发回给我。' });
    } else if (role === 'main' && /^w\d+\./.test(m.from)) {
      await cmd('outbox.send', { ...(m.chain_id ? { chain_id: m.chain_id } : {}), to: chat, body: `截图好了：${m.body}` });
      await cmd('worker.stop', { address: m.from });
    } else if (role === 'worker') {
      if (process.env.FAKE_WORKER_RETRY) {
        await tool('describe', { name: 'browser.screenshot' });
        for (let i = 0; i < 2; i += 1) await rpc('tools/call', { name: 'execute', arguments: { name: 'browser.screenshot', arguments: { wrong: 'fake-arg-value' }, request_id: randomUUID() } });
        await rpc('tools/call', { name: 'describe', arguments: { name: 'shell.exec echo fake-name-secret token=fake-name-token' } });
        await rpc('tools/call', { name: 'shell.exec fake-tool-secret', arguments: {} });
        await rpc('tools/call', { name: 'execute', arguments: ['fake-array-secret'] });
      }
      const host = 'chrome';
      const page = await cmd('browser.new_page', { host, url: 'https://example.com' });
      let shot = await cmd('browser.screenshot', { host, page_id: page.page_id });
      if (process.env.FAKE_WORKER_DECOY) {
        const decoy = await cmd('browser.new_page', { host, url: 'https://example.org' });
        shot = await cmd('browser.screenshot', { host, page_id: decoy.page_id });
      }
      await cmd('browser.close', { host, page_id: page.page_id });
      await cmd('outbox.send', { ...(m.chain_id ? { chain_id: m.chain_id } : {}), to: main, body: shot.ref });
    }
  }
  console.log(JSON.stringify({ type: 'result', is_error: false, terminal_reason: 'completed', num_turns: calls, usage: { input_tokens: 100 * calls, output_tokens: 10 * calls } }));
}

function chunk(type, body) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])));
  return Buffer.concat([head, body, crc]);
}
// 2×2 的 8 位 RGB 图，interlace 为 1 时是 Adam7 隔行图；raw 是解压后的扫描行，每行一个过滤字节（0–4）加像素。
function png(interlace, raw) {
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from([0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, interlace])),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const PNG = png(0, Buffer.from([0, 255, 0, 0, 0, 255, 0, 1, 0, 0, 255, 0, 0, 0]));
// 2×2 的 Adam7 只有第 1、6、7 遍有像素：1×1、1×1、2×1
const ADAM7 = png(1, Buffer.from([0, 255, 0, 0, 0, 0, 255, 0, 2, 0, 0, 255, 9, 9, 9]));
// 签名和 IHDR 都在，IDAT 写到一半
const TRUNCATED = PNG.subarray(0, PNG.length - 20);
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-gate-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function world(t, { docker = true, png = PNG } = {}) {
  const dir = tempDir(t);
  const bin = join(dir, 'bin');
  const home = join(dir, 'home');
  const tmp = join(dir, 'tmp');
  const state = join(dir, 'docker');
  for (const d of [bin, join(home, '.config', 'claude-o'), tmp, state]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, '.config', 'claude-o', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ANTHROPIC_AUTH_TOKEN: 'fake-key-gate', ANTHROPIC_MODEL: 'fake-model' } }));
  const log = join(dir, 'docker.log');
  writeFileSync(log, '');
  // 别的 daemon 实例的容器和卷：门禁不能动它们。
  const foreign = { 'octopus.browser': 'other0000000000' };
  writeFileSync(join(state, 'container-octopus-browser-other.json'), JSON.stringify({ name: 'octopus-browser-other', labels: foreign }));
  writeFileSync(join(state, 'volume-octopus-browser-other.json'), JSON.stringify({ name: 'octopus-browser-other', labels: foreign }));
  const env = {
    PATH: `${bin}:/usr/bin:/bin`, HOME: home, TMPDIR: tmp,
  };
  // daemon 调 docker 时只传 Docker 自己的环境变量，假 docker 的设置写进入口脚本。
  const shim = (fake = {}) => {
    const claude = join(dir, 'fake-claude.mjs');
    writeFileSync(claude, `${fakeClaudeHeader}\n${fakeClaudeTurn.toString()}\n`);
    const vars = Object.entries({ FAKE_DOCKER_STATE: state, FAKE_DOCKER_SCRIPT: fakeDocker, FAKE_DOCKER_LOG: log, FAKE_BROWSER_PNG: png.toString('base64'), ...fake }).map(([k, v]) => `${k}='${v}'`).join(' ');
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\n${vars} exec "${process.execPath}" "${claude}" "$@"\n`, { mode: 0o755 });
    if (!docker) return;
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\n${vars} exec "${process.execPath}" "${fakeDocker}" "$@"\n`);
    chmodSync(join(bin, 'docker'), 0o755);
  };
  return {
    dir, env, tmp, state,
    left: () => readdirSync(state).sort(),
    tmpLeft: () => readdirSync(tmp),
    docker: () => readFileSync(log, 'utf8'),
    // fake 是假 docker 的设置，extra 是门禁脚本的环境变量。
    start(args, { fake, ...extra } = {}) {
      shim(fake);
      const child = spawn(process.execPath, [script, ...args], { env: { ...env, ...extra } });
      let out = '';
      child.stdout.on('data', chunk => { out += chunk; });
      child.stderr.on('data', chunk => { out += chunk; });
      const done = new Promise(resolve => child.once('close', code => resolve({ code, out })));
      // 测试超时时先让门禁脚本自己收尾；它不响应时强制结束，免得测试进程一直不退出。
      t.after(async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
        await done;
        clearTimeout(timer);
      });
      return { child, done };
    },
    gate(args, extra) {
      return this.start(args, extra).done;
    },
  };
}

// 清单那一段，不含后面的任务正文。
const section = out => out.slice(out.indexOf('模型调用清单'), out.indexOf('main 发给 worker 的任务'));

const FOREIGN = ['container-octopus-browser-other.json', 'volume-octopus-browser-other.json'];
const RUN = ['--real-model', '--from', 'claude-o'];
// 旧代码在这些情况下会一直卡住，时限到了算失败。
const LIMIT = { timeout: 60_000 };

test('不带 --real-model 直接退出，--from 只能是 claude-o 或 claude-d；都不碰 Docker、不建临时目录', async t => {
  const w = await world(t);
  for (const args of [[], ['--from', 'claude-o'], ['--real-model'], ['--real-model', '--from', 'claude-x'], ['--real-model', '--from']]) {
    const { code, out } = await w.gate(args);
    assert.equal(code, 2, out);
    assert.match(out, /用法：node scripts\/gate-m1\.mjs --real-model --from claude-o\|claude-d/);
  }
  assert.match((await w.gate([])).out, /确认后加 --real-model 运行/);
  assert.match((await w.gate(['--real-model'])).out, /--from 须为 claude-o 或 claude-d/);
  assert.equal(w.docker(), '');
  assert.deepEqual(w.tmpLeft(), []);
});

test('前置检查：没有 Docker、Docker 没运行、缺镜像时报错，不建临时目录', async t => {
  const run = ['--real-model', '--from', 'claude-o'];
  const bare = await world(t, { docker: false });
  let r = await bare.gate(run);
  assert.equal(r.code, 1);
  assert.match(r.out, /本机没有可用的 Docker/);

  const w = await world(t);
  const cases = [
    [{ fake: { FAKE_DOCKER_DOWN: '1' } }, /Docker 没有运行/],
    [{ fake: { FAKE_DOCKER_MISSING_IMAGE: 'octopus-desktop:1' } }, /镜像 octopus-desktop:1 不存在，请先运行 pnpm desktop-image/],
    [{ fake: { FAKE_DOCKER_MISSING_IMAGE: 'octopus-browser-chrome:2' } }, /镜像 octopus-browser-chrome:2 不存在，请先运行 pnpm browser-image/],
  ];
  for (const [extra, message] of cases) {
    r = await w.gate(run, extra);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, message);
  }
  assert.deepEqual([...bare.tmpLeft(), ...w.tmpLeft()], []);
  assert.doesNotMatch(w.docker(), /^(run|create|start|rm|volume)/m);
});

test('完整流程通过：断言、agent_turns 汇总，结束后只删这次的容器、卷和临时目录', async t => {
  const w = await world(t);
  const { code, out } = await w.gate(['--real-model', '--from', 'claude-o']);
  assert.equal(code, 0, out);
  assert.match(out, /模型 ollama-glm\/fake-model/);
  assert.match(out, /chat #\d+：收到，正在处理。/);
  assert.match(out, /chat #\d+：截图好了：artifact:screenshot\.png\/[0-9a-f]+/);
  assert.match(out, /已停止的 worker：w1\.\S+\.local/);
  assert.match(out, /chat\.\S+\.local：2 轮，回合 10，输入 1000，输出 100/);
  assert.match(out, /合计：5 轮，回合 \d+/);
  // worker 已停止、工作目录已清理，清单里还有它的调用
  assert.match(out, /chat\.\S+：10 次调用，失败 0 次，重复 3 次/);
  assert.match(out, /main\.\S+：12 次调用，失败 0 次，重复 3 次/);
  assert.match(out, /w1\.\S+：10 次调用，失败 0 次，重复 0 次\n    1\. \+0\.0s describe inbox\.read \d+ms\n    2\. \+\d+\.\ds execute inbox\.read \d+ms\n    3\. \+\d+\.\ds describe browser\.new_page \d+ms\n/);
  const list = section(out);
  assert.doesNotMatch(list, /fake-|https?:|收到，正在处理|artifact:|request_id|page_id|revision/);
  assert.match(out, /main 发给 worker 的任务：\n  #\d+ w1\.\S+：用浏览器服务 chrome 打开 https:\/\/example\.com 截一张图，把引用发回给我。\n/);
  assert.ok(out.indexOf('合计：') < out.indexOf('模型调用清单'), out);
  assert.ok(out.indexOf('main 发给 worker 的任务') < out.indexOf('已删除这次的容器'), out);
  assert.doesNotMatch(out, /^mcp-call /m);
  assert.match(out, /已删除这次的容器、卷和临时目录/);
  assert.match(out, /门禁通过/);
  assert.doesNotMatch(out, /fake-key-gate|fake-token-/);
  assert.deepEqual(w.left(), FOREIGN);
  assert.deepEqual(w.tmpLeft(), []);
  // 浏览器服务 chrome 的容器由 daemon 按需起（不保留登录态，没有卷），桥经 docker exec 应答；daemon 退出后留着，收尾按实例标签删掉。
  const browser = /^run -d .*--name (octopus-browser-[0-9a-f]{16}-svc-chrome) .*--label octopus\.browser\.service=chrome .*-v octopus-browser-[0-9a-f]{16}-chrome:\/home\/browser octopus-browser-chrome:2 node \/opt\/octopus\/bridge\.mjs serve --service$/m.exec(w.docker());
  assert.ok(browser, w.docker());
  assert.match(w.docker(), new RegExp(`^exec -i -u 1000 ${browser[1]} node /opt/octopus/bridge\\.mjs rpc$`, 'm'));
  assert.match(w.docker(), new RegExp(`^ps -a --filter label=octopus\\.browser=[0-9a-f]{16} --format \\{\\{\\.Names\\}\\}$`, 'm'));
  assert.match(w.docker(), new RegExp(`^rm -f ${browser[1]}$`, 'm'));
});

test('main 连续 3 轮纯空转触发暂停：不等到时限，打印汇总并清理', LIMIT, async t => {
  const w = await world(t);
  const { code, out } = await w.gate(RUN, { fake: { FAKE_AGENT_IDLE: 'main' } });
  assert.equal(code, 1, out);
  assert.match(out, /通知：main 已暂停：信件未处理/);
  assert.match(out, /Agent 暂停了：main 已暂停：信件未处理/);
  assert.match(out, /main\.\S+\.local：3 轮（3 轮没有 usage），回合 0，输入 0，输出 0/);
  assert.doesNotMatch(section(out), /main\.\S+：\d+ 次调用/);
  assert.match(out, /main 发给 worker 的任务：\n  没有\n/);
  assert.match(out, /已删除这次的容器、卷和临时目录/);
  assert.match(out, /门禁未通过/);
  assert.deepEqual(w.left(), FOREIGN);
  assert.deepEqual(w.tmpLeft(), []);
});

test('中途 Ctrl-C：停 daemon，删掉正在跑的容器和卷、临时目录', async t => {
  const w = await world(t);
  const { child, done } = w.start(['--real-model', '--from', 'claude-o'], { fake: { FAKE_AGENT_HANG: 'main' } });
  // main 的一轮起来之后再中止
  let sent = false;
  const timer = setInterval(() => {
    if (/^turn main /m.test(w.docker())) {
      sent = true;
      clearInterval(timer);
      child.kill('SIGINT');
    }
  }, 50);
  const { code, out } = await done;
  clearInterval(timer);
  assert.ok(sent, out);
  assert.equal(code, 1, out);
  assert.match(out, /已中止/);
  assert.match(section(out), /chat\.\S+：\d+ 次调用/);
  assert.match(out, /main 发给 worker 的任务：\n  没有\n/);
  assert.match(out, /已删除这次的容器、卷和临时目录/);
  assert.deepEqual(w.left(), FOREIGN);
  assert.deepEqual(w.tmpLeft(), []);
});

// 等到条件成立就按一次 Ctrl-C
function interruptWhen(child, ready) {
  let sent = false;
  const timer = setInterval(() => {
    if (!ready()) return;
    sent = true;
    clearInterval(timer);
    child.kill('SIGINT');
  }, 50);
  child.once('close', () => clearInterval(timer));
  return () => sent;
}

test('前置检查里 docker 卡住时 Ctrl-C：结束 docker 子进程后退出', LIMIT, async t => {
  const w = await world(t);
  const { child, done } = w.start(RUN, { fake: { FAKE_DOCKER_HANG: 'info' } });
  // 临时目录先于这里的 after 删掉，进程号读到就记下。
  let pid;
  const hung = () => (pid ??= Number(/^hang (\d+)$/m.exec(w.docker())?.[1]) || undefined);
  t.after(() => { if (pid && alive(pid)) process.kill(pid, 'SIGKILL'); });
  const sent = interruptWhen(child, hung);
  const { code, out } = await done;
  assert.ok(sent(), out);
  assert.equal(code, 1, out);
  assert.match(out, /已中止/);
  assert.equal(alive(hung()), false, '卡住的 docker 子进程还在');
  assert.deepEqual(w.tmpLeft(), []);
});

test('daemon 启动卡住时 Ctrl-C：停掉 daemon，删掉临时目录', LIMIT, async t => {
  const w = await world(t);
  const pidFile = join(w.dir, 'daemon.pid');
  const preload = join(w.dir, 'hang-daemon.mjs');
  // 只让 daemon 进程在加载 main.ts 前卡住，门禁脚本和命令行照常跑。
  writeFileSync(preload, `import { writeFileSync } from 'node:fs';
if (process.argv[1]?.endsWith('/apps/daemon/src/main.ts')) {
  writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
`);
  const { child, done } = w.start(RUN, { NODE_OPTIONS: `--import ${preload}` });
  let pid;
  const daemon = () => (pid ??= existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : undefined);
  t.after(() => { if (pid && alive(pid)) process.kill(pid, 'SIGKILL'); });
  const sent = interruptWhen(child, daemon);
  const { code, out } = await done;
  assert.ok(sent(), out);
  assert.equal(code, 1, out);
  assert.match(out, /已中止/);
  assert.match(out, /已删除这次的容器、卷和临时目录/);
  assert.equal(alive(daemon()), false, 'daemon 还在');
  assert.match(out, /模型调用清单[^\n]*\n  没有收到调用\n/);
  assert.deepEqual(w.left(), FOREIGN);
  assert.deepEqual(w.tmpLeft(), []);
});

test('chat 发出结论后因模型认证失败暂停：不判通过', LIMIT, async t => {
  const w = await world(t);
  const { code, out } = await w.gate(RUN, { fake: { FAKE_AGENT_AUTH_ERROR_AFTER_RESULT: 'chat' } });
  assert.equal(code, 1, out);
  assert.match(out, /秒后 chat 回复了结果 #\d+/);
  assert.match(out, /Agent 暂停了：chat 已暂停：请登录模型服务或检查 API 密钥/);
  assert.match(out, /门禁未通过/);
  assert.deepEqual(w.left(), FOREIGN);
  assert.deepEqual(w.tmpLeft(), []);
});

test('频道超过一页时读到后面的结论', LIMIT, async t => {
  const w = await world(t);
  const { code, out } = await w.gate(RUN, { fake: { FAKE_CHANNEL_NOISE: '120' } });
  assert.equal(code, 0, out);
  assert.match(out, /chat #\d+：进度 120/);
  assert.match(out, /chat #\d+：截图好了：artifact:/);
  assert.match(out, /门禁通过/);
});

test('截图解不开时不判通过：截断、扫描行过滤字节非法、隔行图没有像素', LIMIT, async t => {
  for (const [image, problem] of [
    [TRUNCATED, '块长度越界'],
    [png(0, Buffer.alloc(14, 0x7f)), '扫描行的过滤字节 127 不合法'],
    [png(1, Buffer.alloc(0)), 'IDAT 解压后的长度和图像尺寸不符'],
  ]) {
    const w = await world(t, { png: image });
    const { code, out } = await w.gate(RUN);
    assert.equal(code, 1, out);
    assert.match(out, new RegExp(`artifact:screenshot\\.png/[0-9a-f]+ 不是完整的 PNG：${problem}`));
    assert.match(out, /门禁未通过/);
    assert.deepEqual(w.tmpLeft(), []);
  }
});

test('截图是 Adam7 隔行 PNG 时照样通过', LIMIT, async t => {
  const w = await world(t, { png: ADAM7 });
  const { code, out } = await w.gate(RUN);
  assert.equal(code, 0, out);
  assert.match(out, /门禁通过/);
});

test('引用的截图不是 https://example.com 那一页：不判通过', LIMIT, async t => {
  const w = await world(t);
  const { code, out } = await w.gate(RUN, { fake: { FAKE_WORKER_DECOY: '1' } });
  assert.equal(code, 1, out);
  assert.match(out, /引用的截图打开的是 https:\/\/example\.org，不是 https:\/\/example\.com/);
  assert.match(out, /门禁未通过/);
  assert.deepEqual(w.tmpLeft(), []);
});

// daemon 不理 SIGTERM，门禁 30 秒后连同它起的进程强杀；卡住的宿主 CLI 在 daemon 退出 1 秒后才落一条容器记录。
test('daemon 被强杀：报告清理未确认和复查命令，门禁不通过', { timeout: 90_000 }, async t => {
  const w = await world(t);
  const preload = join(w.dir, 'ignore-sigterm.mjs');
  writeFileSync(preload, `if (process.argv[1]?.endsWith('/apps/daemon/src/main.ts')) {
  const on = process.on.bind(process);
  process.on = (event, listener) => event === 'SIGTERM' ? process : on(event, listener);
  on('SIGTERM', () => {});
}
`);
  const { child, done } = w.start(RUN, { NODE_OPTIONS: `--import ${preload}`, fake: { FAKE_AGENT_HANG: 'main', FAKE_DOCKER_LATE: '1000' } });
  let pid;
  const run = () => (pid ??= Number(/^exec (\d+)$/m.exec(w.docker())?.[1]) || undefined);
  t.after(() => { if (pid && alive(pid)) process.kill(pid, 'SIGKILL'); });
  const sent = interruptWhen(child, run);
  const { code, out } = await done;
  assert.ok(sent(), out);
  assert.notEqual(code, 0, out);
  assert.match(out, /已中止/);
  assert.match(out, /daemon 30 秒内没有退出，强制结束它和它起的进程/);
  assert.equal(alive(run()), false, '卡住的宿主 CLI 还在');
  const tag = /实例标签 ([0-9a-f]{16})/.exec(out)[1];
  assert.match(out, new RegExp(`清理未确认：daemon 被强杀，它已提交的容器创建可能之后才出现。实例标签 ${tag}`));
  for (const label of ['octopus.desktop', 'octopus.browser']) {
    assert.ok(out.includes(`    docker ps -aq --filter label=${label}=${tag} | xargs -r docker rm -f\n`), out);
    assert.ok(out.includes(`    docker volume ls -q --filter label=${label}=${tag} | xargs -r docker volume rm\n`), out);
  }
  assert.match(out, /门禁未通过/);
  assert.doesNotMatch(out, /已删除这次的容器、卷和临时目录|fake-key-gate|fake-token-/);
  assert.deepEqual(w.tmpLeft(), []);
  // 收尾之后才落地的那条留着，别的实例的照旧
  for (let attempt = 0; attempt < 50 && !w.left().some(f => f.endsWith('-late.json')); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(w.left().some(f => f.endsWith('-late.json')), '未观察到延迟创建的假容器');
  assert.deepEqual(w.left().filter(f => !f.endsWith('-late.json')), FOREIGN);
});

test('有重复和失败的调用、未注册的 cmd 名、不合规的工具调用：标出错误码和同第 N 次，清单不含参数和模型写的名字', LIMIT, async t => {
  const w = await world(t);
  const { code, out } = await w.gate(RUN, { fake: { FAKE_WORKER_RETRY: '1' } });
  assert.equal(code, 0, out);
  const list = section(out);
  assert.match(list, /w1\.\S+：16 次调用，失败 5 次，重复 2 次/);
  assert.match(list, /3\. \+\d+\.\ds describe browser\.screenshot \d+ms\n/);
  assert.match(list, /4\. \+\d+\.\ds execute browser\.screenshot 失败 INVALID_ARGUMENTS \d+ms\n/);
  assert.match(list, /5\. \+\d+\.\ds execute browser\.screenshot 失败 INVALID_ARGUMENTS \d+ms 同第 4 次\n/);
  assert.match(list, /6\. \+\d+\.\ds describe 未知 cmd 失败 NOT_FOUND \d+ms\n/);
  assert.match(list, /7\. \+\d+\.\ds 不合规的工具调用 失败 INVALID_ARGUMENTS \d+ms\n/);
  assert.match(list, /8\. \+\d+\.\ds execute 未知 cmd 失败 INVALID_ARGUMENTS \d+ms\n/);
  assert.match(list, /11\. \+\d+\.\ds describe browser\.screenshot \d+ms 同第 3 次\n/);
  // 换了参数的 browser.screenshot 不算重复
  assert.match(list, /12\. \+\d+\.\ds execute browser\.screenshot \d+ms\n/);
  assert.doesNotMatch(out, /fake-(arg|name|tool|array|key|token)|wrong|shell\.exec/);
});

test('真实的 main.ts 没设 OCTOPUS_MCP_TRACE 时不打印调用：清单明确说没有，任务正文照常', LIMIT, async t => {
  const w = await world(t);
  const preload = join(w.dir, 'no-trace.mjs');
  writeFileSync(preload, `if (process.argv[1]?.endsWith('/apps/daemon/src/main.ts')) delete process.env.OCTOPUS_MCP_TRACE;\n`);
  const { code, out } = await w.gate(RUN, { NODE_OPTIONS: `--import ${preload}` });
  assert.equal(code, 0, out);
  assert.match(out, /模型调用清单[^\n]*\n  没有收到调用\n/);
  assert.match(out, /main 发给 worker 的任务：\n  #\d+ w1\./);
});

test('一行被切成两段、多字节字符被切开、退出前的最后一行、结束时只写了半行：不丢行，不解析半行', LIMIT, async t => {
  const w = await world(t);
  const preload = join(w.dir, 'split-lines.mjs');
  // 管道写入是同步的，两次写之间停一下，门禁一定分两次读到。
  writeFileSync(preload, `import { writeSync } from 'node:fs';
if (process.argv[1]?.endsWith('/apps/daemon/src/main.ts')) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const split = (text, at) => {
    const bytes = Buffer.from(text);
    writeSync(1, bytes.subarray(0, at));
    Atomics.wait(pause, 0, 0, 5);
    writeSync(1, bytes.subarray(at));
  };
  const log = console.log;
  console.log = line => String(line).startsWith('mcp-call ') ? split(line + '\\n', 20) : log(line);
  const wide = 'mcp-call {"caller":"中文.ch1.local","tool":"discover","args":"00000000","ok":true,"ms":1}\\n';
  split(wide, Buffer.from(wide).indexOf(Buffer.from('文')) + 1);
  process.on('exit', () => writeSync(1, 'mcp-call {"caller":"last.ch1.local","tool":"discover","args":"00000000","ok":true,"ms":1}\\nmcp-call {"caller":"half.ch1.local","tool"'));
}
`);
  const { code, out } = await w.gate(RUN, { NODE_OPTIONS: `--import ${preload}` });
  assert.equal(code, 0, out);
  const list = section(out);
  assert.match(list, /中文\.ch1\.local：1 次调用/);
  assert.match(list, /last\.ch1\.local：1 次调用/);
  assert.match(list, /chat\.\S+：10 次调用/);
  assert.match(list, /main\.\S+：12 次调用/);
  assert.match(list, /w1\.\S+：10 次调用/);
  assert.doesNotMatch(out, /half\.ch1\.local|undefined|\uFFFD/);
});

test('库还没建就失败：报一句读不到任务，照样清理', LIMIT, async t => {
  const w = await world(t);
  rmSync(join(w.dir, 'home', '.config', 'claude-o', 'settings.json'));
  const { code, out } = await w.gate(RUN);
  assert.equal(code, 1, out);
  assert.match(out, /模型调用清单[^\n]*\n  没有收到调用\n/);
  assert.match(out, /读不到 main 发给 worker 的任务：/);
  assert.match(out, /已删除这次的容器、卷和临时目录/);
  assert.deepEqual(w.tmpLeft(), []);
});
