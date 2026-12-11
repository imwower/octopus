import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BOOT = join(import.meta.dirname, 'index.ts');
const FAKE = join(import.meta.dirname, 'fake-docker.mjs');
const LABEL = 'octopus.bootloader';
const STOP_RM = ['stop -t 7 octopus', 'rm octopus'];
const run = (image: string) => `run -d --name octopus --label ${LABEL}=${image} -e OCTOPUS_VERSION=${image} -p 1234:3000 ${image}`;
const state = (healthy: string | null, previous: string | null, failed: string | null) => ({ healthy, previous, failed });

// 假 docker 的容器文件 + 进程内健康检查服务：回复取决于正在运行的容器，镜像名 bad 回 500、redirect 回 302、hang 不回复，其余回 200。
// 配置和状态放在单独的目录，只读测试只锁这个目录，假 docker 的文件不受影响。
async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'octopus-boot-'));
  const dir = join(root, 'config');
  mkdirSync(dir);
  t.after(() => {
    chmodSync(dir, 0o755);
    rmSync(root, { recursive: true, force: true });
  });
  const containersFile = join(root, 'containers.json');
  const log = join(root, 'docker.log');
  const configPath = join(dir, 'boot.json');
  const statePath = `${configPath}.state.json`;

  const containers = () => existsSync(containersFile) ? JSON.parse(readFileSync(containersFile, 'utf8')) : {};
  // answering：别的服务一直占着 health_url。answeringAfter：这个镜像 run 过、容器已删之后，别的服务开始应答。
  const other: { answering: boolean; answeringAfter?: string; requests: number } = { answering: false, requests: 0 };
  const server = createServer((_, response) => {
    other.requests += 1;
    const container = containers().octopus;
    const ranThenRemoved = other.answeringAfter !== undefined && !container && existsSync(log) && readFileSync(log, 'utf8').includes(`${LABEL}=${other.answeringAfter} `);
    if (other.answering || ranThenRemoved) {
      response.writeHead(200).end();
      return;
    }
    const repository = container?.state === 'running' ? container.image.split(':')[0] : undefined;
    if (repository === 'hang') return;
    if (repository === 'redirect') {
      response.writeHead(302, { location: '/elsewhere' }).end();
      return;
    }
    response.writeHead(repository === undefined ? 503 : repository === 'bad' ? 500 : 200).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const health_url = `http://127.0.0.1:${address.port}/healthz`;

  function config(image: string, extra: Record<string, unknown> = {}) {
    writeFileSync(configPath, JSON.stringify({ image, name: 'octopus', docker_args: ['-p', '1234:3000'], health_url, health_timeout_ms: 300, stop_timeout_s: 7, ...extra }));
  }

  async function boot(env: Record<string, string> = {}) {
    rmSync(log, { force: true });
    const child = spawn(process.execPath, [BOOT, configPath], {
      env: { ...process.env, OCTOPUS_BOOT_DOCKER: FAKE, FAKE_DOCKER_STATE: containersFile, FAKE_DOCKER_LOG: log, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const started = Date.now();
    const [code] = await once(child, 'close');
    return { code, stdout, stderr, ms: Date.now() - started };
  }

  return {
    dir,
    config,
    boot,
    statePath,
    containers,
    other,
    calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [],
    readOnly: () => chmodSync(dir, 0o555),
    lockOnRun: { FAKE_DOCKER_LOCK_ON_RUN: dir },
    seedContainer(image: string, { containerState = 'running', labelled = true } = {}) {
      writeFileSync(containersFile, JSON.stringify({ octopus: { image, state: containerState, labels: labelled ? { [LABEL]: image } : {} } }));
    },
    seedState: (value: ReturnType<typeof state>) => writeFileSync(statePath, JSON.stringify(value)),
    savedState: () => JSON.parse(readFileSync(statePath, 'utf8')),
    // 除去只读的 ps，实际改动容器的操作序列。
    ops: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(line => !line.startsWith('ps ')) : [],
  };
}

function assertNoTempFiles(dir: string) {
  assert.deepEqual(readdirSync(dir).filter(file => file.endsWith('.tmp')), []);
}

test('首次启动：拉起期望版本并记为健康', async t => {
  const w = await fixture(t);
  w.config('good:1');
  const result = await w.boot();
  assert.equal(result.code, 0);
  assert.deepEqual(w.ops(), [run('good:1')]);
  assert.deepEqual(w.savedState(), state('good:1', null, null));
  assert.equal(w.containers().octopus.labels[LABEL], 'good:1');
  assertNoTempFiles(w.dir);
});

test('正常升级：先停旧的再起新的，原 healthy 变成 previous', async t => {
  const w = await fixture(t);
  w.config('good:1');
  await w.boot();
  w.config('good:2');
  const result = await w.boot();
  assert.equal(result.code, 0);
  assert.deepEqual(w.ops(), [...STOP_RM, run('good:2')]);
  assert.deepEqual(w.savedState(), state('good:2', 'good:1', null));
  assert.equal(w.containers().octopus.image, 'good:2');
});

test('健康检查一直失败：记 failed，删掉坏容器，退回 healthy', async t => {
  const w = await fixture(t);
  w.config('good:1');
  await w.boot();
  w.config('bad:2');
  const result = await w.boot();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /当前运行的是 good:1/);
  assert.deepEqual(w.ops(), [...STOP_RM, run('bad:2'), ...STOP_RM, run('good:1')]);
  assert.deepEqual(w.savedState(), state('good:1', null, 'bad:2'));
  assert.equal(w.containers().octopus.image, 'good:1');
});

test('docker run 报错：清掉留下的容器，退回 healthy，错误里没有 docker_args 的值', async t => {
  const w = await fixture(t);
  w.seedContainer('good:1');
  w.seedState(state('good:1', null, null));
  w.config('runfail:2', { docker_args: ['-p', '1234:3000', '-e', 'FAKE_SECRET=fake-value'] });
  const result = await w.boot();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /port is already allocated/);
  assert.doesNotMatch(result.stderr, /fake-value/);
  const withSecret = (image: string) => `run -d --name octopus --label ${LABEL}=${image} -e OCTOPUS_VERSION=${image} -p 1234:3000 -e FAKE_SECRET=fake-value ${image}`;
  assert.deepEqual(w.ops(), [...STOP_RM, withSecret('runfail:2'), ...STOP_RM, withSecret('good:1')]);
  assert.deepEqual(w.savedState(), state('good:1', null, 'runfail:2'));
});

test('容器启动后退出：不等满健康检查时限就退回', async t => {
  const w = await fixture(t);
  w.seedContainer('good:1');
  w.seedState(state('good:1', null, null));
  w.config('exit:2', { health_timeout_ms: 60_000 });
  const result = await w.boot();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /容器已退出/);
  assert.ok(result.ms < 20_000, `用了 ${result.ms} 毫秒`);
  assert.deepEqual(w.ops(), [...STOP_RM, run('exit:2'), ...STOP_RM, run('good:1')]);
  assert.deepEqual(w.savedState(), state('good:1', null, 'exit:2'));
});

test('同一个坏版本重跑不打断健康的容器，换一个镜像引用才再试', async t => {
  const w = await fixture(t);
  w.seedContainer('good:1');
  w.seedState(state('good:1', null, 'bad:2'));
  w.config('bad:2');
  const again = await w.boot();
  assert.equal(again.code, 1);
  assert.match(again.stderr, /继续运行 good:1/);
  assert.deepEqual(w.ops(), []);
  assert.deepEqual(w.savedState(), state('good:1', null, 'bad:2'));

  w.config('good:3');
  const next = await w.boot();
  assert.equal(next.code, 0);
  assert.deepEqual(w.ops(), [...STOP_RM, run('good:3')]);
  assert.deepEqual(w.savedState(), state('good:3', 'good:1', null));
});

test('坏版本已记录但正在跑的容器也不健康：再走一遍完整流程', async t => {
  const w = await fixture(t);
  w.seedContainer('bad:1');
  w.seedState(state('bad:1', 'good:0', 'bad:2'));
  w.config('bad:2');
  const result = await w.boot();
  assert.equal(result.code, 2);
  assert.deepEqual(w.ops(), [...STOP_RM, run('bad:2'), ...STOP_RM, run('bad:1'), ...STOP_RM]);
  assert.deepEqual(w.savedState(), state('bad:1', 'good:0', 'bad:2'));
});

test('健康的容器重跑不重启', async t => {
  const w = await fixture(t);
  w.seedContainer('good:2');
  w.seedState(state('good:2', 'good:1', null));
  w.config('good:2');
  const result = await w.boot();
  assert.equal(result.code, 0);
  assert.deepEqual(w.ops(), []);
  assert.deepEqual(w.savedState(), state('good:2', 'good:1', null));
});

test('期望版本的容器已退出：同版本重启，previous 不变', async t => {
  const w = await fixture(t);
  w.seedContainer('good:2', { containerState: 'exited' });
  w.seedState(state('good:2', 'good:1', null));
  w.config('good:2');
  const result = await w.boot();
  assert.equal(result.code, 0);
  assert.deepEqual(w.ops(), [...STOP_RM, run('good:2')]);
  assert.deepEqual(w.savedState(), state('good:2', 'good:1', null));
});

test('退回也失败：退出 2，写明没有 daemon 在跑，不留容器', async t => {
  const w = await fixture(t);
  w.seedContainer('bad:1');
  w.seedState(state('bad:1', 'good:0', null));
  w.config('bad:2');
  const result = await w.boot();
  assert.equal(result.code, 2);
  assert.match(result.stderr, /退回 bad:1 也失败.*当前没有 daemon 在跑/);
  assert.deepEqual(w.ops(), [...STOP_RM, run('bad:2'), ...STOP_RM, run('bad:1'), ...STOP_RM]);
  assert.deepEqual(w.savedState(), state('bad:1', 'good:0', 'bad:2'));
  assert.deepEqual(w.containers(), {});
});

test('没有可退回的版本：首次启动就坏，退出 2', async t => {
  const w = await fixture(t);
  w.config('bad:1');
  const result = await w.boot();
  assert.equal(result.code, 2);
  assert.match(result.stderr, /没有可退回的版本，当前没有 daemon 在跑/);
  assert.deepEqual(w.ops(), [run('bad:1'), ...STOP_RM]);
  assert.deepEqual(w.savedState(), state(null, null, 'bad:1'));
  assert.deepEqual(w.containers(), {});
});

test('没有可退回的版本：healthy 坏了又没有 previous，退出 2', async t => {
  const w = await fixture(t);
  w.seedContainer('bad:1');
  w.seedState(state('bad:1', null, null));
  w.config('bad:1');
  const result = await w.boot();
  assert.equal(result.code, 2);
  assert.deepEqual(w.ops(), [...STOP_RM, run('bad:1'), ...STOP_RM]);
  assert.deepEqual(w.savedState(), state('bad:1', null, 'bad:1'));
});

test('同名容器没有标签：不停不删，退出 3，不写状态', async t => {
  for (const containerState of ['running', 'exited']) {
    const w = await fixture(t);
    w.seedContainer('someone-else:1', { containerState, labelled: false });
    w.config('good:1');
    const result = await w.boot();
    assert.equal(result.code, 3);
    assert.match(result.stderr, /已有同名容器 octopus/);
    assert.deepEqual(w.ops(), []);
    assert.equal(existsSync(w.statePath), false);
    assert.equal(w.containers().octopus.state, containerState);
  }
});

test('健康版本本身坏了：退回 previous，坏版本不再留作退路', async t => {
  const w = await fixture(t);
  w.seedContainer('bad:2');
  w.seedState(state('bad:2', 'good:1', null));
  w.config('bad:2');
  const result = await w.boot();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /当前运行的是 good:1/);
  assert.deepEqual(w.ops(), [...STOP_RM, run('bad:2'), ...STOP_RM, run('good:1')]);
  assert.deepEqual(w.savedState(), state('good:1', null, 'bad:2'));
});

