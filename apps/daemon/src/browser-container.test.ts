import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { BROWSER_CHROME_IMAGE, BROWSER_FIREFOX_IMAGE, type BuildProgress, BrowserRpcError, BrowserRpcLost, createBrowserContainers, type DockerResult } from './browser-container.ts';
import { instanceTag } from './desktop.ts';
import type { BinarySocket } from './ws.ts';

const INSTANCE = '/tmp/octopus-browser-container-test';
const DB = 'db-1';
const TAG = instanceTag(INSTANCE);
const SVC = `octopus-browser-${TAG}-svc-web`;
const VOL = `octopus-browser-${TAG}-web`;

// 假的桥：按 NDJSON 回复。down 表示桥的 socket 还没建好（exec 立即失败），hang 不回复。
const BRIDGE = `
const mode = process.argv[1];
if (mode === 'down') process.exit(1);
if (mode === 'vnc') { process.stdin.pipe(process.stdout); process.stdin.on('end', () => process.exit(0)); }
else {
  let buf = '';
  const out = x => process.stdout.write(JSON.stringify(x) + '\\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', c => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\\n')) !== -1) {
      const req = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (mode === 'hang') continue;
      if (req.method === 'die') process.exit(3);
      if (req.method === 'fail') out({ id: req.id, error: { code: 'NOT_FOUND', message: 'unknown page_id' } });
      else if (req.method === 'slow') setTimeout(() => out({ id: req.id, result: { method: 'slow' } }), 80);
      else if (req.method === 'list_pages') out({ id: req.id, result: { pages: [{ page_id: 'p1', title: 'Example', url: 'https://example.com/', active: false }] } });
      else out({ id: req.id, result: { method: req.method, params: req.params } });
    }
  });
  process.stdin.on('end', () => { if (mode !== 'hang') setTimeout(() => process.exit(0), 10); });
}`;

interface FakeContainer { running: boolean; image?: string; labels: Record<string, string> }

// 只模拟用到的 docker 子命令；exec 起真实的子进程跑假桥。
function fakeDocker() {
  const containers = new Map<string, FakeContainer>();
  const volumes = new Map<string, Record<string, string>>();
  const runs: string[][] = [];
  const execs: { args: string[]; child: ChildProcessWithoutNullStreams }[] = [];
  const state = { image: true, available: true, downPings: 0, mode: 'ok', helperFails: false };
  const res = (code: number, stdout = '', stderr = ''): DockerResult => ({ code, stdout, stderr });
  const own = (key: string, value: string, database = DB) => ({ 'octopus.browser': TAG, 'octopus.browser.database': database, [`octopus.browser.${key}`]: value });
  const labelsOf = (args: string[]) => Object.fromEntries(args.flatMap((a, i): [string, string][] => args[i - 1] === '--label' ? [[a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]] : []));
  const docker = {
    async run(args: string[]): Promise<DockerResult> {
      runs.push(args);
      const [a, b] = args;
      const last = args[args.length - 1];
      if (a === 'info') return res(state.available ? 0 : 1);
      if (a === 'container' && b === 'inspect') {
        const c = containers.get(last);
        return c ? res(0, `${c.running}\t${c.image ?? BROWSER_CHROME_IMAGE}\t${JSON.stringify(c.labels)}\n`) : res(1, '', `Error: No such object: ${last}`);
      }
      if (a === 'volume' && b === 'inspect') {
        const v = volumes.get(last);
        return v ? res(0, `${JSON.stringify(v)}\n`) : res(1, '', `Error: no such volume: ${last}`);
      }
      if (a === 'volume' && b === 'create') {
        if (!volumes.has(last)) volumes.set(last, labelsOf(args));
        return res(0, `${last}\n`);
      }
      if (a === 'volume' && b === 'rm') return res(volumes.delete(last) ? 0 : 1);
      if (a === 'image' && b === 'inspect') return state.image ? res(0, '[]') : res(1, '', 'Error: No such image: x');
      if (a === 'build') { state.image = true; return res(0); }
      if (a === 'start') { containers.get(b)!.running = true; return res(0); }
      if (a === 'rm') { containers.delete(last); return res(0); }
      if (a === 'ps') {
        return res(0, [...containers].map(([name, c]) => [name, c.running ? 'running' : 'exited', c.labels['octopus.browser.database'], c.labels['octopus.browser.service'] ?? '', c.labels['octopus.browser.window'] ?? '', c.labels['octopus.browser.persist'] ?? '', c.image ?? BROWSER_CHROME_IMAGE].join('\t')).join('\n'));
      }
      if (a === 'run') {
        if (args.includes('--network') && args[args.indexOf('--network') + 1] === 'none') return state.helperFails ? res(1, '', 'rm failed') : res(0);
        if (!state.image) return res(125, '', `Error response from daemon: No such image: ${BROWSER_CHROME_IMAGE}`);
        containers.set(args[args.indexOf('--name') + 1], { running: true, image: args.at(-5), labels: labelsOf(args) });
        return res(0, 'cid\n');
      }
      return res(1, '', `unexpected ${args.join(' ')}`);
    },
    spawn(args: string[]) {
      const container = containers.get(args[4]);
      const kind = args[args.length - 1];
      let mode = state.mode;
      if (!container?.running) mode = 'down';
      else if (kind === 'vnc') mode = 'vnc';
      else if (state.downPings > 0) { state.downPings--; mode = 'down'; }
      const child = spawn(process.execPath, ['-e', BRIDGE, mode], { stdio: 'pipe' });
      execs.push({ args, child });
      return child;
    },
  };
  return { docker, containers, volumes, runs, execs, state, own };
}

