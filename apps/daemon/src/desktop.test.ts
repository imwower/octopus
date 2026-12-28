import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CmdError } from '@octopus/catalog';
import { locateAgent, type Agent } from './address.ts';
import { createDesktops, DESKTOP_HOME, DESKTOP_IMAGE, DESKTOP_SHARED, DESKTOP_WORKSPACE, LABEL, projectSharedKey, removeDesktop, workspaceKey, workspacesVolume, type Desktop } from './desktop.ts';
import { openStore } from './store.ts';
import { removeTestWorkspaceVolume } from './testing.ts';

// Docker 是基础设施：缺少时容器测试失败并写明原因，不跳过。
const ready = spawnSync('docker', ['image', 'inspect', DESKTOP_IMAGE], { stdio: 'ignore' }).status === 0;
const needDocker = () => assert.ok(ready, `本机没有可用的 Docker 或镜像 ${DESKTOP_IMAGE}：先启动 Docker 并运行 pnpm desktop-image`);
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-desktop-'));
  const state = join(dir, 'state');
  mkdirSync(state);
  const store = openStore(join(dir, 'octopus.sqlite'));
  for (const [id, project] of [['ch1', 'p1'], ['ch2', 'p1']]) store.addChannel({ id, project, name: id, created_at: '2026-11-02T10:00:00.000Z' });
  // 这里测的是执行本身，不是确认：p1 打开自动执行，shell.exec、fs.delete 不等确认（确认见 approval.test.ts）。
  store.updateProject('p1', { auto_run: true });
  const desktops = createDesktops({ instance: state, database: store.instanceId });
  // 只删本测试建的 desktop
  t.after(async () => {
    if (ready) for (const d of await desktops.list()) await desktops.remove(d.id);
    if (ready) removeTestWorkspaceVolume(state, store.instanceId);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const agent = (address: string): Agent => {
    const found = locateAgent(store, address);
    assert.ok(found);
    return found;
  };
  // 在 desktop 里跑一段脚本，返回 stdout。
  const sh = (desktop: Desktop, script: string) => docker('exec', desktop.name, 'sh', '-c', script);
  return { dir, state, store, desktops, agent, sh };
}

const rejectsWith = (code: string, message: RegExp) => (e: unknown) => {
  assert.ok(e instanceof CmdError);
  assert.equal(e.code, code);
  assert.match(e.message, message);
  return true;
};

test('分配：只有 worker 有 desktop，每个一个；并发只建一个；list 给出归属', async t => {
  needDocker();
  const w = world(t);
  const [worker, again] = await Promise.all([w.desktops.ensure(w.agent('w1.ch1.local')), w.desktops.ensure(w.agent('w1.ch1.local'))]);
  assert.deepEqual([worker.id, again.container_id], ['w1.ch1', worker.container_id]);
  const other = await w.desktops.ensure(w.agent('w2.ch1.local'));
  const elsewhere = await w.desktops.ensure(w.agent('w1.ch2.local'));
  assert.equal(new Set([worker, other, elsewhere].map(d => d.container_id)).size, 3);
  assert.deepEqual((await w.desktops.list()).map(({ id, channel, owner, status }) => ({ id, channel, owner, status })).sort((a, b) => a.id.localeCompare(b.id)), [
    { id: 'w1.ch1', channel: 'ch1', owner: 'w1.ch1.local', status: 'running' },
    { id: 'w1.ch2', channel: 'ch2', owner: 'w1.ch2.local', status: 'running' },
    { id: 'w2.ch1', channel: 'ch1', owner: 'w2.ch1.local', status: 'running' },
  ]);
  // desktop 之间不共享文件
  w.sh(worker, 'echo x > note');
  assert.equal(w.sh(other, 'ls -A . | grep -c note || true'), '0');
});

test('daemon 重启后复用已有的 desktop，文件还在；停掉的 desktop 下次用到时启动', async t => {
  needDocker();
  const w = world(t);
  const worker = w.agent('w1.ch1.local');
  const first = await w.desktops.ensure(worker);
  w.sh(first, 'echo kept > note');
  const restarted = createDesktops({ instance: w.state, database: w.store.instanceId });
  assert.deepEqual(await restarted.ensure(worker), first);
  docker('stop', '-t', '0', first.name);
  assert.equal((await restarted.list())[0].status, 'exited');
  assert.deepEqual(await restarted.ensure(worker), first);
  assert.equal(w.sh(first, 'cat note'), 'kept');
  // 别的状态目录是别的实例
  const other = createDesktops({ instance: join(w.dir, 'other'), database: w.store.instanceId });
  assert.deepEqual(await other.list(), []);
});

test('换库不复用：状态目录不变，新库复用频道和 worker 名称时报错，旧 desktop 留着；同一个库重新打开照常复用；管理员删除后建新的', async t => {
  needDocker();
  const w = world(t);
  const first = await w.desktops.ensure(w.agent('w1.ch1.local'));
  w.sh(first, 'echo old-project > note');

  const path = join(w.dir, 'rebuilt.sqlite');
  const rebuilt = openStore(path);
  t.after(() => rebuilt.close());
  assert.notEqual(rebuilt.instanceId, w.store.instanceId);
  rebuilt.addChannel({ id: 'ch1', project: 'another', name: 'ch1', created_at: '2026-11-04T10:00:00.000Z' });
  const worker = locateAgent(rebuilt, 'w1.ch1.local');
  assert.ok(worker);
  assert.equal(worker.project, 'another');
  const fresh = createDesktops({ instance: w.state, database: rebuilt.instanceId });
  await assert.rejects(fresh.ensure(worker), { message: 'desktop w1.ch1 属于另一个数据库，不能复用，请管理员确认后运行 pnpm admin desktop-rm w1.ch1' });
  await assert.rejects(fresh.readFile(worker, 'note', 1024), /属于另一个数据库/);
  assert.deepEqual(await fresh.list(), []);
  assert.equal(w.sh(first, 'cat note'), 'old-project');

  const reopened = openStore(path);
  t.after(() => reopened.close());
  assert.equal(reopened.instanceId, rebuilt.instanceId);

  assert.equal(await removeDesktop({ instance: w.state }, 'w1.ch1'), true);
  const second = await fresh.ensure(worker);
  t.after(async () => {
    await fresh.remove('w1.ch1');
    removeTestWorkspaceVolume(w.state, rebuilt.instanceId);
  });
  assert.notEqual(second.container_id, first.container_id);
  assert.equal(w.sh(second, 'ls -A . | grep -c note || true'), '0');
  assert.deepEqual((await fresh.list()).map(d => d.id), ['w1.ch1']);
  assert.deepEqual(await w.desktops.list(), []);
});

test('隔离：普通用户、没有 capability、不挂本机目录、看不到 daemon 的环境变量；带常用工具，不带浏览器', async t => {
  needDocker();
  process.env.OCTOPUS_TEST_SECRET = 'fake-secret-value-for-test';
  t.after(() => { delete process.env.OCTOPUS_TEST_SECRET; });
  const w = world(t);
  const desktop = await w.desktops.ensure(w.agent('w1.ch1.local'));
  const out = w.sh(desktop, 'id -u; pwd; grep CapEff /proc/self/status; env; cat /proc/mounts');
  const [uid, cwd, capabilities] = out.split('\n');
  assert.deepEqual([uid, cwd], ['1000', DESKTOP_HOME]);
  assert.match(capabilities, /^CapEff:\s+0+$/);
  assert.ok(!out.includes('OCTOPUS_TEST_SECRET'));
  assert.ok(!out.includes(w.dir), '容器里不应挂载本机临时目录');
  assert.equal(w.sh(desktop, `[ -e '${w.state}' ] && echo found || echo absent`), 'absent');
  const mountSummary = docker('inspect', '--format', '{{range .Mounts}}{{.Type}}:{{.Destination}}:{{.RW}} {{end}}| {{.HostConfig.Privileged}} {{.HostConfig.NetworkMode}}', desktop.name);
  const [mountsPart, hostPart] = mountSummary.split('| ');
  const mounts = mountsPart.trim().split(' ').sort();
  assert.deepEqual(mounts, [`volume:${DESKTOP_SHARED}:false`, `volume:${DESKTOP_WORKSPACE}:true`]);
  assert.equal(hostPart, 'false bridge');
  for (const tool of ['bash', 'curl', 'git', 'python3', 'node', 'npm', 'make', 'gcc', 'jq', 'rg', 'sqlite3', 'unzip']) w.sh(desktop, `command -v ${tool}`);
  assert.equal(w.sh(desktop, 'command -v chromium chromium-browser google-chrome firefox || true'), '');
});

test('remove 删除容器和文件，再用时是新的；只认本实例的，不存在时返回 false', async t => {
  needDocker();
  const w = world(t);
  const worker = w.agent('w1.ch1.local');
  const first = await w.desktops.ensure(worker);
  w.sh(first, 'echo x > note');
  assert.equal(await removeDesktop({ instance: join(w.dir, 'other') }, 'w1.ch1'), false);
  assert.equal(await w.desktops.remove('w1.ch1'), true);
  assert.equal(spawnSync('docker', ['inspect', first.name], { stdio: 'ignore' }).status, 1);
  assert.equal(await w.desktops.remove('w1.ch1'), false);
  const second = await w.desktops.ensure(worker);
  assert.notEqual(second.container_id, first.container_id);
  assert.equal(w.sh(second, 'ls -A . | grep -c note || true'), '0');
  assert.equal(docker('inspect', '--format', `{{index .Config.Labels "${LABEL}.id"}}`, second.name), 'w1.ch1');
});

test('readFile：只接受普通文件，拒绝路径上的符号链接、目录、FIFO，按上限拒绝；相对路径从主目录算起', async t => {
  needDocker();
  const w = world(t);
  const worker = w.agent('w1.ch1.local');
  const desktop = await w.desktops.ensure(worker);
  w.sh(desktop, `mkdir sub; printf hello > sub/f; printf '\\000\\377' > bin; ln -s sub/f link; ln -s sub dirlink; ln -s /etc/passwd up; ln -s nope dangling; mkfifo pipe; head -c 16 /dev/zero > max; head -c 17 /dev/zero > big; printf x > ./-dash`);
  const read = (path: string) => w.desktops.readFile(worker, path, 16);
  assert.equal((await read('sub/f')).toString(), 'hello');
  assert.equal((await read(`${DESKTOP_HOME}/sub/f`)).toString(), 'hello');
  assert.deepEqual([...await read('bin')], [0, 255]);
  assert.equal((await read('max')).length, 16);
  assert.equal((await read('-dash')).toString(), 'x');
  for (const path of ['link', 'dirlink/f', 'up', 'dangling']) await assert.rejects(read(path), rejectsWith('INVALID_ARGUMENTS', /符号链接/), path);
  for (const path of ['sub', 'none', 'no/such/file', 'pipe', '/dev/null']) await assert.rejects(read(path), rejectsWith('INVALID_ARGUMENTS', /不存在或不是普通文件/), path);
  await assert.rejects(read('big'), rejectsWith('INVALID_ARGUMENTS', /不能超过/));
  // /proc 文件的 stat 大小为 0，实际内容超过上限时靠输出上限拒绝
  await assert.rejects(read('/proc/version'), rejectsWith('INVALID_ARGUMENTS', /不能超过/));
});

test('Docker 不可用或镜像未准备时报可理解的错误，不带原始错误和本机路径', async t => {
  const w = world(t);
  const worker = w.agent('w1.ch1.local');
  const absent = createDesktops({ instance: w.state, database: w.store.instanceId, docker: join(w.dir, 'no-such-docker') });
  await assert.rejects(absent.ensure(worker), { message: '本机没有可用的 Docker，desktop 无法使用' });
  // 假 docker：ps 为空，其余像真的一样把错误写到 stderr，以 125 退出
  const fake = (name: string, error: string) => {
    const file = join(w.dir, name);
    writeFileSync(file, `#!/bin/sh\n[ "$1" = ps ] && exit 0\necho "${error} (${w.dir})" >&2\nexit 125\n`);
    chmodSync(file, 0o700);
    return createDesktops({ instance: w.state, database: w.store.instanceId, docker: file });
  };
  await assert.rejects(fake('fake-image', `docker: Error response from daemon: No such image: ${DESKTOP_IMAGE}`).ensure(worker), { message: `desktop 镜像 ${DESKTOP_IMAGE} 未准备，请管理员运行 pnpm desktop-image` });
  await assert.rejects(fake('fake-down', 'Cannot connect to the Docker daemon').ensure(worker), { message: 'Docker 无法管理 desktop，请确认 Docker 已运行' });
});


test('旧 desktop 挂载缺失、路径过时或子路径错误时不启动也不删除，回收后新建使用新挂载', async t => {
  const w = world(t);
  const worker = w.agent('w1.ch1.local');
  const database = w.store.instanceId;
  const key = workspaceKey(database, 'w1.ch1');
  const volume = workspacesVolume(w.state, database);
  const fake = join(w.dir, 'docker');
  const inspect = join(w.dir, 'inspect-result');
  const mount = { Type: 'volume', Name: volume, Destination: DESKTOP_WORKSPACE, RW: true };
  const config = { Type: 'volume', Source: volume, Target: DESKTOP_WORKSPACE, VolumeOptions: { Subpath: key } };
  const sharedSubpath = `.shared/${projectSharedKey(database, worker.project)}`;
  const sharedMount = { Type: 'volume', Name: volume, Destination: DESKTOP_SHARED, RW: false };
  const sharedConfig = { Type: 'volume', Source: volume, Target: DESKTOP_SHARED, ReadOnly: true, VolumeOptions: { Subpath: sharedSubpath } };
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  'ps -a') if [ -f '${inspect}' ]; then printf '%s\\t%s\\t%s\\t%s\\n' w1.ch1 old exited '${database}'; fi ;;
  'container inspect') IFS= read -r line < '${inspect}'; printf '%s\\n' "$line" ;;
  'volume ls') printf '%s\\n' '${volume}' ;;
  'run --rm') exit 0 ;;
  'run -d')
    case " $* " in
      *' --label octopus.workspace_mount=${DESKTOP_WORKSPACE} --mount type=volume,source=${volume},target=${DESKTOP_WORKSPACE},volume-nocopy,volume-subpath=${key} '*) printf '%s\\n' new ;;
      *) exit 1 ;;
    esac ;;
  'start '*) exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const desktops = createDesktops({ instance: w.state, database, docker: fake });
  for (const info of [
    ['', [], null, null],
    [DESKTOP_WORKSPACE, [{ ...mount, Destination: '/workspace' }], [config], DESKTOP_SHARED],
    [DESKTOP_WORKSPACE, [mount], [{ ...config, VolumeOptions: { Subpath: 'other' } }], DESKTOP_SHARED],
    [DESKTOP_WORKSPACE, [mount], [config], null],
  ]) {
    writeFileSync(inspect, info.map(value => JSON.stringify(value)).join('\t') + '\n');
    await assert.rejects(desktops.ensure(worker), /工作区挂载不符/);
    await assert.rejects(desktops.ensureWorkerWorkspace(worker), /工作区挂载不符/);
  }
  writeFileSync(inspect, [DESKTOP_WORKSPACE, [mount, sharedMount], [config, sharedConfig], DESKTOP_SHARED].map(value => JSON.stringify(value)).join('\t') + '\n');
  assert.equal((await desktops.ensure(worker)).container_id, 'old');
  rmSync(inspect);
  desktops.invalidate('w1.ch1');
  assert.equal((await desktops.ensure(worker)).container_id, 'new');
});