test('只有 200 算健康：302 不跟随', async t => {
  const w = await fixture(t);
  w.seedContainer('good:1');
  w.seedState(state('good:1', null, null));
  w.config('redirect:2');
  const result = await w.boot();
  assert.equal(result.code, 1);
  assert.deepEqual(w.ops(), [...STOP_RM, run('redirect:2'), ...STOP_RM, run('good:1')]);
  assert.deepEqual(w.savedState(), state('good:1', null, 'redirect:2'));
});

test('健康检查请求挂住：单次请求超时后判失败', async t => {
  const w = await fixture(t);
  w.seedContainer('good:1');
  w.seedState(state('good:1', null, null));
  w.config('hang:2');
  const result = await w.boot();
  assert.equal(result.code, 1);
  assert.ok(result.ms < 20_000, `用了 ${result.ms} 毫秒`);
  assert.deepEqual(w.ops(), [...STOP_RM, run('hang:2'), ...STOP_RM, run('good:1')]);
  assert.deepEqual(w.savedState(), state('good:1', null, 'hang:2'));
});

test('中途崩溃：新版本已起、状态没写，重启后才确认', async t => {
  const w = await fixture(t);
  w.seedContainer('good:2');
  w.seedState(state('good:1', null, null));
  w.config('good:2');
  const result = await w.boot();
  assert.equal(result.code, 0);
  assert.deepEqual(w.ops(), [...STOP_RM, run('good:2')]);
  assert.deepEqual(w.savedState(), state('good:2', 'good:1', null));
});

