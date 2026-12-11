import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { registerArtifactCmds } from './artifact.ts';
import { createAuth, openPasswords } from './auth.ts';
import { createDesktops, DESKTOP_HOME, DESKTOP_IMAGE } from './desktop.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { registerManageCmds } from './manage.ts';
import { createShell, type ShellOptions } from './shell.ts';
import { openStore } from './store.ts';
import { enlistAgent, registerWorkerCmds } from './worker.ts';
import { callAs, failed, ok, removeTestWorkspaceVolume } from './testing.ts';

const execResult = z.object({
  session_id: z.string(), expires_at: z.string(), cwd: z.string(), exit_code: z.number().nullable(), signal: z.string().nullable(),
  timed_out: z.boolean(), stdout: z.string(), stderr: z.string(), truncated: z.boolean(),
});

// Docker 是基础设施：缺少时容器测试失败并写明原因，不跳过。
const ready = spawnSync('docker', ['image', 'inspect', DESKTOP_IMAGE], { stdio: 'ignore' }).status === 0;
const needDocker = () => assert.ok(ready, `本机没有可用的 Docker 或镜像 ${DESKTOP_IMAGE}：先启动 Docker 并运行 pnpm desktop-image`);


function world(t: TestContext, options: Partial<ShellOptions> = {}, docker?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-shell-'));
  const state = join(dir, 'state');
  const store = openStore(join(dir, 'octopus.sqlite'));
  let clock = Date.parse('2026-11-02T10:00:00.000Z');
  const desktops = createDesktops({ instance: state, database: store.instanceId, docker });
  for (const [id, project] of [['ch1', 'p1'], ['ch2', 'p1'], ['cx', 'p2']]) store.addChannel({ id, project, name: id, created_at: '2026-11-02T10:00:00.000Z' });
  // 这里测的是执行本身，不是确认：p1、p2 打开自动执行，shell.exec、fs.delete 不等确认（确认见 approval.test.ts）。
  for (const project of ['p1', 'p2']) store.updateProject(project, { auto_run: true });
  for (const address of ['w1.ch1.local', 'w2.ch1.local', 'w1.cx.local']) enlistAgent(store, address, { grants: ['shell'] });

  // 一次 daemon 运行：重启就是用同一个库和状态目录再来一次。
  function boot(shellOptions: Partial<ShellOptions> = options) {
    let shellRef: ReturnType<typeof createShell> | undefined;
    const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox: createMailbox({ store, resolveConnectionChannel: id => shellRef?.channelOf(id) }) });
    registerManageCmds(daemon.register, store, desktops, { model: () => undefined, createProjectRoles: () => () => {} }, daemon.sockets);
    registerArtifactCmds(daemon.register, store, join(state, 'artifacts'), desktops);
    const shell = createShell({ store, desktops, now: () => new Date(clock), ...shellOptions });
    shellRef = shell;
    shell.register(daemon.register);
    t.after(() => shell.stop());
    const as = (caller: string) => callAs(daemon.catalog, caller);
    const worker = as('w1.ch1.local');
    const exec = async (args: object, call = worker, request_id?: string) => execResult.parse(ok(await call('shell.exec', { host: 'local', ...args }, request_id)));
    return { daemon, shell, as, worker, exec };
  }
  // 只删本测试建的 desktop
  t.after(async () => {
    if (ready && !docker) for (const d of await desktops.list()) await desktops.remove(d.id);
    if (ready && !docker) removeTestWorkspaceVolume(state, store.instanceId);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, state, store, desktops, boot, ...boot(), tick(ms: number) { clock += ms; } };
}

const W1 = { address: 'w1.ch1.local', name: 'w1', channel: 'ch1', host: 'local', role: 'worker', project: 'p1' } as const;

// 容器里还活着的 sleep 3xx：只看本测试用的这种参数。
function sleepers(name: string) {
  return execFileSync('docker', ['exec', name, 'ps', '-eo', 'args'], { encoding: 'utf8' }).split('\n').filter(l => /^sleep 3\d\d$/.test(l)).sort();
}

test('local 上新会话从主目录开始；会话内 cd 保留，不带 session_id 是新会话；退出码照实返回', async t => {
  needDocker();
  const w = world(t);
  const first = await w.exec({ command: 'pwd' });
  assert.deepEqual([first.stdout, first.exit_code, first.cwd, first.timed_out, first.truncated], [`${DESKTOP_HOME}\n`, 0, DESKTOP_HOME, false, false]);
  const { session_id } = first;
  assert.equal((await w.exec({ command: 'mkdir -p sub && cd sub', session_id })).cwd, `${DESKTOP_HOME}/sub`);
  assert.equal((await w.exec({ command: 'pwd', session_id })).stdout, `${DESKTOP_HOME}/sub\n`);
  // 命令失败或 exit 也保留它之前的 cd；cd 失败则目录不变
  const exited = await w.exec({ command: 'cd / && exit 7', session_id });
  assert.deepEqual([exited.exit_code, exited.cwd], [7, '/']);
  const bad = await w.exec({ command: 'cd ./no-such-dir', session_id });
  assert.notEqual(bad.exit_code, 0);
  assert.match(bad.stderr, /no-such-dir/);
  assert.equal(bad.cwd, '/');
  const other = await w.exec({ command: 'pwd' });
  assert.notEqual(other.session_id, session_id);
  assert.equal(other.stdout, `${DESKTOP_HOME}\n`);
});

