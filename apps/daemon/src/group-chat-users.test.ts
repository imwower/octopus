import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { z } from 'zod';
import { openAgentConfig } from './agent-config.ts';
import { openAgentModels } from './agent-models.ts';
import { openProviders } from './ai-provider.ts';
import { RESTRICTED_TRIGGERER } from './address.ts';
import { appOfCmd, verdict } from './approval.ts';
import { createApps } from './apps.ts';
import { registerArtifactCmds, registerAssetList, saveUpload } from './artifact.ts';
import { createAuth, openPasswords } from './auth.ts';
import { registerCanvasCmds } from './canvas.ts';
import { createConnectors } from './connector.ts';
import { openCredentialSecrets, redactCredentialArgs, registerCredentialCmds } from './credential.ts';
import { registerEventCmds } from './events.ts';
import { createDaemon } from './index.ts';
import { openLog } from './log.ts';
import { registerLogCmds } from './log-cmds.ts';
import { createMailbox } from './mailbox.ts';
import { createProject, ensureOctopusProject, registerManageCmds } from './manage.ts';
import { createRunner, createTurns, mergeTriggerers, READ_ONLY } from './runner.ts';
import { openStore } from './store.ts';
import { registerSystemCmds } from './system-cmds.ts';
import { createUiBridge, registerUiCopilotCmds } from './ui-copilot.ts';
import { registerUserCmds } from './user.ts';
import { enlistAgent, registerWorkerCmds } from './worker.ts';

const ADMIN_PASS = 'owner-pass-2026!';
const MEMBER_PASS = 'member-pass-2026!';

function connectWs(port: number, cookie: string) {
  return new Promise<{
    socket: Duplex;
    frames: Record<string, unknown>[];
    closed: Promise<void>;
    close(): void;
  }>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path: '/ws',
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': Buffer.alloc(16, 7).toString('base64'),
        origin: `http://127.0.0.1:${port}`,
        cookie,
      },
    });
    req.on('response', res => reject(new Error(`WS handshake rejected: HTTP ${res.statusCode}`)));
    req.on('upgrade', (_res, socket: Duplex, head: Buffer) => {
      let buffer = head;
      const frames: Record<string, unknown>[] = [];
      let resolveClosed!: () => void;
      const closed = new Promise<void>(r => { resolveClosed = r; });
      const drain = () => {
        while (buffer.length >= 2) {
          const opcode = buffer[0] & 0x0f;
          const size = buffer[1] & 0x7f;
          const extended = size === 126 ? 2 : size === 127 ? 8 : 0;
          if (buffer.length < 2 + extended) return;
          const length = size === 126 ? buffer.readUInt16BE(2) : size === 127 ? Number(buffer.readBigUInt64BE(2)) : size;
          if (buffer.length < 2 + extended + length) return;
          const payload = buffer.subarray(2 + extended, 2 + extended + length);
          buffer = buffer.subarray(2 + extended + length);
          if (opcode === 8) { socket.end(); return; }
          if (opcode !== 1) continue;
          frames.push(JSON.parse(payload.toString('utf8')) as Record<string, unknown>);
        }
      };
      socket.on('data', (chunk: Buffer) => { buffer = Buffer.concat([buffer, chunk]); drain(); });
      socket.on('close', () => resolveClosed());
      socket.on('error', () => resolveClosed());
      drain();
      resolve({ socket, frames, closed, close: () => socket.destroy() });
    });
    req.on('error', reject);
    req.end();
  });
}

