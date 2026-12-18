import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createApps } from './apps.ts';
import { createAuth, openPasswords } from './auth.ts';
import { createConnectors, registerConnectors } from './connector.ts';
import { credentialReader, openCredentialSecrets } from './credential.ts';
import { createHttpConnector } from './http-connector.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import {
  computeConnectorSourceHash,
  createManagedConnectors,
  dockerManagedConnectorRuntime,
  managedConnectorSpec,
  resolveDockerBinary,
  type ManagedConnectorRuntime,
  type ManagedConnectorView,
} from './managed-connectors.ts';
import { createMcpConnector } from './mcp-connector.ts';
import { createTurns } from './runner.ts';
import { openStore } from './store.ts';
import { callAs as callCatalogAs, failed, ok } from './testing.ts';

const GIT_SERVER = resolve(import.meta.dirname, '../../../connectors/git/server.mjs');
const SSH_SERVER = resolve(import.meta.dirname, '../../../connectors/ssh/server.mjs');

function localProcessRuntime(workspacesRoot: string): ManagedConnectorRuntime & { children: Map<string, ChildProcess>; stopCalls: string[] } {
  const children = new Map<string, ChildProcess>();
  const stopCalls: string[] = [];
  return {
    children,
    stopCalls,
    async start({ name, socketPath, workspaceToken }) {
      const entry = name === 'git' ? GIT_SERVER : name === 'ssh' ? SSH_SERVER : '';
      if (!entry) throw new Error(`未知测试连接器：${name}`);
      const child = spawn(process.execPath, [entry], {
        env: { ...process.env, WORKSPACES_ROOT: workspacesRoot, SOCKET_PATH: socketPath },
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      children.set(name, child);
      const exited = new Promise<number | null>(resolveExit => {
        child.once('exit', code => {
          children.delete(name);
          resolveExit(code);
        });
      });
      child.stdin.end(`${workspaceToken}\n`);
      return { exited };
    },
    async stop({ name }) {
      stopCalls.push(name);
      const child = children.get(name);
      children.delete(name);
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await once(child, 'exit');
      }
    },
  };
}

function setupWorld(
  t: test.TestContext,
  customRuntime?: ManagedConnectorRuntime,
  options?: { ensureWorkspaceVolume?: () => Promise<void>; log?: { write: (level: 'info' | 'warn' | 'error', source: string, message: string) => void } },
) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-managed-conn-'));
  const workspacesRoot = join(dir, 'workspaces');
  const workerKey = 'worker-a';
  const workerDir = join(workspacesRoot, workerKey);
  mkdirSync(workerDir, { recursive: true });

  const store = openStore(':memory:');
  const secrets = openCredentialSecrets(dir);
  const passwords = openPasswords(dir);
  const auth = createAuth({ passwords });
  const runtime = customRuntime ?? localProcessRuntime(workspacesRoot);
  const turns = createTurns(store);

  const managed = createManagedConnectors({
    stateDir: dir,
    store,
    http: () => http,
    apps: () => apps,
    mailbox: () => mailbox,
    log: options?.log,
    runtime,
    ensureWorkspaceVolume: options?.ensureWorkspaceVolume,
    readyTimeoutMs: 5_000,
    readyPollMs: 40,
  });

  const http = createHttpConnector({
    read: credentialReader(store, secrets, ['token', 'password', 'headers', 'key']),
    resolveManagedSocket: name => managed.resolveSocket(name),
    managedWorkspaceToken: name => managed.workspaceToken(name),
    ensureWorkspace: async () => workerKey,
  });

  const connectors = createConnectors([
    { program: http, source: 'builtin' },
    { program: createMcpConnector({ read: credentialReader(store, secrets, ['token', 'headers']) }), source: 'builtin' },
  ]);
  const apps = createApps({ store, connectors, managedConnectors: managed, cmds: () => daemon.cmds() });
  const mailbox = createMailbox({ store, turns, readOnly: apps.readOnly, resolveTarget: apps.resolveTarget });
  const daemon = createDaemon({
    auth, mailbox, turns, dynamic: apps.dynamic, enabled: apps.enabled, disabledReason: apps.disabledReason,
    visible: apps.visible, discoverScope: apps.discoverScope, version: apps.version,
  });
  apps.register(daemon.register, mailbox);
  registerConnectors(daemon.register, { connectors, apps, store, mailbox, cmds: daemon.cmds, managed });

  t.after(async () => {
    await managed.stopAll();
    await http.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const callAs = (caller: string) => {
    const exec = callCatalogAs(daemon.catalog, caller);
    return (name: string, args: Record<string, unknown> = {}) => exec(name, args);
  };
  const user = callAs('user:admin');

  return { dir, workspacesRoot, workerDir, store, managed, http, apps, daemon, user, callAs, runtime };
}

test('官方托管连接器目录、安全拦截与未启动限制', async t => {
  const { user } = setupWorld(t);

  // 不含 include_builtin 时不返回官方托管连接器
  const plain = ok(await user('connector.list')) as { connectors: { name: string }[] };
  assert.deepEqual(plain.connectors, []);

  // include_builtin: true 返回 git 与 ssh（默认 stopped，无 spec/端口/socket 路径）
  const withBuiltin = ok(await user('connector.list', { include_builtin: true })) as {
    connectors: { name: string; builtin: boolean; managed: boolean; state: string; spec?: string; capabilities: string[] }[];
  };
  const managedItems = withBuiltin.connectors.filter(c => c.managed);
  assert.deepEqual(managedItems.map(c => [c.name, c.builtin, c.state]), [
    ['git', true, 'stopped'],
    ['ssh', true, 'stopped'],
  ]);
  for (const item of managedItems) {
    assert.equal(item.spec, undefined);
    assert.ok(item.capabilities.length > 0);
  }

  // 安全硬红线：外部 connector.read / connector.install 严禁传入 unix: / http+unix:// / 宿主机 .sock 路径
  for (const badSpec of ['unix:git', 'unix:/tmp/git.sock', 'http+unix://%2Ftmp%2Fgit.sock/openapi.json', '/var/run/docker.sock']) {
    assert.equal(failed(await user('connector.read', { spec: badSpec })).code, 'INVALID_ARGUMENTS');
    assert.equal(failed(await user('connector.install', { name: 'evil', spec: badSpec })).code, 'INVALID_ARGUMENTS');
  }

  // 禁止占用官方连接器名称安装，禁止更新或卸载官方连接器
  assert.equal(failed(await user('connector.install', { name: 'git', spec: 'http://127.0.0.1:1/openapi.json' })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user('connector.update', { name: 'git' })).code, 'FORBIDDEN');
  assert.equal(failed(await user('connector.uninstall', { name: 'git' })).code, 'FORBIDDEN');

  // 未启动时不能创建引用该官方连接器的应用
  assert.equal(failed(await user('app.add', { name: 'my_git', connector: 'git', config: {} })).code, 'INVALID_ARGUMENTS');
});

test('git 官方连接器 UDS 启动、无 base_url 创建应用、真实调用与停止保留应用', async t => {
  const { dir, workspacesRoot, workerDir, store, user, callAs } = setupWorld(t);

  // 初始化一个真实 git 仓库到 worker 工作区与 .git-data 元数据目录
  const repoDir = join(workerDir, 'demo');
  const repoData = join(workspacesRoot, '.git-data', 'worker-a', createHash('sha256').update('demo').digest('hex'));
  const gitMeta = join(repoData, 'repo');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(repoData, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', `--separate-git-dir=${gitMeta}`], { cwd: repoDir });
  rmSync(join(repoDir, '.git'), { force: true });
  writeFileSync(join(repoData, 'remote'), 'https://example.test/acme/demo.git');
  writeFileSync(join(repoDir, 'README.md'), 'hello\n');

  // 启动 git 官方连接器
  const started = ok(await user('connector.start', { name: 'git' })) as {
    name: string; state: string; spec?: string; cmds: { name: string }[]; options_schema: { fields?: { name: string }[] };
  };
  assert.equal(started.name, 'git');
  assert.equal(started.state, 'running');
  assert.equal(started.spec, undefined);
  assert.ok(started.cmds.some(c => c.name === 'git.status'));
  assert.equal(started.options_schema.fields?.some(f => f.name === 'base_url'), false);

  const socketPath = join(dir, 'connectors', 'git.sock');
  assert.equal(existsSync(socketPath), true);
  assert.equal(lstatSync(socketPath).isSocket(), true);
  assert.equal(lstatSync(socketPath).mode & 0o777, 0o600);

  // 不填 base_url 直接创建应用
  const app = ok(await user('app.add', { name: 'my_git', connector: 'git', config: {}, cmds: ['git.status'] })) as { name: string; connector: string };
  assert.equal(app.name, 'my_git');
  assert.equal(app.connector, 'git');

  // 给项目与 worker 授权后，真实经 UDS 调用 git.status
  store.addChannel({ id: 'ch1', project: 'acme', name: 'main', created_at: '2026-12-07T00:00:00.000Z' });
  store.setProjectApps('acme', ['my_git']);
  const workerAddr = 'w1.ch1.local';
  store.addAgent({
    address: workerAddr, channel: 'ch1', role: 'worker', session_id: '', model: null,
    grants: ['git'], targets: ['app:my_git'], failures: 0, retries: 0, paused_report: null,
    created_at: '2026-12-07T00:00:00.000Z', stopped_at: null, sweep_failed_at: null,
  });
  const worker = callAs(workerAddr);

  const statusRes = ok(await worker('git.status', { host: 'my_git', dir: 'demo' })) as { status: number; body: { stdout: string; exit_code: number } };
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.exit_code, 0);
  assert.match(statusRes.body.stdout, /README\.md/);

  // 停止 git 连接器：清理 socket、状态变 stopped、保留 my_git 应用
  const stopped = ok(await user('connector.stop', { name: 'git' })) as { state: string; used_by: string[] };
  assert.equal(stopped.state, 'stopped');
  assert.deepEqual(stopped.used_by, ['my_git']);
  assert.equal(existsSync(socketPath), false);
  assert.ok(store.getApp('my_git'), '停止连接器不得删除用户已创建的应用');

  // 停止期间调用失败
  assert.equal(failed(await worker('git.status', { host: 'my_git', dir: 'demo' })).code, 'EXECUTION_FAILED');

  // 再次启动后原有应用立即恢复可用
  ok(await user('connector.start', { name: 'git' }));
  const resumed = ok(await worker('git.status', { host: 'my_git', dir: 'demo' })) as { status: number; body: { exit_code: number } };
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.exit_code, 0);
});

test('ssh 官方连接器 UDS 启停与 stopAll 优雅清理', async t => {
  const { dir, managed, user } = setupWorld(t);
  const started = ok(await user('connector.start', { name: 'ssh' })) as {
    name: string; state: string; cmds: { name: string }[]; options_schema: { fields?: { name: string }[] };
  };
  assert.equal(started.state, 'running');
  assert.ok(started.cmds.some(c => c.name === 'ssh.exec'));
  assert.equal(started.options_schema.fields?.some(f => f.name === 'base_url'), false);

  const socketPath = join(dir, 'connectors', 'ssh.sock');
  assert.equal(existsSync(socketPath), true);

  await managed.stopAll();
  assert.equal(managed.getState('ssh'), 'stopped');
  assert.equal(existsSync(socketPath), false);
});

test('启动失败时回滚停止容器并保持 stopped 状态', async t => {
  const stops: string[] = [];
  const failingRuntime: ManagedConnectorRuntime = {
    async start() {
      return { exited: Promise.resolve(1) };
    },
    async stop({ name }) {
      stops.push(name);
    },
  };
  const { managed, user } = setupWorld(t, failingRuntime);
  assert.equal(failed(await user('connector.start', { name: 'git' })).code, 'EXECUTION_FAILED');
  assert.equal(managed.getState('git'), 'stopped');
  assert.deepEqual(stops, ['git']);
});

test('dockerManagedConnectorRuntime 使用私有 tmpfs 与 docker exec 桥接跨内核 UDS 并在 stop 时清理', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-docker-uds-bridge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 模拟容器内 /run/octopus/git.sock 上的 HTTP 服务
  const containerSock = join(dir, 'container-git.sock');
  const upstream = createHttpServer((req, res) => {
    if (req.url === '/openapi.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ openapi: '3.1.0', ok: true }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolveListen => upstream.listen(containerSock, resolveListen));
  t.after(() => new Promise<void>(resolveClose => upstream.close(() => resolveClose())));

  const argsLog = join(dir, 'docker-args.jsonl');
  const fakeDocker = join(dir, 'fake-docker.mjs');
  writeFileSync(fakeDocker, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n');
const cmd = args[0];
if (cmd === 'rm') {
  process.exit(0);
}
if (cmd === 'run') {
  // 保持容器进程存活直到收到 SIGTERM
  process.stdin.resume();
  const timer = setInterval(() => {}, 10000);
  process.on('SIGTERM', () => { clearInterval(timer); process.exit(0); });
  process.on('SIGINT', () => { clearInterval(timer); process.exit(0); });
} else if (cmd === 'exec') {
  const nodeIdx = args.indexOf('node');
  const script = args[nodeIdx + 2];
  const targetSock = args[nodeIdx + 3] === '/run/octopus/git.sock' ? ${JSON.stringify(containerSock)} : args[nodeIdx + 3];
  const child = spawn(process.execPath, ['-e', script, targetSock], { stdio: 'inherit' });
  child.on('exit', code => process.exit(code ?? 0));
} else {
  process.exit(1);
}
`);
  chmodSync(fakeDocker, 0o755);

  const socketDir = join(dir, 'connectors');
  const socketPath = join(socketDir, 'git.sock');
  const runtime = dockerManagedConnectorRuntime({ docker: fakeDocker, instanceTagValue: 'testinst' });
  const spec = managedConnectorSpec('git')!;
  const containerName = 'octopus-managed-connector-testinst-git';

  await runtime.start({
    name: 'git',
    spec,
    image: spec.defaultImage,
    customImage: true,
    socketDir,
    socketPath,
    containerSocketPath: '/run/octopus/git.sock',
    workspaceVolume: 'octopus-ws-test',
    workspaceToken: 'synthetic-token-1234',
    containerName,
  });
  t.after(async () => {
    if (existsSync(fakeDocker)) await runtime.stop({ name: 'git', containerName, socketPath }).catch(() => {});
  });

  // 校验宿主机 socket 存在且权限 0600
  assert.equal(existsSync(socketPath), true);
  assert.equal(lstatSync(socketPath).isSocket(), true);
  assert.equal(lstatSync(socketPath).mode & 0o777, 0o600);

  // 通过宿主机 UDS 发 HTTP 请求，经 docker exec 桥接到达容器内 UDS
  const reply = await new Promise<{ status: number; body: { openapi: string; ok: boolean } }>((resolveReq, rejectReq) => {
    const req = httpRequest({ socketPath, path: '/openapi.json', method: 'GET' }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolveReq({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', rejectReq);
    req.end();
  });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, { openapi: '3.1.0', ok: true });

  // stop 后清理宿主机 socket 与容器
  await runtime.stop({ name: 'git', containerName, socketPath });
  assert.equal(existsSync(socketPath), false);

  const invocations = readFileSync(argsLog, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
  const runCall = invocations.find(a => a[0] === 'run');
  assert.ok(runCall, '应调用 docker run');
  assert.ok(runCall.includes('/run/octopus:rw,noexec,nosuid,size=16m,mode=0700,uid=1000'), '容器 /run/octopus 应使用私有 tmpfs');
  assert.ok(runCall.includes('/tmp:rw,noexec,nosuid,size=64m'), '容器 /tmp 应保持 noexec tmpfs');
  assert.equal(runCall.includes('-v'), false, '不应使用 -v 跨内核挂载宿主机 socket 目录');
  assert.equal(runCall.includes('-p') || runCall.includes('--publish'), false, '严禁暴露宿主机端口');
  const execCall = invocations.find(a => a[0] === 'exec');
  assert.ok(execCall, '应通过 docker exec 桥接 UDS');
  assert.equal(execCall[1], '-i');
  assert.equal(execCall[2], '-u');
  assert.equal(execCall[3], '1000');
  assert.equal(execCall[4], containerName);
  assert.ok(invocations.filter(a => a[0] === 'rm' && a[2] === containerName).length >= 2, '启停均应清理容器');
});

test('启动 git/ssh 前必先调用 ensureWorkspaceVolume', async t => {
  const events: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'octopus-managed-vol-'));
  const workspacesRoot = join(dir, 'workspaces');
  mkdirSync(join(workspacesRoot, 'worker-a'), { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const base = localProcessRuntime(workspacesRoot);
  const trackingRuntime: ManagedConnectorRuntime = {
    async start(input) {
      events.push(`runtime.start:${input.name}`);
      return base.start(input);
    },
    stop: input => base.stop(input),
  };

  const { user } = setupWorld(t, trackingRuntime, {
    async ensureWorkspaceVolume() {
      events.push('ensureWorkspaceVolume');
    },
  });

  ok(await user('connector.start', { name: 'git' }));
  ok(await user('connector.start', { name: 'ssh' }));
  assert.deepEqual(events, [
    'ensureWorkspaceVolume',
    'runtime.start:git',
    'ensureWorkspaceVolume',
    'runtime.start:ssh',
  ]);
});

test('旧库存在同名 http:// 记录时未启动必拦截，启动覆写后触发 reconcileConnector 清理旧规则与待审批', async t => {
  const { store, user, callAs } = setupWorld(t);
  const at = '2026-12-07T00:00:00.000Z';

  // 预置旧库中手工安装的 http:// git 连接器、应用、规则与待审批
  store.addConnector({
    name: 'git',
    spec: 'http://127.0.0.1:8789/openapi.json',
    protocol: 'http',
    version: '0.9.0',
    description: 'legacy http git',
    options_schema: {
      auth: { mode: 'optional', types: ['token'] },
      fields: [{ name: 'base_url', label: '服务地址', type: 'url', required: true, default: 'http://127.0.0.1:8789' }],
    },
    created_at: at,
    updated_at: at,
    read_at: at,
  });
  store.putConnectorCmd({
    name: 'git.status',
    connector: 'git',
    description: '查看状态',
    input_schema: { type: 'object', properties: { dir: { type: 'string' } }, required: ['dir'] },
    op: 'GET /status',
    supported: true,
    read_only: true,
    canvas_readable: false,
  });
  store.putConnectorCmd({
    name: 'git.legacy_removed',
    connector: 'git',
    description: '旧版待移除指令',
    input_schema: { type: 'object', properties: { dir: { type: 'string' } }, required: ['dir'] },
    op: 'POST /legacy',
    supported: true,
    read_only: false,
    canvas_readable: false,
  });
  store.addApp({
    name: 'my_git',
    connector: 'git',
    kind: 'connector',
    credential: null,
    config: { base_url: 'http://127.0.0.1:8789' },
    enabled: true,
    created_at: at,
    updated_at: at,
  });
  store.setAppCmds('my_git', [
    { cmd: 'git.status', enabled: true },
    { cmd: 'git.legacy_removed', enabled: true },
  ]);
  store.addChannel({ id: 'ch1', project: 'acme', name: 'main', created_at: at });
  store.setProjectApps('acme', ['my_git']);
  const workerAddr = 'w1.ch1.local';
  store.addAgent({
    address: workerAddr, channel: 'ch1', role: 'worker', session_id: '', model: null,
    grants: ['git'], targets: ['app:my_git'], failures: 0, retries: 0, paused_report: null,
    created_at: at, stopped_at: null, sweep_failed_at: null,
  });
  const targetRule = store.addRule({
    scope: 'all',
    project: null,
    cmd: 'git.status',
    target_id: 'app:my_git',
    created_from: null,
    created_at: at,
  });
  const cmdRule = store.addRule({
    scope: 'all',
    project: null,
    cmd: 'git.legacy_removed',
    target_id: null,
    created_from: null,
    created_at: at,
  });
  const pending = store.insert({
    project: 'acme',
    channel: 'ch1',
    from: workerAddr,
    to: 'user',
    kind: 'call',
    body: JSON.stringify({ arguments: { host: 'my_git', dir: 'demo' } }),
    status: 'done',
    request_id: 'req-legacy-1',
    chain_id: null,
    hops: 0,
    cmd: 'git.legacy_removed',
    target: 'my_git',
    credential_id: 'app:my_git',
    state: 'waiting',
    created_at: at,
  });

  // 1. 未启动托管连接器时，即使旧库存在 http:// 记录也必须拦截
  const worker = callAs(workerAddr);
  const blocked = failed(await worker('git.status', { host: 'my_git', dir: 'demo' }));
  assert.equal(blocked.code, 'EXECUTION_FAILED');
  assert.match(blocked.message, /未启动/);

  // 2. 启动托管连接器覆写为 unix:git 后，旧规则与待审批均被对账清理
  ok(await user('connector.start', { name: 'git' }));
  assert.equal(store.getConnector('git')?.spec, 'unix:git');
  assert.equal(store.listRules().some(r => r.id === targetRule.id), false, '目标地址/契约变化应清理旧目标规则');
  assert.equal(store.listRules().some(r => r.id === cmdRule.id), false, '移除的旧指令规则应被清理');
  assert.equal(store.get(pending.id)?.state, 'result', '旧待审批应在对账后结束等待态');
  assert.equal(store.get(pending.id)?.outcome, 'expired', '旧待审批应在对账后标记为 expired');
});

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function writeFakeDocker(
  dir: string,
  argsLog: string,
  behavior: {
    inspectCode?: number;
    inspectStdout?: string;
    inspectStderr?: string;
    buildCode?: number;
    buildStderr?: string;
    buildIid?: string;
    buildHang?: boolean;
    buildStartedFile?: string;
    runExitCode?: number;
    runStderr?: string;
    rmCode?: number;
    rmStderr?: string;
  },
) {
  const fakeDocker = join(dir, 'fake-docker.mjs');
  writeFileSync(fakeDocker, `#!${process.execPath}
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n');
const cmd = args[0];
if (cmd === 'image' && args[1] === 'inspect') {
  if (${JSON.stringify(behavior.inspectStdout ?? '')}) process.stdout.write(${JSON.stringify(behavior.inspectStdout ?? '')});
  if (${JSON.stringify(behavior.inspectStderr ?? '')}) process.stderr.write(${JSON.stringify(behavior.inspectStderr ?? '')});
  process.exit(${behavior.inspectCode ?? 0});
}
if (cmd === 'build') {
  const startedFile = ${JSON.stringify(behavior.buildStartedFile ?? '')};
  if (startedFile) writeFileSync(startedFile, String(process.pid));
  if (${JSON.stringify(behavior.buildHang ?? false)}) {
    const timer = setInterval(() => {}, 10000);
    process.on('SIGTERM', () => { clearInterval(timer); process.exit(143); });
    process.on('SIGINT', () => { clearInterval(timer); process.exit(130); });
  } else {
    if (${JSON.stringify(behavior.buildStderr ?? '')}) process.stderr.write(${JSON.stringify(behavior.buildStderr ?? '')});
    const code = ${behavior.buildCode ?? 0};
    const iid = ${JSON.stringify(behavior.buildIid ?? 'sha256:fakebuilt0001')};
    const iidIdx = args.indexOf('--iidfile');
    if (code === 0 && iidIdx !== -1 && args[iidIdx + 1] && iid) {
      writeFileSync(args[iidIdx + 1], iid + '\\n');
    }
    process.exit(code);
  }
} else if (cmd === 'rm') {
  if (${JSON.stringify(behavior.rmStderr ?? '')}) process.stderr.write(${JSON.stringify(behavior.rmStderr ?? '')});
  process.exit(${behavior.rmCode ?? 0});
} else if (cmd === 'run') {
  if (${JSON.stringify(behavior.runStderr ?? '')}) process.stderr.write(${JSON.stringify(behavior.runStderr ?? '')});
  const exitCode = ${JSON.stringify(behavior.runExitCode ?? null)};
  if (exitCode !== null) {
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(exitCode));
    setTimeout(() => process.exit(exitCode), 20);
  } else {
    process.stdin.resume();
    const timer = setInterval(() => {}, 10000);
    process.on('SIGTERM', () => { clearInterval(timer); process.exit(0); });
    process.on('SIGINT', () => { clearInterval(timer); process.exit(0); });
  }
} else {
  process.exit(0);
}
`);
  chmodSync(fakeDocker, 0o755);
  return fakeDocker;
}

test('内置镜像缺失时自动按源码哈希执行 docker build 并以镜像 ID 启动容器（git 与 ssh）', async t => {
  for (const name of ['git', 'ssh'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `oct-ab-${name}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const argsLog = join(dir, 'docker-args.jsonl');
    const builtId = `sha256:built-${name}-1111`;
    const fakeDocker = writeFakeDocker(dir, argsLog, {
      inspectCode: 1,
      inspectStderr: `Error: No such image: octopus-connector-${name}:latest\n`,
      buildCode: 0,
      buildIid: builtId,
    });
    const logs: { level: string; source: string; message: string }[] = [];
    const runtime = dockerManagedConnectorRuntime({
      docker: fakeDocker,
      instanceTagValue: 'testinst',
      repoRoot: REPO_ROOT,
      log: { write: (level, source, message) => { logs.push({ level, source, message }); } },
    });
    const spec = managedConnectorSpec(name)!;
    const expectedHash = computeConnectorSourceHash(REPO_ROOT, spec.build!.sourceFiles)!;
    const socketDir = join(dir, 'connectors');
    const socketPath = join(socketDir, `${name}.sock`);
    const containerName = `octopus-managed-connector-testinst-${name}`;

    await runtime.start({
      name,
      spec,
      image: spec.defaultImage,
      customImage: false,
      socketDir,
      socketPath,
      containerSocketPath: `/run/octopus/${name}.sock`,
      workspaceVolume: 'octopus-ws-test',
      workspaceToken: 'tok-missing-test',
      containerName,
    });
    // 等待异步拉起的 fake docker run 完成参数落盘再停止清理
    const deadline = Date.now() + 3_000;
    let calls: string[][] = [];
    while (Date.now() < deadline) {
      calls = readFileSync(argsLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as string[]);
      if (calls.some(c => c[0] === 'run')) break;
      await new Promise(r => setTimeout(r, 25));
    }
    await runtime.stop({ name, containerName, socketPath });

    const buildCall = calls.find(c => c[0] === 'build');
    assert.ok(buildCall, `${name} 缺失镜像时应调用 docker build`);
    const iidIdx = buildCall.indexOf('--iidfile');
    assert.ok(iidIdx !== -1 && buildCall[iidIdx + 1], 'docker build 应传入 --iidfile');
    const iidPath = buildCall[iidIdx + 1];
    assert.equal(existsSync(iidPath), false, '临时 iidfile 构建后应被清理');
    assert.deepEqual(buildCall, [
      'build',
      '--iidfile',
      iidPath,
      '--label',
      `octopus.source_hash=${expectedHash}`,
      '-f',
      resolve(REPO_ROOT, spec.build!.dockerfile),
      '-t',
      spec.defaultImage,
      resolve(REPO_ROOT, spec.build!.context),
    ]);
    const runCall = calls.find(c => c[0] === 'run');
    assert.ok(runCall, `${name} 构建后应执行 docker run`);
    assert.equal(runCall[runCall.length - 1], builtId, `${name} 应以构建产出的不可变镜像 ID 启动而非可变标签`);
    assert.ok(logs.some(l => l.level === 'info' && l.message.includes(`正在构建官方连接器 ${name} 镜像`)));
  }
});

test('内置镜像 source_hash 标签过期时自动重建，匹配时跳过构建并以已校验镜像 ID 启动', async t => {
  const spec = managedConnectorSpec('git')!;
  const currentHash = computeConnectorSourceHash(REPO_ROOT, spec.build!.sourceFiles)!;

  // 1. 标签过期触发重建
  {
    const dir = mkdtempSync(join(tmpdir(), 'octopus-autobuild-stale-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const argsLog = join(dir, 'docker-args.jsonl');
    const fakeDocker = writeFakeDocker(dir, argsLog, {
      inspectCode: 0,
      inspectStdout: 'sha256:stale-old-id\nold-stale-hash\n',
      buildCode: 0,
      buildIid: 'sha256:rebuilt-fresh-id',
    });
    const runtime = dockerManagedConnectorRuntime({ docker: fakeDocker, instanceTagValue: 'testinst', repoRoot: REPO_ROOT });
    const socketDir = join(dir, 'connectors');
    const socketPath = join(socketDir, 'git.sock');
    const containerName = 'octopus-managed-connector-testinst-git';
    await runtime.start({
      name: 'git', spec, image: spec.defaultImage, customImage: false,
      socketDir, socketPath, containerSocketPath: '/run/octopus/git.sock',
      workspaceVolume: 'octopus-ws-test', workspaceToken: 'tok-stale', containerName,
    });
    await runtime.stop({ name: 'git', containerName, socketPath });
    const calls = readFileSync(argsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]);
    assert.ok(calls.some(c => c[0] === 'build' && c.includes(`octopus.source_hash=${currentHash}`)), '过期标签应触发重建');
    const runCall = calls.find(c => c[0] === 'run');
    assert.equal(runCall?.[runCall.length - 1], 'sha256:rebuilt-fresh-id', '重建后应以新镜像 ID 启动');
  }

  // 2. 标签匹配跳过构建，仍以 inspect 返回的镜像 ID 启动
  {
    const dir = mkdtempSync(join(tmpdir(), 'octopus-autobuild-fresh-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const argsLog = join(dir, 'docker-args.jsonl');
    const fakeDocker = writeFakeDocker(dir, argsLog, {
      inspectCode: 0,
      inspectStdout: `sha256:verified-existing-id\n${currentHash}\n`,
    });
    const runtime = dockerManagedConnectorRuntime({ docker: fakeDocker, instanceTagValue: 'testinst', repoRoot: REPO_ROOT });
    const socketDir = join(dir, 'connectors');
    const socketPath = join(socketDir, 'git.sock');
    const containerName = 'octopus-managed-connector-testinst-git';
    await runtime.start({
      name: 'git', spec, image: spec.defaultImage, customImage: false,
      socketDir, socketPath, containerSocketPath: '/run/octopus/git.sock',
      workspaceVolume: 'octopus-ws-test', workspaceToken: 'tok-fresh', containerName,
    });
    await runtime.stop({ name: 'git', containerName, socketPath });
    const calls = readFileSync(argsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]);
    assert.equal(calls.some(c => c[0] === 'build'), false, '标签匹配时应跳过 docker build');
    const runCall = calls.find(c => c[0] === 'run');
    assert.ok(runCall, '标签匹配时仍应启动容器');
    assert.equal(runCall[runCall.length - 1], 'sha256:verified-existing-id', '命中缓存镜像时应以 inspect 返回的不可变镜像 ID 启动');
  }
});

test('设置 OCTOPUS_GIT_IMAGE / OCTOPUS_SSH_IMAGE 覆盖镜像时跳过自动构建', async t => {
  const prevGit = process.env.OCTOPUS_GIT_IMAGE;
  process.env.OCTOPUS_GIT_IMAGE = 'custom.registry/git:v9';
  t.after(() => {
    if (prevGit === undefined) delete process.env.OCTOPUS_GIT_IMAGE;
    else process.env.OCTOPUS_GIT_IMAGE = prevGit;
  });

  const seen: { image: string; customImage?: boolean }[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'octopus-custom-img-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const argsLog = join(dir, 'docker-args.jsonl');
  const fakeDocker = writeFakeDocker(dir, argsLog, {
    inspectCode: 1,
    inspectStderr: 'Error: No such image\n',
  });
  const dockerDriver = dockerManagedConnectorRuntime({ docker: fakeDocker, instanceTagValue: 'testinst', repoRoot: REPO_ROOT });
  const wrappingRuntime: ManagedConnectorRuntime = {
    async start(input) {
      seen.push({ image: input.image, customImage: input.customImage });
      await dockerDriver.start(input);
      // 模拟启动后立即可停止，验证 docker 调用序列
      return { exited: Promise.resolve(1) };
    },
    stop: input => dockerDriver.stop(input),
  };

  const { user } = setupWorld(t, wrappingRuntime);
  failed(await user('connector.start', { name: 'git' }));
  assert.deepEqual(seen, [{ image: 'custom.registry/git:v9', customImage: true }]);
  const calls = readFileSync(argsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]);
  assert.equal(calls.some(c => c[0] === 'image' && c[1] === 'inspect'), false, '自定义镜像不应执行 image inspect');
  assert.equal(calls.some(c => c[0] === 'build'), false, '自定义镜像不应执行 docker build');
  assert.ok(calls.some(c => c[0] === 'run' && c.includes('custom.registry/git:v9')), '应直接使用自定义镜像启动');
});

test('Docker 不可用时快速失败且不尝试 docker build', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-docker-down-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const argsLog = join(dir, 'docker-args.jsonl');
  const fakeDocker = writeFakeDocker(dir, argsLog, {
    inspectCode: 1,
    inspectStderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n',
  });
  const logs: { level: string; source: string; message: string }[] = [];
  const runtime = dockerManagedConnectorRuntime({
    docker: fakeDocker,
    instanceTagValue: 'testinst',
    repoRoot: REPO_ROOT,
    log: { write: (level, source, message) => { logs.push({ level, source, message }); } },
  });
  const { managed, user } = setupWorld(t, runtime, {
    log: { write: (level, source, message) => { logs.push({ level, source, message }); } },
  });

  const err = failed(await user('connector.start', { name: 'git' }));
  assert.equal(err.code, 'EXECUTION_FAILED');
  assert.match(err.message, /容器运行环境不可用/);
  assert.equal(managed.getState('git'), 'stopped');

  const calls = readFileSync(argsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]);
  assert.equal(calls.some(c => c[0] === 'build'), false, 'Docker 不可用时不得尝试构建镜像');
  assert.equal(calls.some(c => c[0] === 'run'), false, 'Docker 不可用时不得尝试启动容器');
  assert.ok(logs.some(l => l.level === 'error' && l.message.includes('Cannot connect to the Docker daemon')));
});

test('docker build 与 docker run 失败均记录脱敏 ERROR 日志、回滚状态并返回区分错误', async t => {
  // 1. docker build 失败：记录脱敏 stderr，不泄露 Bearer 令牌，回滚为 stopped
  {
    const dir = mkdtempSync(join(tmpdir(), 'octopus-build-fail-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const argsLog = join(dir, 'docker-args.jsonl');
    const fakeDocker = writeFakeDocker(dir, argsLog, {
      inspectCode: 1,
      inspectStderr: 'Error: No such image\n',
      buildCode: 1,
      buildStderr: 'ERROR: failed to solve: GET https://r2.example.com/pkg.apk?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef987654 Authorization: Bearer super-secret-build-token failed fetch\n',
    });
    const logs: { level: string; source: string; message: string }[] = [];
    const logger = { write: (level: 'info' | 'warn' | 'error', source: string, message: string) => { logs.push({ level, source, message }); } };
    const runtime = dockerManagedConnectorRuntime({ docker: fakeDocker, instanceTagValue: 'testinst', repoRoot: REPO_ROOT, log: logger });
    const { managed, user } = setupWorld(t, runtime, { log: logger });

    const err = failed(await user('connector.start', { name: 'git' }));
    assert.equal(err.code, 'EXECUTION_FAILED');
    assert.match(err.message, /镜像构建失败/);
    assert.equal(managed.getState('git'), 'stopped');
    assert.equal(existsSync(join(managed.socketsDir, 'git.sock')), false, '构建失败后不应残留 socket');

    const errorLogs = logs.filter(l => l.level === 'error');
    assert.equal(errorLogs.length, 1);
    assert.match(errorLogs[0].message, /镜像构建失败/);
    assert.match(errorLogs[0].message, /failed to solve/);
    assert.doesNotMatch(errorLogs[0].message, /super-secret-build-token/, '错误日志不得泄露 Bearer 令牌');
    assert.doesNotMatch(errorLogs[0].message, /X-Amz-Signature|deadbeef987654|r2\.example\.com/, '错误日志不得泄露带签名完整 URL');
    assert.match(errorLogs[0].message, /\[redacted-url\]/);
    assert.match(errorLogs[0].message, /\[REDACTED\]/);
  }

  // 2. docker run 提前退出：捕获脱敏 stderr（剥离工作区令牌、Bearer 与完整 URL），回滚为 stopped
  {
    const dir = mkdtempSync(join(tmpdir(), 'octopus-run-fail-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const spec = managedConnectorSpec('git')!;
    const currentHash = computeConnectorSourceHash(REPO_ROOT, spec.build!.sourceFiles)!;
    const argsLog = join(dir, 'docker-args.jsonl');
    // 让假 docker 把 stdin 收到的 workspaceToken 原样打到 stderr，验证脱敏必剥离
    const fakeDocker = join(dir, 'fake-docker-echo-token.mjs');
    writeFileSync(fakeDocker, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n');
if (args[0] === 'image' && args[1] === 'inspect') {
  process.stdout.write(${JSON.stringify(`sha256:verified-echo-id\n${currentHash}\n`)});
  process.exit(0);
}
if (args[0] === 'rm') process.exit(0);
if (args[0] === 'run') {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { stdin += chunk; });
  process.stdin.on('end', () => {
    process.stderr.write('container crash url=https://mirror.example.com/tar?X-Amz-Signature=cafebabe0011 token=' + stdin.trim() + ' Bearer leak-me-999\\n');
    process.exit(125);
  });
}
`);
    chmodSync(fakeDocker, 0o755);

    const logs: { level: string; source: string; message: string }[] = [];
    const logger = { write: (level: 'info' | 'warn' | 'error', source: string, message: string) => { logs.push({ level, source, message }); } };
    const runtime = dockerManagedConnectorRuntime({ docker: fakeDocker, instanceTagValue: 'testinst', repoRoot: REPO_ROOT, log: logger });
    const { managed, user } = setupWorld(t, runtime, { log: logger });

    const err = failed(await user('connector.start', { name: 'git' }));
    assert.equal(err.code, 'EXECUTION_FAILED');
    assert.match(err.message, /启动后意外退出/);
    assert.equal(managed.getState('git'), 'stopped');
    assert.equal(existsSync(join(managed.socketsDir, 'git.sock')), false, '启动失败后应清理 socket');

    const errorLogs = logs.filter(l => l.level === 'error');
    assert.equal(errorLogs.length, 1);
    assert.match(errorLogs[0].message, /container crash/);
    assert.doesNotMatch(errorLogs[0].message, /leak-me-999/, '错误日志不得泄露 Bearer 令牌');
    assert.doesNotMatch(errorLogs[0].message, /[0-9a-f]{64}/, '错误日志不得泄露 64 位十六进制工作区令牌');
    assert.doesNotMatch(errorLogs[0].message, /X-Amz-Signature|cafebabe0011|mirror\.example\.com/, '错误日志不得泄露带签名完整 URL');
    assert.match(errorLogs[0].message, /\[redacted-url\]/);
    assert.match(errorLogs[0].message, /\[REDACTED\]/);
  }
});

test('docker build 进行中调用 stop() 或 stopAll() 应立即取消构建且不再执行 docker run', async t => {
  for (const mode of ['stop', 'stopAll'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `octopus-cancel-${mode}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const argsLog = join(dir, 'docker-args.jsonl');
    const buildStartedFile = join(dir, 'build-started');
    const fakeDocker = writeFakeDocker(dir, argsLog, {
      inspectCode: 1,
      inspectStderr: 'Error: No such image\n',
      buildHang: true,
      buildStartedFile,
    });
    const runtime = dockerManagedConnectorRuntime({ docker: fakeDocker, instanceTagValue: 'testinst', repoRoot: REPO_ROOT });
    const { managed } = setupWorld(t, runtime);

    const startPromise = managed.start('git').then(
      () => ({ ok: true as const }),
      error => ({ ok: false as const, error }),
    );

    const waitDeadline = Date.now() + 3_000;
    while (!existsSync(buildStartedFile) && Date.now() < waitDeadline) {
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(existsSync(buildStartedFile), true, `${mode}: docker build 应已进入运行态`);

    const startedAt = Date.now();
    if (mode === 'stop') {
      await managed.stop('git');
    } else {
      await managed.stopAll();
    }
    const startResult = await startPromise;
    assert.ok(Date.now() - startedAt < 3_000, `${mode}: 取消进行中的构建应在短时间内完成`);
    assert.equal(startResult.ok, false, `${mode}: 被取消的 start 应返回失败`);
    assert.match(String((startResult as { error: Error }).error?.message ?? ''), /启动已取消/);
    assert.equal(managed.getState('git'), 'stopped');

    const calls = readFileSync(argsLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as string[]);
    assert.ok(calls.some(c => c[0] === 'build'), `${mode}: 应确实发起过 docker build`);
    assert.equal(calls.some(c => c[0] === 'run'), false, `${mode}: 取消构建后绝不得继续调用 docker run`);
  }
});

test('waitForOpenApi 启动期瞬态重试静默不写 http-connector ERROR，真正启动失败仍记录脱敏 ERROR', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-managed-quiet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(join(dir, 'octopus.sqlite'));
  t.after(() => store.close());
  const logs: { level: string; source: string; message: string }[] = [];
  const log = { write(level: string, source: string, message: string) { logs.push({ level, source, message }); } };

  // 1) 容器延迟 80ms 才监听 UDS，期间前几次探测连接失败不污染 ERROR 日志
  const servers = new Map<string, ReturnType<typeof createHttpServer>>();
  t.after(async () => {
    for (const s of servers.values()) await new Promise<void>(r => s.close(() => r()));
  });
  const delayedRuntime: ManagedConnectorRuntime = {
    async start(input) {
      setTimeout(() => {
        const server = createHttpServer((req, res) => {
          if (req.url === '/openapi.json') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
              openapi: '3.1.0',
              info: { title: input.name, version: '1.0.0' },
              paths: { '/status': { get: { operationId: 'status', summary: 'status', responses: { '200': { description: 'ok' } } } } },
            }));
            return;
          }
          res.writeHead(404).end();
        });
        server.listen(input.socketPath);
        servers.set(input.name, server);
      }, 60);
    },
    async stop({ name }) {
      const s = servers.get(name);
      servers.delete(name);
      if (s) await new Promise<void>(r => s.close(() => r()));
    },
  };
  let managed!: ReturnType<typeof createManagedConnectors>;
  const http = createHttpConnector({
    read: () => { throw new Error('unused'); },
    log: log as never,
    resolveManagedSocket: name => managed.resolveSocket(name),
    managedWorkspaceToken: name => managed.workspaceToken(name),
  });
  t.after(() => http.close());
  managed = createManagedConnectors({
    stateDir: dir,
    store,
    http: () => http,
    log: log as never,
    runtime: delayedRuntime,
    readyTimeoutMs: 2_000,
    readyPollMs: 15,
  });
  t.after(() => managed.stopAll());

  const view = await managed.start('git');
  assert.equal(view.state, 'running');
  assert.deepEqual(
    logs.filter(l => l.level === 'error'),
    [],
    '启动期瞬态探测重试不应写入任何 ERROR 日志',
  );

  // 2) 容器永不就绪导致超时失败时，仍写入一条脱敏 ERROR 日志
  const neverReady = createManagedConnectors({
    stateDir: dir,
    store,
    http: () => http,
    log: log as never,
    runtime: { async start() {}, async stop() {} },
    readyTimeoutMs: 60,
    readyPollMs: 15,
  });
  await assert.rejects(() => neverReady.start('ssh'));
  assert.ok(
    logs.some(l => l.level === 'error' && l.source === 'managed-connectors' && l.message.includes('ssh')),
    '真正启动失败时应记录 managed-connectors ERROR 日志',
  );
  assert.equal(
    logs.filter(l => l.level === 'error' && l.source === 'http-connector').length,
    0,
    '超时期间的瞬态轮询不应刷屏 http-connector ERROR',
  );
});

function createFakeUdsRuntime(options?: {
  onStart?: (input: Parameters<ManagedConnectorRuntime['start']>[0]) => Promise<void> | void;
  onStop?: (input: Parameters<ManagedConnectorRuntime['stop']>[0]) => Promise<void> | void;
}) {
  const servers = new Map<string, ReturnType<typeof createHttpServer>>();
  const startCalls: string[] = [];
  const stopCalls: string[] = [];
  const runtime: ManagedConnectorRuntime = {
    async start(input) {
      startCalls.push(input.name);
      if (options?.onStart) await options.onStart(input);
      if (input.signal?.aborted) return;
      const server = createHttpServer((req, res) => {
        if (req.url === '/openapi.json') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            openapi: '3.1.0',
            info: { title: input.name, version: '1.0.0' },
            paths: { '/status': { get: { operationId: 'status', summary: 'status', responses: { '200': { description: 'ok' } } } } },
          }));
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(input.socketPath, () => resolveListen());
      });
      servers.set(input.name, server);
    },
    async stop(input) {
      stopCalls.push(input.name);
      if (options?.onStop) await options.onStop(input);
      const server = servers.get(input.name);
      servers.delete(input.name);
      if (server) {
        server.closeAllConnections();
        await new Promise<void>(resolveClose => server.close(() => resolveClose()));
      }
    },
  };
  return {
    runtime,
    servers,
    startCalls,
    stopCalls,
    async closeAll() {
      for (const server of servers.values()) {
        server.closeAllConnections();
        await new Promise<void>(resolveClose => server.close(() => resolveClose()));
      }
      servers.clear();
    },
  };
}