test('同一 worker 的会话共用一个 desktop；关闭和空闲回收只结束会话，desktop、文件和后台进程都在', async t => {
  needDocker();
  const w = world(t, { idleMs: 60_000 });
  const a = await w.exec({ command: 'echo kept > note.txt; sleep 301 </dev/null >/dev/null 2>&1 &' });
  const [desktop] = await w.desktops.list();
  assert.equal((await w.exec({ command: 'cat note.txt' })).stdout, 'kept\n');
  // 别的 worker 是别的 desktop
  assert.notEqual((await w.exec({ command: 'cat note.txt' }, w.as('w2.ch1.local'))).exit_code, 0);

  assert.deepEqual(ok(await w.worker('shell.close', { session_id: a.session_id })), { closed: a.session_id });
  const closed = failed(await w.worker('shell.exec', { host: 'local', command: 'pwd', session_id: a.session_id }));
  assert.equal(closed.code, 'INVALID_ARGUMENTS');
  assert.match(closed.message, /会话不存在或已过期/);

  const b = await w.exec({ command: 'true' });
  w.tick(60_000);
  assert.equal(failed(await w.worker('shell.exec', { host: 'local', command: 'pwd', session_id: b.session_id })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.worker('shell.close', { session_id: b.session_id })).code, 'INVALID_ARGUMENTS');

  assert.equal((await w.exec({ command: 'cat note.txt' })).stdout, 'kept\n');
  const after = (await w.desktops.list()).find(d => d.id === 'w1.ch1');
  assert.equal(after?.container_id, desktop.container_id);
  assert.deepEqual(sleepers((await w.desktops.ensure(W1)).name), ['sleep 301']);
});

test('超时杀掉容器里的命令，含 setsid、nohup 和后台启动的子进程；会话、文件和目录保留', async t => {
  needDocker();
  const w = world(t);
  const { session_id } = await w.exec({ command: 'echo kept > note.txt; sleep 310 </dev/null >/dev/null 2>&1 &' });
  const { name } = await w.desktops.ensure(W1);
  const started = Date.now();
  const r = await w.exec({ command: 'cd /; setsid sleep 311 & nohup sleep 312 >/dev/null 2>&1 & sleep 313', session_id, timeout_ms: 1000 });
  assert.ok(Date.now() - started < 9000, `耗时 ${Date.now() - started} ms`);
  assert.deepEqual([r.timed_out, r.exit_code, r.signal, r.cwd], [true, null, 'SIGKILL', DESKTOP_HOME]);
  // 这条命令之前正常结束的命令留下的后台进程不受影响
  assert.deepEqual(sleepers(name), ['sleep 310']);
  assert.match((await w.exec({ command: 'cat note.txt', session_id })).stdout, /^kept$/m);
  assert.equal(failed(await w.worker('shell.exec', { host: 'local', command: 'true', timeout_ms: 600_001 })).code, 'INVALID_ARGUMENTS');
});

test('超时只结束继承了运行标记的进程：清空环境变量的子进程留下，describe 写明，不说全部结束', async t => {
  needDocker();
  const w = world(t);
  const r = await w.exec({ command: 'env -i sleep 360 </dev/null >/dev/null 2>&1 & sleep 361', timeout_ms: 1000 });
  assert.deepEqual([r.timed_out, r.signal], [true, 'SIGKILL']);
  assert.deepEqual(sleepers((await w.desktops.ensure(W1)).name), ['sleep 360']);
  const described = w.daemon.catalog.describe('shell.exec', 'w1.ch1.local');
  assert.ok(!('error' in described));
  assert.match(described.description, /只结束本次命令及继承了运行标记的子进程.*不代表所有进程都已结束/);
});

test('用户命令碰不到外层：exec、trap、重定向后退出码和工作目录照实回报，运行标记删除，下一条命令正常', async t => {
  needDocker();
  const w = world(t);
  const { session_id } = await w.exec({ command: 'mkdir -p d/e' });
  const { name } = await w.desktops.ensure(W1);
  const cases: [string, number, string, string][] = [
    ['cd d; exec true', 0, '', 'd'],
    ['cd d; printf x; exec sh -c "exit 5"', 5, 'x', 'd'],
    ['cd d; trap - EXIT', 0, '', 'd'],
    ['cd d; trap - EXIT; exit 6', 6, '', 'd'],
    [`cd d; trap 'echo bye' EXIT; exit 8`, 8, 'bye\n', 'd'],
    ['cd d; exec >/dev/null; echo gone', 0, '', 'd'],
    ['cd d; exec >/dev/null 2>&1; exit 4', 4, '', 'd'],
    ['cd d; exec 1>&-; exit 3', 3, '', 'd'],
    ['set -eu; cd d; cd e; cd ..; echo $PWD', 0, `${DESKTOP_HOME}/d\n`, 'd'],
    ['command cd d', 0, '', 'd'],
    ['(cd d); pwd', 0, `${DESKTOP_HOME}\n`, ''],
    // 已知：嵌套子 shell 里 cd 后又等不到退出，会记成这个目录（design.md 第 8 节）
    ['(cd d); exec true', 0, '', 'd'],
    ['cd d; cd /no-such-dir', 2, '', 'd'],
    ['if', 2, '', ''],
  ];
  for (const [command, exit_code, stdout, dir] of cases) {
    const r = await w.exec({ command, session_id });
    const cwd = dir ? `${DESKTOP_HOME}/${dir}` : DESKTOP_HOME;
    assert.deepEqual([r.exit_code, r.stdout, r.cwd, r.signal], [exit_code, stdout, cwd, null], command);
    assert.equal(execFileSync('docker', ['exec', name, 'ls', '-A', '/dev/shm'], { encoding: 'utf8' }), '', command);
    assert.equal((await w.exec({ command: `cd ${DESKTOP_HOME}; pwd`, session_id })).stdout, `${DESKTOP_HOME}\n`);
  }
  // 命令杀掉外层：没有结尾这一行，按结果不明报错，不算成功；stderr 是命令自己写的，不能当成 Docker 的报错
  const command = `echo ran >> runs.txt; echo 'is not running' >&2; kill -9 $$`;
  const killed = failed(await w.worker('shell.exec', { host: 'local', command, session_id }, 'killed'));
  assert.equal(killed.code, 'EXECUTION_FAILED');
  assert.match(killed.message, /命令可能仍在运行/);
  assert.equal(w.store.findCall('w1.ch1.local', 'shell.exec', 'killed')?.outcome, 'uncertain');
  assert.match(failed(await w.worker('shell.exec', { host: 'local', command, session_id }, 'killed')).message, /结果不明，不会重放/);
  assert.equal((await w.exec({ command: 'cat runs.txt', session_id })).stdout, 'ran\n');
});