function setup(o: { rpcTimeoutMs?: number; readyTimeoutMs?: number } = {}) {
  const fake = fakeDocker();
  const c = createBrowserContainers({ instance: INSTANCE, database: DB, docker: fake.docker, readyPollMs: 10, readyTimeoutMs: 3000, ...o });
  return { ...fake, c };
}

const after = (args: string[], flag: string) => args.flatMap((a, i) => args[i - 1] === flag ? [a] : []);

test('服务容器：persist 建自己的卷并挂上，加固参数齐全；桥就绪后才返回；已在运行的复用；别的库的容器和卷不碰', async t => {
  t.mock.method(console, 'error', () => {});
  const w = setup();
  w.state.downPings = 2;
  assert.deepEqual(await w.c.ensureApp('web'), { name: SVC, started: true });
  assert.deepEqual(w.volumes.get(VOL), w.own('service', 'web'));
  const run = w.runs.find(a => a[0] === 'run')!;
  for (const flag of ['--init', '--read-only']) assert.ok(run.includes(flag), flag);
  assert.ok(!run.includes('--rm'));
  assert.deepEqual(after(run, '--cap-drop'), ['ALL']);
  assert.deepEqual(after(run, '--security-opt'), ['no-new-privileges']);
  assert.deepEqual(after(run, '--tmpfs'), ['/tmp', '/run/octopus:mode=0700,uid=1000']);
  assert.deepEqual([after(run, '--shm-size'), after(run, '--memory'), after(run, '--pids-limit'), after(run, '--pull')], [['1g'], ['2g'], ['512'], ['never']]);
  assert.deepEqual(after(run, '-v'), [`${VOL}:/home/browser`]);
  assert.deepEqual(after(run, '--add-host'), ['host.docker.internal:host-gateway']);
  assert.deepEqual(after(run, '--label').sort(), [`octopus.browser.database=${DB}`, 'octopus.browser.service=web', `octopus.browser=${TAG}`, 'octopus.browser.persist=true', 'octopus.browser.engine=container:chrome', 'octopus.browser.builtin=1'].sort());
  assert.deepEqual(run.slice(-5), [BROWSER_CHROME_IMAGE, 'node', '/opt/octopus/bridge.mjs', 'serve', '--service']);
  // 两次没就绪的 ping 之后才就绪；exec 都以 uid 1000 进容器
  const pings = w.execs.filter(e => e.args.at(-1) === 'rpc');
  assert.equal(pings.length, 3);
  assert.deepEqual(pings[0].args.slice(0, 5), ['exec', '-i', '-u', '1000', SVC]);

  assert.deepEqual(await w.c.ensureApp('web'), { name: SVC, started: false });
  assert.equal(w.runs.filter(a => a[0] === 'run').length, 1);
  // 停着的启动，不重建
  w.containers.get(SVC)!.running = false;
  assert.deepEqual(await w.c.ensureApp('web'), { name: SVC, started: true });
  assert.deepEqual(w.runs.filter(a => a[0] === 'start'), [['start', SVC]]);

  // 同名但属于别的库：不复用、不删
  const other = setup();
  other.containers.set(SVC, { running: true, labels: other.own('service', 'web', 'db-2') });
  await assert.rejects(other.c.ensureApp('web'), /不属于当前数据库/);
  other.volumes.set(VOL, other.own('service', 'web', 'db-2'));
  other.containers.clear();
  await assert.rejects(other.c.ensureApp('web'), /不属于当前数据库/);
  assert.ok(!other.runs.some(a => a[0] === 'rm' || a[0] === 'run' || (a[0] === 'volume' && a[1] !== 'inspect')));
});