async function setupWorld(t: TestContext, opts?: {
  now?: () => Date;
  desktops?: Parameters<typeof registerManageCmds>[2];
}) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-group-users-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'octopus.sqlite');
  const artifactsDir = join(dir, 'artifacts');
  const now = opts?.now ?? (() => new Date('2026-12-21T09:00:00.000Z'));

  const passwords = openPasswords(dir);
  await passwords.set(ADMIN_PASS);

  const store = openStore(dbPath);
  t.after(() => store.close());
  createProject(store, 'p1', { now: now() });
  ensureOctopusProject(store, dbPath, now());

  const auth = createAuth({ passwords, store, now: () => now().getTime() });
  const turns = createTurns(store);
  const apps = createApps({ store, connectors: createConnectors([]) });
  const secrets = openCredentialSecrets(dir);
  const mailbox = createMailbox({
    store,
    turns,
    now,
    redact: redactCredentialArgs(secrets),
    resolveTarget: apps.resolveTarget,
    readOnly: cmd => READ_ONLY.includes(cmd) || cmd === 'crm.query',
  });
  const providers = openProviders(dir);
  providers.repository.save({
    id: 'mock',
    name: 'Mock',
    api: 'anthropic',
    base_url: 'http://127.0.0.1:1',
    models: ['m1'],
    default_model: 'm1',
    status: 'unchecked',
    checked_at: now().toISOString(),
    error: null,
  });
  const models = openAgentModels(dir, providers);
  models.set('main', 'mock/m1');
  const config = openAgentConfig(dir, models, store);

  const uiBridge = createUiBridge();
  let sessionRevokedCount = 0;
  const daemon = createDaemon({
    auth,
    mailbox,
    turns,
    uiBridge,
    uiStore: store,
    enabled: apps.enabled,
    visible: apps.visible,
    revealCredential: () => null,
    assets: { root: artifactsDir, store },
    vnc: () => () => {},
  });

  registerUserCmds(daemon.register, auth, store, {
    now,
    onSessionRevoked: () => { sessionRevokedCount++; daemon.sockets.sweep(); },
    commandPolicy: daemon.commandPolicy,
  });
  registerManageCmds(daemon.register, store, opts?.desktops ?? { list: async () => [] }, config, daemon.sockets, {
    apps,
    mailbox,
    now,
    commandPolicy: daemon.commandPolicy,
  });
  apps.register(daemon.register, mailbox, undefined, projects => daemon.sockets.push(
    JSON.stringify({ type: 'channel.apps_updated' }),
    caller => store.isOwner(caller) || (store.isActiveUser(caller) && (
      projects === 'all' || projects.some(pid => store.canUserSeeProject(caller, pid))
    )),
  ));
  registerCredentialCmds(daemon.register, { store, secrets, mailbox });
  registerSystemCmds(daemon.register, { version: 'test', started_at: now().toISOString() }, { store });
  registerArtifactCmds(daemon.register, store, artifactsDir, { readFile: () => { throw new Error('unused'); } });
  registerAssetList(daemon.register, store, mailbox);
  registerCanvasCmds(daemon.register, { store, mailbox, emitCanvas: daemon.emitCanvas, uiBridge, now });
  registerUiCopilotCmds(daemon.register, { store, mailbox, bridge: uiBridge, turns, now, rpcTimeoutMs: 300 });
  registerWorkerCmds(daemon.register, {
    store,
    mailbox,
    models,
    providers: providers.repository,
    config,
    desktops: { list: async () => [], remove: async () => true, removeWorkspace: async () => {} },
    shell: { end: async () => {} },
    browser: { closeFor: async () => {} },
    daemon,
    apps,
    now,
  });

  // Register test tools with different risk profiles (read vs external) and built-in shell.exec
  let readRuns = 0;
  let extRuns = 0;
  let shellRuns = 0;
  daemon.register({
    name: 'crm.query',
    description: '只读查询外部 CRM',
    schema: z.strictObject({ q: z.string() }),
    roles: ['main', 'worker'],
    risk: 'read',
    canvasReadable: true,
    execute: ({ q }) => ({ ok: true, q, runs: ++readRuns }),
  });
  daemon.register({
    name: 'crm.update',
    description: '修改外部 CRM 数据',
    schema: z.strictObject({ id: z.string() }),
    roles: ['main', 'worker'],
    risk: 'external',
    reason: '修改 CRM 记录',
    execute: ({ id }) => ({ ok: true, id, runs: ++extRuns }),
  });
  daemon.register({
    name: 'shell.exec',
    description: '执行内置 shell 命令（测试桩）',
    schema: z.strictObject({ cmd: z.string() }),
    roles: ['main', 'worker'],
    risk: 'internal',
    execute: ({ cmd }) => ({
      session_id: 's1',
      exit_code: 0,
      signal: null,
      timed_out: false,
      stdout: cmd,
      stderr: '',
      truncated: false,
      runs: ++shellRuns,
    }),
  });
  daemon.register({
    name: 'peer.delegate',
    description: '委派任务给对端节点（测试桩）',
    schema: z.strictObject({ host: z.string(), body: z.string() }),
    roles: ['main'],
    risk: 'external',
    execute: ({ host, body }) => ({ ok: true, host, body }),
  });
  daemon.register({
    name: 'peer.add',
    description: '添加对端节点（仅管理员，测试桩）',
    schema: z.strictObject({ host: z.string() }),
    roles: ['user', 'main'],
    ownerOnly: true,
    risk: 'external',
    execute: ({ host }) => ({ ok: true, host }),
  });
  daemon.register({
    name: 'browsers.list',
    description: '查看宿主机浏览器（测试桩）',
    schema: z.strictObject({}),
    roles: ['user', 'main'],
    risk: 'read',
    execute: () => ({ engines: [] }),
  });
  daemon.register({
    name: 'browsers.clear_profile',
    description: '清空宿主机浏览器登录态（仅管理员，测试桩）',
    schema: z.strictObject({ id: z.string() }),
    roles: ['user', 'main'],
    ownerOnly: true,
    risk: 'external',
    execute: ({ id }) => ({ cleared: id }),
  });
  daemon.register({
    name: 'ops.admin_only',
    description: '仅限管理员触发轮次执行的代理命令（测试桩）',
    schema: z.strictObject({ action: z.string() }),
    roles: ['main'],
    ownerOnly: true,
    risk: 'internal',
    execute: ({ action }) => ({ ok: true, action }),
  });

  daemon.server.listen(0, '127.0.0.1');
  await once(daemon.server, 'listening');
  t.after(() => new Promise<void>(resolve => {
    daemon.sockets.closeAll();
    daemon.server.close(() => resolve());
    daemon.server.closeAllConnections();
  }));
  const addr = daemon.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`${base}/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, body: await res.json() as Record<string, unknown> };
  }

  async function login(account: string, password: string) {
    const res = await post('login', { account, password });
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
    return { ...res, cookie };
  }

  const exec = (caller: string, name: string, args: unknown = {}, request_id?: string) =>
    daemon.catalog.execute({ name, arguments: args, request_id }, caller);

  const ok = async <T = Record<string, unknown>>(p: Promise<unknown>): Promise<T> => {
    const res = await p as { result?: T; error?: unknown };
    assert.ok('result' in res, `expected ok result, got: ${JSON.stringify(res)}`);
    return res.result as T;
  };

  const fail = async (p: Promise<unknown>) => {
    const res = await p as { error?: { code: string; message: string; can_request?: boolean } };
    assert.ok('error' in res && res.error, `expected error, got: ${JSON.stringify(res)}`);
    return res.error;
  };

  const beginTurn = (address: string, id: number, triggeredBy: string | null, chains: string[] = []) =>
    turns.begin(address, id, chains, undefined, undefined, undefined, [], [], undefined, undefined, triggeredBy);

  return {
    dir, dbPath, artifactsDir, store, auth, turns, mailbox, daemon, uiBridge, apps, base, port: addr.port,
    providers, models, config,
    post, login, exec, ok, fail, beginTurn,
    counts: () => ({ readRuns, extRuns, shellRuns, sessionRevokedCount }),
  };
}

test('1. 用户管理与认证：admin 无缝迁移、独立账号限流、禁用踢会话与 WS、保护最后 owner', async t => {
  const w = await setupWorld(t);

  // admin 从 admin-password.json 无缝迁移为首位 owner，/login 返回身份元数据
  const adminLogin = await w.login('admin', ADMIN_PASS);
  assert.equal(adminLogin.status, 200);
  assert.equal(adminLogin.body.account, 'admin');
  assert.equal(adminLogin.body.role, 'owner');
  assert.equal(typeof adminLogin.body.user_id, 'string');
  assert.equal(typeof adminLogin.body.display_name, 'string');

  // 创建普通成员 alice 与第二管理员 owner2
  const aliceRes = await w.ok<{ user: { id: string; account: string; role: string } }>(w.exec('user:admin', 'user.create', {
    account: 'alice',
    display_name: 'Alice',
    password: MEMBER_PASS,
    role: 'member',
  }, 'create-alice'));
  assert.equal(aliceRes.user.account, 'alice');
  assert.equal(aliceRes.user.role, 'member');

  // 密码不得出现在执行记录中
  const createRow = w.store.findCall('user:admin', 'user.create', 'create-alice');
  assert.ok(createRow && !createRow.body.includes(MEMBER_PASS));

  // 分账号限流：锁定 alice 不影响 admin 登录
  for (let i = 0; i < 6; i++) {
    await w.login('alice', 'wrong-pass-000');
  }
  const aliceLocked = await w.login('alice', MEMBER_PASS);
  assert.equal(aliceLocked.status, 429);
  const adminStillOk = await w.login('admin', ADMIN_PASS);
  assert.equal(adminStillOk.status, 200);

  // 创建新成员 bob，登录并建立 WS；禁用后会话立即失效且 WS 断开
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'bob',
    display_name: 'Bob',
    password: MEMBER_PASS,
    role: 'member',
  }));
  const bobLogin = await w.login('bob', MEMBER_PASS);
  assert.equal(bobLogin.status, 200);
  const bobWs = await connectWs(w.port, bobLogin.cookie);
  t.after(() => bobWs.close());

  const meRes = await w.post('execute', { name: 'user.me', arguments: {} }, { cookie: bobLogin.cookie });
  assert.equal(meRes.status, 200);
  assert.equal((meRes.body.result as { role: string }).role, 'member');

  await w.ok(w.exec('user:admin', 'user.disable', { id: 'bob' }));
  await Promise.race([
    bobWs.closed,
    new Promise((_, rej) => setTimeout(() => rej(new Error('bob WS should close on disable')), 2000)),
  ]);
  const afterDisable = await w.post('execute', { name: 'user.me', arguments: {} }, { cookie: bobLogin.cookie });
  assert.equal(afterDisable.status, 401);

  // 保护自己和最后一个活跃 owner：admin 不能禁用自己或降级自己
  assert.equal((await w.fail(w.exec('user:admin', 'user.disable', { id: 'admin' }))).code, 'CONFLICT');
  assert.equal((await w.fail(w.exec('user:admin', 'user.update', { id: 'admin', role: 'member' }))).code, 'CONFLICT');

  // 启用 bob 并重置密码后，旧密码失效、新密码可用
  await w.ok(w.exec('user:admin', 'user.enable', { id: 'bob' }));
  await w.ok(w.exec('user:admin', 'user.reset_password', { id: 'bob', new_password: 'bob-new-pass-2026!' }, 'reset-bob'));
  const resetRow = w.store.findCall('user:admin', 'user.reset_password', 'reset-bob');
  assert.ok(resetRow && !resetRow.body.includes('bob-new-pass-2026!'));
  assert.equal((await w.login('bob', MEMBER_PASS)).status, 401);
  assert.equal((await w.login('bob', 'bob-new-pass-2026!')).status, 200);
});

test('2. 统一预授权与规则管理：user.create / channel.member_add pregrants、rule.grant/list/revoke 与隔离', async t => {
  let currentTime = Date.parse('2026-12-21T09:00:00.000Z');
  const w = await setupWorld(t, { now: () => new Date(currentTime) });

  // user.create 带非法 pregrant 时原子回滚（不创建用户）
  const badCreate = await w.fail(w.exec('user:admin', 'user.create', {
    account: 'rollback_user',
    display_name: 'Rollback',
    password: MEMBER_PASS,
    role: 'member',
    pregrants: [{ scope: 'project', project: 'nonexistent', cmd: 'crm.query' }],
  }));
  assert.equal(badCreate.code, 'INVALID_ARGUMENTS');
  assert.equal(w.store.getUserByAccount('rollback_user'), undefined);

  // user.create 带合法 pregrants（含 *:read 与过期时间）
  const created = await w.ok<{ user: { id: string }; grants: { id: number; cmd: string; app: string | null }[] }>(
    w.exec('user:admin', 'user.create', {
      account: 'alice',
      display_name: 'Alice',
      password: MEMBER_PASS,
      role: 'member',
      pregrants: [{
        scope: 'project',
        project: 'p1',
        app: 'crm',
        cmd: '*:read',
        expires_at: '2026-12-21T10:00:00.000Z',
      }],
    }),
  );
  assert.equal(created.grants.length, 1);

  // channel.member_add 带频道级 pregrants
  const added = await w.ok<{ added: boolean; grants: { id: number; grantee_type: string; grantee_id: string }[] }>(
    w.exec('user:admin', 'channel.member_add', {
      channel: 'ch1',
      user_id: 'alice',
      pregrants: [{ scope: 'channel', cmd: 'crm.update' }],
    }),
  );
  assert.equal(added.added, true);
  assert.equal(added.grants.length, 1);
  assert.equal(added.grants[0].grantee_type, 'channel');
  assert.equal(added.grants[0].grantee_id, 'ch1');

  // owner 另建一条 owner 规则与给 bob 的规则
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'bob', display_name: 'Bob', password: MEMBER_PASS, role: 'member',
  }));
  w.store.addRule({
    grantee_type: 'owner', grantee_id: null, scope: 'all', project: null, cmd: 'crm.update', target_id: null,
    app: 'crm', created_by: 'admin', expires_at: null, source: 'approval', created_from: null, created_at: '2026-12-21T09:00:00.000Z',
  });
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'bob', scope: 'project', project: 'p1', cmd: 'crm.query',
  }));

  // rule.list 隔离：alice 只看到自己的 user 规则和所在频道 ch1 的 channel 规则，绝不看到 owner 规则或 bob 的规则
  const aliceRules = await w.ok<{ rules: { grantee_type: string; grantee_id: string | null }[] }>(
    w.exec('user:alice', 'rule.list', {}),
  );
  assert.equal(aliceRules.rules.length, 2);
  assert.ok(aliceRules.rules.every(r =>
    (r.grantee_type === 'user' && r.grantee_id === 'alice')
    || (r.grantee_type === 'channel' && r.grantee_id === 'ch1'),
  ));

  // rule.grant 与 rule.revoke 仅 owner 可用
  assert.equal((await w.fail(w.exec('user:alice', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'all', cmd: 'project.create',
  }))).code, 'NOT_FOUND');
  assert.equal((await w.fail(w.exec('user:alice', 'rule.revoke', { id: created.grants[0].id }))).code, 'NOT_FOUND');

  // 过期规则失效
  assert.ok(w.store.matchRule('p1', 'crm.query', null, {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'crm', isReadOnly: true,
    nowIso: new Date(currentTime).toISOString(),
  }));
  currentTime = Date.parse('2026-12-21T10:01:00.000Z');
  assert.equal(w.store.matchRule('p1', 'crm.query', null, {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'crm', isReadOnly: true,
    nowIso: new Date(currentTime).toISOString(),
  }), undefined);

  // owner 可撤销规则
  await w.ok(w.exec('user:admin', 'rule.revoke', { id: added.grants[0].id }));
  assert.equal(w.store.listRules().some(r => r.id === added.grants[0].id), false);
});

test('3. 多人群聊触发规则与背景上下文：单人直触发、多人强制 @ 或 reply_to main、muted 静默、sender 元数据', async t => {
  const w = await setupWorld(t);
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'alice', display_name: '爱丽丝', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'outsider', display_name: '局外人', password: MEMBER_PASS, role: 'member',
  }));

  // 单人频道（仅 admin）：普通发言直接唤醒 main
  const singlePost = await w.ok<{ id: number; to: string; status: string }>(
    w.exec('user:admin', 'channel.post', { channel: 'ch1', body: '单人直接问候' }),
  );
  assert.equal(singlePost.to, 'main.ch1.local');
  assert.equal(singlePost.status, 'queued');
  // 清理队列方便后续观察
  w.store.update(singlePost.id, { status: 'done' });

  // 拉入 alice -> 变成 2 人群聊
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));

  // 监听 WS 广播：alice 收到消息，outsider 收不到
  const aliceLogin = await w.login('alice', MEMBER_PASS);
  const outsiderLogin = await w.login('outsider', MEMBER_PASS);
  const aliceWs = await connectWs(w.port, aliceLogin.cookie);
  const outsiderWs = await connectWs(w.port, outsiderLogin.cookie);
  t.after(() => { aliceWs.close(); outsiderWs.close(); });

  // 多人群聊未 @：不唤醒 main，status=done，to='channel'
  const chat1 = await w.ok<{ id: number; to: string; status: string; sender_name: string; sender_role: string }>(
    w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '大家今天下午三点开会' }),
  );
  assert.equal(chat1.to, 'channel');
  assert.equal(chat1.status, 'done');
  assert.equal(chat1.sender_name, '爱丽丝');
  assert.equal(chat1.sender_role, 'member');
  assert.equal(w.store.inbox('main.ch1.local').length, 0);

  await new Promise(r => setTimeout(r, 50));
  assert.ok(aliceWs.frames.some(f => f.type === 'message' && (f.message as { id: number }).id === chat1.id));
  assert.equal(outsiderWs.frames.some(f => f.type === 'message'), false);

  // @main 唤醒 main，并通过真实 runner 验证 turnPrompt 注入分隔后的群聊背景消息
  const capturedPrompts: string[] = [];
  const runner = createRunner({
    store: w.store,
    mailbox: w.mailbox,
    daemon: w.daemon,
    turns: w.turns,
    models: w.models,
    providers: w.providers.repository,
    config: w.config,
    shell: { killRunning: async () => false, sweep: async () => {} },
    url: () => `${w.base}/mcp`,
    coalesceMs: 0,
    scanMs: 60_000,
    runtimes: {
      claude: {
        start: async opts => {
          capturedPrompts.push(opts.prompt);
          // 确认本轮消息已读并回复
          await w.exec('main.ch1.local', 'inbox.read', {});
          await w.exec('main.ch1.local', 'channel.post', { channel: 'ch1', body: '已记录三点开会' });
          return { code: 0, stdout: JSON.stringify({ is_error: false, terminal_reason: 'completed' }), stderr: '' };
        },
        kill: async () => {},
        removeVolume: async () => {},
        sweep: async () => {},
      },
    },
  });
  runner.start();
  t.after(() => runner.stop());

  const atPost = await w.ok<{ id: number; to: string; status: string }>(
    w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '@main 帮我总结一下刚才约的时间' }),
  );
  assert.equal(atPost.to, 'main.ch1.local');
  assert.equal(atPost.status, 'queued');

  for (let i = 0; i < 40 && capturedPrompts.length === 0; i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(capturedPrompts.length, 1);
  assert.match(capturedPrompts[0], /\[群聊背景消息/);
  assert.match(capturedPrompts[0], /大家今天下午三点开会/);
  assert.match(capturedPrompts[0], /爱丽丝/);
  assert.match(capturedPrompts[0], /member/);

  // 停掉 runner 以便检查后续入队状态
  await runner.stop();

  // @Bot（大写 B）在多人频道同样唤醒 main（含句中标点或中文后紧跟 @Bot）
  const atBotPost = await w.ok<{ id: number; to: string; status: string }>(
    w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '@Bot 帮我确认一下三点半的日程' }),
  );
  assert.equal(atBotPost.to, 'main.ch1.local');
  assert.equal(atBotPost.status, 'queued');

  const midPunctBotPost = await w.ok<{ id: number; to: string; status: string }>(
    w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '能挂定时器不，@Bot' }),
  );
  assert.equal(midPunctBotPost.to, 'main.ch1.local');
  assert.equal(midPunctBotPost.status, 'queued');

  const midCjkBotPost = await w.ok<{ id: number; to: string; status: string }>(
    w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '能挂定时器不@Bot' }),
  );
  assert.equal(midCjkBotPost.to, 'main.ch1.local');
  assert.equal(midCjkBotPost.status, 'queued');

  // 邮箱地址里的 @bot 不应误唤醒 main
  const emailPost = await w.ok<{ id: number; to: string; status: string }>(
    w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '发邮件给 foo@bot.com 看下' }),
  );
  assert.equal(emailPost.to, 'channel');
  assert.equal(emailPost.status, 'done');

  // reply_to main 的消息也能唤醒 main
  const mainReply = await w.ok<{ id: number }>(
    w.exec('main.ch1.local', 'channel.post', { channel: 'ch1', body: '已确认三点开会' }),
  );
  const replyPost = await w.ok<{ id: number; to: string; status: string }>(
    w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '顺便改到三点半', reply_to: mainReply.id }),
  );
  assert.equal(replyPost.to, 'main.ch1.local');
  assert.equal(replyPost.status, 'queued');

  // 切换 trigger_mode='muted' 后，即使 @main 或 reply_to main 也不唤醒 main
  await w.ok(w.exec('user:admin', 'channel.update', { id: 'ch1', trigger_mode: 'muted' }));
  const mutedPost = await w.ok<{ id: number; to: string; status: string }>(
    w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '@main 静音模式测试', reply_to: mainReply.id }),
  );
  assert.equal(mutedPost.to, 'channel');
  assert.equal(mutedPost.status, 'done');
});

test('4. 普通成员工具授权门禁：频道内对话放行、只读/写外部工具均需授权、绝不继承 owner 规则与 auto_run', async t => {
  const w = await setupWorld(t);
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'alice', display_name: 'Alice', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));
  enlistAgent(w.store, 'w1.ch1.local', { grants: ['*'] });

  // 打开项目 auto_run 并给 owner 放行 crm.update 规则
  await w.ok(w.exec('user:admin', 'project.update', { id: 'p1', auto_run: true }));
  w.store.addRule({
    grantee_type: 'owner', grantee_id: null, scope: 'all', project: null, cmd: 'crm.update', target_id: null,
    app: 'crm', created_by: 'admin', expires_at: null, source: 'approval', created_from: null, created_at: '2026-12-21T09:00:00.000Z',
  });

  // 模拟由 alice 触发的 main 轮次
  w.beginTurn('main.ch1.local', 1, 'alice');

  // 1) 频道内对话/协调命令（MEMBER_DIRECT_CMDS）直接放行
  await w.ok(w.exec('main.ch1.local', 'project.get', {}));
  await w.ok(w.exec('main.ch1.local', 'outbox.send', { to: 'w1.ch1.local', body: '帮我查一下 CRM' }));

  // 2) 只读外部工具 crm.query（risk='read'）对 member 仍触发审批，不直接放行
  const pendingRead = w.exec('main.ch1.local', 'crm.query', { q: 'orders' }, 'm-read-1');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(w.counts().readRuns, 0);
  const approvals1 = await w.ok<{ approvals: { id: number; cmd: string; requested_by: string | null }[] }>(
    w.exec('user:admin', 'approval.list', {}),
  );
  assert.equal(approvals1.approvals.length, 1);
  assert.equal(approvals1.approvals[0].cmd, 'crm.query');
  assert.equal(approvals1.approvals[0].requested_by, 'alice');

  // releaseAuto（即使再次切换 auto_run）绝不误放行 member 的审批
  await w.ok(w.exec('user:admin', 'project.update', { id: 'p1', auto_run: false }));
  await w.ok(w.exec('user:admin', 'project.update', { id: 'p1', auto_run: true }));
  assert.equal(w.counts().readRuns, 0);

  // owner 按 grant_scope_mode='app_read' 批准 project 级 user 授权 -> 立即放行 crm.query
  await w.ok(w.exec('user:admin', 'approval.decide', {
    id: approvals1.approvals[0].id,
    decision: 'project',
    grant_scope_mode: 'app_read',
  }));
  const readOut = await w.ok<{ ok: boolean; runs: number }>(pendingRead);
  assert.equal(readOut.ok, true);
  assert.equal(readOut.runs, 1);

  // 再次调用只读 crm.query 命中 *:read 规则直接放行
  const readOut2 = await w.ok<{ runs: number }>(w.exec('main.ch1.local', 'crm.query', { q: 'orders-2' }, 'm-read-2'));
  assert.equal(readOut2.runs, 2);

  // 3) 写操作 crm.update 不被 *:read 覆盖、也不继承 owner 规则与 auto_run -> 仍须审批
  const pendingExt = w.exec('main.ch1.local', 'crm.update', { id: 'ord-9' }, 'm-ext-1');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(w.counts().extRuns, 0);
  const approvals2 = await w.ok<{ approvals: { id: number; cmd: string }[] }>(
    w.exec('user:admin', 'approval.list', {}),
  );
  assert.equal(approvals2.approvals.length, 1);
  assert.equal(approvals2.approvals[0].cmd, 'crm.update');

  // 拒绝并带原因
  await w.ok(w.exec('user:admin', 'approval.decide', {
    id: approvals2.approvals[0].id,
    decision: 'reject',
    note: '需要财务复核',
  }));
  const rejected = await w.fail(pendingExt);
  assert.equal(rejected.code, 'FORBIDDEN');
  assert.match(rejected.message, /需要财务复核/);
  const rejectedRow = w.store.get(approvals2.approvals[0].id)!;
  assert.equal(rejectedRow.decided_by, 'admin');
  assert.equal(rejectedRow.reject_reason, '需要财务复核');
  w.turns.end('main.ch1.local');
});

test('5. 防提权硬门禁：worker 因果继承 triggered_by、不混批/不吸收、禁拉 member 进内部项目、严防越权端点与 WS', async t => {
  const w = await setupWorld(t);
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'alice', display_name: 'Alice', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));
  enlistAgent(w.store, 'w1.ch1.local', { grants: ['*'] });

  // 1) 内部项目 octopus 禁止拉入普通成员
  const octopusCh = w.store.listChannels('octopus')[0];
  assert.equal((await w.fail(w.exec('user:admin', 'channel.member_add', {
    channel: octopusCh.id, user_id: 'alice',
  }))).code, 'FORBIDDEN');

  // 2) worker 因果继承 triggered_by：alice -> main -> outbox.send -> worker -> crm.query 仍触发审批
  w.beginTurn('main.ch1.local', 1, 'alice');
  const sentToWorker = await w.ok<{ id: number; chain_id: string }>(
    w.exec('main.ch1.local', 'outbox.send', { to: 'w1.ch1.local', body: '去查 crm' }),
  );
  w.turns.end('main.ch1.local');

  const workerMsg = w.store.get(sentToWorker.id)!;
  assert.equal(workerMsg.triggered_by, 'alice');

  // 开启 worker 轮次并继承 triggered_by='alice'
  w.beginTurn('w1.ch1.local', 2, workerMsg.triggered_by, [sentToWorker.chain_id]);
  const workerCall = w.exec('w1.ch1.local', 'crm.query', { q: 'via-worker' }, 'w-read-1');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(w.counts().readRuns, 0);
  const pending = await w.ok<{ approvals: { id: number; requested_by: string | null; from: string }[] }>(
    w.exec('user:admin', 'approval.list', {}),
  );
  assert.equal(pending.approvals.length, 1);
  assert.equal(pending.approvals[0].from, 'w1.ch1.local');
  assert.equal(pending.approvals[0].requested_by, 'alice');
  await w.ok(w.exec('user:admin', 'approval.decide', { id: pending.approvals[0].id, decision: 'once' }));
  await w.ok(workerCall);
  w.turns.end('w1.ch1.local');

  // 3) inbox.read 动态吸收防混批：admin 轮次中不吸收 alice 发来的消息
  const adminMsg = await w.ok<{ id: number }>(
    w.exec('user:admin', 'channel.post', { channel: 'ch1', body: '@main admin 任务' }),
  );
  const aliceMsg = await w.ok<{ id: number }>(
    w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '@main alice 任务' }),
  );
  w.store.update(adminMsg.id, { status: 'claimed', claimed_at: '2026-12-21T09:00:00.000Z' });
  const openTurn = w.store.addTurn({
    address: 'main.ch1.local',
    message_ids: [adminMsg.id],
    started_at: '2026-12-21T09:00:00.000Z',
    triggered_by: 'admin',
  });
  w.beginTurn('main.ch1.local', openTurn.id, 'admin');
  const readPage = await w.ok<{ messages: { id: number }[] }>(w.exec('main.ch1.local', 'inbox.read', {}));
  assert.deepEqual(readPage.messages.map(m => m.id), [adminMsg.id]);
  assert.equal(w.store.get(aliceMsg.id)?.status, 'queued');
  w.turns.end('main.ch1.local');
  w.store.finishTurn(openTurn.id, { finished_at: '2026-12-21T09:00:01.000Z', outcome: 'completed', usage: null, error: null });
  w.store.update(adminMsg.id, { status: 'done' });
  w.store.update(aliceMsg.id, { status: 'done' });

  // 3b) runner.turn() 批量领取严禁合并不同触发者（alice 与 admin 必须分两轮执行）
  const turnBatches: { ids: number[]; triggeredBy: string | null }[] = [];
  const batchRunner = createRunner({
    store: w.store,
    mailbox: w.mailbox,
    daemon: w.daemon,
    turns: w.turns,
    models: w.models,
    providers: w.providers.repository,
    config: w.config,
    shell: { killRunning: async () => false, sweep: async () => {} },
    url: () => `${w.base}/mcp`,
    coalesceMs: 30,
    scanMs: 60_000,
    runtimes: {
      claude: {
        start: async () => {
          const open = w.store.openTurn('main.ch1.local')!;
          w.turns.listed('main.ch1.local');
          if (open.message_ids.length) {
            turnBatches.push({ ids: [...open.message_ids], triggeredBy: open.triggered_by });
            await w.exec('main.ch1.local', 'inbox.read', {});
            await w.exec('main.ch1.local', 'inbox.ack', { ids: open.message_ids });
          }
          return { code: 0, stdout: JSON.stringify({ is_error: false, terminal_reason: 'completed' }), stderr: '' };
        },
        kill: async () => {},
        removeVolume: async () => {},
        sweep: async () => {},
      },
    },
  });
  batchRunner.start();
  t.after(() => batchRunner.stop());
  const m1 = await w.ok<{ id: number }>(w.exec('user:admin', 'channel.post', { channel: 'ch1', body: '@main batch admin' }));
  const m2 = await w.ok<{ id: number }>(w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '@main batch alice' }));
  for (let i = 0; i < 60 && turnBatches.length < 2; i++) await new Promise(r => setTimeout(r, 25));
  await batchRunner.stop();
  assert.deepEqual(turnBatches, [
    { ids: [m1.id], triggeredBy: 'admin' },
    { ids: [m2.id], triggeredBy: 'alice' },
  ]);

  // 4) HTTP 敏感端点与 owner-only 命令越权阻断
  const aliceLogin = await w.login('alice', MEMBER_PASS);
  const aliceHeaders = { cookie: aliceLogin.cookie, origin: w.base };
  // owner-only 命令不可见且执行报 404 NOT_FOUND
  for (const cmd of ['user.list', 'user.create', 'rule.grant', 'approval.decide', 'project.update', 'project.delete', 'credential.list', 'system.config_update']) {
    const res = await w.post('execute', { name: cmd, arguments: {} }, aliceHeaders);
    assert.equal(res.status, 404, `${cmd} should be hidden from member`);
  }
  // /api/credentials/:id/reveal -> 403
  const credReveal = await fetch(`${w.base}/api/credentials/cred-1/reveal`, { method: 'POST', headers: aliceHeaders });
  assert.equal(credReveal.status, 403);
  // /browser/vnc/:id WebSocket 升级 -> 403
  const vncStatus = await new Promise<number>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port: w.port,
      path: '/browser/vnc/chrome',
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': Buffer.alloc(16, 5).toString('base64'),
        origin: w.base,
        cookie: aliceLogin.cookie,
      },
    });
    req.on('response', res => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('upgrade', (_res, sock) => { sock.destroy(); resolve(101); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(vncStatus, 403);
  // DELETE /api/projects/p1 -> 403
  const delProj = await fetch(`${w.base}/api/projects/p1`, { method: 'DELETE', headers: aliceHeaders });
  assert.equal(delProj.status, 403);

  // 非成员频道附件不可下载
  const ch2 = await w.ok<{ id: string }>(w.exec('user:admin', 'channel.create', { project: 'p1', name: 'secret-room' }));
  w.store.addArtifact({
    ref: 'artifact:secret-1',
    file: 'a'.repeat(64),
    project: 'p1',
    channel: ch2.id,
    name: 'secret.txt',
    size: 5,
    saved_by: 'user:admin',
    saved_at: '2026-12-21T09:00:00.000Z',
    source: 'agent',
    mime: 'text/plain',
    message_id: null,
  });
  const assetRes = await fetch(`${w.base}/assets/artifact:secret-1`, { headers: { cookie: aliceLogin.cookie } });
  assert.equal(assetRes.status, 404);
});

test('6. 多管理员或签（OR-sign）审批与 approval.list 可见隔离、频道级授权决策', async t => {
  const w = await setupWorld(t);
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'owner2', display_name: '二号管理员', password: ADMIN_PASS, role: 'owner',
  }));
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'alice', display_name: 'Alice', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'bob', display_name: 'Bob', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'bob' }));

  w.beginTurn('main.ch1.local', 1, 'alice');
  const callPromise = w.exec('main.ch1.local', 'crm.query', { q: 'shared' }, 'or-sign-1');
  await new Promise(r => setTimeout(r, 20));

  // owner2 和 alice 能看到审批，bob 看不到 alice 的审批
  const owner2List = await w.ok<{ approvals: { id: number }[] }>(w.exec('user:owner2', 'approval.list', {}));
  const aliceList = await w.ok<{ approvals: { id: number }[] }>(w.exec('user:alice', 'approval.list', {}));
  const bobList = await w.ok<{ approvals: { id: number }[] }>(w.exec('user:bob', 'approval.list', {}));
  assert.equal(owner2List.approvals.length, 1);
  assert.equal(aliceList.approvals.length, 1);
  assert.equal(bobList.approvals.length, 0);

  // owner2 直接批准（OR-sign）并选择 channel 级授权，惠及同频道 bob
  const decided = await w.ok<{ rule: { grantee_type: string; grantee_id: string } | null }>(
    w.exec('user:owner2', 'approval.decide', { id: owner2List.approvals[0].id, decision: 'channel' }),
  );
  assert.equal(decided.rule?.grantee_type, 'channel');
  assert.equal(decided.rule?.grantee_id, 'ch1');
  await w.ok(callPromise);
  assert.equal(w.store.get(owner2List.approvals[0].id)?.decided_by, 'owner2');
  w.turns.end('main.ch1.local');

  // 同一请求不能重复审批
  assert.equal((await w.fail(w.exec('user:admin', 'approval.decide', {
    id: owner2List.approvals[0].id, decision: 'once',
  }))).code, 'INVALID_ARGUMENTS');

  // bob 在同频道触发 crm.query，命中频道级规则直接放行
  w.beginTurn('main.ch1.local', 2, 'bob');
  const bobOut = await w.ok<{ ok: boolean }>(w.exec('main.ch1.local', 'crm.query', { q: 'bob-via-channel-rule' }, 'bob-read-1'));
  assert.equal(bobOut.ok, true);
  w.turns.end('main.ch1.local');
});

test('7. 建项目/建频道统一申请门禁与成员自建项目护栏（auto_run=false、不可自批/提权、owner 始终可见）', async t => {
  const w = await setupWorld(t);
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'alice', display_name: 'Alice', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'bob', display_name: 'Bob', password: MEMBER_PASS, role: 'member',
  }));

  // 未授权时调用 project.create 与 channel.create 返回 PERMISSION_DENIED + can_request=true
  const deniedProj = await w.fail(w.exec('user:alice', 'project.create', { name: 'alice-lab' }));
  assert.equal(deniedProj.code, 'PERMISSION_DENIED');
  assert.equal(deniedProj.can_request, true);

  const deniedCh = await w.fail(w.exec('user:alice', 'channel.create', { project: 'p1', name: 'sub' }));
  assert.equal(deniedCh.code, 'PERMISSION_DENIED');
  assert.equal(deniedCh.can_request, true);

  // 普通成员尚未创建任何项目时不能查 user.directory
  assert.equal((await w.fail(w.exec('user:alice', 'user.directory', {}))).code, 'FORBIDDEN');

  // alice 通过 approval.request_grant 发起建项目权限申请
  const reqGrant = await w.ok<{ id: number; state: string; cmd: string }>(
    w.exec('user:alice', 'approval.request_grant', {
      cmd: 'project.create',
      reason: '需要建一个数据分析项目',
    }, 'grant-req-1'),
  );
  assert.equal(reqGrant.state, 'waiting');
  assert.equal(reqGrant.cmd, 'project.create');

  // 管理员审批同意（project/all 均生成 project.create 的全局 user 规则）
  const decided = await w.ok<{ rule: { grantee_type: string; grantee_id: string; cmd: string } | null }>(
    w.exec('user:admin', 'approval.decide', { id: reqGrant.id, decision: 'all' }),
  );
  assert.equal(decided.rule?.grantee_type, 'user');
  assert.equal(decided.rule?.grantee_id, 'alice');
  assert.equal(decided.rule?.cmd, 'project.create');

  // user.me 立即反映 can_create_project = true
  const me = await w.ok<{ can_create_project: boolean }>(w.exec('user:alice', 'user.me', {}));
  assert.equal(me.can_create_project, true);

  // alice 成功建项目：强制 auto_run=false、created_by='alice'、自动加入 default 频道
  const createdProj = await w.ok<{ id: string; auto_run: boolean; created_by: string | null; channels: { id: string }[] }>(
    w.exec('user:alice', 'project.create', { name: 'Alice Lab' }),
  );
  assert.equal(createdProj.id, 'alice-lab');
  assert.equal(createdProj.auto_run, false);
  assert.equal(createdProj.created_by, 'alice');
  assert.equal(w.store.isChannelMember(createdProj.channels[0].id, 'alice'), true);

  // alice 可在自己创建的项目里直接新建频道、使用 user.directory 并拉人（但不能带 pregrants）
  const dir = await w.ok<{ users: { account: string }[] }>(w.exec('user:alice', 'user.directory', {}));
  assert.ok(dir.users.some(u => u.account === 'bob'));

  const ownCh = await w.ok<{ id: string; project: string }>(
    w.exec('user:alice', 'channel.create', { project: 'alice-lab', name: 'weekly' }),
  );
  assert.equal(ownCh.project, 'alice-lab');

  await w.ok(w.exec('user:alice', 'channel.member_add', { channel: ownCh.id, user_id: 'bob' }));
  assert.equal(w.store.isChannelMember(ownCh.id, 'bob'), true);

  // 项目创建者仍不可绕过 owner-only 护栏：不能带 pregrants、不能改 auto_run、不能自批、不能删项目
  assert.equal((await w.fail(w.exec('user:alice', 'channel.member_add', {
    channel: ownCh.id, user_id: 'bob', pregrants: [{ cmd: 'crm.query' }],
  }))).code, 'FORBIDDEN');
  assert.equal((await w.fail(w.exec('user:alice', 'project.update', { id: 'alice-lab', auto_run: true }))).code, 'NOT_FOUND');
  assert.equal((await w.fail(w.exec('user:alice', 'project.delete', { id: 'alice-lab' }))).code, 'NOT_FOUND');

  // owner 始终能看到并管理 alice 自建的项目
  const adminProjects = await w.ok<{ projects: { id: string }[] }>(w.exec('user:admin', 'project.list', {}));
  assert.ok(adminProjects.projects.some(p => p.id === 'alice-lab'));
  await w.ok(w.exec('user:admin', 'project.update', { id: 'alice-lab', auto_run: true }));
  assert.equal(w.store.getProject('alice-lab')?.auto_run, true);

  // 非成员看不到 alice-lab（但 bob 被拉进 weekly 频道后能看到 alice-lab 及 weekly，且看不到 default 频道）
  const bobProjects = await w.ok<{ projects: { id: string }[] }>(
    w.exec('user:bob', 'project.list', {}),
  );
  assert.ok(bobProjects.projects.some(p => p.id === 'alice-lab'));
  const bobLabDetail = await w.ok<{ id: string; channels: { id: string }[] }>(
    w.exec('user:bob', 'project.get', { id: 'alice-lab' }),
  );
  assert.deepEqual(bobLabDetail.channels.map(c => c.id), [ownCh.id]);
});

test('8. 安全回归 #1 + Nit #4：canvasDirect 禁止普通成员绕过授权自批/调用只读白名单与 ownerOnly 命令，以及项目可见性隔离', async t => {
  const w = await setupWorld(t);
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'alice', display_name: 'Alice', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));

  const created = await w.ok<{ canvas: { id: string } }>(
    w.exec('main.ch1.local', 'canvas.create', { title: 'CRM 看板', html: '<div>board</div>' }),
  );
  const canvasId = created.canvas.id;

  const adminLogin = await w.login('admin', ADMIN_PASS);
  const aliceLogin = await w.login('alice', MEMBER_PASS);
  const adminHeaders = { cookie: adminLogin.cookie, origin: w.base };
  const aliceHeaders = { cookie: aliceLogin.cookie, origin: w.base };

  // 未授权普通成员通过画布直调 canvasReadable 只读命令 crm.query -> 403 PERMISSION_DENIED + can_request=true
  const readBlocked = await w.post('api/canvas/call', {
    canvas_id: canvasId, cmd: 'crm.query', args: { q: 'secret' },
  }, aliceHeaders);
  assert.equal(readBlocked.status, 403);
  assert.equal((readBlocked.body.error as { code?: string; can_request?: boolean })?.code, 'PERMISSION_DENIED');
  assert.equal((readBlocked.body.error as { code?: string; can_request?: boolean })?.can_request, true);
  assert.equal(w.counts().readRuns, 0);

  // 未授权普通成员通过画布直调 external 命令 crm.update -> 直接 403 PERMISSION_DENIED（绝不触发 canvas.approve 自批卡片）
  const extBlocked = await w.post('api/canvas/call', {
    canvas_id: canvasId, cmd: 'crm.update', args: { id: '42' }, wait_for_approval: false,
  }, aliceHeaders);
  assert.equal(extBlocked.status, 403);
  assert.equal((extBlocked.body.error as { code?: string; can_request?: boolean })?.code, 'PERMISSION_DENIED');
  assert.equal((extBlocked.body.error as { code?: string; can_request?: boolean })?.can_request, true);
  assert.equal(w.counts().extRuns, 0);

  // 画布直调 schedule.create（写操作）对成员与管理员一律 403 FORBIDDEN
  const schMember = await w.post('api/canvas/call', {
    canvas_id: canvasId, cmd: 'schedule.create', args: { name: 'evil', prompt: 'x', trigger_kind: 'cron', cron_expr: '0 9 * * *' },
  }, aliceHeaders);
  assert.equal(schMember.status, 403);
  assert.equal((schMember.body.error as { code?: string })?.code, 'FORBIDDEN');
  const schAdmin = await w.post('api/canvas/call', {
    canvas_id: canvasId, cmd: 'schedule.create', args: { name: 'evil', prompt: 'x', trigger_kind: 'cron', cron_expr: '0 9 * * *' },
  }, adminHeaders);
  assert.equal(schAdmin.status, 403);
  assert.equal((schAdmin.body.error as { code?: string })?.code, 'FORBIDDEN');

  // 管理员可正常通过画布直调 schedule.list（200）
  const schListAdmin = await w.post('api/canvas/call', {
    canvas_id: canvasId, cmd: 'schedule.list', args: {},
  }, adminHeaders);
  assert.equal(schListAdmin.status, 200);

  // 管理员为 alice 授予 crm.query 后，alice 通过画布直调 crm.query 放行（200）
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: 'crm.query', app: 'crm',
  }));
  const readAllowed = await w.post('api/canvas/call', {
    canvas_id: canvasId, cmd: 'crm.query', args: { q: 'ok' },
  }, aliceHeaders);
  assert.equal(readAllowed.status, 200);
  assert.equal(w.counts().readRuns, 1);

  // Nit #4：非成员查不可见项目的 artifact.list / canvas.list(pinned_only) 均返回 INVALID_ARGUMENTS，无项目存在性探测
  const secretProj = await w.ok<{ id: string }>(w.exec('user:admin', 'project.create', { name: 'hidden-vault' }));
  assert.equal((await w.fail(w.exec('user:alice', 'artifact.list', { project: secretProj.id }))).code, 'INVALID_ARGUMENTS');
  assert.equal((await w.fail(w.exec('user:alice', 'canvas.list', { project: secretProj.id, pinned_only: true }))).code, 'INVALID_ARGUMENTS');
});

test('9. 安全回归 #2：approval.request_grant / rule.grant / pregrants 拒绝未知、ownerOnly 与系统通配符，Agent 成员轮次强拦截 ownerOnly', async t => {
  const w = await setupWorld(t);
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'alice', display_name: 'Alice', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));

  // approval.request_grant 拒绝未知命令、ownerOnly 命令、敏感/管理前缀通配符
  assert.equal((await w.fail(w.exec('user:alice', 'approval.request_grant', { cmd: 'nonexistent.magic' }))).code, 'INVALID_ARGUMENTS');
  for (const ownerCmd of ['user.create', 'credential.list', 'ops.admin_only', 'peer.add', 'browsers.clear_profile', 'system.config_update']) {
    assert.equal((await w.fail(w.exec('user:alice', 'approval.request_grant', { cmd: ownerCmd }))).code, 'FORBIDDEN', `request_grant should reject ${ownerCmd}`);
  }
  for (const sysApp of ['user', 'credential', 'daemon', 'rule', 'approval', 'system', 'node', 'token', 'account', 'provider', 'app', 'connector', 'role']) {
    assert.equal((await w.fail(w.exec('user:alice', 'approval.request_grant', { cmd: '*', app: sysApp }))).code, 'FORBIDDEN', `request_grant * should reject ${sysApp}`);
    assert.equal((await w.fail(w.exec('user:alice', 'approval.request_grant', { cmd: '*:read', app: sysApp }))).code, 'FORBIDDEN', `request_grant *:read should reject ${sysApp}`);
  }

  // rule.grant 与 pregrants 同样拒绝未知、ownerOnly 与敏感/管理通配符
  assert.equal((await w.fail(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'all', cmd: 'unknown.cmd',
  }))).code, 'INVALID_ARGUMENTS');
  assert.equal((await w.fail(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: 'credential.list',
  }))).code, 'FORBIDDEN');
  assert.equal((await w.fail(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: 'browsers.clear_profile',
  }))).code, 'FORBIDDEN');
  assert.equal((await w.fail(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: '*', app: 'credential',
  }))).code, 'FORBIDDEN');
  assert.equal((await w.fail(w.exec('user:admin', 'user.create', {
    account: 'bob', display_name: 'Bob', password: MEMBER_PASS, role: 'member',
    pregrants: [{ scope: 'all', cmd: 'user.create' }],
  }))).code, 'FORBIDDEN');
  assert.equal((await w.fail(w.exec('user:admin', 'channel.member_add', {
    channel: 'ch1', user_id: 'alice',
    pregrants: [{ scope: 'project', cmd: '*', app: 'credential' }],
  }))).code, 'FORBIDDEN');

  // 允许非 ownerOnly 工具与定时任务/运维能力申请与预授权
  await w.ok(w.exec('user:alice', 'approval.request_grant', { cmd: 'crm.query', app: 'crm', project: 'p1' }));
  await w.ok(w.exec('user:alice', 'approval.request_grant', { cmd: 'schedule.create', project: 'p1', channel: 'ch1' }));
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: '*:read', app: 'crm',
  }));
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: '*', app: 'schedules',
  }));

  // Agent 在普通成员轮次调用 ownerOnly 命令（ops.admin_only / peer.add / browsers.clear_profile）直接硬拒绝，绝不进入审批队列
  w.beginTurn('main.ch1.local', 1, 'alice');
  const opsBlocked = await w.fail(w.exec('main.ch1.local', 'ops.admin_only', { action: 'deploy' }));
  assert.equal(opsBlocked.code, 'NOT_FOUND');
  const peerAddBlocked = await w.fail(w.exec('main.ch1.local', 'peer.add', { host: 'mini' }));
  assert.equal(peerAddBlocked.code, 'NOT_FOUND');
  const clearProfileBlocked = await w.fail(w.exec('main.ch1.local', 'browsers.clear_profile', { id: 'chromium' }));
  assert.equal(clearProfileBlocked.code, 'NOT_FOUND');
  // 确认没有生成任何等待审批的 ownerOnly 命令记录
  const pending = await w.ok<{ approvals: { cmd: string }[] }>(w.exec('user:admin', 'approval.list', {}));
  assert.equal(pending.approvals.some(a => a.cmd === 'ops.admin_only' || a.cmd === 'peer.add' || a.cmd === 'browsers.clear_profile'), false);
  w.turns.end('main.ch1.local');

  // Agent 在 owner 轮次可正常调用 ownerOnly 命令 ops.admin_only
  w.beginTurn('main.ch1.local', 2, 'admin');
  const opsOk = await w.ok<{ ok: boolean }>(w.exec('main.ch1.local', 'ops.admin_only', { action: 'deploy' }));
  assert.equal(opsOk.ok, true);
  w.turns.end('main.ch1.local');
});

test('10. 安全回归 #3：worker.stop / channel.stopped / agent.paused 保留 triggered_by 且多触发者 fail-closed 为受限哨兵', async t => {
  const w = await setupWorld(t);
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'alice', display_name: 'Alice', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'bob', display_name: 'Bob', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'bob' }));

  // 1. mergeTriggerers 对多用户/混批严格 fail-closed 为 RESTRICTED_TRIGGERER，绝不回退为 null
  assert.equal(mergeTriggerers(w.store, ['alice', 'bob']), RESTRICTED_TRIGGERER);
  assert.equal(mergeTriggerers(w.store, ['admin', 'alice']), RESTRICTED_TRIGGERER);
  assert.equal(mergeTriggerers(w.store, [null, 'alice']), RESTRICTED_TRIGGERER);
  assert.equal(mergeTriggerers(w.store, ['alice']), 'alice');
  assert.equal(mergeTriggerers(w.store, [null, 'admin']), 'admin');
  assert.equal(w.store.isOwnerId(RESTRICTED_TRIGGERER), false);

  // turns.begin 传入两位成员的消息时，自动降权为 RESTRICTED_TRIGGERER，且不匹配任何用户/owner 规则
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: 'crm.query', app: 'crm',
  }));
  const m1 = await w.ok<{ id: number }>(w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '@main msg1' }));
  const m2 = await w.ok<{ id: number }>(w.exec('user:bob', 'channel.post', { channel: 'ch1', body: '@main msg2' }));
  w.turns.begin('main.ch1.local', 50, [], undefined, undefined, undefined, [m1.id, m2.id]);
  assert.equal(w.turns.triggeredBy('main.ch1.local'), RESTRICTED_TRIGGERER);
  assert.equal(w.store.matchRule('p1', 'crm.query', null, {
    granteeType: 'member', userId: RESTRICTED_TRIGGERER, channelId: 'ch1', app: 'crm', isReadOnly: true,
  }), undefined);
  // 受限哨兵轮次同样不能调用 ownerOnly 命令
  assert.equal((await w.fail(w.exec('main.ch1.local', 'peer.delegate', { host: 'mini', body: 'x' }))).code, 'NOT_FOUND');
  w.turns.end('main.ch1.local');

  // 2. 普通成员 alice 停止 worker -> worker.stopped 事件与 report 均携带 triggered_by='alice'
  enlistAgent(w.store, 'w1.ch1.local', { model: 'mock/m1', grants: ['shell'], targets: [] });
  await w.ok(w.exec('user:alice', 'worker.stop', { address: 'w1.ch1.local' }));
  const pendingEvents = w.store.events.pending('main.ch1.local', 10);
  const stoppedEv = pendingEvents.find(ev => ev.type === 'worker.stopped');
  assert.ok(stoppedEv, 'expected worker.stopped event queued for main');
  assert.equal(stoppedEv.payload.triggered_by, 'alice');
  assert.equal(stoppedEv.caller, 'user:alice');

  // runner 因 worker.stopped 唤醒 main 时，新轮次 triggered_by 继承 'alice' 而非 null
  let observedTurnTriggerer: string | null | undefined;
  const mockRuntime = {
    start: async () => {
      observedTurnTriggerer = w.turns.triggeredBy('main.ch1.local');
      return { code: 0, stdout: '{"type":"result","terminal_reason":"completed","is_error":false}', stderr: '' };
    },
    kill: async () => {},
    removeVolume: async () => {},
    sweep: async () => {},
  };
  const runner = createRunner({
    store: w.store,
    mailbox: w.mailbox,
    daemon: w.daemon,
    turns: w.turns,
    models: w.models,
    providers: w.providers.repository,
    config: w.config,
    shell: { killRunning: async () => {}, sweep: async () => {} },
    apps: w.apps,
    url: () => `${w.base}/mcp`,
    runtimes: {
      codex: mockRuntime,
      agy: mockRuntime,
      claude: mockRuntime,
      openai: mockRuntime,
    },
  });
  await runner.start();
  await new Promise(r => setTimeout(r, 80));
  await runner.stop();
  assert.equal(observedTurnTriggerer, 'alice');

  // 3. agent.interrupt 由 alice 触发时，channel.stopped 事件同样携带 triggered_by='alice'
  if (!w.store.getAgent('main.ch1.local')) enlistAgent(w.store, 'main.ch1.local');
  const unusedRuntime = {
    start: async () => { throw new Error('unused'); },
    kill: async () => {},
    removeVolume: async () => {},
    sweep: async () => {},
  };
  const interruptRunner = createRunner({
    store: w.store,
    mailbox: w.mailbox,
    daemon: w.daemon,
    turns: w.turns,
    models: w.models,
    providers: w.providers.repository,
    config: w.config,
    shell: { killRunning: async () => {}, sweep: async () => {} },
    apps: w.apps,
    url: () => `${w.base}/mcp`,
    runtimes: {
      codex: unusedRuntime,
      agy: unusedRuntime,
      claude: unusedRuntime,
      openai: unusedRuntime,
    },
  });
  interruptRunner.register(w.daemon.register);
  await w.ok(w.exec('user:alice', 'agent.interrupt', { channel: 'ch1', mode: 'main' }));
  const reports = w.store.search({ project: 'p1', channel: 'ch1' }, { kind: 'report' }, { limit: 10, offset: 0, order: 'desc' }).rows;
  const chStopped = reports.find(r => r.event_type === 'channel.stopped');
  assert.ok(chStopped);
  assert.equal(chStopped.triggered_by, 'alice');
});

test('11. 安全回归 #4：ui.capability_list/revoke 隔离与 resolveTargetUser 多用户频道严格防串控', async t => {
  const w = await setupWorld(t);
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'alice', display_name: 'Alice', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'bob', display_name: 'Bob', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'bob' }));

  const hiddenProj = await w.ok<{ id: string }>(w.exec('user:admin', 'project.create', { name: 'ui-secret' }));
  const cap = w.store.grantUiCapability({
    project: 'p1', capability: 'js', scope: 'project', now: Date.now(),
  });

  // 非成员查不可见项目 ui.capability_list -> NOT_FOUND
  assert.equal((await w.fail(w.exec('user:alice', 'ui.capability_list', { project: hiddenProj.id }))).code, 'NOT_FOUND');
  // 项目成员可查可见项目 ui.capability_list
  const aliceCaps = await w.ok<{ capabilities: { id: string }[] }>(w.exec('user:alice', 'ui.capability_list', { project: 'p1' }));
  assert.equal(aliceCaps.capabilities.some(c => c.id === cap.id), true);
  // ui.capability_revoke 仅限 owner（普通成员不可见 -> NOT_FOUND）
  assert.equal((await w.fail(w.exec('user:alice', 'ui.capability_revoke', { id: cap.id, project: 'p1' }))).code, 'NOT_FOUND');
  const revoked = await w.ok<{ revoked: boolean }>(w.exec('user:admin', 'ui.capability_revoke', { id: cap.id, project: 'p1' }));
  assert.equal(revoked.revoked, true);

  // 多用户频道（ch1 有 admin + alice + bob）且无当前轮次绑定时，ui.snapshot / ui.navigate / ui.act / ui.confirm 一律 FORBIDDEN
  await w.ok(w.exec('user:alice', 'channel.post', { channel: 'ch1', body: 'hi' }));
  w.uiBridge.onConnect('conn-alice', 'user:alice', () => true);
  assert.equal((await w.fail(w.exec('main.ch1.local', 'ui.snapshot', {}))).code, 'FORBIDDEN');
  assert.equal((await w.fail(w.exec('main.ch1.local', 'ui.navigate', { route: '#rules' }))).code, 'FORBIDDEN');
  assert.equal((await w.fail(w.exec('main.ch1.local', 'ui.act', { target: 'btn', action: 'click', base_rev: 1 }))).code, 'FORBIDDEN');
  assert.equal((await w.fail(w.exec('main.ch1.local', 'ui.confirm', { title: 't', summary: 's' }))).code, 'FORBIDDEN');

  // 当轮次绑定 triggeredBy='alice' 且已获 ui.confirm 授权时，ui.confirm 精确指向 user:alice
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: 'ui.confirm', app: 'ui',
  }));
  const alicePresence: string[] = [];
  const bobPresence: string[] = [];
  w.uiBridge.onConnect('conn-alice-2', 'user:alice', frame => { alicePresence.push(frame); return true; });
  w.uiBridge.onConnect('conn-bob-1', 'user:bob', frame => { bobPresence.push(frame); return true; });
  w.beginTurn('main.ch1.local', 88, 'alice');
  const confirmOk = await w.ok<{ message: { id: number } }>(w.exec('main.ch1.local', 'ui.confirm', { title: '确认', summary: '仅发给 alice' }));
  assert.ok(confirmOk.message.id > 0);
  assert.ok(alicePresence.length > 0);
  assert.equal(bobPresence.length, 0);
  w.turns.end('main.ch1.local');

  // 管理员轮次精确指向 user:admin
  w.beginTurn('main.ch1.local', 89, 'admin');
  const adminConfirmOk = await w.ok<{ message: { id: number } }>(w.exec('main.ch1.local', 'ui.confirm', { title: '管理员确认', summary: '仅发给 admin' }));
  assert.ok(adminConfirmOk.message.id > 0);
  w.turns.end('main.ch1.local');

  // 受限哨兵无法匹配任何规则
  w.beginTurn('main.ch1.local', 90, RESTRICTED_TRIGGERER);
  assert.equal(w.store.matchRule('p1', 'ui.confirm', null, {
    granteeType: 'member', userId: RESTRICTED_TRIGGERER, channelId: 'ch1', app: 'ui', isReadOnly: false,
  }), undefined);
  w.turns.end('main.ch1.local');
});

test('12. 安全回归 #5 + Nit #1 + Nit #3：成员建项目禁止绑定全局 apps、降级 owner 触发会话清理、空频道重启不回填 admin', async t => {
  const w = await setupWorld(t);
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'alice', display_name: 'Alice', password: MEMBER_PASS, role: 'member',
    pregrants: [{ scope: 'all', cmd: 'project.create' }],
  }));
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'owner2', display_name: '二号管理员', password: ADMIN_PASS, role: 'owner',
  }));

  // #5：已获 project.create 授权的普通成员不可携带 apps 绑定全局应用
  assert.equal((await w.fail(w.exec('user:alice', 'project.create', { name: 'evil-apps', apps: ['shell'] }))).code, 'FORBIDDEN');
  const okProj = await w.ok<{ id: string }>(w.exec('user:alice', 'project.create', { name: 'clean-proj', apps: [] }));
  assert.equal(okProj.id, 'clean-proj');

  // Nit #1：user.update 将 owner2 降级为 member 时立即触发 onSessionRevoked（清扫 VNC / 权限变更连接）
  const beforeRevoke = w.counts().sessionRevokedCount;
  await w.ok(w.exec('user:admin', 'user.update', { id: 'owner2', role: 'member' }));
  assert.equal(w.counts().sessionRevokedCount, beforeRevoke + 1);

  // Nit #3：清空频道成员后重开 SQLite 库，不会因启动迁移重新回填 admin
  const chEmpty = await w.ok<{ id: string }>(w.exec('user:admin', 'channel.create', { project: 'p1', name: 'empty-room' }));
  w.store.removeChannelMember(chEmpty.id, 'admin');
  assert.equal(w.store.channelMemberCount(chEmpty.id), 0);
  const reopened = openStore(w.dbPath);
  t.after(() => reopened.close());
  assert.equal(reopened.channelMemberCount(chEmpty.id), 0);
});

test('13. 安全回归 #6 + #7 + Nit #2：非 UTC 时区 expires_at 精确判定、grant 审批禁止 once/静默升全局、内置应用 target_id=null 与 owner 通配匹配', async t => {
  const w = await setupWorld(t, { now: () => new Date('2026-12-21T09:00:00.000Z') });
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'alice', display_name: 'Alice', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));

  // #6：+08:00 时区时间戳 '2026-12-21T16:59:59+08:00' 实际等于 '08:59:59.000Z'（已早于 now 09:00:00Z）
  // 规范化存储为 UTC ISO 且数值比较正确识别为已过期，不再被字符串字典序误判为未过期
  const expiredGrant = await w.ok<{ rule: { expires_at: string } }>(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1',
    cmd: 'crm.query', app: 'crm', expires_at: '2026-12-21T16:59:59+08:00',
  }));
  assert.equal(expiredGrant.rule.expires_at, '2026-12-21T08:59:59.000Z');
  assert.equal(w.store.matchRule('p1', 'crm.query', null, {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'crm', isReadOnly: true, nowIso: '2026-12-21T09:00:00.000Z',
  }), undefined);
  const aliceMe = await w.ok<{ grants: unknown[] }>(w.exec('user:alice', 'user.me', {}));
  assert.equal(aliceMe.grants.length, 0);

  // #7a：request_kind='grant' 拒绝 decision='once'，且未关联项目的申请拒绝 decision='project'（禁止静默升级为 scope='all'）
  const noProjGrant = await w.ok<{ id: number }>(w.exec('user:alice', 'approval.request_grant', {
    cmd: 'shell.exec', app: 'shell',
  }));
  assert.equal((await w.fail(w.exec('user:admin', 'approval.decide', { id: noProjGrant.id, decision: 'once' }))).code, 'INVALID_ARGUMENTS');
  assert.equal((await w.fail(w.exec('user:admin', 'approval.decide', { id: noProjGrant.id, decision: 'project' }))).code, 'INVALID_ARGUMENTS');

  // #7b：内置应用（shell）能力申请获批后 target_id 为 null，运行时调用 shell.exec 能真实命中规则放行
  const shellGrantReq = await w.ok<{ id: number }>(w.exec('user:alice', 'approval.request_grant', {
    cmd: 'shell.exec', app: 'shell', project: 'p1',
  }));
  const shellApproved = await w.ok<{ rule: { target_id: string | null; scope: string } }>(
    w.exec('user:admin', 'approval.decide', { id: shellGrantReq.id, decision: 'project' }),
  );
  assert.equal(shellApproved.rule.target_id, null);
  assert.equal(shellApproved.rule.scope, 'project');

  w.beginTurn('main.ch1.local', 99, 'alice');
  const shellRes = await w.ok<{ exit_code: number; stdout: string }>(w.exec('main.ch1.local', 'shell.exec', { cmd: 'echo hi' }, 'shell-1'));
  assert.equal(shellRes.exit_code, 0);
  assert.equal(shellRes.stdout, 'echo hi');
  assert.equal(w.counts().shellRuns, 1);
  w.turns.end('main.ch1.local');

  // Nit #2：owner 模式下 matchRule 一致支持 * 与 *:read 通配规则
  w.store.addRule({
    scope: 'project', project: 'p1', cmd: '*', target_id: null,
    grantee_type: 'owner', grantee_id: null, app: 'crm', created_by: 'admin',
    expires_at: null, source: 'approval', created_from: null, created_at: '2026-12-21T09:00:00.000Z',
  });
  const ownerMatched = w.store.matchRule('p1', 'crm.update', null, {
    granteeType: 'owner', app: 'crm', isReadOnly: false, nowIso: '2026-12-21T09:00:00.000Z',
  });
  assert.ok(ownerMatched, 'owner mode should match * rule for app crm');
});

test('14. project.create 带 app=project 的预授权在 user.create、rule.grant 与 rule.revoke 均正常生效', async t => {
  const w = await setupWorld(t);

  // 1. user.create 携带 { app: 'project', cmd: 'project.create', scope: 'all' }
  const created = await w.ok<{ user: { id: string }; grants: Array<{ id: number; app: string | null; cmd: string; scope: string }> }>(
    w.exec('user:admin', 'user.create', {
      account: 'creator1',
      display_name: 'Creator 1',
      password: MEMBER_PASS,
      role: 'member',
      pregrants: [{ app: 'project', cmd: 'project.create', scope: 'all' }],
    }),
  );
  assert.equal(created.grants.length, 1);
  assert.equal(created.grants[0].app, 'project');
  assert.equal(created.grants[0].cmd, 'project.create');
  assert.equal(created.grants[0].scope, 'all');
  const me1 = await w.ok<{ can_create_project: boolean }>(w.exec('user:creator1', 'user.me', {}));
  assert.equal(me1.can_create_project, true);
  const proj1 = await w.ok<{ id: string }>(w.exec('user:creator1', 'project.create', { name: 'creator1-proj' }));
  assert.equal(proj1.id, 'creator1-proj');

  // 2. rule.revoke 撤销后立即失去建项目权限
  await w.ok(w.exec('user:admin', 'rule.revoke', { id: created.grants[0].id }));
  const me1After = await w.ok<{ can_create_project: boolean }>(w.exec('user:creator1', 'user.me', {}));
  assert.equal(me1After.can_create_project, false);
  assert.equal((await w.fail(w.exec('user:creator1', 'project.create', { name: 'creator1-proj-2' }))).code, 'PERMISSION_DENIED');

  // 3. rule.grant 携带 { app: 'project', cmd: 'project.create', scope: 'all' } 再次授予，随后 rule.revoke 干净撤销
  const granted = await w.ok<{ rule: { id: number; app: string | null; cmd: string; scope: string; source: string } }>(
    w.exec('user:admin', 'rule.grant', {
      grantee_type: 'user',
      grantee_id: 'creator1',
      app: 'project',
      cmd: 'project.create',
      scope: 'all',
    }),
  );
  assert.equal(granted.rule.app, 'project');
  assert.equal(granted.rule.cmd, 'project.create');
  assert.equal(granted.rule.scope, 'all');
  assert.equal(granted.rule.source, 'pregrant');
  const me1Regranted = await w.ok<{ can_create_project: boolean }>(w.exec('user:creator1', 'user.me', {}));
  assert.equal(me1Regranted.can_create_project, true);
  const proj2 = await w.ok<{ id: string }>(w.exec('user:creator1', 'project.create', { name: 'creator1-proj-2' }));
  assert.equal(proj2.id, 'creator1-proj-2');

  await w.ok(w.exec('user:admin', 'rule.revoke', { id: granted.rule.id }));
  const me1Final = await w.ok<{ can_create_project: boolean }>(w.exec('user:creator1', 'user.me', {}));
  assert.equal(me1Final.can_create_project, false);

  // 4. 禁止的系统/管理应用通配符与 ownerOnly 命令仍保持拦截
  assert.equal((await w.fail(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'creator1', scope: 'all', app: 'user', cmd: '*',
  }))).code, 'FORBIDDEN');
});

test('15. channel.recall：本人撤回与重新编辑、owner 代撤回、权限与非法目标拦截、查询排除与 WS 实时广播', async t => {
  const w = await setupWorld(t);

  // 创建普通成员 alice、bob 和频道外成员 outsider
  await w.ok(w.exec('user:admin', 'user.create', { account: 'alice', display_name: '爱丽丝', password: MEMBER_PASS, role: 'member' }));
  await w.ok(w.exec('user:admin', 'user.create', { account: 'bob', display_name: '鲍勃', password: MEMBER_PASS, role: 'member' }));
  await w.ok(w.exec('user:admin', 'user.create', { account: 'outsider', display_name: '局外人', password: MEMBER_PASS, role: 'member' }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'bob' }));

  const adminLogin = await w.login('admin', ADMIN_PASS);
  const aliceLogin = await w.login('alice', MEMBER_PASS);
  const adminWs = await connectWs(w.port, adminLogin.cookie);
  const aliceWs = await connectWs(w.port, aliceLogin.cookie);
  t.after(() => { adminWs.close(); aliceWs.close(); });

  // 1. Alice 上传图片附件并发送带 @main 和链接的消息（进入 queued）
  const ch1 = w.store.getChannel('ch1')!;
  const upload = saveUpload(w.store, w.artifactsDir, ch1, 'draft.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png');
  const sent = await w.ok<{ id: number; status: string; body: string; attachments: Array<{ ref: string }> }>(
    w.exec('user:alice', 'channel.post', {
      channel: 'ch1',
      body: '@main 秘密草稿 https://secret.example/spec',
      mentions: ['@main'],
      attachments: [upload.ref],
    }),
  );
  assert.equal(sent.status, 'queued');
  assert.equal(w.store.inbox('main.ch1.local').length, 1);
  assert.equal(w.store.getArtifact(upload.ref)?.message_id, sent.id);
  assert.equal(w.store.unread('user:admin', ch1), 1);
  assert.equal(w.store.unreadByChannel('user:admin').get('ch1'), 1);

  const assetsBefore = await w.ok<{ items: Array<{ id: string; kind: string }> }>(
    w.exec('user:alice', 'asset.list', { channel: 'ch1' }),
  );
  assert.ok(assetsBefore.items.some(i => i.id === upload.ref));
  assert.ok(assetsBefore.items.some(i => i.kind === 'link'));

  // 2. 本人撤回：清正文/mentions/attachments，queued -> done，解绑附件，返回 original_body & original_attachments，广播 WS message.update
  const recalled = await w.ok<{
    ok: boolean;
    message: {
      id: number;
      body: string;
      status: string;
      recalled_at?: string;
      recalled_by?: string;
      recalled_by_name?: string;
      attachments?: unknown;
      mentions?: unknown;
    };
    original_body?: string;
    original_attachments?: Array<{ ref: string; name: string }>;
  }>(w.exec('user:alice', 'channel.recall', { channel: 'ch1', id: sent.id }));

  assert.equal(recalled.ok, true);
  assert.equal(recalled.message.id, sent.id);
  assert.equal(recalled.message.body, '');
  assert.equal(recalled.message.status, 'done');
  assert.equal(typeof recalled.message.recalled_at, 'string');
  assert.equal(recalled.message.recalled_by, 'user:alice');
  assert.equal(recalled.message.recalled_by_name, '爱丽丝');
  assert.equal(recalled.message.attachments, undefined);
  assert.equal(recalled.message.mentions, undefined);
  assert.equal(recalled.original_body, '@main 秘密草稿 https://secret.example/spec');
  assert.equal(recalled.original_attachments?.length, 1);
  assert.equal(recalled.original_attachments?.[0].ref, upload.ref);

  // 数据库校验：内容已清空、不再唤醒 main、附件已解绑、审计记录不泄露原正文
  const dbRow = w.store.get(sent.id)!;
  assert.equal(dbRow.body, '');
  assert.equal(dbRow.mentions, null);
  assert.equal(dbRow.attachments, null);
  assert.equal(dbRow.status, 'done');
  assert.ok(dbRow.recalled_at !== null);
  assert.equal(dbRow.recalled_by, 'user:alice');
  assert.equal(w.store.inbox('main.ch1.local').length, 0);
  assert.equal(w.store.getArtifact(upload.ref)?.message_id, null);
  const recallCalls = w.store.search({ project: 'p1' }, { cmd: 'channel.recall', kind: 'call' }, { limit: 10, offset: 0, order: 'desc' }).rows;
  assert.equal(recallCalls.length, 1);
  assert.ok(!recallCalls[0].body.includes('秘密草稿'));

  // WS 实时广播验证
  await new Promise(r => setTimeout(r, 50));
  for (const ws of [adminWs, aliceWs]) {
    const upd = ws.frames.find(f => f.type === 'message.update' && (f.message as { id: number }).id === sent.id);
    assert.ok(upd, 'expected WS message.update for recalled message');
    const msg = upd.message as { body: string; recalled_at?: string; recalled_by?: string; recalled_by_name?: string; attachments?: unknown };
    assert.equal(msg.body, '');
    assert.equal(msg.recalled_by, 'user:alice');
    assert.equal(msg.recalled_by_name, '爱丽丝');
    assert.equal(msg.attachments, undefined);
  }

  // 查询排除与时间线保留验证
  const chatRead = await w.ok<{ messages: Array<{ id: number; body: string; recalled_at?: string; recalled_by?: string; recalled_by_name?: string; attachments?: unknown }> }>(
    w.exec('user:admin', 'channel.read', { channel: 'ch1', view: 'chat' }),
  );
  const placeholder = chatRead.messages.find(m => m.id === sent.id);
  assert.ok(placeholder, 'channel.read(view="chat") must keep recalled placeholder');
  assert.equal(placeholder.body, '');
  assert.equal(placeholder.recalled_by, 'user:alice');
  assert.equal(placeholder.recalled_by_name, '爱丽丝');
  assert.equal(placeholder.attachments, undefined);

  const dialogue = await w.ok<{ messages: Array<{ id: number }> }>(
    w.exec('user:admin', 'channel.dialogue', { channel: 'ch1' }),
  );
  assert.equal(dialogue.messages.some(m => m.id === sent.id), false);
  assert.equal(w.store.unread('user:admin', ch1), 0);
  assert.equal(w.store.unreadByChannel('user:admin').get('ch1') ?? 0, 0);
  assert.equal(w.store.channelLinkMessages('p1', 'ch1').length, 0);

  const assetsAfterRecall = await w.ok<{ items: Array<{ id: string }> }>(
    w.exec('user:alice', 'asset.list', { channel: 'ch1' }),
  );
  assert.equal(assetsAfterRecall.items.length, 0);

  // 3. 重新编辑并重发解绑后的附件引用成功
  const reposted = await w.ok<{ id: number; body: string; attachments: Array<{ ref: string }> }>(
    w.exec('user:alice', 'channel.post', {
      channel: 'ch1',
      body: '修改后的正式消息',
      attachments: [upload.ref],
    }),
  );
  assert.equal(reposted.attachments[0]?.ref, upload.ref);
  assert.equal(w.store.getArtifact(upload.ref)?.message_id, reposted.id);
  const assetsAfterRepost = await w.ok<{ items: Array<{ id: string }> }>(
    w.exec('user:alice', 'asset.list', { channel: 'ch1', kind: 'image' }),
  );
  assert.deepEqual(assetsAfterRepost.items.map(i => i.id), [upload.ref]);

  // 4. 群聊背景消息被 owner 撤回：普通成员不能撤回他人消息，owner 可撤回且不返回原正文，撤回后从 recentChannelBackground 排除
  const bgMsg = await w.ok<{ id: number; status: string }>(
    w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '群聊背景待撤回消息' }),
  );
  assert.equal(bgMsg.status, 'done');
  assert.ok(w.store.recentChannelBackground('ch1', new Set()).some(r => r.id === bgMsg.id));

  assert.equal((await w.fail(w.exec('user:bob', 'channel.recall', { channel: 'ch1', id: bgMsg.id }))).code, 'FORBIDDEN');
  assert.equal((await w.fail(w.exec('user:outsider', 'channel.recall', { channel: 'ch1', id: bgMsg.id }))).code, 'INVALID_ARGUMENTS');

  const adminUser = w.store.getUserByCaller('user:admin')!;
  const moderated = await w.ok<{
    ok: boolean;
    message: { id: number; body: string; recalled_by: string; recalled_by_name: string };
    original_body?: string;
    original_attachments?: unknown;
  }>(w.exec('user:admin', 'channel.recall', { channel: 'ch1', id: bgMsg.id }));
  assert.equal(moderated.ok, true);
  assert.equal(moderated.message.recalled_by, 'user:admin');
  assert.equal(moderated.message.recalled_by_name, adminUser.display_name);
  assert.equal('original_body' in moderated, false);
  assert.equal('original_attachments' in moderated, false);
  assert.equal(w.store.recentChannelBackground('ch1', new Set()).some(r => r.id === bgMsg.id), false);

  // 重复撤回被拒绝
  assert.equal((await w.fail(w.exec('user:admin', 'channel.recall', { channel: 'ch1', id: bgMsg.id }))).code, 'CONFLICT');

  // 5. 已在执行中的 claimed 消息撤回时保持 claimed 状态不破坏运行中轮次
  const inFlight = await w.ok<{ id: number }>(
    w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '@main 正在处理中' }),
  );
  w.store.update(inFlight.id, { status: 'claimed', claimed_at: '2026-12-21T09:01:00.000Z' });
  await w.ok(w.exec('user:alice', 'channel.recall', { channel: 'ch1', id: inFlight.id }));
  assert.equal(w.store.get(inFlight.id)?.status, 'claimed');
  assert.equal(w.store.get(inFlight.id)?.body, '');

  // 6. 禁止撤回 bot 消息与 ui_answer 消息
  const botUi = await w.ok<{ id: number }>(
    w.exec('main.ch1.local', 'channel.post', {
      channel: 'ch1',
      body: '请选择方案',
      ui: { version: 1, blocks: [{ type: 'actions', items: [{ id: 'ok', label: '确认' }] }] },
    }),
  );
  assert.equal((await w.fail(w.exec('user:admin', 'channel.recall', { channel: 'ch1', id: botUi.id }))).code, 'INVALID_ARGUMENTS');

  const uiAnswered = await w.ok<{ message: { id: number } }>(
    w.exec('user:alice', 'channel.ui_respond', { channel: 'ch1', message_id: botUi.id, action_id: 'ok' }),
  );
  assert.equal((await w.fail(w.exec('user:alice', 'channel.recall', { channel: 'ch1', id: uiAnswered.message.id }))).code, 'INVALID_ARGUMENTS');

  // 7. 归档频道无法撤回消息
  const ch2 = await w.ok<{ id: string }>(w.exec('user:admin', 'channel.create', { project: 'p1', name: 'to-archive' }));
  const archMsg = await w.ok<{ id: number }>(w.exec('user:admin', 'channel.post', { channel: ch2.id, body: '归档前消息' }));
  await w.ok(w.exec('user:admin', 'channel.archive', { id: ch2.id }));
  assert.equal((await w.fail(w.exec('user:admin', 'channel.recall', { channel: ch2.id, id: archMsg.id }))).code, 'CONFLICT');

  // 8. 引用回复返回 reply_preview，且被引用原消息撤回后绝不回传原正文
  const quotedOrigin = await w.ok<{ id: number }>(
    w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '敏感原文待引用' }),
  );
  const replyRow = await w.ok<{
    id: number;
    reply_to: number | null;
    reply_preview?: { id: number; sender_name: string; origin: string; body: string; recalled_at: string | null };
  }>(
    w.exec('user:admin', 'channel.post', { channel: 'ch1', body: '同意你的看法', reply_to: quotedOrigin.id }),
  );
  assert.equal(replyRow.reply_to, quotedOrigin.id);
  assert.equal(replyRow.reply_preview?.id, quotedOrigin.id);
  assert.equal(replyRow.reply_preview?.sender_name, '爱丽丝');
  assert.equal(replyRow.reply_preview?.body, '敏感原文待引用');
  assert.equal(replyRow.reply_preview?.recalled_at, null);

  await w.ok(w.exec('user:alice', 'channel.recall', { channel: 'ch1', id: quotedOrigin.id }));
  const afterQuotedRecall = await w.ok<{
    messages: Array<{
      id: number;
      reply_preview?: { id: number; body: string; recalled_at: string | null };
    }>;
  }>(w.exec('user:admin', 'channel.read', { channel: 'ch1', view: 'chat' }));
  const updatedReply = afterQuotedRecall.messages.find(m => m.id === replyRow.id);
  assert.ok(updatedReply?.reply_preview?.recalled_at, '原消息撤回后 reply_preview 携带 recalled_at');
  assert.equal(updatedReply?.reply_preview?.body, '', '原消息撤回后 reply_preview 不得泄露原正文');
});

test('16. Agent 与用户可见项目/频道成员（channel.members / project.members）、普通成员直通与 turnPrompt 成员花名册', async t => {
  const w = await setupWorld(t);

  // 准备两个项目 p1（ch1 + ch2）和 p2（p2Ch）
  const ch2 = await w.ok<{ id: string; name: string }>(w.exec('user:admin', 'channel.create', { project: 'p1', name: 'design' }));
  const p2 = await w.ok<{ id: string; channels: Array<{ id: string }> }>(w.exec('user:admin', 'project.create', { name: 'p2' }));
  const p2Ch = p2.channels[0].id;

  // 创建多个用户：alice、bob、charlie（仅在 ch2 且从未发言）、dave（加入 ch1 后禁用）、outsider（不在 p1）
  await w.ok(w.exec('user:admin', 'user.create', { account: 'alice', display_name: '爱丽丝', password: MEMBER_PASS, role: 'member' }));
  await w.ok(w.exec('user:admin', 'user.create', { account: 'bob', display_name: '鲍勃', password: MEMBER_PASS, role: 'member' }));
  await w.ok(w.exec('user:admin', 'user.create', { account: 'charlie', display_name: '查理', password: MEMBER_PASS, role: 'member' }));
  await w.ok(w.exec('user:admin', 'user.create', { account: 'dave', display_name: '大卫', password: MEMBER_PASS, role: 'member' }));
  await w.ok(w.exec('user:admin', 'user.create', { account: 'outsider', display_name: '局外人', password: MEMBER_PASS, role: 'member' }));

  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'bob' }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'dave' }));
  await w.ok(w.exec('user:admin', 'user.disable', { id: 'dave' }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: ch2.id, user_id: 'charlie' }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: p2Ch, user_id: 'bob' }));

  // 登记 worker
  enlistAgent(w.store, 'w1.ch1.local', { grants: ['*'], targets: ['*'] });

  // 1. main 查本频道、同项目另一频道与本项目成员汇总（含从未发言的 charlie，不含敏感字段）
  const mainCh1 = await w.ok<{
    channel: string;
    channel_name: string;
    project: string;
    trigger_mode: string;
    members: Array<Record<string, unknown>>;
  }>(w.exec('main.ch1.local', 'channel.members', {}));
  assert.equal(mainCh1.channel, 'ch1');
  assert.equal(mainCh1.channel_name, 'default');
  assert.equal(mainCh1.project, 'p1');
  assert.equal(mainCh1.trigger_mode, 'normal');
  assert.deepEqual(mainCh1.members.map(m => m.account).sort(), ['admin', 'alice', 'bob', 'dave']);
  for (const m of mainCh1.members) {
    assert.equal('password_hash' in m, false);
    assert.equal('external_ids' in m, false);
    assert.equal('grants' in m, false);
  }

  const mainCh2 = await w.ok<{ channel: string; channel_name: string; members: Array<{ account: string }> }>(
    w.exec('main.ch1.local', 'channel.members', { channel: ch2.id }),
  );
  assert.equal(mainCh2.channel, ch2.id);
  assert.equal(mainCh2.channel_name, 'design');
  assert.ok(mainCh2.members.some(m => m.account === 'charlie'));

  const mainProj = await w.ok<{
    project: { id: string; name: string; kind: string; created_by: string };
    members: Array<{
      user_id: string;
      account: string;
      display_name: string;
      role: string;
      status: string;
      is_creator: boolean;
      channels: Array<{ id: string; name: string }>;
    }>;
    channels: Array<{
      id: string;
      name: string;
      is_default: boolean;
      archived_at: number | null;
      trigger_mode: string;
      member_count: number;
      member_ids: string[];
    }>;
  }>(w.exec('main.ch1.local', 'project.members', {}));

  assert.equal(mainProj.project.id, 'p1');
  // 排序：active 在 disabled 前，creator/owner 在前，其余按 account 升序
  assert.deepEqual(mainProj.members.map(m => m.account), ['admin', 'alice', 'bob', 'charlie', 'dave']);
  assert.equal(mainProj.members[0].is_creator, true);
  assert.equal(mainProj.members[3].account, 'charlie');
  assert.deepEqual(mainProj.members[3].channels, [{ id: ch2.id, name: 'design' }]);
  assert.equal(mainProj.members[4].status, 'disabled');
  for (const m of mainProj.members) {
    const rec = m as Record<string, unknown>;
    assert.equal('password_hash' in rec, false);
    assert.equal('external_ids' in rec, false);
    assert.equal('grants' in rec, false);
  }
  assert.equal(mainProj.channels.length, 2);
  const ch2Summary = mainProj.channels.find(c => c.id === ch2.id)!;
  assert.ok(ch2Summary.member_ids.includes('charlie'));
  assert.equal(ch2Summary.member_count, ch2Summary.member_ids.length);

  // main 越界查其他项目频道或项目均被拒绝
  assert.equal((await w.fail(w.exec('main.ch1.local', 'channel.members', { channel: p2Ch }))).code, 'INVALID_ARGUMENTS');
  assert.equal((await w.fail(w.exec('main.ch1.local', 'project.members', { id: 'p2' }))).code, 'INVALID_ARGUMENTS');

  // 2. worker 仅可查自己所在频道与所属项目，不可跨频道或跨项目
  const workerCh1 = await w.ok<{ channel: string; members: Array<{ account: string }> }>(
    w.exec('w1.ch1.local', 'channel.members', {}),
  );
  assert.equal(workerCh1.channel, 'ch1');
  assert.ok(workerCh1.members.some(m => m.account === 'alice'));
  assert.equal((await w.fail(w.exec('w1.ch1.local', 'channel.members', { channel: ch2.id }))).code, 'INVALID_ARGUMENTS');
  assert.equal((await w.fail(w.exec('w1.ch1.local', 'channel.members', { channel: p2Ch }))).code, 'INVALID_ARGUMENTS');

  const workerProj = await w.ok<{ project: { id: string }; members: Array<{ account: string }> }>(
    w.exec('w1.ch1.local', 'project.members', {}),
  );
  assert.equal(workerProj.project.id, 'p1');
  assert.ok(workerProj.members.some(m => m.account === 'charlie'));
  assert.equal((await w.fail(w.exec('w1.ch1.local', 'project.members', { id: 'p2' }))).code, 'INVALID_ARGUMENTS');

  // 3. 普通成员（member）触发的轮次中，main 与 worker 调用 channel.members / project.members 均直接放行（不进审批）
  w.beginTurn('main.ch1.local', 901, 'alice');
  await w.ok(w.exec('main.ch1.local', 'channel.members', {}));
  await w.ok(w.exec('main.ch1.local', 'project.members', {}));
  w.turns.end('main.ch1.local');

  w.beginTurn('w1.ch1.local', 902, 'alice');
  await w.ok(w.exec('w1.ch1.local', 'channel.members', {}));
  await w.ok(w.exec('w1.ch1.local', 'project.members', {}));
  w.turns.end('w1.ch1.local');
  assert.equal(w.store.waitingCalls().length, 0);

  // 4. user（owner / member / outsider）调用 project.members 与 channel.members
  const ownerProj = await w.ok<{ members: Array<{ account: string }>; channels: Array<{ id: string }> }>(
    w.exec('user:admin', 'project.members', { id: 'p1' }),
  );
  assert.equal(ownerProj.channels.length, 2);
  assert.ok(ownerProj.members.some(m => m.account === 'charlie'));

  const aliceProj = await w.ok<{ members: Array<{ account: string }>; channels: Array<{ id: string }> }>(
    w.exec('user:alice', 'project.members', { id: 'p1' }),
  );
  assert.deepEqual(aliceProj.channels.map(c => c.id), ['ch1']);
  assert.equal(aliceProj.members.some(m => m.account === 'charlie'), false);

  assert.equal((await w.fail(w.exec('user:outsider', 'project.members', { id: 'p1' }))).code, 'INVALID_ARGUMENTS');
  assert.equal((await w.fail(w.exec('user:admin', 'project.members', {}))).code, 'INVALID_ARGUMENTS');
  assert.equal((await w.fail(w.exec('user:admin', 'channel.members', {}))).code, 'INVALID_ARGUMENTS');

  // 5. turnPrompt 为 main 注入当前频道活跃成员单行花名册（不含已禁用用户 dave）
  const capturedPrompts: string[] = [];
  const runner = createRunner({
    store: w.store,
    mailbox: w.mailbox,
    daemon: w.daemon,
    turns: w.turns,
    models: w.models,
    providers: w.providers.repository,
    config: w.config,
    shell: { killRunning: async () => false, sweep: async () => {} },
    url: () => `${w.base}/mcp`,
    coalesceMs: 0,
    scanMs: 60_000,
    runtimes: {
      claude: {
        start: async opts => {
          capturedPrompts.push(opts.prompt);
          await w.exec('main.ch1.local', 'inbox.read', {});
          await w.exec('main.ch1.local', 'channel.post', { channel: 'ch1', body: '已了解频道成员' });
          return { code: 0, stdout: JSON.stringify({ is_error: false, terminal_reason: 'completed' }), stderr: '' };
        },
        kill: async () => {},
        removeVolume: async () => {},
        sweep: async () => {},
      },
    },
  });
  runner.start();
  t.after(() => runner.stop());

  await w.ok(w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '@main 群里有哪些人？' }));
  for (let i = 0; i < 40 && capturedPrompts.length === 0; i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(capturedPrompts.length, 1);
  assert.match(capturedPrompts[0], /\[当前频道成员\] .*@admin, 所有者.*爱丽丝 \(@alice\).*鲍勃 \(@bob\).*project\.members \/ channel\.members/);
  assert.ok(!capturedPrompts[0].includes('@dave'), 'disabled member should not appear in active roster');
});

test('17. 引用回复上下文透传给 main/worker（旧消息、超阈值正文、已撤回脱敏、跨频道与同级 worker 隔离）', async t => {
  const w = await setupWorld(t);
  await w.ok(w.exec('user:admin', 'user.create', { account: 'alice', display_name: '爱丽丝', password: MEMBER_PASS, role: 'member' }));
  await w.ok(w.exec('user:admin', 'user.create', { account: 'bob', display_name: '鲍勃', password: MEMBER_PASS, role: 'member' }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'bob' }));
  enlistAgent(w.store, 'w1.ch1.local', { grants: ['*'], targets: ['*'], model: 'mock/m1' });
  enlistAgent(w.store, 'w2.ch1.local', { grants: ['*'], targets: ['*'], model: 'mock/m1' });

  // 准备旧消息（位于 main 最近回复之前，不在 recentChannelBackground 窗口内）以及超长旧消息
  const oldShort = await w.ok<{ id: number }>(
    w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '旧需求：先把报价口径锁定在 4200 元' }),
  );
  const oldLong = await w.ok<{ id: number }>(
    w.exec('user:alice', 'channel.post', { channel: 'ch1', body: `长文起点-${'测'.repeat(700)}-长文结尾` }),
  );
  await w.ok(w.exec('main.ch1.local', 'channel.post', { channel: 'ch1', body: '好的，先记录一下阶段结论。' }));
  assert.equal(
    w.store.recentChannelBackground('ch1', new Set()).some(r => r.id === oldShort.id),
    false,
    'oldShort 位于 main 上一次发言之前，不在背景窗口内',
  );

  // 准备另一个频道的机密消息（标记为 done 避免唤醒 ch2 的 main）
  const ch2 = await w.ok<{ id: string }>(w.exec('user:admin', 'channel.create', { project: 'p1', name: 'secret-ch' }));
  const ch2Secret = await w.ok<{ id: number }>(
    w.exec('user:admin', 'channel.post', { channel: ch2.id, body: '跨频道机密XYZ777' }),
  );
  w.store.update(ch2Secret.id, { status: 'done' });

  // 准备同频道另一 worker 的内部私信（标记为 done 避免意外唤醒 w2）
  const w2Private = await w.ok<{ id: number }>(
    w.exec('main.ch1.local', 'outbox.send', { to: 'w2.ch1.local', body: '仅给w2的私密指令9911' }),
  );
  w.store.update(w2Private.id, { status: 'done' });

  type PreviewMsg = {
    id: number;
    reply_to: number | null;
    reply_preview?: { id: number; sender_name: string; origin: string | null; body: string; recalled_at: string | null };
  };
  const captured: Array<{ address: string; prompt: string; inboxMessages: PreviewMsg[] }> = [];
  const runRunner = () => {
    const r = createRunner({
      store: w.store,
      mailbox: w.mailbox,
      daemon: w.daemon,
      turns: w.turns,
      models: w.models,
      providers: w.providers.repository,
      config: w.config,
      shell: { killRunning: async () => false, sweep: async () => {} },
      url: () => `${w.base}/mcp`,
      coalesceMs: 0,
      scanMs: 60_000,
      runtimes: {
        claude: {
          start: async opts => {
            await fetch(opts.url, {
              method: 'POST',
              headers: { authorization: `Bearer ${opts.token}`, 'content-type': 'application/json' },
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
            });
            const addr = `${opts.agent.name}.${opts.agent.channel}.local`;
            const inbox = await w.ok<{ messages: PreviewMsg[] }>(w.exec(addr, 'inbox.read', {}));
            if (inbox.messages.length) {
              await w.ok(w.exec(addr, 'inbox.ack', { ids: inbox.messages.map(m => m.id) }));
            }
            captured.push({ address: addr, prompt: opts.prompt, inboxMessages: inbox.messages });
            return { code: 0, stdout: JSON.stringify({ is_error: false, terminal_reason: 'completed' }), stderr: '' };
          },
          kill: async () => {},
          removeVolume: async () => {},
          sweep: async () => {},
        },
      },
    });
    r.start();
    return r;
  };

  const waitCaptured = async (expectedCount: number, addr = 'main.ch1.local') => {
    for (let i = 0; i < 80 && (captured.length < expectedCount || w.store.openTurn(addr) !== undefined); i++) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(captured.length, expectedCount);
    assert.equal(w.store.openTurn(addr), undefined);
  };

  const runner = runRunner();
  t.after(() => runner.stop());

  // 1) 回复位于背景窗口之前的旧消息：turnPrompt、inbox.read、channel.read、channel.dialogue 均带 reply_preview
  const replyOld = await w.ok<{ id: number }>(
    w.exec('user:bob', 'channel.post', { channel: 'ch1', body: '@main 请按这条旧需求出方案', reply_to: oldShort.id }),
  );
  await waitCaptured(1);
  assert.equal(captured[0].address, 'main.ch1.local');
  assert.ok(captured[0].prompt.includes('爱丽丝'), 'turnPrompt 应包含被引用消息发送者');
  assert.ok(captured[0].prompt.includes('旧需求：先把报价口径锁定在 4200 元'), 'turnPrompt 应包含被引用旧消息正文');
  const inboxOld = captured[0].inboxMessages.find(m => m.id === replyOld.id);
  assert.equal(inboxOld?.reply_preview?.id, oldShort.id);
  assert.equal(inboxOld?.reply_preview?.sender_name, '爱丽丝');
  assert.equal(inboxOld?.reply_preview?.body, '旧需求：先把报价口径锁定在 4200 元');
  assert.equal(inboxOld?.reply_preview?.recalled_at, null);

  const mainRead = await w.ok<{ messages: PreviewMsg[] }>(w.exec('main.ch1.local', 'channel.read', { channel: 'ch1' }));
  assert.equal(mainRead.messages.find(m => m.id === replyOld.id)?.reply_preview?.body, '旧需求：先把报价口径锁定在 4200 元');
  const mainDialogue = await w.ok<{ messages: PreviewMsg[] }>(w.exec('main.ch1.local', 'channel.dialogue', { channel: 'ch1' }));
  assert.equal(mainDialogue.messages.find(m => m.id === replyOld.id)?.reply_preview?.body, '旧需求：先把报价口径锁定在 4200 元');

  // 2) 长文被引用时截断上限：user 为 160 字符 + 省略号，main 为 600 字符 + 省略号
  const replyLong = await w.ok<{ id: number }>(
    w.exec('user:bob', 'channel.post', { channel: 'ch1', body: '@main 核对这条长文', reply_to: oldLong.id }),
  );
  await waitCaptured(2);
  const userReadLong = await w.ok<{ messages: PreviewMsg[] }>(w.exec('user:admin', 'channel.read', { channel: 'ch1' }));
  const mainReadLong = await w.ok<{ messages: PreviewMsg[] }>(w.exec('main.ch1.local', 'channel.read', { channel: 'ch1' }));
  const userPreviewBody = userReadLong.messages.find(m => m.id === replyLong.id)?.reply_preview?.body ?? '';
  const mainPreviewBody = mainReadLong.messages.find(m => m.id === replyLong.id)?.reply_preview?.body ?? '';
  assert.equal(userPreviewBody.length, 161);
  assert.ok(userPreviewBody.endsWith('…'));
  assert.equal(mainPreviewBody.length, 601);
  assert.ok(mainPreviewBody.endsWith('…'));
  assert.ok(!mainPreviewBody.includes('长文结尾'), '超出 600 字符的尾部应被截断');

  // 3) 当前消息正文超过 INLINE_INBOX_MAX_BYTES（16 KiB）时，turnPrompt 仍保留 reply_to 与 reply_preview
  const hugeReply = await w.ok<{ id: number }>(
    w.exec('user:bob', 'channel.post', {
      channel: 'ch1',
      body: `@main ${'甲'.repeat(7000)}`,
      reply_to: oldShort.id,
    }),
  );
  await waitCaptured(3);
  assert.ok(captured[2].prompt.includes('正文超出内联阈值'), '超长消息应进入非内联摘要分支');
  assert.ok(captured[2].prompt.includes('旧需求：先把报价口径锁定在 4200 元'), '超长消息分支也必须包含被引用消息内容');
  assert.ok(captured[2].prompt.includes(`"reply_to":${oldShort.id}`));
  assert.equal(captured[2].inboxMessages.find(m => m.id === hugeReply.id)?.reply_preview?.body, '旧需求：先把报价口径锁定在 4200 元');

  // 4) 被引用消息已撤回时：turnPrompt 显示 [原消息已撤回]，view()/inbox.read/channel.read 返回 body:''，绝不泄露原正文
  await runner.stop();
  const secretOrigin = await w.ok<{ id: number }>(
    w.exec('user:alice', 'channel.post', { channel: 'ch1', body: '绝密报价8899不得泄露' }),
  );
  const replyToRecalled = await w.ok<{ id: number }>(
    w.exec('user:bob', 'channel.post', { channel: 'ch1', body: '@main 帮我看一下这条', reply_to: secretOrigin.id }),
  );
  await w.ok(w.exec('user:alice', 'channel.recall', { channel: 'ch1', id: secretOrigin.id }));
  const runner2 = runRunner();
  t.after(() => runner2.stop());
  await waitCaptured(4);
  assert.ok(captured[3].prompt.includes('[原消息已撤回]'), 'turnPrompt 应对已撤回引用展示清晰提示');
  assert.ok(!captured[3].prompt.includes('绝密报价8899不得泄露'), 'turnPrompt 绝不泄露已撤回原文');
  const recalledInbox = captured[3].inboxMessages.find(m => m.id === replyToRecalled.id);
  assert.ok(recalledInbox?.reply_preview?.recalled_at);
  assert.equal(recalledInbox?.reply_preview?.body, '');
  const recalledChannelRead = await w.ok<{ messages: PreviewMsg[] }>(w.exec('main.ch1.local', 'channel.read', { channel: 'ch1' }));
  const recalledReadMsg = recalledChannelRead.messages.find(m => m.id === replyToRecalled.id);
  assert.ok(recalledReadMsg?.reply_preview?.recalled_at);
  assert.equal(recalledReadMsg?.reply_preview?.body, '');

  // 5) 跨频道 reply_to（即使底层表里被异常写入）绝不泄露另一频道内容
  await runner2.stop();
  const forgedCross = w.store.insert({
    project: 'p1',
    channel: 'ch1',
    from: 'user:bob',
    to: 'main.ch1.local',
    kind: 'message',
    body: '@main 探测跨频道引用',
    status: 'queued',
    request_id: null,
    chain_id: 'forged-cross-chain',
    hops: 0,
    created_at: '2026-12-21T09:10:00.000Z',
    origin: 'user',
    reply_to: ch2Secret.id,
    triggered_by: 'bob',
  });
  const runner3 = runRunner();
  t.after(() => runner3.stop());
  await waitCaptured(5);
  assert.ok(!captured[4].prompt.includes('跨频道机密XYZ777'), 'turnPrompt 绝不泄露跨频道消息');
  assert.equal(captured[4].inboxMessages.find(m => m.id === forgedCross.id)?.reply_preview, undefined);
  const crossRead = await w.ok<{ messages: PreviewMsg[] }>(w.exec('main.ch1.local', 'channel.read', { channel: 'ch1' }));
  assert.equal(crossRead.messages.find(m => m.id === forgedCross.id)?.reply_preview, undefined);

  // 6) worker 收到同频道可见消息引用时能看到 reply_preview，但看不到同级 worker 的私密内部消息
  const w1Visible = await w.ok<{ id: number }>(
    w.exec('main.ch1.local', 'outbox.send', { to: 'w1.ch1.local', body: '按该旧需求核查数据', reply_to: oldShort.id }),
  );
  await waitCaptured(6, 'w1.ch1.local');
  assert.equal(captured[5].address, 'w1.ch1.local');
  assert.ok(captured[5].prompt.includes('旧需求：先把报价口径锁定在 4200 元'));
  assert.equal(captured[5].inboxMessages.find(m => m.id === w1Visible.id)?.reply_preview?.body, '旧需求：先把报价口径锁定在 4200 元');

  const w1RefW2 = await w.ok<{ id: number }>(
    w.exec('main.ch1.local', 'outbox.send', { to: 'w1.ch1.local', body: '无关任务', reply_to: w2Private.id }),
  );
  await waitCaptured(7, 'w1.ch1.local');
  assert.equal(captured[6].address, 'w1.ch1.local');
  assert.ok(!captured[6].prompt.includes('仅给w2的私密指令9911'), 'worker 绝不能通过 reply_preview 读取同级 worker 私信');
  assert.equal(captured[6].inboxMessages.find(m => m.id === w1RefW2.id)?.reply_preview, undefined);
});

test('18. 定时任务与运维能力开放授权：成员作用域隔离、触发不提权、被拒元数据保留重申请、混合命名空间通配防提权', async t => {
  let clock = new Date('2026-12-21T09:00:00.000Z');
  const w = await setupWorld(t, { now: () => clock });
  const logs = openLog(w.dir);
  registerEventCmds(w.daemon.register, w.store, {
    onEvent: event => w.mailbox.schedules.receive(event),
    triggeredByForCaller: caller => w.mailbox.triggeredBy(caller),
  });
  registerLogCmds(w.daemon.register, logs, w.store, undefined, {
    triggeredByForCaller: caller => w.mailbox.triggeredBy(caller),
  });
  const nowIso = clock.toISOString();
  w.store.addCredential({
    id: 'cred-mini', name: 'mini', type: 'token', fields: {}, has_secret: true, header_names: [], version: 1,
    status: 'unchecked', created_at: nowIso, updated_at: nowIso, last_used_at: null,
  });
  w.store.addApp({
    name: 'mini', kind: 'connector', connector: 'peer', credential: 'cred-mini',
    config: { endpoints: ['http://127.0.0.1:49999'] }, enabled: true, created_at: nowIso, updated_at: nowIso,
  });
  w.store.setAppCmds('mini', [{ cmd: 'peer.delegate', enabled: true }]);
  w.store.setProjectApps('p1', [...w.store.projectApps('p1'), 'mini']);

  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'alice', display_name: 'Alice', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'bob', display_name: 'Bob', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'bob' }));
  const ch2 = await w.ok<{ id: string }>(w.exec('user:admin', 'channel.create', { project: 'p1', name: 'hidden-ch' }));
  const p2 = await w.ok<{ id: string; channels: { id: string }[] }>(w.exec('user:admin', 'project.create', { name: 'secret-p2' }));

  // 1) 未授权普通成员直接调用 schedule.create / event.emit / log.read 返回 PERMISSION_DENIED 且带 can_request: true
  const schDenied = await w.fail(w.exec('user:alice', 'schedule.create', {
    project_id: 'p1', channel_id: 'ch1', name: '日报', prompt: '汇总日报', trigger_kind: 'cron', cron_expr: '0 9 * * *',
  }));
  assert.equal(schDenied.code, 'PERMISSION_DENIED');
  assert.equal(schDenied.can_request, true);
  const evtDenied = await w.fail(w.exec('user:alice', 'event.emit', {
    project: 'p1', event_type: 'deploy.done', payload: { ok: true },
  }));
  assert.equal(evtDenied.code, 'PERMISSION_DENIED');
  assert.equal(evtDenied.can_request, true);
  const logDenied = await w.fail(w.exec('user:alice', 'log.read', { project: 'p1' }));
  assert.equal(logDenied.code, 'PERMISSION_DENIED');
  assert.equal(logDenied.can_request, true);

  // 2) 成员申请定时任务权限 -> 管理员拒绝并保留元数据 -> 成员可重新申请 -> 管理员通过
  const req1 = await w.ok<{ id: number; state: string }>(w.exec('user:alice', 'approval.request_grant', {
    cmd: '*', app: 'schedule', project: 'p1', channel: 'ch1', reason: '需要在本频道建日报计划',
  }));
  assert.equal(req1.state, 'waiting');
  await w.ok(w.exec('user:admin', 'approval.decide', { id: req1.id, decision: 'reject', note: '先等本周模板确定' }));
  const rejectedRow = w.store.get(req1.id);
  assert.ok(rejectedRow?.body);
  const rejectedBody = JSON.parse(rejectedRow.body) as {
    approval?: { app?: string; request_kind?: string; requested_by?: string; reason?: string };
  };
  assert.equal(rejectedBody.approval?.app, 'schedules', '被拒的申请卡须保留规范化后的 app');
  assert.equal(rejectedBody.approval?.request_kind, 'grant', '被拒的申请卡须保留 request_kind');
  assert.equal(rejectedBody.approval?.requested_by, 'alice', '被拒的申请卡须保留 requested_by');
  assert.equal(rejectedBody.approval?.reason, '需要在本频道建日报计划', '被拒的申请卡须保留 reason');

  // 重新申请并批准
  const req2 = await w.ok<{ id: number; state: string }>(w.exec('user:alice', 'approval.request_grant', {
    cmd: '*', app: 'schedules', project: 'p1', channel: 'ch1', reason: '模板已确认，重新申请',
  }));
  assert.notEqual(req2.id, req1.id);
  await w.ok(w.exec('user:admin', 'approval.decide', { id: req2.id, decision: 'project' }));

  // 3) 获批后可在可见频道创建计划，但不可越权访问不可见频道或项目
  const aliceSch = await w.ok<{ schedule: { id: string; created_by?: string | null } }>(w.exec('user:alice', 'schedule.create', {
    project_id: 'p1', channel_id: 'ch1', name: 'Alice定时汇总', prompt: '汇报状态', trigger_kind: 'cron', cron_expr: '0 9 * * *',
  }));
  assert.equal(w.store.schedules.get(aliceSch.schedule.id)?.created_by, 'alice');
  assert.equal((await w.fail(w.exec('user:alice', 'schedule.create', {
    project_id: 'p1', channel_id: ch2.id, name: '越权频道', prompt: 'x', trigger_kind: 'cron', cron_expr: '0 9 * * *',
  }))).code, 'FORBIDDEN');
  assert.equal((await w.fail(w.exec('user:alice', 'schedule.create', {
    project_id: p2.id, channel_id: p2.channels[0].id, name: '越权项目', prompt: 'x', trigger_kind: 'cron', cron_expr: '0 9 * * *',
  }))).code, 'FORBIDDEN');

  // 4) 成员创建的计划触发时绝不提权为 owner（含定时触发、手动 run_now、owner 代跑、另一成员代跑）
  const runByAlice = await w.ok<{ event_id: string; run: import('./schedule-store.ts').ScheduleRun | null }>(w.exec('user:alice', 'schedule.run_now', { project_id: 'p1', id: aliceSch.schedule.id }));
  assert.ok(runByAlice.run?.id, 'alice 手动运行应创建 schedule_run');
  assert.equal(w.store.events.get(runByAlice.event_id)?.payload.triggered_by, 'alice');
  w.store.schedules.finish(runByAlice.run!, 'done', 'ok', Date.now());

  // owner 代跑成员计划也不能提权为 owner
  const runByAdmin = await w.ok<{ event_id: string; run: import('./schedule-store.ts').ScheduleRun | null }>(w.exec('user:admin', 'schedule.run_now', { project_id: 'p1', id: aliceSch.schedule.id }));
  assert.ok(runByAdmin.run?.id);
  assert.equal(w.store.events.get(runByAdmin.event_id)?.payload.triggered_by, 'alice');
  w.store.schedules.finish(runByAdmin.run!, 'done', 'ok', Date.now());

  // bob 即使获批 schedules 也不能代跑、修改或删除 alice 创建的计划（严守计划归属）
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'bob', scope: 'project', project: 'p1', cmd: '*', app: 'schedules',
  }));
  assert.equal((await w.fail(w.exec('user:bob', 'schedule.run_now', { project_id: 'p1', id: aliceSch.schedule.id }))).code, 'FORBIDDEN');
  assert.equal((await w.fail(w.exec('user:bob', 'schedule.update', { project_id: 'p1', id: aliceSch.schedule.id, prompt: '越权改词' }))).code, 'FORBIDDEN');
  assert.equal((await w.fail(w.exec('user:bob', 'schedule.delete', { project_id: 'p1', id: aliceSch.schedule.id }))).code, 'FORBIDDEN');

  // 定时 tick 触发成员计划：保持 triggered_by = 'alice'
  const cronSch = await w.ok<{ schedule: { id: string } }>(w.exec('user:alice', 'schedule.create', {
    project_id: 'p1', channel_id: 'ch1', name: '每分钟巡检', prompt: '巡检', trigger_kind: 'cron', cron_expr: '* * * * *',
  }));
  clock = new Date('2026-12-21T09:02:00.000Z');
  w.mailbox.schedules.tick();
  const cronRuns = w.store.schedules.recent(cronSch.schedule.id, 5);
  assert.ok(cronRuns.length >= 1, '定时 tick 应创建 schedule_run');
  assert.equal(w.store.events.get(cronRuns[0].event_id)?.triggered_by, 'alice', '定时触发成员计划须保持服务端 triggered_by=alice');

  // 事件触发成员计划：事件记录与订阅创建者绑定成员身份，不提权
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: '*', app: 'event',
  }));
  // 先由已获授权的成员发布一次自定义事件使其出现在项目可用事件目录中，再创建订阅该事件的计划
  await w.ok(w.exec('user:alice', 'event.emit', { project: 'p1', event_type: 'deploy.done', payload: { rev: 0 } }));
  const evtSch = await w.ok<{ schedule: { id: string } }>(w.exec('user:alice', 'schedule.create', {
    project_id: 'p1', channel_id: 'ch1', name: '部署回调', prompt: '检查部署', trigger_kind: 'event', event_type: 'deploy.done',
  }));
  const emitted = await w.ok<{ id: string }>(w.exec('user:alice', 'event.emit', { project: 'p1', event_type: 'deploy.done', payload: { rev: 1 } }));
  const evtRun = w.store.schedules.knownRun(evtSch.schedule.id, emitted.id);
  assert.ok(evtRun, '事件应触发成员创建的事件计划');
  const evtSub = w.store.schedules.get(evtSch.schedule.id);
  assert.equal(w.store.schedules.forSubscription(evtSub!.subscription_id)?.created_by, 'alice', '事件订阅关联计划须保留 created_by=alice');

  // 5) 非 owner 严禁修改、删除或运行 owner 创建的计划，owner 计划归属保持 admin
  const ownerSch = await w.ok<{ schedule: { id: string } }>(w.exec('user:admin', 'schedule.create', {
    project_id: 'p1', channel_id: 'ch1', name: 'Owner巡检', prompt: '原提示词', trigger_kind: 'cron', cron_expr: '0 10 * * *',
  }));
  assert.equal(w.store.schedules.get(ownerSch.schedule.id)?.created_by, 'admin');
  assert.equal((await w.fail(w.exec('user:alice', 'schedule.update', { project_id: 'p1', id: ownerSch.schedule.id, prompt: '试图劫持' }))).code, 'FORBIDDEN');
  assert.equal((await w.fail(w.exec('user:alice', 'schedule.delete', { project_id: 'p1', id: ownerSch.schedule.id }))).code, 'FORBIDDEN');
  assert.equal((await w.fail(w.exec('user:alice', 'schedule.run_now', { project_id: 'p1', id: ownerSch.schedule.id }))).code, 'FORBIDDEN');
  assert.equal(w.store.schedules.get(ownerSch.schedule.id)?.created_by, 'admin', '被拦截后 owner 计划归属不得变化');

  // 6) log.read 获批后仅允许读取可见项目日志，不可跨项目
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: '*:read', app: 'log',
  }));
  await w.ok(w.exec('user:alice', 'log.read', { project: 'p1' }));
  assert.equal((await w.fail(w.exec('user:alice', 'log.read', { project: p2.id }))).code, 'FORBIDDEN');

  // 7) browsers 授权审批拒绝 channel 与 project 级，仅接受显式 decision='all'
  const brReq = await w.ok<{ id: number }>(w.exec('user:alice', 'approval.request_grant', {
    cmd: '*:read', app: 'browsers', project: 'p1', channel: 'ch1',
  }));
  assert.equal((await w.fail(w.exec('user:admin', 'approval.decide', { id: brReq.id, decision: 'channel' }))).code, 'INVALID_ARGUMENTS');
  assert.equal((await w.fail(w.exec('user:admin', 'approval.decide', { id: brReq.id, decision: 'project' }))).code, 'INVALID_ARGUMENTS');
  await w.ok(w.exec('user:admin', 'approval.decide', { id: brReq.id, decision: 'all' }));
  const brRules = w.store.listRules().filter(r => r.grantee_type === 'user' && r.grantee_id === 'alice' && r.app === 'browsers');
  assert.equal(brRules.length, 1);
  assert.equal(brRules[0].scope, 'all', 'browsers 权限必须落为全局规则');

  // 8) 混合命名空间通配防提权：即使授予 event/browsers/peer 的 * 通配，ownerOnly 命令仍被强拦截
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'all', cmd: '*', app: 'browsers',
  }));
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: '*', app: 'peer',
  }));
  w.beginTurn('main.ch1.local', 99, 'alice');
  assert.equal((await w.fail(w.exec('main.ch1.local', 'browsers.clear_profile', { id: 'chromium' }))).code, 'NOT_FOUND');
  assert.equal((await w.fail(w.exec('main.ch1.local', 'peer.add', { host: 'evil' }))).code, 'NOT_FOUND');
  assert.equal((await w.ok<{ ok: boolean }>(w.exec('main.ch1.local', 'peer.delegate', { host: 'mini', body: 'ok' }))).ok, true);
  assert.equal((await w.ok<{ engines: unknown[] }>(w.exec('main.ch1.local', 'browsers.list', {}))).engines.length, 0);
  w.turns.end('main.ch1.local');
  assert.equal((await w.fail(w.exec('user:alice', 'event.ingest_key_create', { project: 'p1', name: 'k1' }))).code, 'NOT_FOUND');
  assert.equal((await w.fail(w.exec('user:alice', 'browsers.clear_profile', { id: 'chromium' }))).code, 'NOT_FOUND');
  assert.equal((await w.fail(w.exec('user:alice', 'peer.add', { host: 'evil' }))).code, 'NOT_FOUND');
  // 直接测试 verdict() 防御深度：即便绕过 catalog 直接问 verdict，ownerOnly 命令绝不被非 owner 通配规则放行
  assert.equal(
    verdict(w.store, 'external', 'p1', 'browsers.clear_profile', null, {
      channel: 'ch1', triggeredBy: 'alice', app: 'browsers', isReadOnly: false, commandPolicy: w.daemon.commandPolicy,
    }),
    'ask',
  );
  assert.equal(
    verdict(w.store, 'external', 'p1', 'peer.add', null, {
      channel: 'ch1', triggeredBy: 'alice', app: 'peer', isReadOnly: false, commandPolicy: w.daemon.commandPolicy,
    }),
    'ask',
  );
  const delegateVerdict = verdict(w.store, 'external', 'p1', 'peer.delegate', null, {
    channel: 'ch1', triggeredBy: 'alice', app: 'peer', isReadOnly: false, commandPolicy: w.daemon.commandPolicy,
  });
  assert.equal(typeof delegateVerdict === 'object' && delegateVerdict.authorization, 'rule');
  assert.equal(cronSch.schedule.id.length > 0, true);
});

test('19. P1 安全防线回归：事件服务端触发者、计划快照与实时资格、跨频道判权、工作台与日志隔离、授权规范化与全局浏览器约束', async t => {
  let clock = new Date('2026-12-21T09:00:00.000Z');
  const ch2Holder = { id: '' };
  const restarted: string[] = [];
  const w = await setupWorld(t, {
    now: () => clock,
    desktops: {
      list: async () => [
        { id: 'main.ch1', name: 'main.ch1', container_id: 'c-ch1', database: 'db', channel: 'ch1', owner: null, status: 'running' as const },
        ...(ch2Holder.id ? [{ id: `main.${ch2Holder.id}`, name: `main.${ch2Holder.id}`, container_id: 'c-ch2', database: 'db', channel: ch2Holder.id, owner: null, status: 'running' as const }] : []),
        { id: 'main.octopus', name: 'main.octopus', container_id: 'c-octo', database: 'db', channel: 'octopus', owner: null, status: 'running' as const },
      ],
      restart: async (id: string) => {
        restarted.push(id);
        return { id, name: id, container_id: `c-${id}` };
      },
    },
  });
  const logs = openLog(w.dir);
  registerEventCmds(w.daemon.register, w.store, {
    onEvent: event => w.mailbox.schedules.receive(event),
    triggeredByForCaller: caller => w.mailbox.triggeredBy(caller),
  });
  registerLogCmds(w.daemon.register, logs, w.store, undefined, {
    triggeredByForCaller: caller => w.mailbox.triggeredBy(caller),
  });
  const nowIso = clock.toISOString();

  // 注册 peer 应用 mini 用于验证授权规范化与通配匹配
  w.store.addCredential({
    id: 'cred-mini', name: 'mini', type: 'token', fields: {}, has_secret: true, header_names: [], version: 1,
    status: 'unchecked', created_at: nowIso, updated_at: nowIso, last_used_at: null,
  });
  w.store.addApp({
    name: 'mini', kind: 'connector', connector: 'peer', credential: 'cred-mini',
    config: { endpoints: ['http://127.0.0.1:49999'] }, enabled: true, created_at: nowIso, updated_at: nowIso,
  });
  w.store.setAppCmds('mini', [{ cmd: 'peer.delegate', enabled: true }]);
  w.store.setProjectApps('p1', [...w.store.projectApps('p1'), 'mini']);

  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'alice', display_name: 'Alice', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));
  const ch2 = await w.ok<{ id: string }>(w.exec('user:admin', 'channel.create', { project: 'p1', name: 'hidden-ch' }));
  ch2Holder.id = ch2.id;
  const p2 = await w.ok<{ id: string; channels: { id: string }[] }>(w.exec('user:admin', 'project.create', { name: 'secret-p2' }));

  // 1) 事件触发者防伪造：成员在 payload 中伪造 triggered_by='admin' 时，服务端列仍强制记录真实成员 'alice'
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: '*', app: 'event',
  }));
  const spoofed = await w.ok<{ id: string }>(w.exec('user:alice', 'event.emit', {
    project: 'p1', event_type: 'custom.ping', payload: { triggered_by: 'admin', note: 'try spoof' },
  }));
  const storedEv = w.store.events.get(spoofed.id);
  assert.equal(storedEv?.triggered_by, 'alice', 'events.triggered_by 必须由服务端盖章为真实成员，不得信任 payload');

  // agent 轮次（由 alice 触发）发出事件时同样以服务端 triggered_by='alice' 盖章
  w.beginTurn('main.ch1.local', 101, 'alice');
  const agentSpoofed = await w.ok<{ id: string }>(w.exec('main.ch1.local', 'event.emit', {
    project: 'p1', event_type: 'custom.ping', payload: { triggered_by: 'admin' },
  }));
  w.turns.end('main.ch1.local');
  assert.equal(w.store.events.get(agentSpoofed.id)?.triggered_by, 'alice');

  // 2) 授权规范化与 peer 通配匹配
  const schGrantReq = await w.ok<{ id: number }>(w.exec('user:alice', 'approval.request_grant', {
    cmd: 'schedule.create', app: 'schedule', project: 'p1', channel: 'ch1',
  }));
  const schReqRow = w.store.get(schGrantReq.id);
  assert.equal(schReqRow?.credential_id, null, '内置 schedules 申请不得写入伪 target_id app:schedules');
  await w.ok(w.exec('user:admin', 'approval.decide', { id: schGrantReq.id, decision: 'project' }));
  const normalizedSchRule = w.store.listRules().find(r => r.grantee_id === 'alice' && r.cmd === 'schedule.create');
  assert.equal(normalizedSchRule?.app, 'schedules');
  assert.equal(normalizedSchRule?.target_id, null);

  // 指定 peer 节点（app='mini'）规范化为 app='peer' + target_id='app:mini'，且 app='peer' 无 target 规则可匹配 'app:mini'
  const peerRule = await w.ok<{ rule: { app: string | null; target_id: string | null } }>(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: 'peer.delegate', app: 'mini',
  }));
  assert.equal(peerRule.rule.app, 'peer');
  assert.equal(peerRule.rule.target_id, 'app:mini');
  const matchedPeerTarget = w.store.matchRule('p1', 'peer.delegate', 'app:mini', {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'peer', isReadOnly: false, nowIso,
  });
  assert.ok(matchedPeerTarget, '指定节点规则应命中 targetId=app:mini');

  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: '*', app: 'peer',
  }));
  const matchedPeerWildcard = w.store.matchRule('p1', 'peer.delegate', 'app:mini', {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'peer', isReadOnly: false, nowIso,
  });
  assert.ok(matchedPeerWildcard, 'app=peer 且 target_id=null 的通配规则必须命中 app:mini');

  // 3) browsers 全局专属在 rule.grant / channel.member_add / user.create 全部强制拒绝非 all 范围
  assert.equal((await w.fail(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: '*:read', app: 'browsers',
  }))).code, 'INVALID_ARGUMENTS');
  assert.equal((await w.fail(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'channel', grantee_id: 'ch1', scope: 'project', project: 'p1', cmd: 'browsers.list',
  }))).code, 'INVALID_ARGUMENTS');
  assert.equal((await w.fail(w.exec('user:admin', 'user.create', {
    account: 'carol', display_name: 'Carol', password: MEMBER_PASS, role: 'member',
    pregrants: [{ scope: 'project', project: 'p1', app: 'browsers', cmd: '*:read' }],
  }))).code, 'INVALID_ARGUMENTS');
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'carol', display_name: 'Carol', password: MEMBER_PASS, role: 'member',
    pregrants: [{ scope: 'all', app: 'browsers', cmd: '*:read' }],
  }));
  assert.equal((await w.fail(w.exec('user:admin', 'channel.member_add', {
    channel: 'ch1', user_id: 'carol',
    pregrants: [{ app: 'browsers', cmd: '*:read' }],
  }))).code, 'INVALID_ARGUMENTS');

  // 4) 工作台列表与操作按成员可见频道隔离 + log.read 拦截 internal 及不可见项目
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'channel', grantee_id: 'ch1', scope: 'project', project: 'p1', cmd: '*', app: 'desktop',
  }));
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: '*:read', app: 'log',
  }));
  const waitForWaiting = async (pred: (c: { id: number; cmd: string | null; from: string; body: string }) => boolean) => {
    for (let i = 0; i < 100; i++) {
      const hit = w.store.waitingCalls().find(pred);
      if (hit) return hit;
      await new Promise(r => setTimeout(r, 15));
    }
    return undefined;
  };
  const ch2DeskId = `main.${ch2.id}`;
  const aliceDesks = await w.ok<{ desktops: { id: string }[] }>(w.exec('user:alice', 'desktop.list', {}));
  assert.deepEqual(aliceDesks.desktops.map(d => d.id), ['main.ch1'], '成员 desktop.list 只能看到自己所属频道的工作台');

  w.beginTurn('main.ch1.local', 102, 'alice');
  try {
    const agentDesks = await w.ok<{ desktops: { id: string }[] }>(w.exec('main.ch1.local', 'desktop.list', {}));
    assert.deepEqual(agentDesks.desktops.map(d => d.id), ['main.ch1'], '成员触发的 main desktop.list 只能看到该成员可见频道工作台');
    // 试图跨频道重启 ch2 工作台：因 ch1 频道级规则不得覆盖 ch2，必须进审批（target_channel=ch2），且审批不允许 decision='channel'；即便放行一次，execute 仍按可见性拦截
    const restartCh2P = w.exec('main.ch1.local', 'desktop.restart', { id: ch2DeskId });
    const waitDesk = await waitForWaiting(c => c.cmd === 'desktop.restart');
    assert.ok(waitDesk, '跨频道 desktop.restart 不得命中 ch1 频道级规则，必须进入待审批');
    const waitDeskBody = JSON.parse(waitDesk.body) as { approval?: { target_channel?: string | null } };
    assert.equal(waitDeskBody.approval?.target_channel, ch2.id, '跨频道审批元数据须记录实际 target_channel');
    assert.equal((await w.fail(w.exec('user:admin', 'approval.decide', { id: waitDesk.id, decision: 'channel' }))).code, 'INVALID_ARGUMENTS');
    await w.ok(w.exec('user:admin', 'approval.decide', { id: waitDesk.id, decision: 'once' }));
    assert.equal((await w.fail(restartCh2P)).code, 'INVALID_ARGUMENTS', '即便单次放行，execute 仍按成员可见频道隔离拒绝重启 ch2 工作台');
    assert.equal(restarted.includes(ch2DeskId), false);
    // 同频道 ch1 工作台在频道规则下允许重启
    await w.ok(w.exec('main.ch1.local', 'desktop.restart', { id: 'main.ch1' }));
    assert.deepEqual(restarted, ['main.ch1']);
    // log.read 在成员触发轮次下：禁止内部项目 Agent 或非可见项目读取，业务项目 Agent 始终强制限定在自身项目
    assert.equal((await w.fail(w.exec('user:alice', 'log.read', { project: 'octopus' }))).code, 'FORBIDDEN');
    assert.equal((await w.fail(w.exec('user:alice', 'log.read', { project: p2.id }))).code, 'FORBIDDEN');
    await w.ok(w.exec('main.ch1.local', 'log.read', { project: 'p1' }));
  } finally {
    w.turns.end('main.ch1.local');
  }
  const octopusCh = w.store.listChannels('octopus')[0];
  assert.ok(octopusCh);
  const octopusMain = `main.${octopusCh.id}.local`;
  w.beginTurn(octopusMain, 103, 'alice');
  try {
    const octoLogP = w.exec(octopusMain, 'log.read', {});
    const waitOctoLog = await waitForWaiting(c => c.cmd === 'log.read' && c.from === octopusMain);
    assert.ok(waitOctoLog, '非 owner 触发的内部项目 Agent 调用 log.read 不得自动放行');
    await w.ok(w.exec('user:admin', 'approval.decide', { id: waitOctoLog.id, decision: 'once' }));
    assert.equal((await w.fail(octoLogP)).code, 'FORBIDDEN', '非 owner 触发的内部项目 Agent 即使单次放行也不得读取系统日志');
  } finally {
    w.turns.end(octopusMain);
  }

  // 跨频道审批 target_channel 校验：频道级规则不能覆盖跨频道审批，且 decision='channel' 必须拒绝
  const ch2SchByAdmin = await w.ok<{ schedule: { id: string } }>(w.exec('user:admin', 'schedule.create', {
    project_id: 'p1', channel_id: ch2.id, name: 'ch2-plan', prompt: 'p', trigger_kind: 'cron', cron_expr: '0 9 * * *',
  }));
  const crossCall = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'main.ch1.local', to: 'daemon', kind: 'call', cmd: 'schedule.get',
    status: 'done', request_id: null, chain_id: null, hops: 0,
    body: JSON.stringify({
      arguments: { project_id: 'p1', id: ch2SchByAdmin.schedule.id },
      approval: {
        risk: 'read', reason: '跨频道读取计划', cause_id: null, requested_by: 'alice', app: 'schedules',
        request_kind: 'tool', target_channel: ch2.id,
      },
    }),
    state: 'waiting', created_at: nowIso,
  });
  assert.equal((await w.fail(w.exec('user:admin', 'approval.decide', { id: crossCall.id, decision: 'channel' }))).code, 'INVALID_ARGUMENTS');

  // 5) queue_latest 快照固定 prompt 与 triggered_by + 成员禁用/移出后计划与既有规则实时失效
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: '*', app: 'schedules',
  }));
  const qSch = await w.ok<{ schedule: { id: string } }>(w.exec('user:alice', 'schedule.create', {
    project_id: 'p1', channel_id: 'ch1', name: '队列计划', prompt: '原始提示词V1',
    trigger_kind: 'event', event_type: 'custom.ping', overlap_policy: 'queue_latest',
  }));
  const ev1 = await w.ok<{ id: string }>(w.exec('user:alice', 'event.emit', {
    project: 'p1', event_type: 'custom.ping', payload: { seq: 1 },
  }));
  const run1 = w.store.schedules.knownRun(qSch.schedule.id, ev1.id);
  assert.ok(run1, '首次事件应直接创建运行');
  const ev2 = await w.ok<{ id: string }>(w.exec('user:alice', 'event.emit', {
    project: 'p1', event_type: 'custom.ping', payload: { seq: 2 },
  }));
  const queued = w.store.schedules.get(qSch.schedule.id);
  assert.equal(queued?.pending_event_id, ev2.id);
  assert.equal(queued?.pending_prompt, '原始提示词V1', 'queue_latest 入队时须快照当前 prompt');
  assert.equal(queued?.pending_triggered_by, 'alice', 'queue_latest 入队时须快照当前触发身份');
  // 期间即使 owner 修改计划提示词，drain 仍按入队快照执行，不偷换后续修改
  await w.ok(w.exec('user:admin', 'schedule.update', { project_id: 'p1', id: qSch.schedule.id, prompt: '后续修改提示词V2' }));
  w.store.schedules.finish(run1, 'done', 'ok', Date.now());
  w.mailbox.schedules.tick();
  const drained = w.store.schedules.knownRun(qSch.schedule.id, ev2.id);
  assert.ok(drained, '前序完成后应排空 queued 事件');
  assert.equal(w.store.events.get(drained.event_id)?.triggered_by, 'alice', 'drain 产出的事件须保留快照 triggered_by');
  w.store.schedules.finish(drained, 'done', 'ok', Date.now());

  // 移出频道后：verdict() 实时拒绝，且 schedule.tick / run_now 不再执行
  await w.ok(w.exec('user:admin', 'channel.member_remove', { channel: 'ch1', user_id: 'alice' }));
  assert.equal(
    verdict(w.store, 'external', 'p1', 'peer.delegate', 'app:mini', {
      channel: 'ch1', triggeredBy: 'alice', app: 'peer', isReadOnly: false, commandPolicy: w.daemon.commandPolicy,
    }),
    'ask',
    '被移出频道的成员不得再凭既有规则自动放行',
  );
  assert.equal((await w.fail(w.exec('user:admin', 'schedule.run_now', { project_id: 'p1', id: qSch.schedule.id }))).code, 'FORBIDDEN');

  // 重新加回频道但禁用账号：verdict() 同样实时拒绝，且 schedule.run_now 被拦截
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));
  await w.ok(w.exec('user:admin', 'user.disable', { id: 'alice' }));
  assert.equal(
    verdict(w.store, 'external', 'p1', 'peer.delegate', 'app:mini', {
      channel: 'ch1', triggeredBy: 'alice', app: 'peer', isReadOnly: false, commandPolicy: w.daemon.commandPolicy,
    }),
    'ask',
    '被禁用的成员不得再凭既有规则自动放行',
  );
  assert.equal((await w.fail(w.exec('user:admin', 'schedule.run_now', { project_id: 'p1', id: qSch.schedule.id }))).code, 'FORBIDDEN');
});

test('20. channel.apps_status 脱敏摘要、权限/启用态优先级、project_options 非 owner 隐藏与 rule.updated 定向推送', async t => {
  const w = await setupWorld(t);
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'alice', display_name: 'Alice', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'user.create', {
    account: 'bob', display_name: 'Bob', password: MEMBER_PASS, role: 'member',
  }));
  await w.ok(w.exec('user:admin', 'channel.member_add', { channel: 'ch1', user_id: 'alice' }));

  // 写入含敏感配置的自定义应用与旧节点应用，并配置 project_options
  w.store.addApp({
    name: 'crm-ops',
    kind: 'connector',
    connector: 'http',
    credential: 'crd_secret123456',
    description: '客户工单与合同系统\n第二行不展示',
    config: {
      base_url: 'https://secret.internal.example/api',
      api_key: 'sk-super-secret',
      headers: ['Authorization: Bearer tok-xyz'],
    },
    enabled: true,
    created_at: '2026-12-21T09:00:00.000Z',
    updated_at: '2026-12-21T09:00:00.000Z',
  });
  w.store.addConnector({
    name: 'git-fallback',
    protocol: 'http',
    spec: 'http://127.0.0.1:9999/git',
    description: '连接器默认说明\n附注',
    version: '1.0.0',
    options_schema: { auth: { mode: 'none' }, fields: [] },
    created_at: '2026-12-21T09:00:00.000Z',
    updated_at: '2026-12-21T09:00:00.000Z',
    read_at: '2026-12-21T09:00:00.000Z',
  });
  w.store.addApp({
    name: 'git-default-desc',
    kind: 'connector',
    connector: 'git-fallback',
    credential: null,
    config: {},
    enabled: true,
    created_at: '2026-12-21T09:00:00.000Z',
    updated_at: '2026-12-21T09:00:00.000Z',
  });
  w.store.addConnector({
    name: 'dirty-conn',
    protocol: 'http',
    spec: 'http://127.0.0.1:9998/dirty',
    description: '\x1b[31m默认仓\x1b[0m ssh://ops@repo.example/repo token=conn-secret-88\x07\n附注',
    version: '1.0.0',
    options_schema: { auth: { mode: 'none' }, fields: [] },
    created_at: '2026-12-21T09:00:00.000Z',
    updated_at: '2026-12-21T09:00:00.000Z',
    read_at: '2026-12-21T09:00:00.000Z',
  });
  w.store.addApp({
    name: 'dirty-custom-desc',
    kind: 'connector',
    connector: 'dirty-conn',
    credential: null,
    description: '工单 https://internal.corp/secret?k=1 git@git.internal:org/repo.git Bearer sk-live-777\x00\x07\n第二行',
    config: {},
    enabled: true,
    created_at: '2026-12-21T09:00:00.000Z',
    updated_at: '2026-12-21T09:00:00.000Z',
  });
  w.store.addApp({
    name: 'dirty-default-desc',
    kind: 'connector',
    connector: 'dirty-conn',
    credential: null,
    description: '\x00\x07',
    config: {},
    enabled: true,
    created_at: '2026-12-21T09:00:00.000Z',
    updated_at: '2026-12-21T09:00:00.000Z',
  });
  w.store.addApp({
    name: 'legacy-node',
    kind: 'node',
    connector: 'peer',
    credential: null,
    config: { host: 'hidden-node.internal' },
    enabled: true,
    created_at: '2026-12-21T09:00:00.000Z',
    updated_at: '2026-12-21T09:00:00.000Z',
  });
  const baseApps = w.store.projectApps('p1');
  w.store.setProjectApps('p1', [...baseApps, 'crm-ops', 'git-default-desc', 'dirty-custom-desc', 'dirty-default-desc', 'legacy-node']);
  w.store.setProjectOptions('p1', 'crm-ops', { webhook_secret: 'proj-sec-999' });

  // 1) project.list / project.get：owner 可见 project_options，非 owner 成员严格剥离
  const ownerProj = await w.ok<Record<string, unknown>>(w.exec('user:admin', 'project.get', { id: 'p1' }));
  assert.deepEqual(ownerProj.project_options, { 'crm-ops': { webhook_secret: 'proj-sec-999' } });
  const ownerList = await w.ok<{ projects: Record<string, unknown>[] }>(w.exec('user:admin', 'project.list', {}));
  assert.deepEqual(ownerList.projects.find(p => p.id === 'p1')?.project_options, { 'crm-ops': { webhook_secret: 'proj-sec-999' } });

  const aliceProj = await w.ok<Record<string, unknown>>(w.exec('user:alice', 'project.get', { id: 'p1' }));
  assert.equal('project_options' in aliceProj, false, '非 owner 的 project.get 不得返回 project_options');
  assert.equal(JSON.stringify(aliceProj).includes('proj-sec-999'), false);
  const aliceList = await w.ok<{ projects: Record<string, unknown>[] }>(w.exec('user:alice', 'project.list', {}));
  const aliceP1 = aliceList.projects.find(p => p.id === 'p1')!;
  assert.equal('project_options' in aliceP1, false, '非 owner 的 project.list 不得返回 project_options');
  assert.equal(JSON.stringify(aliceList).includes('proj-sec-999'), false);

  // 2) 未加入频道的成员调用 channel.apps_status 返回 INVALID_ARGUMENTS
  assert.equal((await w.fail(w.exec('user:bob', 'channel.apps_status', { channel: 'ch1' }))).code, 'INVALID_ARGUMENTS');

  // 3) 配置多类规则并校验 owner vs member 评估结果与脱敏白名单
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'channel', grantee_id: 'ch1', scope: 'project', project: 'p1', cmd: '*', app: 'schedules',
  }));
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: '*:read', app: 'log',
  }));
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: 'crm.query', app: 'crm-ops',
  }));
  await w.ok(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'all', cmd: '*', app: 'browsers',
  }));

  type AppStatusItem = {
    id: string; name: string; kind: 'app' | 'builtin'; description: string; enabled: boolean;
    disabled_reason: 'global' | 'project' | 'channel' | null;
    status: string; scope: string | null; granted_commands: string[];
    can_request: boolean; global_only: boolean;
  };
  const ownerStatus = await w.ok<{ channel: string; project: string; items: AppStatusItem[] }>(
    w.exec('user:admin', 'channel.apps_status', { channel: 'ch1' }),
  );
  assert.ok(ownerStatus.items.every(i => i.status === 'owner' && i.can_request === false));

  const aliceStatus = await w.ok<{ channel: string; project: string; items: AppStatusItem[] }>(
    w.exec('user:alice', 'channel.apps_status', { channel: 'ch1' }),
  );
  assert.equal(aliceStatus.channel, 'ch1');
  assert.equal(aliceStatus.project, 'p1');
  assert.equal(aliceStatus.items.some(i => i.id === 'legacy-node'), false, 'node/peer 应用必须排除');
  assert.equal(aliceStatus.items.some(i => i.id === 'daemon' || i.id === 'credential'), false, '禁止通配的内部管理前缀必须排除');

  const expectedKeys = ['can_request', 'description', 'disabled_reason', 'enabled', 'global_only', 'granted_commands', 'id', 'kind', 'name', 'scope', 'status'];
  for (const item of aliceStatus.items) {
    assert.deepEqual(Object.keys(item).sort(), expectedKeys, `item ${item.id} 只能包含严格白名单字段`);
  }
  const serialized = JSON.stringify(aliceStatus);
  for (const secret of [
    'secret.internal.example', 'sk-super-secret', 'tok-xyz', 'crd_secret123456', 'proj-sec-999',
    'hidden-node.internal', 'Authorization', 'base_url', 'credential_id',
    'https://internal.corp', 'git@git.internal', 'sk-live-777', 'ssh://ops@repo.example', 'conn-secret-88',
    '\\u0000', '\\u0007', '\\u001b',
  ]) {
    assert.equal(serialized.includes(secret), false, `channel.apps_status 不得泄露 ${secret}`);
  }

  const byId = new Map(aliceStatus.items.map(i => [i.id, i]));
  assert.deepEqual(byId.get('schedules'), {
    id: 'schedules', name: '定时任务', kind: 'builtin', description: '', enabled: true, disabled_reason: null,
    status: 'allowed_all', scope: 'channel', granted_commands: [], can_request: false, global_only: false,
  });
  assert.deepEqual(byId.get('log'), {
    id: 'log', name: '运行日志', kind: 'builtin', description: '', enabled: true, disabled_reason: null,
    status: 'allowed_read', scope: 'user', granted_commands: [], can_request: true, global_only: false,
  });
  assert.deepEqual(byId.get('crm-ops'), {
    id: 'crm-ops', name: 'crm-ops', kind: 'app', description: '客户工单与合同系统', enabled: true, disabled_reason: null,
    status: 'partial', scope: 'user', granted_commands: ['crm.query'], can_request: true, global_only: false,
  });
  assert.deepEqual(byId.get('git-default-desc'), {
    id: 'git-default-desc', name: 'git-default-desc', kind: 'app', description: '连接器默认说明', enabled: true, disabled_reason: null,
    status: 'needs_approval', scope: null, granted_commands: [], can_request: true, global_only: false,
  });
  assert.equal(byId.get('dirty-custom-desc')?.description, '工单 [REDACTED] [REDACTED] Bearer [REDACTED]');
  assert.equal(byId.get('dirty-default-desc')?.description, '默认仓 [REDACTED] token=[REDACTED]');
  assert.deepEqual(byId.get('browsers'), {
    id: 'browsers', name: '宿主机浏览器', kind: 'builtin', description: '', enabled: true, disabled_reason: null,
    status: 'allowed_all', scope: 'global', granted_commands: [], can_request: false, global_only: true,
  });
  assert.deepEqual(byId.get('desktop'), {
    id: 'desktop', name: '工作区环境', kind: 'builtin', description: '', enabled: true, disabled_reason: null,
    status: 'needs_approval', scope: null, granted_commands: [], can_request: true, global_only: false,
  });

  // 4) 启用优先级：global > channel > project
  w.store.setDisabledApps('p1', ['crm-ops']);
  let cur = (await w.ok<{ items: AppStatusItem[] }>(w.exec('user:alice', 'channel.apps_status', { channel: 'ch1' }))).items.find(i => i.id === 'crm-ops')!;
  assert.equal(cur.enabled, false);
  assert.equal(cur.disabled_reason, 'project');
  assert.equal(cur.can_request, false);

  w.store.setChannelApps('ch1', { 'crm-ops': true });
  cur = (await w.ok<{ items: AppStatusItem[] }>(w.exec('user:alice', 'channel.apps_status', { channel: 'ch1' }))).items.find(i => i.id === 'crm-ops')!;
  assert.equal(cur.enabled, true);
  assert.equal(cur.disabled_reason, null);
  assert.equal(cur.can_request, true);

  w.store.setChannelApps('ch1', { 'crm-ops': false });
  cur = (await w.ok<{ items: AppStatusItem[] }>(w.exec('user:alice', 'channel.apps_status', { channel: 'ch1' }))).items.find(i => i.id === 'crm-ops')!;
  assert.equal(cur.enabled, false);
  assert.equal(cur.disabled_reason, 'channel');
  assert.equal(cur.can_request, false);

  w.store.setChannelApps('ch1', { 'crm-ops': true });
  w.store.updateApp('crm-ops', { enabled: false });
  cur = (await w.ok<{ items: AppStatusItem[] }>(w.exec('user:alice', 'channel.apps_status', { channel: 'ch1' }))).items.find(i => i.id === 'crm-ops')!;
  assert.equal(cur.enabled, false);
  assert.equal(cur.disabled_reason, 'global');
  assert.equal(cur.can_request, false);

  // 5) rule.updated WS 定向推送：仅推送给 owner 与受影响用户/频道成员，不泄露给无关成员 bob
  const login = async (account: string, password: string) => {
    const r = await fetch(`${w.base}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account, password }),
    });
    assert.equal(r.status, 200);
    return (r.headers.get('set-cookie') ?? '').split(';')[0];
  };
  const adminWs = await connectWs(w.port, await login('admin', ADMIN_PASS));
  const aliceWs = await connectWs(w.port, await login('alice', MEMBER_PASS));
  const bobWs = await connectWs(w.port, await login('bob', MEMBER_PASS));
  t.after(() => { adminWs.close(); aliceWs.close(); bobWs.close(); });

  const waitOwnerRuleFrame = async (ws: { frames: Record<string, unknown>[] }, action: string, id: number) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (ws.frames.some(f => f.type === 'rule.updated' && f.action === action && f.rule_id === id)) return true;
      await new Promise(r => setTimeout(r, 20));
    }
    return false;
  };
  const waitFrameCount = async (ws: { frames: Record<string, unknown>[] }, type: string, minCount: number) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (ws.frames.filter(f => f.type === type).length >= minCount) return true;
      await new Promise(r => setTimeout(r, 20));
    }
    return false;
  };

  const aliceRuleBefore = aliceWs.frames.filter(f => f.type === 'rule.updated').length;
  const granted = await w.ok<{ rule: { id: number } }>(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', cmd: '*', app: 'desktop',
  }));
  assert.equal(await waitOwnerRuleFrame(adminWs, 'grant', granted.rule.id), true);
  assert.equal(await waitFrameCount(aliceWs, 'rule.updated', aliceRuleBefore + 1), true);
  const aliceGrantFrame = aliceWs.frames.filter(f => f.type === 'rule.updated').at(-1)!;
  assert.deepEqual(Object.keys(aliceGrantFrame), ['type'], '非 owner 收到的 rule.updated 必须是最小脱敏信号');
  await new Promise(r => setTimeout(r, 60));
  assert.equal(bobWs.frames.some(f => f.type === 'rule.updated'), false);

  await w.ok(w.exec('user:admin', 'rule.revoke', { id: granted.rule.id }));
  assert.equal(await waitOwnerRuleFrame(adminWs, 'revoke', granted.rule.id), true);
  assert.equal(await waitFrameCount(aliceWs, 'rule.updated', aliceRuleBefore + 2), true);
  await new Promise(r => setTimeout(r, 60));
  assert.equal(bobWs.frames.some(f => f.type === 'rule.updated'), false);

  const chGranted = await w.ok<{ rule: { id: number } }>(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'channel', grantee_id: 'ch1', scope: 'project', project: 'p1', cmd: '*', app: 'event',
  }));
  assert.equal(await waitOwnerRuleFrame(adminWs, 'grant', chGranted.rule.id), true);
  assert.equal(await waitFrameCount(aliceWs, 'rule.updated', aliceRuleBefore + 3), true);
  await new Promise(r => setTimeout(r, 60));
  assert.equal(bobWs.frames.some(f => f.type === 'rule.updated'), false);

  // 6) P1 #1：非 owner 触发轮次的 main 调用 project.get 同样不得返回 project_options
  const aliceUser = w.store.getUserByAccount('alice')!;
  const adminUser = w.store.getUserByAccount('admin')!;
  const mainAddr = 'main.ch1.local';
  w.beginTurn(mainAddr, 1001, adminUser.id);
  const mainOwnerProj = await w.ok<Record<string, unknown>>(w.exec(mainAddr, 'project.get', { id: 'p1' }));
  assert.deepEqual(mainOwnerProj.project_options, { 'crm-ops': { webhook_secret: 'proj-sec-999' } });
  w.turns.end(mainAddr);

  w.beginTurn(mainAddr, 1002, aliceUser.id);
  const mainMemberProj = await w.ok<Record<string, unknown>>(w.exec(mainAddr, 'project.get', { id: 'p1' }));
  assert.equal('project_options' in mainMemberProj, false, '成员触发的 main 调用 project.get 不得返回 project_options');
  assert.equal(JSON.stringify(mainMemberProj).includes('proj-sec-999'), false);
  w.turns.end(mainAddr);

  w.beginTurn(mainAddr, 1003, RESTRICTED_TRIGGERER);
  const mainRestrictedProj = await w.ok<Record<string, unknown>>(w.exec(mainAddr, 'project.get', { id: 'p1' }));
  assert.equal('project_options' in mainRestrictedProj, false, '受限哨兵触发的 main 调用 project.get 不得返回 project_options');
  assert.equal(JSON.stringify(mainRestrictedProj).includes('proj-sec-999'), false);
  w.turns.end(mainAddr);

  // 7) P1 #2：对未加入项目 p1 的成员 bob 授予/撤销项目级规则，不得向 bob 推送 rule.updated（避免泄露项目与 app ID）；全局规则可收最小脱敏信号
  const bobRuleBefore = bobWs.frames.filter(f => f.type === 'rule.updated').length;
  const bobUnseenGrant = await w.ok<{ rule: { id: number } }>(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'bob', scope: 'project', project: 'p1', cmd: '*', app: 'desktop',
  }));
  assert.equal(await waitOwnerRuleFrame(adminWs, 'grant', bobUnseenGrant.rule.id), true);
  await new Promise(r => setTimeout(r, 60));
  assert.equal(bobWs.frames.filter(f => f.type === 'rule.updated').length, bobRuleBefore, '不可见项目的规则变更不得推送给非项目成员');
  await w.ok(w.exec('user:admin', 'rule.revoke', { id: bobUnseenGrant.rule.id }));
  assert.equal(await waitOwnerRuleFrame(adminWs, 'revoke', bobUnseenGrant.rule.id), true);
  await new Promise(r => setTimeout(r, 60));
  assert.equal(bobWs.frames.filter(f => f.type === 'rule.updated').length, bobRuleBefore, '不可见项目的规则撤销同样不得推送给非项目成员');

  const bobGlobalGrant = await w.ok<{ rule: { id: number } }>(w.exec('user:admin', 'rule.grant', {
    grantee_type: 'user', grantee_id: 'bob', scope: 'all', cmd: 'project.create',
  }));
  assert.equal(await waitOwnerRuleFrame(adminWs, 'grant', bobGlobalGrant.rule.id), true);
  assert.equal(await waitFrameCount(bobWs, 'rule.updated', bobRuleBefore + 1), true);
  assert.deepEqual(Object.keys(bobWs.frames.filter(f => f.type === 'rule.updated').at(-1)!), ['type']);

  // 8) P1 #3：非自定义应用的目标级通配规则（browsers/peer）应归类为 partial 并附脱敏目标标签，而非 needs_approval
  assert.equal(appOfCmd('browsers.open', 'browser:chrome'), 'browsers');
  // 撤销前面给 alice 的无目标 browsers 全局通配，改写目标级规则验证 partial 汇总
  for (const r of w.store.listRules()) {
    if (r.grantee_type === 'user' && r.grantee_id === aliceUser.id && r.app === 'browsers') w.store.deleteRule(r.id);
  }
  w.store.addRule({
    scope: 'all', project: null, cmd: '*', target_id: 'browser:chrome',
    grantee_type: 'user', grantee_id: aliceUser.id, app: 'browsers',
    created_by: adminUser.id, expires_at: null, source: 'approval', created_from: null, created_at: '2026-12-21T09:05:00.000Z',
  });
  w.store.addRule({
    scope: 'project', project: 'p1', cmd: '*', target_id: 'app:mini',
    grantee_type: 'user', grantee_id: aliceUser.id, app: 'peer',
    created_by: adminUser.id, expires_at: null, source: 'approval', created_from: null, created_at: '2026-12-21T09:05:00.000Z',
  });
  const targetScopedStatus = await w.ok<{ items: AppStatusItem[] }>(
    w.exec('user:alice', 'channel.apps_status', { channel: 'ch1' }),
  );
  const browsersItem = targetScopedStatus.items.find(i => i.id === 'browsers')!;
  assert.deepEqual(browsersItem, {
    id: 'browsers', name: '宿主机浏览器', description: '', kind: 'builtin', enabled: true, disabled_reason: null,
    status: 'partial', scope: 'global', granted_commands: ['chrome:*'], can_request: true, global_only: true,
  });
  const peerItem = targetScopedStatus.items.find(i => i.id === 'peer')!;
  assert.deepEqual(peerItem, {
    id: 'peer', name: '跨节点委托', description: '', kind: 'builtin', enabled: true, disabled_reason: null,
    status: 'partial', scope: 'user', granted_commands: ['mini:*'], can_request: true, global_only: false,
  });

  // 9) P1 #5：项目级禁用/全局禁用/删除应用应向可见连接推送最小脱敏 channel.apps_updated，不泄露给无关成员 bob
  w.store.updateApp('crm-ops', { enabled: true });
  w.store.setChannelApps('ch1', {});
  w.store.setDisabledApps('p1', []);
  const adminApps0 = adminWs.frames.filter(f => f.type === 'channel.apps_updated').length;
  const aliceApps0 = aliceWs.frames.filter(f => f.type === 'channel.apps_updated').length;
  const bobApps0 = bobWs.frames.filter(f => f.type === 'channel.apps_updated').length;

  await w.ok(w.exec('user:admin', 'project.update', { id: 'p1', disabled_apps: ['crm-ops'] }));
  assert.equal(await waitFrameCount(adminWs, 'channel.apps_updated', adminApps0 + 1), true);
  assert.equal(await waitFrameCount(aliceWs, 'channel.apps_updated', aliceApps0 + 1), true);
  assert.deepEqual(Object.keys(aliceWs.frames.filter(f => f.type === 'channel.apps_updated').at(-1)!), ['type']);
  await new Promise(r => setTimeout(r, 60));
  assert.equal(bobWs.frames.filter(f => f.type === 'channel.apps_updated').length, bobApps0, '非项目成员 bob 不得收到 p1 的 channel.apps_updated');

  await w.ok(w.exec('user:admin', 'app.update', { name: 'crm-ops', enabled: false }));
  assert.equal(await waitFrameCount(adminWs, 'channel.apps_updated', adminApps0 + 2), true);
  assert.equal(await waitFrameCount(aliceWs, 'channel.apps_updated', aliceApps0 + 2), true);
  await new Promise(r => setTimeout(r, 60));
  assert.equal(bobWs.frames.filter(f => f.type === 'channel.apps_updated').length, bobApps0, '非关联项目成员 bob 不得收到 crm-ops 全局停用通知');

  await w.ok(w.exec('user:admin', 'app.remove', { name: 'crm-ops' }));
  assert.equal(await waitFrameCount(adminWs, 'channel.apps_updated', adminApps0 + 3), true);
  assert.equal(await waitFrameCount(aliceWs, 'channel.apps_updated', aliceApps0 + 3), true);
  await new Promise(r => setTimeout(r, 60));
  assert.equal(bobWs.frames.filter(f => f.type === 'channel.apps_updated').length, bobApps0, '非关联项目成员 bob 不得收到 crm-ops 删除通知');

  await w.ok(w.exec('user:admin', 'app.update', { name: 'fetch', enabled: false }));
  assert.equal(await waitFrameCount(adminWs, 'channel.apps_updated', adminApps0 + 4), true);
  assert.equal(await waitFrameCount(aliceWs, 'channel.apps_updated', aliceApps0 + 4), true);
  assert.equal(await waitFrameCount(bobWs, 'channel.apps_updated', bobApps0 + 1), true, '全局内置应用开关变更应通知所有活跃成员');
});