test('放弃 docker exec 客户端时结果不明：不报 SIGKILL，不算成功', async t => {
  const w = world(t, {}, join(tmpdir(), 'octopus-no-such-docker'));
  const fake = w.boot({
    forceMs: 200,
    desktops: {
      ensure: async () => ({ id: 'w1.ch1', name: 'fake', container_id: 'fake' }),
      list: async () => [],
      // 只有真正的命令带运行标记：一直不退出，像 Docker 卡住；清理和结束的调用都立刻结束。
      exec: (_desktop, _script, _args, runEnv) => runEnv ? spawn('sleep', ['30'], { stdio: 'pipe' }) : spawn('true', [], { stdio: 'pipe' }),
    },
  });
  const lost = failed(await fake.worker('shell.exec', { host: 'local', command: 'x', timeout_ms: 50 }, 'r1'));
  assert.equal(lost.code, 'EXECUTION_FAILED');
  assert.match(lost.message, /命令可能仍在运行/);
  assert.equal(w.store.findCall('w1.ch1.local', 'shell.exec', 'r1')?.outcome, 'uncertain');
});

test('发起结束后 docker exec 退出，最后一次结束确认了才报 SIGKILL；失败或卡住时结果不明，shell.close 等它结束', async t => {
  const w = world(t, {}, join(tmpdir(), 'octopus-no-such-docker'));
  let client: ChildProcess | undefined;
  let lastReap = ['true'];
  const lastReaps: ChildProcess[] = [];
  const fake = w.boot({
    forceMs: 200,
    desktops: {
      ensure: async () => ({ id: 'w1.ch1', name: 'fake', container_id: 'fake' }),
      list: async () => [],
      exec: (_desktop, _script, args, runEnv) => {
        if (runEnv) {
          const child = spawn('sleep', ['30'], { stdio: 'pipe' });
          client = child;
          return child;
        }
        if (!args.length) return spawn('true', [], { stdio: 'pipe' });
        // 第一次结束时客户端就退出，像连接断了，并不说明容器里的命令已结束；之后那次才决定结果。
        if (client) {
          client.kill('SIGKILL');
          client = undefined;
          return spawn('true', [], { stdio: 'pipe' });
        }
        const [file, ...rest] = lastReap;
        const killer = spawn(file, rest, { stdio: 'pipe' });
        lastReaps.push(killer);
        return killer;
      },
    },
  });
  const timedOut = execResult.parse(ok(await fake.worker('shell.exec', { host: 'local', command: 'x', timeout_ms: 50 }, 'confirmed')));
  assert.deepEqual([timedOut.exit_code, timedOut.signal, timedOut.timed_out], [null, 'SIGKILL', true]);
  assert.equal(w.store.findCall('w1.ch1.local', 'shell.exec', 'confirmed')?.outcome, 'succeeded');

  for (const [request_id, reap] of [['failed', ['false']], ['stuck', ['sleep', '30']]] as const) {
    lastReap = [...reap];
    const lost = failed(await fake.worker('shell.exec', { host: 'local', command: 'x', timeout_ms: 50 }, request_id));
    assert.equal(lost.code, 'EXECUTION_FAILED');
    assert.match(lost.message, /命令可能仍在运行/);
    assert.equal(w.store.findCall('w1.ch1.local', 'shell.exec', request_id)?.outcome, 'uncertain');
    assert.match(failed(await fake.worker('shell.exec', { host: 'local', command: 'x', timeout_ms: 50 }, request_id)).message, /结果不明，不会重放/);
  }

  lastReap = ['sleep', '30'];
  const before = lastReaps.length;
  const running = fake.worker('shell.exec', { host: 'local', command: 'x', session_id: timedOut.session_id }, 'closing');
  for (let i = 0; i < 50 && !client; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(ok(await fake.worker('shell.close', { session_id: timedOut.session_id })), { closed: timedOut.session_id });
  assert.equal(lastReaps.length, before + 1);
  assert.equal(lastReaps.at(-1)?.killed, true);
  failed(await running);
  assert.equal(w.store.findCall('w1.ch1.local', 'shell.exec', 'closing')?.outcome, 'uncertain');
});

test('shell.close 等容器里的命令结束后才返回；执行中不能并发使用同一会话；别的调用者不能使用或关闭', async t => {
  needDocker();
  const w = world(t);
  const { session_id } = await w.exec({ command: 'true' });
  const { name } = await w.desktops.ensure(W1);
  const other = w.as('w2.ch1.local');
  assert.deepEqual([failed(await other('shell.exec', { host: 'local', command: 'pwd', session_id })).code, failed(await other('shell.close', { session_id })).code], ['INVALID_ARGUMENTS', 'INVALID_ARGUMENTS']);

  const running = w.worker('shell.exec', { host: 'local', command: 'sleep 320', session_id });
  for (let i = 0; i < 50 && !sleepers(name).length; i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(sleepers(name), ['sleep 320']);
  assert.match(failed(await w.worker('shell.exec', { host: 'local', command: 'pwd', session_id })).message, /正在执行上一条命令/);
  assert.deepEqual(ok(await w.worker('shell.close', { session_id })), { closed: session_id });
  assert.deepEqual(sleepers(name), []);
  const r = execResult.parse(ok(await running));
  assert.deepEqual([r.exit_code, r.signal, r.timed_out], [null, 'SIGKILL', false]);
});

test('后台进程不挂住调用；工作目录被删掉时回到主目录并说明', async t => {
  needDocker();
  const w = world(t);
  const started = Date.now();
  const r = await w.exec({ command: 'setsid sleep 330 & sleep 331 </dev/null >/dev/null 2>&1 & echo started; exit 3', timeout_ms: 20_000 });
  assert.ok(Date.now() - started < 10_000, `耗时 ${Date.now() - started} ms`);
  assert.deepEqual([r.stdout, r.exit_code, r.timed_out], ['started\n', 3, false]);
  assert.equal((await w.exec({ command: 'mkdir d && cd d && rmdir ../d', session_id: r.session_id })).cwd, `${DESKTOP_HOME}/d`);
  assert.equal(failed(await w.worker('shell.exec', { host: 'local', command: 'touch should-not-run', session_id: r.session_id })).message, `工作目录 ${DESKTOP_HOME}/d 已不存在，已回到 ${DESKTOP_HOME}，命令没有执行`);
  assert.equal((await w.exec({ command: 'pwd; ls', session_id: r.session_id })).stdout, `${DESKTOP_HOME}\nshared\nworkspace\n`);
});

test('stdout、stderr 各自超出上限按头尾截断并保留省略提示，标记 truncated；截断后工作目录照样保留', async t => {
  needDocker();
  const w = world(t, { maxOutput: 1024 });
  const r = await w.exec({ command: `mkdir -p big && cd big; printf 'HEAD-OUT'; printf '%5000s' 'TAIL-OUT'; printf 'HEAD-ERR' >&2; printf '%3000s' 'TAIL-ERR' >&2` });
  assert.equal(r.truncated, true);
  assert.equal(r.exit_code, 0);
  assert.equal(r.cwd, `${DESKTOP_HOME}/big`);
  assert.ok(r.stdout.startsWith('HEAD-OUT') && r.stdout.includes('...[已省略') && r.stdout.endsWith('TAIL-OUT'));
  assert.ok(r.stderr.startsWith('HEAD-ERR') && r.stderr.includes('...[已省略') && r.stderr.endsWith('TAIL-ERR'));
  const small = await w.exec({ command: 'echo hi', session_id: r.session_id });
  assert.deepEqual([small.stdout, small.truncated], ['hi\n', false]);
  // 默认上限各 20 KiB（前 4 KiB + 省略提示 + 后 16 KiB）：/mcp 把结果截到 48,000 字符，两路输出加上其他字段仍放得下
  const plain = world(t);
  const big = await plain.exec({ command: `printf 'START-BIG'; printf '%30000s' 'END-BIG'; printf 'ERR-START' >&2; printf '%30000s' 'ERR-END' >&2` });
  assert.equal(big.truncated, true);
  assert.ok(big.stdout.startsWith('START-BIG') && big.stdout.includes('...[已省略') && big.stdout.endsWith('END-BIG'));
  assert.ok(big.stderr.startsWith('ERR-START') && big.stderr.includes('...[已省略') && big.stderr.endsWith('ERR-END'));
  assert.ok(JSON.stringify({ result: big }).length < 48_000);
});

test('daemon 重启后复用 desktop：旧会话失效，文件和正常留下的后台进程还在，上次没结束的命令被结束', async t => {
  needDocker();
  const w = world(t);
  const before = await w.exec({ command: 'echo kept > note.txt; sleep 340 </dev/null >/dev/null 2>&1 &' });
  await w.exec({ command: 'sleep 343 </dev/null >/dev/null 2>&1 & exec true' });
  const { container_id, name } = await w.desktops.ensure(W1);
  // 模拟 daemon 崩溃：命令还在跑，daemon 这边的 docker exec 客户端被杀，容器里的命令不受影响
  const exec = t.mock.method(w.desktops, 'exec');
  const running = w.worker('shell.exec', { host: 'local', command: 'sleep 342' }, 'lost');
  for (let i = 0; i < 50 && !sleepers(name).includes('sleep 342'); i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(exec.mock.callCount(), 1);
  const [{ arguments: [desktop], result: child }] = exec.mock.calls;
  assert.equal(desktop.name, name);
  assert.ok(child?.pid && child.kill('SIGKILL'));
  exec.mock.restore();
  // 客户端没了，不知道命令结果：报错而不是成功，记为结果不明，同一 request_id 不重放
  const lost = failed(await running);
  assert.equal(lost.code, 'EXECUTION_FAILED');
  assert.match(lost.message, /命令可能仍在运行/);
  assert.equal(w.store.findCall('w1.ch1.local', 'shell.exec', 'lost')?.outcome, 'uncertain');
  assert.match(failed(await w.worker('shell.exec', { host: 'local', command: 'sleep 342' }, 'lost')).message, /结果不明，不会重放/);
  assert.deepEqual(sleepers(name), ['sleep 340', 'sleep 342', 'sleep 343'], '断开客户端结束不了容器里的命令，也没有再跑一遍');

  const again = w.boot();
  assert.equal(failed(await again.worker('shell.exec', { host: 'local', command: 'pwd', session_id: before.session_id })).code, 'INVALID_ARGUMENTS');
  assert.equal((await again.exec({ command: 'cat note.txt' })).stdout, 'kept\n');
  assert.equal((await w.desktops.ensure(W1)).container_id, container_id);
  assert.deepEqual(sleepers(name), ['sleep 340', 'sleep 343']);
});

test('desktop 被回收后，旧会话明确报错，不在新 desktop 上继续；不带 session_id 是新 desktop', async t => {
  needDocker();
  const w = world(t);
  const { session_id } = await w.exec({ command: 'echo gone > note.txt' });
  assert.equal(await w.desktops.remove('w1.ch1'), true);
  const gone = failed(await w.worker('shell.exec', { host: 'local', command: 'pwd', session_id }));
  assert.equal(gone.code, 'INVALID_ARGUMENTS');
  assert.match(gone.message, /desktop 已回收/);
  assert.notEqual((await w.exec({ command: 'cat note.txt' })).exit_code, 0);
});

test('stop 结束正在执行的命令，进行中的调用返回，desktop 留着', async t => {
  needDocker();
  const w = world(t);
  const running = w.worker('shell.exec', { host: 'local', command: 'sleep 350' });
  const { name } = await w.desktops.ensure(W1);
  for (let i = 0; i < 50 && !sleepers(name).length; i++) await new Promise(resolve => setTimeout(resolve, 100));
  w.shell.stop();
  assert.equal(execResult.parse(ok(await running)).signal, 'SIGKILL');
  assert.deepEqual(sleepers(name), []);
  assert.deepEqual((await w.desktops.list()).map(d => d.status), ['running']);
});

test('Docker 不可用时报错，不在本机执行', async t => {
  const w = world(t, {}, join(tmpdir(), 'octopus-no-such-docker'));
  const marker = join(w.dir, 'ran-on-host');
  const missing = failed(await w.worker('shell.exec', { host: 'local', command: `touch '${marker}'` }));
  assert.deepEqual([missing.code, missing.message], ['EXECUTION_FAILED', '本机没有可用的 Docker，desktop 无法使用']);
  assert.equal(existsSync(marker), false);
});

test('host 只能是 local，其他目标和不存在一样报 400；chat、main、user 都没有 shell.*', async t => {
  const w = world(t, {}, join(tmpdir(), 'octopus-no-such-docker'));
  const other = failed(await w.worker('shell.exec', { host: 'web1.local', command: 'pwd' }));
  assert.deepEqual([other.code, other.message], ['INVALID_ARGUMENTS', '目标不存在：web1.local']);
  for (const caller of ['chat.ch1.local', 'main.ch1.local', 'user:admin']) {
    for (const name of ['shell.exec', 'shell.close']) assert.equal(failed(await w.as(caller)(name, {})).code, 'NOT_FOUND', `${caller} ${name}`);
  }
});

test('target.list：main、worker 看到目标名和类型，可按关键字过滤；chat、user 看不到', async t => {
  const w = world(t, {}, join(tmpdir(), 'octopus-no-such-docker'));
  const local = { name: 'local', type: 'local' };
  for (const caller of ['main.ch1.local', 'w1.ch1.local']) {
    const call = w.as(caller);
    assert.deepEqual(ok(await call('target.list', {})), { targets: [local] });
    assert.deepEqual(ok(await call('target.list', { query: 'LOC' })), { targets: [local] });
    assert.deepEqual(ok(await call('target.list', { query: 'web' })), { targets: [] });
  }
  for (const caller of ['chat.ch1.local', 'user:admin']) assert.equal(failed(await w.as(caller)('target.list', {})).code, 'NOT_FOUND');
});

test('desktop.list/get 按调用者范围返回真实状态：user 全部，main 本项目，跨项目报不存在', async t => {
  needDocker();
  const w = world(t);
  await w.exec({ command: 'true' });
  await w.exec({ command: 'true' }, w.as('w1.cx.local'));
  const mine = { id: 'w1.ch1', project: 'p1', channel: 'ch1', owner: 'w1.ch1.local', status: 'running' };
  const theirs = { id: 'w1.cx', project: 'p2', channel: 'cx', owner: 'w1.cx.local', status: 'running' };
  const user = w.as('user:admin');
  const main = w.as('main.ch2.local');
  assert.deepEqual(z.object({ desktops: z.array(z.record(z.string(), z.unknown())) }).parse(ok(await user('desktop.list', {}))).desktops.sort((a, b) => String(a.id).localeCompare(String(b.id))), [mine, theirs]);
  assert.deepEqual(ok(await main('desktop.list', {})), { desktops: [mine] });
  assert.deepEqual(ok(await main('desktop.get', { id: 'w1.ch1' })), mine);
  assert.deepEqual(ok(await user('desktop.get', { id: 'w1.cx' })), theirs);
  const cross = failed(await main('desktop.get', { id: 'w1.cx' }));
  assert.deepEqual([cross.code, cross.message], ['INVALID_ARGUMENTS', '工作台不存在：w1.cx']);
});

test('执行记录只存退出状态和输出字节数：读记录的 main 也看不到输出，同一调用者按 request_id 回放完整结果', async t => {
  needDocker();
  const w = world(t);
  const marker = 'output-marker-7f3a';
  const command = `printf '%s\\n' ${marker}`;
  const first = await w.exec({ command }, w.worker, 'r1');
  assert.equal(first.stdout, `${marker}\n`);
  const read = JSON.stringify(ok(await w.as('main.ch1.local')('channel.read', { channel: 'ch1', limit: 100 })));
  // 命令本身是参数，照常记录；输出不记录
  assert.equal(read.split(marker).length - 1, 1);
  const record = z.object({ messages: z.array(z.object({ cmd: z.string().nullable(), result: z.unknown().optional() })) }).parse(JSON.parse(read)).messages.find(m => m.cmd === 'shell.exec');
  assert.deepEqual(record?.result, { session_id: first.session_id, exit_code: 0, signal: null, timed_out: false, truncated: false, stdout_bytes: marker.length + 1, stderr_bytes: 0 });

  assert.deepEqual(await w.exec({ command }, w.worker, 'r1'), first);
  assert.equal(failed(await w.worker('shell.exec', { host: 'local', command: 'pwd' }, 'r1')).code, 'IDEMPOTENCY_CONFLICT');
});

test('经 HTTP 用 Agent 令牌走通：写文件 → artifact.save → artifact.get；关闭会话后文件还能保存', async t => {
  needDocker();
  const w = world(t);
  w.daemon.server.listen(0, '127.0.0.1');
  await once(w.daemon.server, 'listening');
  t.after(() => new Promise<void>(resolve => { w.daemon.server.close(() => resolve()); w.daemon.server.closeAllConnections(); }));
  const address = w.daemon.server.address();
  assert.ok(address && typeof address !== 'string');
  const post = async (path: string, token: string, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    return { status: response.status, body: z.record(z.string(), z.unknown()).parse(await response.json()) };
  };
  const call = async (token: string, name: string, args: object) => {
    const r = await post('execute', token, { name, arguments: args });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.result;
  };
  const worker = w.daemon.agents.issue('w1.ch1.local');
  const main = w.daemon.agents.issue('main.ch1.local');
  const first = execResult.parse(await call(worker, 'shell.exec', { host: 'local', command: 'mkdir out; printf 结果 > out/r.txt; cd out; pwd' }));
  assert.equal(first.stdout, `${DESKTOP_HOME}/out\n`);
  await call(worker, 'shell.close', { session_id: first.session_id });
  const { ref } = z.object({ ref: z.string() }).parse(await call(worker, 'artifact.save', { name: 'r.txt', path: 'out/r.txt' }));
  // 本频道的 main 能读
  assert.equal(z.object({ content: z.string(), saved_by: z.string() }).parse(await call(main, 'artifact.get', { ref })).content, '结果');
  const bad = await post('execute', worker, { name: 'artifact.save', arguments: { name: 'x', path: 'none' } });
  assert.equal(bad.status, 400);
});

test('worker.stop：真实 desktop 上结束在跑的命令和会话，删除 desktop；别的 worker 不受影响', async t => {
  needDocker();
  const w = world(t);
  const mailbox = createMailbox({ store: w.store });
  const closed: string[] = [];
  registerWorkerCmds(w.daemon.register, {
    store: w.store, mailbox, models: { available: () => [] }, providers: { list: () => [] }, config: { workerModels: () => [] }, desktops: w.desktops, shell: w.shell, daemon: w.daemon,
    browser: { closeFor: async address => { closed.push(address); } },
  });
  const { session_id } = await w.exec({ command: 'touch /home/desktop/keep' });
  const other = await w.exec({ command: 'pwd' }, w.as('w2.ch1.local'));
  const running = w.exec({ command: 'sleep 300', session_id, timeout_ms: 300_000 }).catch((e: unknown) => e);
  await new Promise(resolve => setTimeout(resolve, 300));
  const started = Date.now();
  assert.deepEqual(ok(await w.as('user:admin')('worker.stop', { address: 'w1.ch1.local' })), { address: 'w1.ch1.local', stopped: true });
  assert.ok(Date.now() - started < 30_000);
  const finished = await running;
  assert.equal(execResult.parse(finished).signal, 'SIGKILL');
  assert.deepEqual(closed, ['w1.ch1.local']);
  assert.deepEqual((await w.desktops.list()).map(d => d.id), ['w2.ch1']);
  assert.equal((await w.exec({ command: 'pwd', session_id: other.session_id }, w.as('w2.ch1.local'))).exit_code, 0);
  assert.equal(failed(await w.worker('shell.exec', { host: 'local', command: 'pwd', session_id })).code, 'NOT_FOUND');
});

test('killRunning 结束在跑的命令，会话留着；end 连会话一起结束', async t => {
  needDocker();
  const w = world(t);
  const { session_id } = await w.exec({ command: 'cd /tmp' });
  const running = w.exec({ command: 'sleep 301', session_id, timeout_ms: 300_000 });
  await new Promise(resolve => setTimeout(resolve, 300));
  await w.shell.killRunning('w1.ch1.local');
  assert.equal((await running).signal, 'SIGKILL');
  assert.equal((await w.exec({ command: 'pwd', session_id })).stdout, '/tmp\n');
  await w.shell.end('w1.ch1.local');
  assert.equal(failed(await w.worker('shell.exec', { host: 'local', command: 'pwd', session_id })).code, 'INVALID_ARGUMENTS');
});

test('conn.list 与 conn.close：仅 user 可用，按频道隔离，能关闭空闲和运行中会话并记到连接所在频道', async t => {
  const runningProcs = new Map<string, ChildProcess>();
  const fakeDesktops: ShellOptions['desktops'] = {
    async ensure(agent) {
      return { id: `${agent.name}.${agent.channel}`, name: `fake-${agent.name}-${agent.channel}`, container_id: `cid-${agent.name}-${agent.channel}` };
    },
    exec(_desktop, body, args, env) {
      if (body.includes('reap "$1"')) {
        const nonce = args[0];
        const proc = runningProcs.get(nonce);
        if (proc) {
          runningProcs.delete(nonce);
          proc.kill('SIGKILL');
        }
        return spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['pipe', 'pipe', 'pipe'] });
      }
      if (body.includes('for f in /dev/shm/octopus-run-*')) {
        return spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['pipe', 'pipe', 'pipe'] });
      }
      const nonce = env?.split('=')[1] ?? '';
      const child = spawn(process.execPath, ['-e', `
        let input = '';
        process.stdin.on('data', c => input += c);
        process.stdin.on('end', () => {
          const [dir, ...rest] = input.split('\\n');
          const cmd = rest.join('\\n');
          if (cmd.includes('sleep')) {
            setTimeout(() => {}, 60000);
            return;
          }
          const next = cmd.startsWith('cd ') ? cmd.slice(3).trim() : dir;
          process.stdout.write('ok\\n${nonce}!cwd:' + next + '\\n');
        });
      `], { stdio: ['pipe', 'pipe', 'pipe'] });
      runningProcs.set(nonce, child);
      child.once('close', () => runningProcs.delete(nonce));
      return child;
    },
    async list() { return []; },
  };
  const w = world(t, { desktops: fakeDesktops });
  const user = w.as('user:admin');
  const connSchema = z.object({
    connections: z.array(z.object({
      id: z.string(), kind: z.literal('shell'), channel_id: z.string(), agent_id: z.string(),
      cwd: z.string(), busy: z.boolean(), created_at: z.string(), last_active_at: z.string(),
    })),
  });

  // 非 user 角色一律不可见
  for (const caller of ['w1.ch1.local', 'main.ch1.local', 'chat.ch1.local']) {
    assert.equal(failed(await w.as(caller)('conn.list', { channel_id: 'ch1' })).code, 'NOT_FOUND');
    assert.equal(failed(await w.as(caller)('conn.close', { id: 'any' })).code, 'NOT_FOUND');
  }
  assert.equal(failed(await user('conn.list', { channel_id: 'no-such-ch' })).code, 'INVALID_ARGUMENTS');

  // 在 ch1 和 cx 分别建立会话
  const s1 = await w.exec({ command: 'cd /work/a' }, w.as('w1.ch1.local'));
  w.tick(1000);
  const s2 = await w.exec({ command: 'cd /work/b' }, w.as('w2.ch1.local'));
  w.tick(1000);
  const sx = await w.exec({ command: 'cd /work/x' }, w.as('w1.cx.local'));

  // conn.list 按频道严格隔离且按 last_active_at 倒序
  const ch1List = connSchema.parse(ok(await user('conn.list', { channel_id: 'ch1' }))).connections;
  assert.deepEqual(ch1List.map(c => [c.id, c.agent_id, c.cwd, c.busy]), [
    [s2.session_id, 'w2.ch1.local', '/work/b', false],
    [s1.session_id, 'w1.ch1.local', '/work/a', false],
  ]);
  const cxList = connSchema.parse(ok(await user('conn.list', { channel_id: 'cx' }))).connections;
  assert.deepEqual(cxList.map(c => c.id), [sx.session_id]);

  // 频道不匹配和不存在的 ID 被拒绝，且不污染目标频道记录
  assert.equal(failed(await user('conn.close', { id: sx.session_id, channel_id: 'ch1' })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user('conn.close', { id: 'missing-id' })).code, 'INVALID_ARGUMENTS');
  assert.equal(connSchema.parse(ok(await user('conn.list', { channel_id: 'cx' }))).connections.length, 1);

  // 关闭空闲会话（不传 channel_id 也能归属到连接所在频道）
  assert.deepEqual(ok(await user('conn.close', { id: s2.session_id })), { ok: true, id: s2.session_id, channel_id: 'ch1' });
  const closeAudit = w.store.search({ project: 'p1' }, { channel: 'ch1', cmd: 'conn.close' }, { limit: 10, offset: 0, order: 'desc' }).rows;
  assert.equal(closeAudit.length, 1);
  assert.equal(closeAudit[0].outcome, 'succeeded');
  assert.equal(failed(await w.as('w2.ch1.local')('shell.exec', { host: 'local', command: 'pwd', session_id: s2.session_id })).code, 'INVALID_ARGUMENTS');

  // 关闭运行中的会话：标记 busy=true，conn.close 结束在跑命令并返回
  const busyCall = w.as('w1.ch1.local')('shell.exec', { host: 'local', command: 'sleep 99', session_id: s1.session_id });
  for (let i = 0; i < 30 && !runningProcs.size; i++) await new Promise(resolve => setTimeout(resolve, 20));
  const whileBusy = connSchema.parse(ok(await user('conn.list', { channel_id: 'ch1' }))).connections;
  assert.deepEqual(whileBusy.map(c => [c.id, c.busy]), [[s1.session_id, true]]);
  assert.deepEqual(ok(await user('conn.close', { id: s1.session_id, channel_id: 'ch1' })), { ok: true, id: s1.session_id, channel_id: 'ch1' });
  const busyRes = execResult.parse(ok(await busyCall));
  assert.equal(busyRes.signal, 'SIGKILL');
  assert.deepEqual(connSchema.parse(ok(await user('conn.list', { channel_id: 'ch1' }))).connections, []);
});