test('服务容器：挂载命名卷；镜像没装时提示安装；并发的启动共用一次', async t => {
  t.mock.method(console, 'error', () => {});
  const w = setup();
  w.state.image = false;
  await assert.rejects(w.c.ensureApp('web'), /还没安装/);
  w.state.image = true;
  const [a, b] = await Promise.all([w.c.ensureApp('web'), w.c.ensureApp('web')]);
  assert.deepEqual([a, b], [{ name: SVC, started: true }, { name: SVC, started: true }]);
  const runs = w.runs.filter(x => x[0] === 'run');
  assert.equal(runs.length, 2);
  assert.deepEqual(after(runs[1], '--tmpfs'), ['/tmp', '/run/octopus:mode=0700,uid=1000']);
  assert.deepEqual(after(runs[1], '-v'), [`${VOL}:/home/browser`]);
  assert.equal(w.volumes.size, 1);
});

test('升级替换运行中或停止的旧 tmpfs 容器、引擎不匹配的容器', async () => {
  const name = `octopus-browser-${TAG}-svc-chrome`;
  for (const [running, persist, engine] of [[false, 'false', 'container:chrome'], [true, 'false', 'container:chrome'], [true, 'true', 'container:firefox'], [true, undefined, undefined]] as const) {
    const w = setup();
    const labels = w.own('service', 'chrome');
    if (persist !== undefined) Object.assign(labels, { 'octopus.browser.persist': persist, 'octopus.browser.engine': engine });
    w.containers.set(name, { running, labels });
    const volume = `octopus-browser-${TAG}-chrome`;
    w.volumes.set(volume, w.own('service', 'chrome'));
    assert.deepEqual(await w.c.ensureApp('chrome'), { name, started: true });
    assert.deepEqual(w.runs.filter(a => ['start', 'rm', 'run'].includes(a[0])).map(a => a[0]), ['rm', 'run']);
    const run = w.runs.find(a => a[0] === 'run')!;
    assert.ok(!after(run, '--tmpfs').some(mount => mount.startsWith('/home/browser')));
    assert.deepEqual(after(run, '-v'), [`${volume}:/home/browser`]);
    assert.equal(w.containers.get(name)?.labels['octopus.browser.persist'], 'true');
    assert.ok(w.volumes.has(volume));
  }
});

test('镜像升级：运行中和停止的旧版容器按新版镜像重建，保留原卷', async () => {
  for (const running of [true, false]) {
    const w = setup();
    const oldProfile = w.own('service', 'web');
    w.volumes.set(VOL, oldProfile);
    const labels = { ...oldProfile, 'octopus.browser.persist': 'true', 'octopus.browser.engine': 'container:chrome' };
    w.containers.set(SVC, { running, image: 'octopus-browser-chrome:2', labels });
    assert.deepEqual(await w.c.listOwned(), [{ name: SVC, running, service: 'web', window: null, persistent: true, image: 'octopus-browser-chrome:2' }]);
    assert.equal(await w.c.isRunning(SVC, BROWSER_CHROME_IMAGE), false);
    assert.deepEqual(await w.c.ensureApp('web'), { name: SVC, started: true });
    assert.deepEqual(w.runs.filter(a => ['start', 'rm', 'run'].includes(a[0])).map(a => a[0]), ['rm', 'run']);
    assert.deepEqual(after(w.runs.find(a => a[0] === 'run')!, '-v'), [`${VOL}:/home/browser`]);
    assert.equal(w.containers.get(SVC)?.image, BROWSER_CHROME_IMAGE);
    assert.equal(w.volumes.get(VOL), oldProfile);
    assert.equal(w.runs.some(a => a[0] === 'volume' && a[1] !== 'inspect'), false);
    assert.equal(await w.c.isRunning(SVC, BROWSER_CHROME_IMAGE), true);
  }
});