test('中途崩溃：旧的已停、新的没起', async t => {
  const w = await fixture(t);
  w.seedState(state('good:1', null, null));
  w.config('good:2');
  const result = await w.boot();
  assert.equal(result.code, 0);
  assert.deepEqual(w.ops(), [run('good:2')]);
  assert.deepEqual(w.savedState(), state('good:2', 'good:1', null));
});

test('中途崩溃：failed 已写、坏容器还在，不当作健康的容器保留', async t => {
  const w = await fixture(t);
  w.seedContainer('bad:2');
  w.seedState(state('good:1', null, 'bad:2'));
  w.config('bad:2');
  const result = await w.boot();
  assert.equal(result.code, 1);
  assert.deepEqual(w.ops(), [...STOP_RM, run('bad:2'), ...STOP_RM, run('good:1')]);
  assert.deepEqual(w.savedState(), state('good:1', null, 'bad:2'));
});

test('中途崩溃：已退回 healthy、进程没等到结果，健康检查通过就不再动', async t => {
  const w = await fixture(t);
  w.seedContainer('good:1');
  w.seedState(state('good:1', null, 'bad:2'));
  w.config('bad:2');
  const result = await w.boot();
  assert.equal(result.code, 1);
  assert.deepEqual(w.ops(), []);
  assert.deepEqual(w.savedState(), state('good:1', null, 'bad:2'));
});