test('conn.close 无法确认结束运行中命令时不删除会话并返回 uncertain，且会话生命周期触发 onChange', async t => {
  const runningProcs = new Map<string, ChildProcess>();
  let failReap = true;
  const changes: string[] = [];
  const fakeDesktops: ShellOptions['desktops'] = {
    async ensure(agent) {
      return { id: `${agent.name}.${agent.channel}`, name: `fake-${agent.name}-${agent.channel}`, container_id: `cid-${agent.name}-${agent.channel}` };
    },
    exec(_desktop, body, args, env) {
      if (body.includes('reap "$1"')) {
        const nonce = args[0];
        const proc = runningProcs.get(nonce);
        if (proc) {
          runningProcs.delete(nonce);
          proc.kill('SIGKILL');
        }
        return spawn(process.execPath, ['-e', `process.exit(${failReap ? 1 : 0})`], { stdio: ['pipe', 'pipe', 'pipe'] });
      }
      if (body.includes('for f in /dev/shm/octopus-run-*')) {
        return spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['pipe', 'pipe', 'pipe'] });
      }
      const nonce = env?.split('=')[1] ?? '';
      const child = spawn(process.execPath, ['-e', `
        let input = '';
        process.stdin.on('data', c => input += c);
        process.stdin.on('end', () => {
          const [dir, ...rest] = input.split('\\n');
          const cmd = rest.join('\\n');
          if (cmd.includes('sleep')) {
            setTimeout(() => {}, 60000);
            return;
          }
          process.stdout.write('ok\\n${nonce}!cwd:' + dir + '\\n');
        });
      `], { stdio: ['pipe', 'pipe', 'pipe'] });
      runningProcs.set(nonce, child);
      child.once('close', () => runningProcs.delete(nonce));
      return child;
    },
    async list() { return []; },
  };
  const w = world(t, { desktops: fakeDesktops, onChange: ch => changes.push(ch) });
  const user = w.as('user:admin');
  const connSchema = z.object({
    connections: z.array(z.object({ id: z.string(), busy: z.boolean() })),
  });

  // 1. 创建会话并结束（busy -> idle）应触发 onChange
  const s1 = await w.exec({ command: 'pwd' }, w.as('w1.ch1.local'));
  assert.ok(changes.filter(c => c === 'ch1').length >= 2, `expected busy + idle notifications, got ${JSON.stringify(changes)}`);

  // 2. 启动长命令：进入 busy 时立即触发 onChange
  const beforeBusy = changes.length;
  const busyCall = w.as('w1.ch1.local')('shell.exec', { host: 'local', command: 'sleep 99', session_id: s1.session_id });
  for (let i = 0; i < 30 && !runningProcs.size; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(changes.slice(beforeBusy).includes('ch1'), 'starting busy command must emit channel notification');

  // 3. confirmReaped 失败时，conn.close 不得返回 ok:true，必须返回 uncertain 并保留会话供重试
  const closeErr = failed(await user('conn.close', { id: s1.session_id, channel_id: 'ch1' }));
  assert.equal(closeErr.code, 'EXECUTION_FAILED');
  assert.equal(closeErr.uncertain, true);
  assert.equal(failed(await busyCall).uncertain, true);

  const afterFail = connSchema.parse(ok(await user('conn.list', { channel_id: 'ch1' }))).connections;
  assert.deepEqual(afterFail.map(c => c.id), [s1.session_id]);
  const auditRows = w.store.search({ project: 'p1' }, { channel: 'ch1', cmd: 'conn.close' }, { limit: 10, offset: 0, order: 'desc' }).rows;
  assert.equal(auditRows[0]?.outcome, 'uncertain');

  // 4. 恢复正常后重试 conn.close，成功关闭并触发 onChange
  failReap = false;
  const beforeClose = changes.length;
  assert.deepEqual(ok(await user('conn.close', { id: s1.session_id, channel_id: 'ch1' })), { ok: true, id: s1.session_id, channel_id: 'ch1' });
  assert.ok(changes.slice(beforeClose).includes('ch1'), 'closing session must emit channel notification');
  assert.deepEqual(connSchema.parse(ok(await user('conn.list', { channel_id: 'ch1' }))).connections, []);
});