test('持久化浏览器更换不匹配的容器时沿用命名卷', async () => {
  const w = setup();
  w.volumes.set(VOL, w.own('service', 'web'));
  w.containers.set(SVC, { running: true, labels: w.own('service', 'web') });
  assert.deepEqual(await w.c.ensureApp('web'), { name: SVC, started: true });
  assert.deepEqual(w.runs.filter(a => ['start', 'rm', 'run'].includes(a[0])).map(a => a[0]), ['rm', 'run']);
  assert.deepEqual(after(w.runs.find(a => a[0] === 'run')!, '-v'), [`${VOL}:/home/browser`]);
  assert.ok(w.volumes.has(VOL));
});

test('浏览器就绪失败时保留挂卷容器供重试', async () => {
  const w = setup({ readyTimeoutMs: 1 });
  w.state.mode = 'down';
  let started = false;
  await assert.rejects(w.c.ensureApp('web', 'container:chrome', () => { started = true; }), /没能启动/);
  assert.equal(started, true);
  assert.ok(w.containers.has(SVC));
  assert.ok(w.volumes.has(VOL));
});

test('常驻 RPC：一条连接多路复用、按 id 对回复；桥的错误是确定的；超时和断开作废连接、按结果不明结束，下次重连', async t => {
  const w = setup({ rpcTimeoutMs: 300 });
  await w.c.ensureApp('web');
  const before = w.execs.length;
  const [slow, fast] = await Promise.all([w.c.rpc(SVC, 'slow', {}), w.c.rpc(SVC, 'new_page', { url: 'https://example.com' })]);
  assert.deepEqual([slow, fast], [{ method: 'slow' }, { method: 'new_page', params: { url: 'https://example.com' } }]);
  assert.equal(w.execs.length, before + 1);
  // 有连得上的连接时，再 ensure 不另起 ping
  await w.c.ensureApp('web');
  assert.equal(w.execs.length, before + 1);

  await assert.rejects(w.c.rpc(SVC, 'fail', { page_id: 'x' }), (e: unknown) => e instanceof BrowserRpcError && e.code === 'NOT_FOUND');
  // 进程中途退出：进行中的请求都按结果不明结束
  const pending = w.c.rpc(SVC, 'slow', {});
  await assert.rejects(w.c.rpc(SVC, 'die', {}), BrowserRpcLost);
  await assert.rejects(pending, BrowserRpcLost);
  // 下次调用重新连
  assert.deepEqual(await w.c.rpc(SVC, 'click', {}), { method: 'click', params: {} });
  assert.equal(w.execs.length, before + 2);

  w.state.mode = 'hang';
  w.c.closeAllRpc();
  await assert.rejects(w.c.rpc(SVC, 'click', {}), BrowserRpcLost);
  const hung = w.execs.at(-1)!.child;
  if (hung.exitCode === null && hung.signalCode === null) await new Promise(resolve => hung.once('close', resolve));
  assert.equal(hung.signalCode, 'SIGKILL');
});

test('启动清理本实例遗留授权窗口，保留服务容器和其他实例容器', async () => {
  const w = setup();
  await w.c.ensureApp('web');
  const legacy = `octopus-browser-${TAG}-win-old`;
  const foreign = `octopus-browser-${TAG}-win-other`;
  w.containers.set(legacy, { running: true, labels: w.own('window', 'old') });
  w.containers.set(foreign, { running: false, labels: w.own('window', 'other', 'db-2') });
  await w.c.cleanupStaleWindows();
  assert.deepEqual([...w.containers.keys()].sort(), [SVC, foreign].sort());
});