test('中途崩溃：已退回 previous、状态没写，重走一遍后写对状态', async t => {
  const w = await fixture(t);
  w.seedContainer('good:1');
  w.seedState(state('bad:2', 'good:1', 'bad:2'));
  w.config('bad:2');
  const result = await w.boot();
  assert.equal(result.code, 1);
  assert.deepEqual(w.ops(), [...STOP_RM, run('bad:2'), ...STOP_RM, run('good:1')]);
  assert.deepEqual(w.savedState(), state('good:1', null, 'bad:2'));
});

test('配置无效：退出 3，不调用 docker，不写状态', async t => {
  const w = await fixture(t);
  const invalid: [Record<string, unknown>, RegExp][] = [
    [{ image: 7 }, /image/],
    [{ image: '-v' }, /image/],
    [{ image: 'has space' }, /image/],
    [{ name: '' }, /name/],
    [{ name: 'a/b' }, /name/],
    [{ docker_args: '-p 1:1' }, /docker_args/],
    [{ docker_args: [1] }, /docker_args/],
    [{ health_url: 'not a url' }, /health_url/],
    [{ health_url: 'file:///etc/passwd' }, /health_url/],
    [{ health_timeout_ms: 0 }, /health_timeout_ms/],
    [{ health_timeout_ms: '1000' }, /health_timeout_ms/],
    [{ stop_timeout_s: -1 }, /stop_timeout_s/],
    [{ stop_timeout_s: 1.5 }, /stop_timeout_s/],
  ];
  for (const [extra, field] of invalid) {
    w.config('good:1', extra);
    const result = await w.boot();
    assert.equal(result.code, 3, JSON.stringify(extra));
    assert.match(result.stderr, field);
    assert.deepEqual(w.ops(), []);
    assert.equal(existsSync(w.statePath), false);
  }
  writeFileSync(join(w.dir, 'boot.json'), '{ "image": "fake-secret-fragment"');
  const broken = await w.boot();
  assert.equal(broken.code, 3);
  assert.match(broken.stderr, /不是合法 JSON/);
  assert.doesNotMatch(broken.stderr, /fake-secret-fragment/);
  rmSync(join(w.dir, 'boot.json'));
  const missing = await w.boot();
  assert.equal(missing.code, 3);
  assert.match(missing.stderr, /读不了配置/);
  assert.deepEqual(w.ops(), []);
});