test('P1-8：超 20 KiB 中文与 emoji 混合输出头尾截断不切碎 UTF-8 且总字节严格 <= 20480', async t => {
  const fakeDesktops: ShellOptions['desktops'] = {
    async ensure(agent) {
      return { id: `${agent.name}.${agent.channel}`, name: `fake-${agent.name}-${agent.channel}`, container_id: `cid-${agent.name}-${agent.channel}` };
    },
    exec(_desktop, body, _args, env) {
      if (body.includes('for f in /dev/shm/octopus-run-*')) {
        return spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['pipe', 'pipe', 'pipe'] });
      }
      const nonce = env?.split('=')[1] ?? '';
      return spawn(process.execPath, ['-e', `
        let input = '';
        process.stdin.on('data', c => input += c);
        process.stdin.on('end', () => {
          const [dir] = input.split('\\n');
          const chunk = '你好世界🦑🚀测试数据';
          const out = chunk.repeat(2000);
          process.stdout.write(out + '\\n${nonce}!cwd:' + dir + '\\n');
        });
      `], { stdio: ['pipe', 'pipe', 'pipe'] });
    },
    async list() { return []; },
  };
  const w = world(t, { desktops: fakeDesktops });
  const res = await w.exec({ command: 'emit-utf8' }, w.as('w1.ch1.local'));
  assert.equal(res.truncated, true);
  assert.equal(res.stdout.includes('�'), false, '截断后不得出现 UTF-8 替换字符');
  assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 20 * 1024, `stdout 字节数 ${Buffer.byteLength(res.stdout, 'utf8')} 不得超过 20480`);
  assert.match(res.stdout, /\.\.\.\[已省略 \d+ 字节\]\.\.\./);
});