test('标签页：listPages 尽力而为（容器停着按空）；有常驻连接就复用、否则一次性', async t => {
  const w = setup();
  // 容器不存在：exec 连不上，按没有标签页
  assert.deepEqual(await w.c.listPages(SVC), []);
  await w.c.ensureApp('web');
  const before = w.execs.length;
  const pagesList = [{ page_id: 'p1', title: 'Example', url: 'https://example.com/', active: false }];
  assert.deepEqual(await w.c.listPages(SVC), pagesList);
  assert.equal(w.execs.length, before + 1); // 没有常驻连接时起一次性 exec
  // 建立常驻连接后复用，不另起 exec
  await w.c.rpc(SVC, 'ping', {});
  const afterRpc = w.execs.length;
  assert.deepEqual(await w.c.listPages(SVC), pagesList);
  assert.equal(w.execs.length, afterRpc);
  assert.deepEqual(w.execs.at(-1)!.args.slice(0, 5), ['exec', '-i', '-u', '1000', SVC]);

  w.c.closeAllRpc();
});

test('清空登录态：先删容器并确认没了，再用无网络的临时容器挂卷清空；别的库的卷不删', async t => {
  t.mock.method(console, 'error', () => {});
  const w = setup();
  await w.c.ensureApp('web');
  await w.c.clearAppState('web');
  assert.equal(w.containers.has(SVC), false);
  const helper = w.runs.find(a => a[0] === 'run' && a.includes('none'))!;
  assert.ok(helper.includes('--rm'));
  assert.deepEqual(after(helper, '-v'), [`${VOL}:/home/browser`]);
  assert.deepEqual(after(helper, '-u'), ['1000']);
  assert.match(helper.at(-1)!, /find \/home\/browser -mindepth 1 -delete/);
  assert.ok(w.volumes.has(VOL));
  w.state.helperFails = true;
  await assert.rejects(w.c.clearAppState('web'), /没能清空/);

  await w.c.ensureApp('web');
  await w.c.stopApp('web');
  assert.deepEqual([w.containers.has(SVC), w.volumes.has(VOL)], [false, true]);
  w.volumes.set(VOL, w.own('service', 'web', 'db-2'));
  await assert.rejects(w.c.clearAppState('web'), /不属于当前数据库/);
  assert.ok(w.volumes.has(VOL));
});

test('VNC：stdout 原样发给 WebSocket，积压时暂停、drain 后继续；收到的写进 stdin；WebSocket 关闭时结束 exec，exec 结束时关闭 WebSocket', async () => {
  const w = setup();
  await w.c.ensureApp('web');
  const handlers: { data?: (b: Buffer) => void; drain?: () => void; close?: () => void } = {};
  const sent: Buffer[] = [];
  let accept = false;
  let closed = 0;
  const ws: BinarySocket = {
    sendBinary(data) { sent.push(data); return accept; },
    onData(fn) { handlers.data = fn; },
    onDrain(fn) { handlers.drain = fn; },
    onClose(fn) { handlers.close = fn; },
    close() { closed++; },
    closed: false,
  };
  w.c.attachVnc(SVC, ws);
  const { args, child } = w.execs.at(-1)!;
  assert.deepEqual(args, ['exec', '-i', '-u', '1000', SVC, 'node', '/opt/octopus/bridge.mjs', 'vnc']);
  handlers.data!(Buffer.from('RFB 003.008\n'));
  while (!sent.length) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(Buffer.concat(sent).toString(), 'RFB 003.008\n');
  assert.equal(child.stdout.isPaused(), true);
  accept = true;
  handlers.drain!();
  assert.equal(child.stdout.isPaused(), false);

  handlers.close!();
  await new Promise(resolve => child.once('close', resolve));
  assert.equal(closed, 1);

  // exec 自己结束（容器停了）：关闭 WebSocket
  w.containers.get(SVC)!.running = false;
  let closedAgain = 0;
  w.c.attachVnc(SVC, { ...ws, close() { closedAgain++; } });
  const second = w.execs.at(-1)!.child;
  await new Promise(resolve => second.once('close', resolve));
  assert.equal(closedAgain, 1);
});


test('Firefox 服务使用独立网络和服务模式', async t => {
  const { c, runs } = setup();
  t.after(() => c.closeAllRpc());
  await c.ensureApp('firefox', 'container:firefox');
  const starts = runs.filter(args => args[0] === 'run');
  assert.equal(starts.length, 1);
  assert.ok(starts.every(args => args.includes(BROWSER_FIREFOX_IMAGE)));
  assert.deepEqual(starts.map(args => args.at(-1)), ['--service']);
});