function openManagedFixture(
  t: test.TestContext,
  options: {
    dir: string;
    dbPath?: string;
    fake?: ReturnType<typeof createFakeUdsRuntime>;
    runtime?: ManagedConnectorRuntime;
    log?: { write: (level: 'info' | 'warn' | 'error', source: string, message: string) => void };
    ensureWorkspaceVolume?: (opts?: { signal?: AbortSignal; timeout?: number }) => Promise<void>;
    onChange?: (view: ManagedConnectorView) => void;
    restoreRetryDelaysMs?: readonly number[];
    autoStop?: boolean;
  },
) {
  const store = openStore(options.dbPath ?? join(options.dir, 'octopus.sqlite'));
  const fake = options.fake ?? (options.runtime ? undefined : createFakeUdsRuntime());
  let managed!: ReturnType<typeof createManagedConnectors>;
  const http = createHttpConnector({
    read: () => { throw new Error('unused'); },
    log: options.log as never,
    resolveManagedSocket: name => managed.resolveSocket(name),
    managedWorkspaceToken: name => managed.workspaceToken(name),
  });
  managed = createManagedConnectors({
    stateDir: options.dir,
    store,
    http: () => http,
    log: options.log as never,
    runtime: options.runtime ?? fake!.runtime,
    ensureWorkspaceVolume: options.ensureWorkspaceVolume,
    onChange: options.onChange,
    restoreRetryDelaysMs: options.restoreRetryDelaysMs ?? [10, 20],
    readyTimeoutMs: 2_000,
    readyPollMs: 15,
  });
  let storeClosed = false;
  const closeStore = () => {
    if (storeClosed) return;
    storeClosed = true;
    store.close();
  };
  t.after(async () => {
    if (options.autoStop !== false) await managed.stopAll().catch(() => {});
    await fake?.closeAll();
    await http.close();
    closeStore();
  });
  return { store, http, managed, fake, closeStore };
}