test('P1-7：killRunning 收割失败返回 false，收割成功返回 true', async t => {
  const runningProcs = new Map<string, ChildProcess>();
  let failReap = true;
  const fakeDesktops: ShellOptions['desktops'] = {
    async ensure(agent) {
      return { id: `${agent.name}.${agent.channel}`, name: `fake-${agent.name}-${agent.channel}`, container_id: `cid-${agent.name}-${agent.channel}` };
    },
    exec(_desktop, body, args, env) {
      if (body.includes('reap "$1"')) {
        const nonce = args[0];
        const proc = runningProcs.get(nonce);
        if (proc) {
          runningProcs.delete(nonce);
          proc.kill('SIGKILL');
        }
        return spawn(process.execPath, ['-e', `process.exit(${failReap ? 1 : 0})`], { stdio: ['pipe', 'pipe', 'pipe'] });
      }
      if (body.includes('for f in /dev/shm/octopus-run-*')) {
        return spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['pipe', 'pipe', 'pipe'] });
      }
      const nonce = env?.split('=')[1] ?? '';
      const child = spawn(process.execPath, ['-e', `
        let input = '';
        process.stdin.on('data', c => input += c);
        process.stdin.on('end', () => {
          const [dir, ...rest] = input.split('\\n');
          if (rest.join('\\n').includes('sleep')) { setTimeout(() => {}, 60000); return; }
          process.stdout.write('ok\\n${nonce}!cwd:' + dir + '\\n');
        });
      `], { stdio: ['pipe', 'pipe', 'pipe'] });
      runningProcs.set(nonce, child);
      child.once('close', () => runningProcs.delete(nonce));
      return child;
    },
    async list() { return []; },
  };
  const w = world(t, { desktops: fakeDesktops });
  const s1 = await w.exec({ command: 'pwd' }, w.as('w1.ch1.local'));
  const busy1 = w.as('w1.ch1.local')('shell.exec', { host: 'local', command: 'sleep 99', session_id: s1.session_id });
  for (let i = 0; i < 30 && !runningProcs.size; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(await w.shell.killRunning('w1.ch1.local'), false);
  await busy1;

  failReap = false;
  const busy2 = w.as('w1.ch1.local')('shell.exec', { host: 'local', command: 'sleep 99', session_id: s1.session_id });
  for (let i = 0; i < 30 && !runningProcs.size; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(await w.shell.killRunning('w1.ch1.local'), true);
  await busy2;
});