test('状态文件无效：任何 docker 操作之前退出 3，容器和状态文件都不动', async t => {
  const valid = state('good:1', null, null);
  const invalid = [
    '{}',
    '[]',
    'null',
    '"good:1"',
    '{ "healthy": "good:1"',
    JSON.stringify({ previous: null, failed: null }),
    JSON.stringify({ healthy: 'good:1', failed: null }),
    JSON.stringify({ healthy: 'good:1', previous: null }),
    JSON.stringify({ ...valid, healthy: 7 }),
    JSON.stringify({ ...valid, healthy: '' }),
    JSON.stringify({ ...valid, previous: false }),
    JSON.stringify({ ...valid, failed: ['bad:2'] }),
  ];
  for (const text of invalid) {
    const w = await fixture(t);
    w.seedContainer('good:1');
    writeFileSync(w.statePath, text);
    w.config('bad:2');
    const result = await w.boot();
    assert.equal(result.code, 3, text);
    assert.match(result.stderr, /状态文件/);
    assert.deepEqual(w.calls(), [], text);
    assert.equal(readFileSync(w.statePath, 'utf8'), text);
    assert.equal(w.containers().octopus.image, 'good:1');
    assert.equal(w.containers().octopus.state, 'running');
  }
});

test('状态文件写不了：升级不动容器，退出 3', async t => {
  const w = await fixture(t);
  w.seedContainer('good:1');
  w.seedState(state('good:1', null, null));
  w.config('bad:2');
  w.readOnly();
  const result = await w.boot();
  assert.equal(result.code, 3);
  assert.match(result.stderr, /没写进去.*没有动容器/);
  assert.deepEqual(w.ops(), []);
  assert.deepEqual(w.savedState(), state('good:1', null, null));
  assert.equal(w.containers().octopus.image, 'good:1');
  assert.equal(w.containers().octopus.state, 'running');
});

test('状态文件写不了：首次启动不动容器，退出 3', async t => {
  const w = await fixture(t);
  w.config('good:1');
  w.readOnly();
  const result = await w.boot();
  assert.equal(result.code, 3);
  assert.deepEqual(w.ops(), []);
  assert.deepEqual(w.containers(), {});
});

test('状态文件写不了：健康的容器重跑不需要写，退出 0', async t => {
  const w = await fixture(t);
  w.seedContainer('good:1');
  w.seedState(state('good:1', null, null));
  w.config('good:1');
  w.readOnly();
  const result = await w.boot();
  assert.equal(result.code, 0);
  assert.deepEqual(w.ops(), []);
});

test('写 failed 失败：仍完成清理和退回，退出 1 并报告状态没写进去', async t => {
  const w = await fixture(t);
  w.seedContainer('good:1');
  w.seedState(state('good:1', null, null));
  w.config('bad:2');
  const result = await w.boot(w.lockOnRun);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /当前运行的是 good:1/);
  assert.match(result.stderr, /没写进去/);
  assert.deepEqual(w.ops(), [...STOP_RM, run('bad:2'), ...STOP_RM, run('good:1')]);
  assert.deepEqual(w.savedState(), state('good:1', null, null));
  assert.equal(w.containers().octopus.image, 'good:1');
  assert.equal(w.containers().octopus.state, 'running');
});