test('官方连接器期望运行态持久化：start 落库、stopAll 保留、重启新实例自动恢复，显式 stop 后不再恢复', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-mc-auto-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'octopus.sqlite');

  // 1) 首次运行：启动 git 与 ssh，校验持久化；daemon 退出（stopAll）停止容器但保留期望运行态
  const first = openManagedFixture(t, { dir, dbPath, autoStop: false });
  await first.managed.start('git');
  await first.managed.start('ssh');
  assert.deepEqual(first.store.listDesiredManagedConnectors(), ['git', 'ssh']);
  assert.equal(first.managed.getState('git'), 'running');
  assert.equal(first.managed.getState('ssh'), 'running');

  await first.managed.stopAll();
  assert.equal(first.managed.getState('git'), 'stopped');
  assert.equal(first.managed.getState('ssh'), 'stopped');
  assert.equal(first.fake!.servers.size, 0, 'stopAll 应停止全部运行中的连接器');
  assert.deepEqual(first.store.listDesiredManagedConnectors(), ['git', 'ssh'], 'stopAll 不得清除期望运行态');
  first.closeStore();

  // 2) 重启后新建 store 与 manager 实例：restoreRunning 自动恢复 git 与 ssh
  const second = openManagedFixture(t, { dir, dbPath, autoStop: false });
  const restored2 = await second.managed.restoreRunning();
  assert.deepEqual([...restored2.restored].sort(), ['git', 'ssh']);
  assert.deepEqual(restored2.failed, []);
  assert.equal(second.managed.getState('git'), 'running');
  assert.equal(second.managed.getState('ssh'), 'running');

  // 3) 用户显式 stop('git') 后再 stopAll 重启：仅恢复 ssh，不再启动 git
  await second.managed.stop('git');
  assert.deepEqual(second.store.listDesiredManagedConnectors(), ['ssh']);
  await second.managed.stopAll();
  second.closeStore();

  const third = openManagedFixture(t, { dir, dbPath });
  const restored3 = await third.managed.restoreRunning();
  assert.deepEqual(restored3.restored, ['ssh']);
  assert.deepEqual(restored3.failed, []);
  assert.equal(third.managed.getState('git'), 'stopped');
  assert.equal(third.managed.getState('ssh'), 'running');
  assert.deepEqual(third.fake!.startCalls, ['ssh']);
});