test('P1-3：runningCache 陈旧命中 CONTAINER_GONE 时 shell.exec 失效缓存重拉起并复查 ensureActive', async t => {
  let ensured = 0;
  let invalidated = 0;
  let failExecOnce = true;
  let stopOnSecondEnsure = false;
  let execCalls = 0;
  const fakeDesktops: ShellOptions['desktops'] = {
    async ensure(agent) {
      ensured += 1;
      if (stopOnSecondEnsure && ensured === 4) {
        w.store.updateAgent('w1.ch1.local', { stopped_at: '2026-12-06T00:10:00.000Z' });
      }
      return { id: `${agent.name}.${agent.channel}`, name: `fake-${agent.name}-${agent.channel}`, container_id: `cid-${agent.name}-${agent.channel}` };
    },
    invalidate() {
      invalidated += 1;
    },
    exec(_desktop, body, _args, env) {
      if (body.includes('for f in /dev/shm/octopus-run-*')) {
        return spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['pipe', 'pipe', 'pipe'] });
      }
      execCalls += 1;
      if (failExecOnce) {
        failExecOnce = false;
        return spawn(process.execPath, ['-e', 'process.stderr.write("Error response from daemon: Container cid-w1-ch1 is not running\\n"); process.exit(1);'], { stdio: ['pipe', 'pipe', 'pipe'] });
      }
      const nonce = env?.split('=')[1] ?? '';
      return spawn(process.execPath, ['-e', `
        let input = '';
        process.stdin.on('data', c => input += c);
        process.stdin.on('end', () => {
          const [dir] = input.split('\\n');
          process.stdout.write('recovered\\n\\n${nonce}!cwd:' + dir + '\\n');
        });
      `], { stdio: ['pipe', 'pipe', 'pipe'] });
    },
    async list() { return []; },
  };
  const w = world(t, { desktops: fakeDesktops });
  // 1) 首次 exec 遇到空 stdout + CONTAINER_GONE：失效缓存、重新 ensure + sweep + 重试成功，不报假 uncertain
  const res = await w.exec({ command: 'echo recovered' }, w.as('w1.ch1.local'));
  assert.equal(res.stdout, 'recovered\n');
  assert.equal(invalidated, 1);
  assert.equal(ensured, 2);

  // 2) 重拉起期间 worker 被停止：ensureActive 拦截，不再执行重试命令
  failExecOnce = true;
  stopOnSecondEnsure = true;
  const callsBefore = execCalls;
  const err = failed(await w.as('w1.ch1.local')('shell.exec', { host: 'local', command: 'echo should-not-run' }));
  assert.match(err.message, /已失效/);
  assert.equal(execCalls, callsBefore + 1);
});