test('Docker 可用性和本地镜像状态分别判断，构建进度去重且递增', async () => {
  const fake = fakeDocker();
  const lines = ['#1 load base image', '#2 [1/4] FROM base', '#2 DONE 0s', '#3 [2/4] RUN apt-get install firefox-esr',
    '#3 [2/4] RUN apt-get install firefox-esr', '#3 DONE 1s', '#4 [3/4] RUN npm install', '#5 [4/4] COPY bridge.mjs .',
    '#5 DONE 0s', '#6 exporting to image', '#6 exporting layers'];
  let command: string[] = [];
  const c = createBrowserContainers({ instance: INSTANCE, database: DB, docker: { ...fake.docker,
    spawn(args) {
      command = args;
      return spawn(process.execPath, ['-e', 'process.stderr.write(process.argv[1])', lines.join('\n')]);
    },
  } });
  assert.equal(await c.dockerAvailable(), true);
  fake.state.image = false;
  assert.equal(await c.imageInstalled(BROWSER_FIREFOX_IMAGE), false);
  fake.state.available = false;
  assert.equal(await c.dockerAvailable(), false);
  const progress: BuildProgress[] = [];
  await c.buildImage('container:firefox', stage => progress.push(stage));
  assert.deepEqual(command.slice(0, 4), ['build', '--progress=plain', '-t', BROWSER_FIREFOX_IMAGE]);
  assert.match(command[4], /images\/browser-firefox$/);
  assert.deepEqual([...new Set(progress.map(stage => stage.message))], ['拉取基础镜像', '准备构建环境', '安装浏览器', '安装运行依赖', '复制桥接脚本', '完成镜像封装']);
  assert.ok(progress.every((stage, index) => index === 0 || stage.percent >= progress[index - 1].percent));
  assert.equal(new Set(progress.map(stage => JSON.stringify(stage))).size, progress.length);
  assert.equal(progress.at(-1)?.percent, 99);
});


test('取消构建会终止 Docker 子进程并等待它关闭', async () => {
  const fake = fakeDocker();
  const abort = new AbortController();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  const c = createBrowserContainers({ instance: INSTANCE, database: DB, docker: { ...fake.docker, spawn: () => child } });
  const building = c.buildImage('container:chrome', () => assert.fail('取消后不应报告进度'), abort.signal);
  abort.abort();
  await assert.rejects(building, { name: 'AbortError' });
  assert.equal(child.signalCode, 'SIGTERM');
});

test('活跃 RPC 连接跳过重复 container inspect，断连或切引擎后自动回退完整 inspect 并重建', async () => {
  const w = setup();
  await w.c.ensureApp('web');
  await w.c.rpc(SVC, 'new_page', { url: 'https://example.com' });

  const inspectBefore = w.runs.filter(a => a[0] === 'container' && a[1] === 'inspect').length;
  const execBefore = w.execs.length;
  // 活跃 RPC 连接 + 同引擎：ensureApp 直接返回，零 inspect、零新 exec
  assert.deepEqual(await w.c.ensureApp('web', 'container:chrome'), { name: SVC, started: false });
  assert.equal(w.runs.filter(a => a[0] === 'container' && a[1] === 'inspect').length, inspectBefore);
  assert.equal(w.execs.length, execBefore);

  // RPC 断开且容器已停止：ensureApp 回退完整 inspect 并重新拉起
  await assert.rejects(w.c.rpc(SVC, 'die', {}), BrowserRpcLost);
  w.containers.get(SVC)!.running = false;
  assert.deepEqual(await w.c.ensureApp('web', 'container:chrome'), { name: SVC, started: true });
  assert.ok(w.runs.filter(a => a[0] === 'container' && a[1] === 'inspect').length > inspectBefore);
  w.c.closeAllRpc();
});

test('就绪轮询使用渐进退避，缩短冷启动就绪检测延迟', async () => {
  const fake = fakeDocker();
  fake.state.downPings = 2;
  const c = createBrowserContainers({ instance: INSTANCE, database: DB, docker: fake.docker, readyTimeoutMs: 2_000 });
  const t0 = Date.now();
  await c.ensureApp('web');
  const elapsed = Date.now() - t0;
  // 旧的固定 300ms 轮询 2 次失败至少耗时 >= 600ms；渐进退避 50ms + 100ms 远低于 500ms
  assert.ok(elapsed < 500, `期望渐进退避 < 500ms，实际 ${elapsed}ms`);
  c.closeAllRpc();
});