test('docker rm -f 遇到容器不存在或 --rm 并发删除中时不记错误也不抛错，真实 Docker 错误仍报错并写 error 日志', async t => {
  for (const [label, rmStderr] of [
    ['concurrent removal in progress', 'Error response from daemon: removal of container octopus-managed-connector-testinst-git is already in progress\n'],
    ['case-insensitive removal in progress', 'Error response from daemon: Conflict. Removal of container octopus-managed-connector-testinst-git is ALREADY IN PROGRESS\n'],
    ['no such container', 'Error response from daemon: No such container: octopus-managed-connector-testinst-git\n'],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'oct-rm-race-ok-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const argsLog = join(dir, 'docker-args.jsonl');
    const fakeDocker = writeFakeDocker(dir, argsLog, { rmCode: 1, rmStderr });
    const logs: { level: string; source: string; message: string }[] = [];
    const runtime = dockerManagedConnectorRuntime({
      docker: fakeDocker,
      instanceTagValue: 'testinst',
      repoRoot: REPO_ROOT,
      log: { write: (level, source, message) => { logs.push({ level, source, message }); } },
    });
    const socketPath = join(dir, 'connectors', 'git.sock');
    await runtime.stop({ name: 'git', containerName: 'octopus-managed-connector-testinst-git', socketPath });
    assert.deepEqual(logs.filter(l => l.level === 'error'), [], `${label}: 不应产生 error 日志`);
  }

  for (const [label, rmStderr] of [
    ['permission denied', 'permission denied while trying to connect to the Docker daemon socket\n'],
    ['daemon unreachable', 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n'],
    ['running container without force', 'Error response from daemon: You cannot remove a running container octopus-managed-connector-testinst-git. Stop the container before attempting removal or force remove\n'],
    ['unrelated text spanning spaces before already in progress', 'Error response from daemon: removal of container foo bar is already in progress\n'],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'oct-rm-race-err-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const argsLog = join(dir, 'docker-args.jsonl');
    const fakeDocker = writeFakeDocker(dir, argsLog, { rmCode: 1, rmStderr });
    const logs: { level: string; source: string; message: string }[] = [];
    const runtime = dockerManagedConnectorRuntime({
      docker: fakeDocker,
      instanceTagValue: 'testinst',
      repoRoot: REPO_ROOT,
      log: { write: (level, source, message) => { logs.push({ level, source, message }); } },
    });
    const socketPath = join(dir, 'connectors', 'git.sock');
    await assert.rejects(
      runtime.stop({ name: 'git', containerName: 'octopus-managed-connector-testinst-git', socketPath }),
      /官方连接器 git 清理容器失败/,
      `${label}: 真实 Docker 错误应抛错`,
    );
    const errors = logs.filter(l => l.level === 'error');
    assert.equal(errors.length, 1, `${label}: 真实 Docker 错误应记一条 error 日志`);
    assert.match(errors[0].message, /官方连接器 git 清理容器 octopus-managed-connector-testinst-git 失败：/);
  }
});


test('重启自动恢复单连接器失败时记录脱敏 ERROR、不抛出、不阻塞其他连接器且保留期望运行态', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-mc-fail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logs: { level: string; source: string; message: string }[] = [];
  const log = { write(level: 'info' | 'warn' | 'error', source: string, message: string) { logs.push({ level, source, message }); } };
  const fake = createFakeUdsRuntime({
    async onStart(input) {
      if (input.name === 'git') {
        throw new Error('Docker unavailable Bearer super-secret-token-value');
      }
    },
  });
  const { store, managed } = openManagedFixture(t, { dir, fake, log });
  store.setManagedConnectorDesired('git', true);
  store.setManagedConnectorDesired('ssh', true);

  const result = await managed.restoreRunning();
  assert.deepEqual(result.restored, ['ssh']);
  assert.deepEqual(result.failed, ['git']);
  assert.equal(managed.getState('git'), 'stopped');
  assert.equal(managed.getState('ssh'), 'running');
  assert.deepEqual(store.listDesiredManagedConnectors(), ['git', 'ssh'], '恢复失败不得静默清除期望运行态');

  const errorLogs = logs.filter(l => l.level === 'error' && l.source === 'managed-connectors');
  assert.ok(errorLogs.some(l => l.message.includes('git') && l.message.includes('自动恢复')), '应记录自动恢复失败的 ERROR 日志');
  assert.equal(errorLogs.some(l => l.message.includes('super-secret-token-value')), false, 'ERROR 日志必须脱敏');
});

test('自动恢复在途并发调用 stop(id) 或 stopAll() 时立即中止清理且不泄漏容器', async t => {
  for (const mode of ['stop', 'stopAll'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `oct-mc-${mode}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    let gitStarted!: () => void;
    const gitEntered = new Promise<void>(r => { gitStarted = r; });

    const fake = createFakeUdsRuntime({
      async onStart(input) {
        if (input.name === 'git') {
          gitStarted();
          await new Promise<void>(resolveWait => {
            if (input.signal?.aborted) return resolveWait();
            const timer = setTimeout(resolveWait, 5_000);
            input.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              resolveWait();
            }, { once: true });
          });
        }
      },
    });
    const { store, managed } = openManagedFixture(t, { dir, fake });
    store.setManagedConnectorDesired('git', true);
    store.setManagedConnectorDesired('ssh', true);

    const restorePromise = managed.restoreRunning();
    await gitEntered;

    if (mode === 'stop') {
      await managed.stop('git');
      const result = await restorePromise;
      assert.equal(managed.getState('git'), 'stopped');
      assert.equal(managed.getState('ssh'), 'running');
      assert.deepEqual(result.restored, ['ssh']);
      assert.deepEqual(result.failed, []);
      assert.deepEqual(store.listDesiredManagedConnectors(), ['ssh'], '显式 stop 应清除 git 期望运行态');
      assert.equal(fake.servers.has('git'), false, '被取消的 git 不得残留运行实例');
      assert.ok(fake.stopCalls.includes('git'), '被取消的 git 应触发 runtime.stop 清理');
    } else {
      await managed.stopAll();
      const result = await restorePromise;
      assert.equal(managed.getState('git'), 'stopped');
      assert.equal(managed.getState('ssh'), 'stopped');
      assert.deepEqual(result.failed, []);
      assert.equal(fake.servers.size, 0, 'stopAll 后不得残留任何运行中的连接器');
      assert.deepEqual(store.listDesiredManagedConnectors(), ['git', 'ssh'], 'stopAll 必须保留全部期望运行态');
    }
  }
});

test('beginShutdown 同步中止在途恢复并拒绝新 start / restoreRunning，stopAll 仍完成清理且保留期望态', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-mc-shut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let gitStarted!: () => void;
  const gitEntered = new Promise<void>(r => { gitStarted = r; });
  let signalAborted = false;

  const fake = createFakeUdsRuntime({
    async onStart(input) {
      if (input.name === 'git') {
        gitStarted();
        await new Promise<void>(resolveWait => {
          if (input.signal?.aborted) {
            signalAborted = true;
            return resolveWait();
          }
          const timer = setTimeout(resolveWait, 5_000);
          input.signal?.addEventListener('abort', () => {
            signalAborted = true;
            clearTimeout(timer);
            resolveWait();
          }, { once: true });
        });
      }
    },
  });
  const { store, managed } = openManagedFixture(t, { dir, fake });
  store.setManagedConnectorDesired('git', true);

  const restorePromise = managed.restoreRunning();
  await gitEntered;

  managed.beginShutdown();
  assert.equal(signalAborted, true, 'beginShutdown 应同步中止在途启动信号');

  await assert.rejects(() => managed.start('ssh'), /启动已取消/);
  const secondRestore = await managed.restoreRunning();
  assert.deepEqual(secondRestore, { restored: [], failed: [] });

  await managed.stopAll();
  const restoreResult = await restorePromise;
  assert.deepEqual(restoreResult.failed, []);
  assert.equal(managed.getState('git'), 'stopped');
  assert.equal(fake.servers.size, 0);
  assert.deepEqual(store.listDesiredManagedConnectors(), ['git'], '关机不得清除期望运行态');
});

test('ensureWorkspaceVolume 接收 AbortSignal 并在 stop(name) 时立即取消启动', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-mc-vol-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let enteredResolve!: () => void;
  const entered = new Promise<void>(r => { enteredResolve = r; });
  let receivedTimeout: number | undefined;
  let aborted = false;

  const fake = createFakeUdsRuntime();
  const { managed } = openManagedFixture(t, {
    dir,
    fake,
    async ensureWorkspaceVolume(opts) {
      receivedTimeout = opts?.timeout;
      enteredResolve();
      await new Promise<void>((resolveWait, rejectWait) => {
        const timer = setTimeout(resolveWait, 5_000);
        opts?.signal?.addEventListener('abort', () => {
          aborted = true;
          clearTimeout(timer);
          rejectWait(Object.assign(new Error('操作已取消'), { code: 'ABORT_ERR' }));
        }, { once: true });
      });
    },
  });

  const startPromise = managed.start('git');
  await entered;
  assert.ok(typeof receivedTimeout === 'number' && receivedTimeout > 0, 'ensureWorkspaceVolume 应收到有界超时');

  const stopStartedAt = Date.now();
  await managed.stop('git');
  await assert.rejects(() => startPromise, /启动已取消/);
  assert.equal(aborted, true, 'stop(git) 应通过 AbortSignal 立即中止 ensureWorkspaceVolume');
  assert.ok(Date.now() - stopStartedAt < 2_000, '取消 ensureWorkspaceVolume 不应等待超时');
  assert.deepEqual(fake.startCalls, [], '卷准备被取消后不得调用 runtime.start');
});

test('docker rm -f 真实失败记脱敏 ERROR 且保留待清理追踪供 stopAll 重试，No such container 视为已清理', async t => {
  // 1) dockerManagedConnectorRuntime.stop 对 No such container 视为已清理，对真实失败记脱敏 ERROR 并抛错
  const dir = mkdtempSync(join(tmpdir(), 'oct-mc-rm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logs: { level: string; source: string; message: string }[] = [];
  const log = { write(level: 'info' | 'warn' | 'error', source: string, message: string) { logs.push({ level, source, message }); } };

  const fakeDocker = join(dir, 'fake-docker');
  writeFileSync(
    fakeDocker,
    [
      '#!/bin/sh',
      'if [ "$1" = "rm" ] && [ "$3" = "missing-container" ]; then',
      '  echo "Error response from daemon: No such container: missing-container" >&2',
      '  exit 1',
      'fi',
      'echo "permission denied Bearer secret-rm-tok" >&2',
      'exit 1',
    ].join('\n'),
    { mode: 0o755 },
  );
  const dockerRuntime = dockerManagedConnectorRuntime({ docker: fakeDocker, instanceTagValue: 'testrm', log: log as never });
  await dockerRuntime.stop({ name: 'git', containerName: 'missing-container', socketPath: join(dir, 'git.sock') });
  assert.equal(logs.filter(l => l.level === 'error').length, 0, 'No such container 不应记 ERROR');

  await assert.rejects(
    () => dockerRuntime.stop({ name: 'git', containerName: 'stuck-container', socketPath: join(dir, 'git.sock') }),
    /清理容器失败/,
  );
  const rmErrors = logs.filter(l => l.level === 'error' && l.source === 'managed-connectors');
  assert.equal(rmErrors.length, 1, '真实 rm 失败应记录一条 ERROR 日志');
  assert.equal(rmErrors[0].message.includes('secret-rm-tok'), false, '清理失败日志必须脱敏');

  // 2) 回滚清理失败时，pendingCleanup 保留追踪，stopAll 再次尝试清理
  let failNextStop = true;
  const fake = createFakeUdsRuntime({
    async onStart() {
      throw new Error('start boom');
    },
    async onStop() {
      if (failNextStop) {
        failNextStop = false;
        throw new Error('rm failed Bearer secret-rollback-tok');
      }
    },
  });
  const { managed } = openManagedFixture(t, { dir, fake, log });
  await assert.rejects(() => managed.start('git'), /start boom/);
  assert.equal(fake.stopCalls.filter(n => n === 'git').length, 1, '启动失败应尝试回滚清理');
  assert.ok(
    logs.some(l => l.level === 'error' && l.message.includes('回滚清理失败') && !l.message.includes('secret-rollback-tok')),
    '回滚清理失败应记脱敏 ERROR',
  );

  await managed.stopAll();
  assert.equal(fake.stopCalls.filter(n => n === 'git').length, 2, 'stopAll 应对回滚失败的容器再次尝试清理');
});

test('restoreRunning 读取 SQLite 失败时记脱敏 ERROR 且不抛出未处理拒绝', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-mc-db-err-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logs: { level: string; source: string; message: string }[] = [];
  const log = { write(level: 'info' | 'warn' | 'error', source: string, message: string) { logs.push({ level, source, message }); } };

  const { store, managed } = openManagedFixture(t, { dir, log });
  store.listDesiredManagedConnectors = () => {
    throw new Error('SQLITE_CORRUPT Bearer secret-db-tok');
  };

  const result = await managed.restoreRunning();
  assert.deepEqual(result, { restored: [], failed: [] });
  const dbErrors = logs.filter(l => l.level === 'error' && l.source === 'managed-connectors');
  assert.ok(dbErrors.some(l => l.message.includes('读取官方连接器期望运行态失败')), '应记录 SQLite 读取失败 ERROR');
  assert.equal(dbErrors.some(l => l.message.includes('secret-db-tok')), false, 'SQLite 错误日志必须脱敏');
});

test('已健康运行的连接器在持久化期望态失败时不得被误停或重启', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-mc-persist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = createFakeUdsRuntime();
  const { store, managed } = openManagedFixture(t, { dir, fake });

  await managed.start('git');
  assert.equal(managed.getState('git'), 'running');
  assert.equal(fake.startCalls.length, 1);

  const originalSet = store.setManagedConnectorDesired;
  store.setManagedConnectorDesired = () => {
    throw new Error('SQLITE_READONLY');
  };
  t.after(() => { store.setManagedConnectorDesired = originalSet; });

  await assert.rejects(() => managed.start('git'), /SQLITE_READONLY/);
  assert.equal(managed.getState('git'), 'running', '持久化失败不得将健康连接器置为 stopped');
  assert.equal(fake.startCalls.length, 1, '持久化失败不得触发重启');
  assert.equal(fake.stopCalls.length, 0, '持久化失败不得停止健康容器');
});

test('旧库未初始化 managed_connectors.desired 时从已持久化连接器与应用自动回填，显式 stop 后为 [] 不再自启', async t => {
  // 1) 仅有旧 connectors 表记录（unix:git），desired 未写入 -> 自动回填并恢复 git
  {
    const dir = mkdtempSync(join(tmpdir(), 'oct-mc-backfill-conn-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { store, managed, fake } = openManagedFixture(t, { dir });
    const now = new Date().toISOString();
    store.addConnector({
      name: 'git',
      protocol: 'http',
      spec: 'unix:git',
      options_schema: { auth: { mode: 'optional', types: ['token'] } },
      version: '1.0.0',
      description: 'legacy git',
      created_at: now,
      updated_at: now,
      read_at: now,
    });
    assert.equal(store.getMeta('managed_connectors.desired'), undefined);

    const res = await managed.restoreRunning();
    assert.deepEqual(res, { restored: ['git'], failed: [] });
    assert.equal(store.getMeta('managed_connectors.desired'), '["git"]');
    assert.deepEqual(store.listDesiredManagedConnectors(), ['git']);
    assert.deepEqual(fake!.startCalls, ['git']);
    assert.equal(managed.getState('git'), 'running');
  }

  // 2) 有旧应用（git_octopus 绑定 git、ssh_ops 绑定 ssh），desired 未写入 -> 自动回填并恢复全部
  {
    const dir = mkdtempSync(join(tmpdir(), 'oct-mc-backfill-app-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { store, managed, fake } = openManagedFixture(t, { dir });
    const now = new Date().toISOString();
    store.addApp({
      name: 'git_octopus',
      kind: 'connector',
      connector: 'git',
      credential: null,
      config: {},
      enabled: true,
      created_at: now,
      updated_at: now,
    });
    store.addApp({
      name: 'ssh_ops',
      kind: 'connector',
      connector: 'ssh',
      credential: null,
      config: {},
      enabled: true,
      created_at: now,
      updated_at: now,
    });
    assert.equal(store.getMeta('managed_connectors.desired'), undefined);

    const res = await managed.restoreRunning();
    assert.deepEqual([...res.restored].sort(), ['git', 'ssh']);
    assert.deepEqual(res.failed, []);
    assert.equal(store.getMeta('managed_connectors.desired'), '["git","ssh"]');
    assert.deepEqual([...fake!.startCalls].sort(), ['git', 'ssh']);
  }

  // 3) 显式 stop 后 desired 为 '[]'，即使库里仍有 connectors 行和 git_octopus 应用也不得再自动启动
  {
    const dir = mkdtempSync(join(tmpdir(), 'oct-mc-backfill-stopped-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'octopus.sqlite');
    const first = openManagedFixture(t, { dir, dbPath, autoStop: false });
    await first.managed.start('git');
    const now = new Date().toISOString();
    first.store.addApp({
      name: 'git_octopus',
      kind: 'connector',
      connector: 'git',
      credential: null,
      config: {},
      enabled: true,
      created_at: now,
      updated_at: now,
    });
    await first.managed.stop('git');
    assert.equal(first.store.getMeta('managed_connectors.desired'), '[]');
    await first.managed.stopAll();
    first.closeStore();

    const second = openManagedFixture(t, { dir, dbPath });
    const res = await second.managed.restoreRunning();
    assert.deepEqual(res, { restored: [], failed: [] });
    assert.equal(second.managed.getState('git'), 'stopped');
    assert.deepEqual(second.fake!.startCalls, []);
  }
});

test('启动与恢复在途返回 state=starting，状态切换触发 onChange 且失败记录脱敏 last_error', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-mc-starting-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let releaseStart!: () => void;
  let enteredStart!: () => void;
  let blockNext = true;
  let failNext = false;
  let enteredPromise = new Promise<void>(r => { enteredStart = r; });
  let releasePromise = new Promise<void>(r => { releaseStart = r; });

  const fake = createFakeUdsRuntime({
    async onStart(input) {
      if (input.name !== 'git') return;
      if (blockNext) {
        blockNext = false;
        enteredStart();
        await releasePromise;
      }
      if (failNext) {
        throw new Error('Docker daemon unreachable Bearer secret-err-tok https://internal.example/v1');
      }
    },
  });

  const events: { name: string; state: string; last_error?: string }[] = [];
  const { store, managed } = openManagedFixture(t, {
    dir,
    fake,
    restoreRetryDelaysMs: [],
    onChange: view => {
      events.push({ name: view.name, state: view.state, last_error: view.last_error });
    },
  });

  // 1) restoreRunning 在途：viewOf 与 getState 必须返回 starting，而不是 stopped
  store.setManagedConnectorDesired('git', true);
  const restorePromise = managed.restoreRunning();
  await enteredPromise;

  assert.equal(managed.getState('git'), 'starting');
  const startingView = managed.listViews().find(v => v.name === 'git')!;
  assert.equal(startingView.state, 'starting');
  assert.equal(startingView.last_error, undefined);
  assert.deepEqual(events, [{ name: 'git', state: 'starting', last_error: undefined }]);

  releaseStart();
  const restored = await restorePromise;
  assert.deepEqual(restored, { restored: ['git'], failed: [] });
  assert.equal(managed.getState('git'), 'running');
  assert.deepEqual(events.map(e => e.state), ['starting', 'running']);

  // 2) 停止：running -> stopped
  await managed.stop('git');
  assert.equal(managed.getState('git'), 'stopped');
  assert.deepEqual(events.map(e => e.state), ['starting', 'running', 'stopped']);

  // 3) 手动 start 失败：starting -> stopped 且带脱敏 last_error
  failNext = true;
  blockNext = true;
  enteredPromise = new Promise<void>(r => { enteredStart = r; });
  releasePromise = new Promise<void>(r => { releaseStart = r; });
  const startPromise = managed.start('git');
  await enteredPromise;
  assert.equal(managed.getState('git'), 'starting');
  assert.equal(managed.listViews().find(v => v.name === 'git')!.state, 'starting');

  releaseStart();
  await assert.rejects(() => startPromise, /Docker daemon unreachable/);
  const failedView = managed.listViews().find(v => v.name === 'git')!;
  assert.equal(failedView.state, 'stopped');
  assert.ok(failedView.last_error && failedView.last_error.includes('Docker daemon unreachable'));
  assert.equal(failedView.last_error.includes('secret-err-tok'), false, 'last_error 必须脱敏密钥');
  assert.equal(failedView.last_error.includes('internal.example'), false, 'last_error 必须脱敏 URL');
  assert.equal(events.at(-1)?.state, 'stopped');
  assert.equal(events.at(-1)?.last_error, failedView.last_error);

  // 4) 再次启动成功时清除 last_error
  failNext = false;
  await managed.start('git');
  const recoveredView = managed.listViews().find(v => v.name === 'git')!;
  assert.equal(recoveredView.state, 'running');
  assert.equal(recoveredView.last_error, undefined);
});

test('restoreRunning 有界退避重试：第 2 次重试成功且全程保持 starting，退避期 stop / stopAll 立即中止', async t => {
  // 1) 前 2 次失败、第 3 次（第 2 次重试）成功
  {
    const dir = mkdtempSync(join(tmpdir(), 'oct-mc-retry-ok-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let attempts = 0;
    const statesDuringAttempts: string[] = [];
    const events: { state: string; last_error?: string }[] = [];
    const fake = createFakeUdsRuntime({
      async onStart(input) {
        if (input.name !== 'git') return;
        attempts += 1;
        statesDuringAttempts.push(managed.getState('git'));
        if (attempts < 3) throw new Error(`docker warming up #${attempts}`);
      },
    });
    const { store, managed } = openManagedFixture(t, {
      dir,
      fake,
      restoreRetryDelaysMs: [15, 25],
      onChange: view => {
        if (view.name === 'git') events.push({ state: view.state, last_error: view.last_error });
      },
    });
    store.setManagedConnectorDesired('git', true);

    const res = await managed.restoreRunning();
    assert.deepEqual(res, { restored: ['git'], failed: [] });
    assert.equal(attempts, 3, '应在初次失败后经 2 次重试成功');
    assert.deepEqual(statesDuringAttempts, ['starting', 'starting', 'starting']);
    assert.deepEqual(events, [
      { state: 'starting', last_error: undefined },
      { state: 'running', last_error: undefined },
    ], '重试退避期间不得闪烁 stopped');
  }

  // 2) 退避睡眠期显式 stop('git') 或 stopAll() 立即中止且不等待长退避
  for (const mode of ['stop', 'stopAll'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `oct-mc-retry-abort-${mode}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let firstFailed!: () => void;
    const failedOnce = new Promise<void>(r => { firstFailed = r; });
    let attempts = 0;
    const fake = createFakeUdsRuntime({
      async onStart(input) {
        if (input.name !== 'git') return;
        attempts += 1;
        firstFailed();
        throw new Error('docker still booting');
      },
    });
    const { store, managed } = openManagedFixture(t, {
      dir,
      fake,
      restoreRetryDelaysMs: [60_000],
    });
    store.setManagedConnectorDesired('git', true);

    const restorePromise = managed.restoreRunning();
    await failedOnce;
    // 等待一轮 microtask 让 restoreRunning 进入退避 sleep，验证此时状态仍为 starting
    await new Promise(r => setTimeout(r, 25));
    assert.equal(managed.getState('git'), 'starting');

    const t0 = Date.now();
    if (mode === 'stop') {
      await managed.stop('git');
    } else {
      await managed.stopAll();
    }
    const res = await restorePromise;
    assert.ok(Date.now() - t0 < 2_000, `${mode} 应立即中止 60s 退避等待`);
    assert.equal(attempts, 1, '中止后不得触发后续重试');
    assert.deepEqual(res, { restored: [], failed: [] });
    const view = managed.listViews().find(v => v.name === 'git')!;
    assert.equal(view.state, 'stopped');
    assert.equal(view.last_error, undefined, '主动中止不得残留 last_error');
    assert.deepEqual(
      store.listDesiredManagedConnectors(),
      mode === 'stop' ? [] : ['git'],
      mode === 'stop' ? '显式 stop 应清除 desired' : 'stopAll 应保留 desired',
    );
  }
});

test('resolveDockerBinary 按 DOCKER_BIN -> PATH -> 常见路径 -> docker 顺序解析', t => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-mc-docker-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pathDir = join(dir, 'path-bin');
  const fallbackDir = join(dir, 'fallback-bin');
  mkdirSync(pathDir, { recursive: true });
  mkdirSync(fallbackDir, { recursive: true });
  const pathDocker = join(pathDir, 'docker');
  const fallbackDocker = join(fallbackDir, 'docker');
  writeFileSync(pathDocker, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(fallbackDocker, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  assert.equal(resolveDockerBinary({ envBin: '/custom/docker', path: pathDir, fallbackPaths: [fallbackDocker] }), '/custom/docker');
  assert.equal(resolveDockerBinary({ envBin: '', path: pathDir, fallbackPaths: [fallbackDocker] }), pathDocker);
  assert.equal(resolveDockerBinary({ envBin: '', path: '/nonexistent-launchd-path', fallbackPaths: ['/nonexistent/docker', fallbackDocker] }), fallbackDocker);
  assert.equal(resolveDockerBinary({ envBin: '', path: '', fallbackPaths: ['/nonexistent/docker'] }), 'docker');
});

test('restoreRunning 退避期手动 start 立即接管：成功不重复唤醒，失败暴露 stopped 与 last_error', async t => {
  // 1) 手动 start 成功：中止 60s 退避、不触发第 3 次启动、不闪烁 stopped
  {
    const dir = mkdtempSync(join(tmpdir(), 'oct-mc-manual-win-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let firstFailed!: () => void;
    const failedOnce = new Promise<void>(r => { firstFailed = r; });
    let attempts = 0;
    const fake = createFakeUdsRuntime({
      async onStart(input) {
        if (input.name !== 'git') return;
        attempts += 1;
        if (attempts === 1) {
          firstFailed();
          throw new Error('docker warming up');
        }
      },
    });
    const transitions: string[] = [];
    const { store, managed } = openManagedFixture(t, {
      dir,
      fake,
      restoreRetryDelaysMs: [60_000],
      onChange(view) {
        if (view.name === 'git') transitions.push(view.state);
      },
    });
    store.setManagedConnectorDesired('git', true);

    const restorePromise = managed.restoreRunning();
    await failedOnce;
    await new Promise(r => setTimeout(r, 25));
    assert.equal(managed.getState('git'), 'starting');

    const t0 = Date.now();
    const view = await managed.start('git');
    const restoreRes = await restorePromise;
    assert.ok(Date.now() - t0 < 2_000, '手动 start 应立即中止 60s 退避');
    assert.equal(view.state, 'running');
    assert.equal(managed.getState('git'), 'running');
    assert.equal(attempts, 2, '退避中止后不得再触发多余启动');
    assert.deepEqual(restoreRes, { restored: [], failed: [] });
    assert.deepEqual(transitions, ['starting', 'running'], '接管期间不得闪烁 stopped');
  }

  // 2) 手动 start 失败：不被残留 restoring 掩盖为 starting，也不被 restoreRunning 覆盖错误
  {
    const dir = mkdtempSync(join(tmpdir(), 'oct-mc-manual-fail-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let firstFailed!: () => void;
    const failedOnce = new Promise<void>(r => { firstFailed = r; });
    let attempts = 0;
    const fake = createFakeUdsRuntime({
      async onStart(input) {
        if (input.name !== 'git') return;
        attempts += 1;
        if (attempts === 1) {
          firstFailed();
          throw new Error('restore attempt error');
        }
        throw new Error('manual start failed');
      },
    });
    const { store, managed } = openManagedFixture(t, {
      dir,
      fake,
      restoreRetryDelaysMs: [60_000],
    });
    store.setManagedConnectorDesired('git', true);

    const restorePromise = managed.restoreRunning();
    await failedOnce;
    await new Promise(r => setTimeout(r, 25));
    assert.equal(managed.getState('git'), 'starting');

    const t0 = Date.now();
    await assert.rejects(() => managed.start('git'), /manual start failed/);
    const restoreRes = await restorePromise;
    assert.ok(Date.now() - t0 < 2_000, '手动 start 失败同样应立即结束退避');
    assert.equal(attempts, 2);
    assert.deepEqual(restoreRes, { restored: [], failed: [] });
    const view = managed.listViews().find(v => v.name === 'git')!;
    assert.equal(view.state, 'stopped', '手动失败后必须切回 stopped 而非卡在 starting');
    assert.equal(view.last_error, 'manual start failed', '应保留手动 start 的错误而非被 restore 覆盖');
  }
});

test('last_error 严格脱敏 64 位十六进制桥接令牌、宿主机路径并截断超长文本', async t => {
  for (const mode of ['manual', 'restore'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `oct-mc-redact-${mode}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let leakedToken = '';
    let leakedSocket = '';
    const fake = createFakeUdsRuntime({
      async onStart(input) {
        if (input.name !== 'git') return;
        leakedToken = input.workspaceToken;
        leakedSocket = input.socketPath;
        throw new Error(
          `bridge failed token=${input.workspaceToken} raw=${input.workspaceToken} sock=${input.socketPath} `
          + `user=/Users/alice/secret/repo home=/home/bob/.ssh/id_rsa var=/var/folders/aa/bb tmp=/tmp/leak.sock `
          + 'X'.repeat(400),
        );
      },
    });
    const { store, managed } = openManagedFixture(t, {
      dir,
      fake,
      restoreRetryDelaysMs: [],
    });

    if (mode === 'manual') {
      let caught: unknown;
      try {
        await managed.start('git');
      } catch (error) {
        caught = error;
      }
      assert.ok(caught instanceof Error, 'manual start 应抛出错误');
      assert.equal(caught.message.includes(leakedToken), false, '抛出异常不得含 64 位桥接令牌');
      assert.equal(caught.message.includes(leakedSocket), false, '抛出异常不得含 socket 路径');
      assert.equal(caught.message.includes('/Users/alice'), false, '抛出异常不得含 /Users 路径');
    } else {
      store.setManagedConnectorDesired('git', true);
      const res = await managed.restoreRunning();
      assert.deepEqual(res, { restored: [], failed: ['git'] });
    }

    assert.match(leakedToken, /^[0-9a-f]{64}$/);
    const view = managed.listViews().find(v => v.name === 'git')!;
    assert.equal(view.state, 'stopped');
    assert.ok(view.last_error, `${mode} 模式应记录脱敏后的 last_error`);
    assert.equal(view.last_error.includes(leakedToken), false, 'last_error 不得泄露 64 位桥接令牌');
    assert.equal(view.last_error.includes(leakedSocket), false, 'last_error 不得泄露 socketsDir 路径');
    assert.equal(view.last_error.includes(dir), false, 'last_error 不得泄露 stateDir 路径');
    assert.equal(view.last_error.includes('/Users/alice'), false, 'last_error 不得泄露 /Users 路径');
    assert.equal(view.last_error.includes('/home/bob'), false, 'last_error 不得泄露 /home 路径');
    assert.equal(view.last_error.includes('/var/folders'), false, 'last_error 不得泄露 /var 路径');
    assert.equal(view.last_error.includes('/tmp/leak'), false, 'last_error 不得泄露 /tmp 路径');
    assert.ok(view.last_error.includes('[REDACTED]'), '应使用 [REDACTED] 替换令牌');
    assert.ok(view.last_error.includes('[path]'), '应使用 [path] 替换宿主机路径');
    assert.ok(view.last_error.length <= 240, `last_error 长度应截断到 240 以内，实际 ${view.last_error.length}`);
    assert.ok(view.last_error.endsWith('…'), '超长 last_error 应以省略号收尾');
  }
});