test('运行中容器内存缓存：命中时跳过 ps/inspect；失效、外部停机或回收后自动回退完整 ensure；工作区准备不重复 run --rm', async t => {
  const w = world(t);
  const worker = w.agent('w1.ch1.local');
  const database = w.store.instanceId;
  const key = workspaceKey(database, 'w1.ch1');
  const volume = workspacesVolume(w.state, database);
  const fake = join(w.dir, 'docker-cache');
  const log = join(w.dir, 'calls.log');
  const stateFile = join(w.dir, 'state.txt');
  writeFileSync(stateFile, 'missing');
  const mount = { Type: 'volume', Name: volume, Destination: DESKTOP_WORKSPACE, RW: true };
  const config = { Type: 'volume', Source: volume, Target: DESKTOP_WORKSPACE, VolumeOptions: { Subpath: key } };
  const sharedSubpath = `.shared/${projectSharedKey(database, worker.project)}`;
  const sharedMount = { Type: 'volume', Name: volume, Destination: DESKTOP_SHARED, RW: false };
  const sharedConfig = { Type: 'volume', Source: volume, Target: DESKTOP_SHARED, ReadOnly: true, VolumeOptions: { Subpath: sharedSubpath } };
  const inspectLine = [DESKTOP_WORKSPACE, [mount, sharedMount], [config, sharedConfig], DESKTOP_SHARED].map(value => JSON.stringify(value)).join('\t');
  writeFileSync(fake, `#!/bin/sh
printf '%s %s\\n' "$1" "$2" >> '${log}'
state=$(cat '${stateFile}')
case "$1 $2" in
  'ps -a')
    if [ "$state" = running ]; then printf '%s\\t%s\\t%s\\t%s\\n' w1.ch1 cid-1 running '${database}'; fi
    if [ "$state" = exited ]; then printf '%s\\t%s\\t%s\\t%s\\n' w1.ch1 cid-1 exited '${database}'; fi
    ;;
  'container inspect') printf '%s\\n' '${inspectLine}' ;;
  'volume ls') printf '%s\\n' '${volume}' ;;
  'run --rm') exit 0 ;;
  'run -d') printf running > '${stateFile}'; printf 'cid-1\\n' ;;
  'start '*) printf running > '${stateFile}'; exit 0 ;;
  'stop '*) printf exited > '${stateFile}'; exit 0 ;;
  'rm -f') printf missing > '${stateFile}'; exit 0 ;;
  'exec '*)
    if [ "$state" != running ]; then
      echo "Error response from daemon: Container cid-1 is not running" >&2
      exit 1
    fi
    printf 'hello'
    ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const { readFileSync } = await import('node:fs');
  const readLog = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);

  const desktops = createDesktops({ instance: w.state, database, docker: fake });
  // 先 ensureWorkerWorkspace 再 ensure：工作区准备已缓存，不再重复跑 run --rm 或 volume ls。
  assert.equal(await desktops.ensureWorkerWorkspace(worker), key);
  const afterPrepare = readLog();
  assert.equal(afterPrepare.filter(l => l === 'run --rm').length, 1);

  const first = await desktops.ensure(worker);
  assert.equal(first.container_id, 'cid-1');
  const afterFirst = readLog();
  assert.equal(afterFirst.filter(l => l === 'run --rm').length, 1);

  // 热态 ensure 命中内存缓存：零 docker 调用。
  const beforeHot = readLog().length;
  assert.deepEqual(await desktops.ensure(worker), first);
  assert.deepEqual(await desktops.ensure(worker), first);
  assert.equal(readLog().length, beforeHot);

  // 容器在外部被停掉：readFile 遇到 is not running 后自动清缓存、重走 ensure 拉起并重试成功，且重试前复查 beforeRead。
  writeFileSync(stateFile, 'exited');
  let beforeReadCalls = 0;
  const content = await desktops.readFile(worker, 'note.txt', 1024, () => { beforeReadCalls += 1; });
  assert.equal(content.toString('utf8'), 'hello');
  assert.equal(beforeReadCalls, 2);
  const afterRecover = readLog().slice(beforeHot);
  assert.ok(afterRecover.some(l => l === 'ps -a'));
  assert.ok(afterRecover.some(l => l.startsWith('start ')));

  // readFile 重试期间 beforeRead 抛错时，不再二次执行 docker exec。
  writeFileSync(stateFile, 'exited');
  let checks = 0;
  await assert.rejects(
    desktops.readFile(worker, 'note.txt', 1024, () => {
      checks += 1;
      if (checks === 2) throw new Error('调用已失效');
    }),
    /调用已失效/,
  );
  assert.equal(checks, 2);

  // remove 清理缓存与工作区准备记录，下次 ensure 重新拉起。
  assert.equal(await desktops.remove('w1.ch1'), true);
  const beforeRebuild = readLog().length;
  await desktops.ensure(worker);
  assert.ok(readLog().slice(beforeRebuild).some(l => l === 'run -d'));

  // close() 立即关闭全部活跃 fsBridge，不挂起进程退出。
  const fakeBridge = join(w.dir, 'docker-bridge');
  writeFileSync(fakeBridge, `#!/bin/sh
if [ "$1" = exec ] && [ "$2" = -i ]; then
  exec '${process.execPath}' -e 'process.stdout.write(JSON.stringify({ready:true})+"\\n"); setInterval(() => {}, 60000);'
fi
exit 0
`, { mode: 0o700 });
  const bridgeDesktops = createDesktops({ instance: w.state, database, docker: fakeBridge, fsBridgeIdleMs: 60_000 });
  const pendingCall = bridgeDesktops.fsCall({ id: 'w1.ch1', name: 'n', container_id: 'c' }, { op: 'list', path: '.' }, 5000);
  await new Promise(resolve => setTimeout(resolve, 40));
  bridgeDesktops.close();
  await assert.rejects(pendingCall, /desktop fs 桥已关闭/);
});

test('工作区可在 shell 前创建，按 worker 隔离；回收同时删除子路径与 Git 元数据', async t => {
  needDocker();
  const w = world(t);
  const worker = w.agent('w1.ch1.local');
  const other = w.agent('w2.ch1.local');
  const key = await w.desktops.ensureWorkerWorkspace(worker);
  assert.equal(key, workspaceKey(w.store.instanceId, 'w1.ch1'));
  assert.match(key, /^[a-z0-9_-]{4,64}$/);
  const otherKey = await w.desktops.ensureWorkerWorkspace(other);
  assert.notEqual(key, otherKey);
  assert.deepEqual(await w.desktops.list(), []);
  const volume = workspacesVolume(w.state, w.store.instanceId);
  const fromConnector = (script: string) => docker('run', '--rm', '--pull', 'never', '--network', 'none', '--mount',
    `type=volume,source=${volume},target=/workspaces`, DESKTOP_IMAGE, 'sh', '-ec', script);
  fromConnector(`echo shared > /workspaces/${key}/file; touch /workspaces/.git-data/${key}/metadata; touch /workspaces/${otherKey}/keep`);
  const desktop = await w.desktops.ensure(worker);
  assert.equal(w.sh(desktop, 'pwd; cat workspace/file'), `${DESKTOP_HOME}\nshared`);
  assert.equal(w.sh(desktop, 'test ! -e workspace/.git-data && test ! -e workspace/keep && echo isolated'), 'isolated');
  assert.equal((await w.desktops.readFile(worker, 'workspace/file', 1024)).toString(), 'shared\n');
  assert.equal(await w.desktops.remove(desktop.id), true);
  fromConnector(`test ! -e /workspaces/${key}; test ! -e /workspaces/.git-data/${key}; test -f /workspaces/${otherKey}/keep`);
  await w.desktops.removeWorkspace('w2.ch1');
  fromConnector(`test ! -e /workspaces/${otherKey}`);
});

test('项目级只读共享卷：同项目 worker 共享只读 /home/desktop/shared，不同项目隔离且不可写入，removeProjectShared 清理', async t => {
  needDocker();
  const w = world(t);
  w.store.addChannel({ id: 'ch3', project: 'p2', name: 'ch3', created_at: '2026-11-09T10:00:00.000Z' });
  const w1 = w.agent('w1.ch1.local');
  const w2 = w.agent('w2.ch1.local');
  const p2w1 = w.agent('w1.ch3.local');

  const d1 = await w.desktops.ensure(w1);
  const d2 = await w.desktops.ensure(w2);
  const dp2 = await w.desktops.ensure(p2w1);

  // worker 容器内 /home/desktop/shared 只读，写入失败
  assert.equal(w.sh(d1, `sh -c 'echo x > ${DESKTOP_SHARED}/ro.txt' 2>/dev/null && echo writable || echo readonly`), 'readonly');

  // 通过托管卷写入 p1 的共享文件：同项目两个 worker 都可见，跨项目 worker 不可见
  const { projectSharedKey } = await import('./desktop.ts');
  const sharedKey = projectSharedKey(w.store.instanceId, 'p1');
  const volume = workspacesVolume(w.state, w.store.instanceId);
  docker('run', '--rm', '--pull', 'never', '--network', 'none', '--mount',
    `type=volume,source=${volume},target=/workspaces`, DESKTOP_IMAGE, 'sh', '-ec',
    `printf 'project-doc' > /workspaces/.shared/${sharedKey}/doc.txt`);

  assert.equal(w.sh(d1, `cat ${DESKTOP_SHARED}/doc.txt`), 'project-doc');
  assert.equal(w.sh(d2, `cat ${DESKTOP_SHARED}/doc.txt`), 'project-doc');
  assert.equal(w.sh(dp2, `test ! -e ${DESKTOP_SHARED}/doc.txt && echo isolated`), 'isolated');

  // 清理项目共享目录
  await w.desktops.removeProjectShared('p1');
  assert.equal(w.sh(d1, `test ! -e ${DESKTOP_SHARED}/doc.txt && echo cleaned`), 'cleaned');
});

test('desktop.health / restart / recycle：健康检查、重启刷新缓存并关闭 fsBridge、安全回收', async t => {
  needDocker();
  const w = world(t);
  const worker = w.agent('w1.ch1.local');
  const desktop = await w.desktops.ensure(worker);

  const h1 = await w.desktops.health(desktop.id);
  assert.deepEqual(h1, { id: desktop.id, status: 'running', healthy: true });

  // 通过 fsCall 建立常驻 fsBridge，restart 后应关闭旧桥、容器仍可用
  const listBefore = await w.desktops.fsCall(desktop, { op: 'list', path: '.' }, 5000);
  assert.equal(listBefore.code, 0);
  const restarted = await w.desktops.restart(desktop.id);
  assert.equal(restarted.container_id, desktop.container_id);
  const listAfter = await w.desktops.fsCall(restarted, { op: 'list', path: '.' }, 5000);
  assert.equal(listAfter.code, 0);

  // remove（desktop.recycle 复用）清理容器与工作区，health 报告缺失
  assert.equal(await w.desktops.remove(desktop.id), true);
  const hAfter = await w.desktops.health(desktop.id);
  assert.deepEqual(hAfter, { id: desktop.id, status: 'missing', healthy: false });
});

test('createDesktops 未显式传入 docker 时按 resolveDockerBinary 解析 DOCKER_BIN', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-desktop-bin-'));
  const prevBin = process.env.DOCKER_BIN;
  t.after(() => {
    if (prevBin === undefined) delete process.env.DOCKER_BIN;
    else process.env.DOCKER_BIN = prevBin;
    rmSync(dir, { recursive: true, force: true });
  });
  const marker = join(dir, 'calls.log');
  const created = join(dir, 'created');
  const volume = workspacesVolume(dir, 'db-resolve-bin');
  const fakeDocker = join(dir, 'fake-docker');
  writeFileSync(
    fakeDocker,
    [
      '#!/bin/sh',
      `echo "$@" >> ${JSON.stringify(marker)}`,
      'if [ "$1" = "volume" ] && [ "$2" = "create" ]; then',
      `  : > ${JSON.stringify(created)}`,
      `  echo ${JSON.stringify(volume)}`,
      'elif [ "$1" = "volume" ] && [ "$2" = "ls" ]; then',
      `  [ -f ${JSON.stringify(created)} ] && echo ${JSON.stringify(volume)}`,
      'fi',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  process.env.DOCKER_BIN = fakeDocker;

  const desktops = createDesktops({ instance: dir, database: 'db-resolve-bin' });
  await desktops.ensureWorkspacesVolume();
  const logged = readFileSync(marker, 'utf8');
  assert.match(logged, /volume ls/);
  assert.match(logged, /volume create/);
});

test('removeWorkspace 通过当前 Docker 引擎清理卷：缺卷跳过、非本库卷拒绝、主镜像优先、缺主镜像回退本地辅助镜像、全缺失清晰报错', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-ws-fallback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = 'db-ws-fallback';
  const id = 'w1.ch1';
  const key = workspaceKey(database, id);
  const volume = workspacesVolume(dir, database);

  const logFile = join(dir, 'docker.log');
  const modeFile = join(dir, 'mode.txt');
  const fakeDocker = join(dir, 'fake-docker');
  writeFileSync(fakeDocker, `#!/bin/sh
printf '%s\\n' "$*" >> '${logFile}'
mode=$(cat '${modeFile}')
case "$1 $2" in
  'volume ls')
    if [ "$mode" = no-volume ]; then exit 0; fi
    case " $* " in
      *" label=octopus.managed=true "*)
        if [ "$mode" = unowned ]; then exit 0; fi
        printf '%s\\n' '${volume}'
        exit 0
        ;;
      *)
        printf '%s\\n' '${volume}'
        exit 0
        ;;
    esac
    ;;
  'image inspect')
    if [ "$mode" = fallback ] && [ "$3" = 'octopus-connector-git:latest' ]; then exit 0; fi
    echo "Error: No such image: $3" >&2
    exit 1
    ;;
  'run --rm')
    case " $* " in
      *" ${DESKTOP_IMAGE} "*)
        if [ "$mode" = primary ]; then exit 0; fi
        echo "Unable to find image '${DESKTOP_IMAGE}' locally" >&2
        exit 125
        ;;
      *" octopus-connector-git:latest "*)
        if [ "$mode" = fallback ]; then exit 0; fi
        echo "Unable to find image 'octopus-connector-git:latest' locally" >&2
        exit 125
        ;;
    esac
    exit 1
    ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });

  // 1) 工作区卷不存在：跳过清理，不启动容器也不查宿主机挂载点
  writeFileSync(logFile, '');
  writeFileSync(modeFile, 'no-volume');
  await createDesktops({ instance: dir, database, docker: fakeDocker }).removeWorkspace(id);
  const noVolumeLog = readFileSync(logFile, 'utf8');
  assert.doesNotMatch(noVolumeLog, /run --rm/);
  assert.doesNotMatch(noVolumeLog, /volume inspect/);

  // 2) 存在同名但非本库标签的卷：直接拒绝，不启动清理容器
  writeFileSync(logFile, '');
  writeFileSync(modeFile, 'unowned');
  await assert.rejects(
    createDesktops({ instance: dir, database, docker: fakeDocker }).removeWorkspace(id),
    /工作区卷不属于当前数据库/,
  );
  const unownedLog = readFileSync(logFile, 'utf8');
  assert.doesNotMatch(unownedLog, /run --rm/);
  assert.doesNotMatch(unownedLog, /volume inspect/);

  const desktops = createDesktops({ instance: dir, database, docker: fakeDocker });

  // 3) 主镜像 octopus-desktop:1 可用：经统一参数直接清理，不探测辅助镜像也不查宿主机挂载点
  writeFileSync(logFile, '');
  writeFileSync(modeFile, 'primary');
  await desktops.removeWorkspace(id);
  const primaryLog = readFileSync(logFile, 'utf8');
  assert.match(primaryLog, new RegExp(`--entrypoint sh ${DESKTOP_IMAGE} -ec [\\s\\S]* sh ${key}`));
  assert.doesNotMatch(primaryLog, /image inspect/);
  assert.doesNotMatch(primaryLog, /volume inspect/);

  // 4) 缺少 octopus-desktop:1 但本机已有辅助镜像：自动回退本地辅助镜像清理
  writeFileSync(logFile, '');
  writeFileSync(modeFile, 'fallback');
  await desktops.removeWorkspace(id);
  const fallbackLog = readFileSync(logFile, 'utf8');
  assert.match(fallbackLog, new RegExp(`--entrypoint sh octopus-connector-git:latest -ec [\\s\\S]* sh ${key}`));
  assert.doesNotMatch(fallbackLog, /volume inspect/);

  // 5) 所有可用镜像都缺失：抛出清晰可执行的缺镜像错误
  writeFileSync(logFile, '');
  writeFileSync(modeFile, 'none');
  await assert.rejects(
    desktops.removeWorkspace(id),
    /desktop 镜像 octopus-desktop:1 未准备，请管理员运行 pnpm desktop-image/,
  );
  assert.doesNotMatch(readFileSync(logFile, 'utf8'), /volume inspect/);
});