test('写 failed 失败：退回也失败时仍清理，退出 2 并报告状态没写进去', async t => {
  const w = await fixture(t);
  w.seedContainer('bad:1');
  w.seedState(state('bad:1', null, null));
  w.config('bad:2');
  const result = await w.boot(w.lockOnRun);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /当前没有 daemon 在跑.*没写进去/);
  assert.deepEqual(w.ops(), [...STOP_RM, run('bad:2'), ...STOP_RM, run('bad:1'), ...STOP_RM]);
  assert.deepEqual(w.containers(), {});
});

test('写 failed 失败：没有可退回的版本时仍清理，退出 2 并报告状态没写进去', async t => {
  const w = await fixture(t);
  w.config('bad:1');
  const result = await w.boot(w.lockOnRun);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /没有可退回的版本.*没写进去/);
  assert.deepEqual(w.ops(), [run('bad:1'), ...STOP_RM]);
  assert.deepEqual(w.containers(), {});
});

test('新版本健康但状态写不进去：容器留着，退出 3 并写明', async t => {
  const w = await fixture(t);
  w.seedContainer('good:1');
  w.seedState(state('good:1', null, null));
  w.config('good:2');
  const result = await w.boot(w.lockOnRun);
  assert.equal(result.code, 3);
  assert.match(result.stderr, /daemon good:2 已启动，健康检查通过.*没写进去/);
  assert.deepEqual(w.ops(), [...STOP_RM, run('good:2')]);
  assert.deepEqual(w.savedState(), state('good:1', null, null));
  assert.equal(w.containers().octopus.image, 'good:2');
});

test('外部服务一直回 200：升级时候选容器不启动，不退回，状态不变，只探一次', async t => {
  const w = await fixture(t);
  w.seedContainer('good:1');
  w.seedState(state('good:1', 'good:0', null));
  w.config('good:2');
  w.other.answering = true;
  const result = await w.boot();
  assert.equal(result.code, 2);
  assert.match(result.stderr, /已被别的服务应答，没有启动 good:2。当前没有 daemon 在跑/);
  assert.deepEqual(w.ops(), STOP_RM);
  assert.deepEqual(w.savedState(), state('good:1', 'good:0', null));
  assert.deepEqual(w.containers(), {});
  assert.equal(w.other.requests, 1);
});

test('外部服务一直回 200：首次启动不启动容器，状态仍为空', async t => {
  const w = await fixture(t);
  w.config('good:1');
  w.other.answering = true;
  const result = await w.boot();
  assert.equal(result.code, 2);
  assert.match(result.stderr, /已被别的服务应答/);
  assert.deepEqual(w.ops(), []);
  assert.deepEqual(w.savedState(), state(null, null, null));
  assert.deepEqual(w.containers(), {});
  assert.equal(w.other.requests, 1);
});

test('退回前外部服务开始回 200：退回版本不启动，只记期望版本失败', async t => {
  const w = await fixture(t);
  w.seedContainer('good:1');
  w.seedState(state('good:1', null, null));
  w.config('bad:2');
  w.other.answeringAfter = 'bad:2';
  const result = await w.boot();
  assert.equal(result.code, 2);
  assert.match(result.stderr, /bad:2 启动失败.*已被别的服务应答，没有启动 good:1。当前没有 daemon 在跑/);
  assert.deepEqual(w.ops(), [...STOP_RM, run('bad:2'), ...STOP_RM]);
  assert.deepEqual(w.savedState(), state('good:1', null, 'bad:2'));
  assert.deepEqual(w.containers(), {});
});

test('docker 不可用：退出 3，不写状态', async t => {
  const w = await fixture(t);
  w.config('good:1');
  const result = await w.boot({ OCTOPUS_BOOT_DOCKER: join(w.dir, 'no-such-docker') });
  assert.equal(result.code, 3);
  assert.match(result.stderr, /docker ps 失败：错误 ENOENT/);
  assert.equal(existsSync(w.statePath), false);
});
