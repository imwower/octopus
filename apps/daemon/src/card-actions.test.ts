import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer, type WebSocket } from 'ws';
import { resolveTurnActor, RESTRICTED_TRIGGERER } from './address.ts';
import { createApps } from './apps.ts';
import { createAuth, openPasswords } from './auth.ts';
import { createConnectors, registerConnectors } from './connector.ts';
import { credentialReader, openCredentialSecrets, redactCredentialArgs, registerCredentialCmds } from './credential.ts';
import { isReservedSystemEvent, registerEventCmds } from './events.ts';
import { createHttpConnector } from './http-connector.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { createTurns } from './runner.ts';
import { openStore } from './store.ts';
import { failed, ok } from './testing.ts';
import { registerUserCmds } from './user.ts';
import { enlistAgent } from './worker.ts';

const OWNER = 'user:admin';
const MEMBER = 'user:bob';
const W1 = 'w1.ch1.local';
const MAIN = 'main.ch1.local';
const TOKEN = 'FAKE-CONNECTOR-TOKEN-001';

const decodeOptions = (header: string | string[] | undefined) => {
  assert.equal(typeof header, 'string');
  return JSON.parse(Buffer.from(header as string, 'base64url').toString('utf8')) as Record<string, unknown>;
};

const DINGTALK_OPENAPI = {
  openapi: '3.0.3',
  info: { title: 'dingtalk', version: '1.0.0' },
  security: [{ bearerAuth: [] }],
  'x-octopus': {
    ws: { path: '/ws', protocol: 'octopus-http-ws-v1' },
    events: ['dingtalk.message', 'dingtalk.card.action'],
    options_schema: {
      auth: { mode: 'optional', types: ['token'] },
      fields: [
        { name: 'base_url', label: '服务地址', type: 'url', required: true },
        { name: 'robot_code', label: 'Robot Code', type: 'text' },
        { name: 'mode', label: 'Mode', type: 'text' },
      ],
    },
  },
  paths: {
    '/cards/update': {
      post: {
        operationId: 'card_update',
        summary: '更新卡片',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  card_id: { type: 'string' },
                  state: { type: 'string' },
                  summary: { type: 'string' },
                  action_id: { type: 'string' },
                  actor_name: { type: 'string' },
                  template_id: { type: 'string' },
                },
                required: ['card_id', 'state', 'summary'],
              },
            },
          },
        },
      },
    },
    '/messages/send': {
      post: {
        operationId: 'send_dm',
        summary: '发送消息',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  to: { type: 'string' },
                  text: { type: 'string' },
                },
                required: ['to', 'text'],
              },
            },
          },
        },
      },
    },
  },
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
  },
};

const SPUG_OPENAPI = {
  openapi: '3.0.3',
  info: { title: 'spug', version: '1.0.0' },
  security: [{ bearerAuth: [] }],
  paths: {
    '/deploy': {
      post: {
        operationId: 'deploy',
        summary: '执行发布',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  env: { type: 'string' },
                  fail: { type: 'boolean' },
                },
                required: ['env'],
              },
            },
          },
        },
      },
    },
  },
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
  },
};

async function createWorld(t: TestContext, options?: { startTime?: string }) {
  let current = new Date(options?.startTime ?? '2026-12-20T10:00:00.000Z');
  const now = () => current;
  const advanceMs = (ms: number) => { current = new Date(current.getTime() + ms); };

  const httpCalls: { method: string; path: string; body: unknown; headers: IncomingHttpHeaders }[] = [];
  const wsUpgrades: { headers: IncomingHttpHeaders; socket: WebSocket }[] = [];
  const wsFrames: { method: string; path: string; body?: unknown }[] = [];

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const body = raw ? JSON.parse(raw) : undefined;
      httpCalls.push({ method: req.method ?? '', path, body, headers: req.headers });
      if (path === '/dingtalk/openapi.json') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(DINGTALK_OPENAPI));
        return;
      }
      if (path === '/spug/openapi.json') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(SPUG_OPENAPI));
        return;
      }
      if (path === '/spug/deploy') {
        const payload = body as { env?: string; fail?: boolean } | undefined;
        if (payload?.fail) {
          res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'deploy failed' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ deployed: payload?.env ?? 'dev' }));
        return;
      }
      res.writeHead(404).end();
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => {
      wsUpgrades.push({ headers: req.headers, socket: ws });
      ws.on('message', raw => {
        const frame = JSON.parse(String(raw)) as { type?: string; id?: string; method?: string; path?: string; body?: unknown };
        if (frame.type !== 'http_request' || !frame.id || !frame.method || !frame.path) return;
        wsFrames.push({ method: frame.method, path: frame.path, body: frame.body });
        if (frame.path === '/messages/send' && (frame.body as { text?: string } | undefined)?.text === 'FAIL') {
          ws.send(JSON.stringify({ type: 'http_response', id: frame.id, status: 500, body: { error: 'send failed' } }));
          return;
        }
        ws.send(JSON.stringify({ type: 'http_response', id: frame.id, status: 200, body: { ok: true, path: frame.path } }));
      });
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { wss.close(); server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  const dir = mkdtempSync(join(tmpdir(), 'octopus-cards-'));
  const store = openStore(join(dir, 'octopus.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const at = now().toISOString();
  const existingAdmin = store.getUserByAccount('admin');
  if (existingAdmin) {
    store.updateUser(existingAdmin.id, { display_name: 'Owner', external_ids: { dingtalk: 'dt-owner' }, updated_at: at });
  } else {
    store.addUser({ id: 'admin', account: 'admin', display_name: 'Owner', role: 'owner', password_hash: null, status: 'active', external_ids: { dingtalk: 'dt-owner' }, created_at: at, updated_at: at });
  }
  store.addUser({ id: 'bob', account: 'bob', display_name: 'Bob', role: 'member', password_hash: null, status: 'active', external_ids: { dingtalk: 'dt-bob' }, created_at: at, updated_at: at });
  store.addUser({ id: 'carol', account: 'carol', display_name: 'Carol', role: 'member', password_hash: null, status: 'active', external_ids: { dingtalk: 'dt-carol' }, created_at: at, updated_at: at });
  store.addProject({ id: 'p1', name: 'p1', kind: 'user', auto_run: false, created_at: at });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'general', created_at: at });
  store.addChannelMember('ch1', 'bob', 'admin', at);

  const auth = createAuth({ passwords: openPasswords(dir) });
  const secrets = openCredentialSecrets(dir);
  const turns = createTurns(store);
  const read = credentialReader(store, secrets, ['token', 'password', 'headers', 'key']);
  const logs: { level: string; component: string; message: string }[] = [];

  let mailboxRef!: ReturnType<typeof createMailbox>;
  const http = createHttpConnector({
    read,
    timeoutMs: 2000,
    receiveEvent: (app, event) => mailboxRef.ingestEvent(app, event),
  });
  t.after(() => http.close());
  const connectors = createConnectors([{ program: http, source: 'builtin' }]);
  let daemonRef!: ReturnType<typeof createDaemon>;
  const apps = createApps({ store, connectors, cmds: () => daemonRef.cmds() });
  mailboxRef = createMailbox({
    store,
    now,
    turns,
    redact: redactCredentialArgs(secrets),
    readOnly: apps.readOnly,
    resolveTarget: apps.resolveTarget,
  });
  daemonRef = createDaemon({
    auth,
    mailbox: mailboxRef,
    turns,
    uiStore: store,
    dynamic: apps.dynamic,
    enabled: apps.enabled,
    disabledReason: apps.disabledReason,
    visible: apps.visible,
    version: apps.version,
    log: { write(level, component, message) { logs.push({ level, component, message }); } },
  });
  registerCredentialCmds(daemonRef.register, { store, secrets, mailbox: mailboxRef });
  apps.register(daemonRef.register, mailboxRef);
  registerConnectors(daemonRef.register, { connectors, apps, store, mailbox: mailboxRef, cmds: daemonRef.cmds });
  registerEventCmds(daemonRef.register, store);
  registerUserCmds(daemonRef.register, auth, store, { now });
  enlistAgent(store, W1, { grants: ['*'], targets: ['*'] });

  const cred = ok(await daemonRef.catalog.execute({
    name: 'credential.add',
    arguments: { name: 'conn-token', type: 'token', secret: TOKEN },
  }, OWNER)) as { id: string };

  ok(await daemonRef.catalog.execute({
    name: 'connector.install',
    arguments: { name: 'dingtalk', spec: `${origin}/dingtalk/openapi.json`, credential: cred.id },
  }, OWNER));
  ok(await daemonRef.catalog.execute({
    name: 'connector.install',
    arguments: { name: 'spug', spec: `${origin}/spug/openapi.json`, credential: cred.id },
  }, OWNER));
  ok(await daemonRef.catalog.execute({
    name: 'app.add',
    arguments: {
      name: 'dingtalk_ops',
      connector: 'dingtalk',
      credential: cred.id,
      config: { base_url: origin, robot_code: 'bot-01' },
      cmds: ['dingtalk.card_update', 'dingtalk.send_dm'],
    },
  }, OWNER));
  ok(await daemonRef.catalog.execute({
    name: 'app.add',
    arguments: {
      name: 'spug_ops',
      connector: 'spug',
      credential: cred.id,
      config: { base_url: `${origin}/spug` },
      cmds: ['spug.deploy'],
    },
  }, OWNER));
  store.setProjectApps('p1', [...new Set([...store.projectApps('p1'), 'dingtalk_ops', 'spug_ops'])]);

  return {
    store, mailbox: mailboxRef, daemon: daemonRef, http, apps, logs, origin,
    httpCalls, wsUpgrades, wsFrames, now, advanceMs,
    exec: (name: string, args: Record<string, unknown>, caller = OWNER, request_id?: string) =>
      daemonRef.catalog.execute({ name, arguments: args, request_id }, caller),
    waitFor: async (pred: () => boolean, ms = 2500) => {
      const deadline = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error('waitFor timed out');
        await new Promise(r => setTimeout(r, 10));
      }
    },
  };
}

test('C1：followEvents 透传 X-Octopus-Options、与 execute 复用同一 WS 连接，并转发事件 actor_id', async t => {
  const w = await createWorld(t);
  w.http.followEvents(() => w.apps.eventPeers());
  await w.waitFor(() => w.wsUpgrades.length === 1);

  assert.deepEqual(decodeOptions(w.wsUpgrades[0].headers['x-octopus-options']), { robot_code: 'bot-01' });

  // 主动调用 dingtalk.send_dm 复用 followEvents 已建立的同一条 WS 连接（共享 credKey）
  w.store.addRule({ scope: 'all', project: null, cmd: 'dingtalk.send_dm', target_id: 'app:dingtalk_ops', created_from: null, created_at: w.now().toISOString() });
  ok(await w.exec('dingtalk.send_dm', { host: 'dingtalk_ops', body: { to: 'u1', text: 'hi' } }, W1));
  assert.equal(w.wsUpgrades.length, 1, 'followEvents 与 execute 应共享同一条 WS 连接');
  assert.equal(w.wsFrames.length, 1);

  // 通过 WS 推送带 actor_id 的事件，验证反查 external_ids 并保留 triggered_by
  w.wsUpgrades[0].socket.send(JSON.stringify({
    type: 'event',
    event_type: 'dingtalk.message',
    actor_id: 'dt-bob',
    payload: { text: 'hello' },
    dedupe_key: 'msg-1',
  }));
  await w.waitFor(() => w.store.events.query(null, undefined, 0, 10).some(e => e.type === 'dingtalk.message'));
  const ev = w.store.events.query(null, undefined, 0, 10).find(e => e.type === 'dingtalk.message');
  assert.equal(ev?.triggered_by, 'bob');

  // 更新应用选项后，followEvents 轮换 WS 连接并携带新选项
  const firstClosed = once(w.wsUpgrades[0].socket, 'close');
  ok(await w.exec('app.update', { name: 'dingtalk_ops', config: { base_url: w.origin, robot_code: 'bot-02', mode: 'stream' } }));
  w.http.followEvents(() => w.apps.eventPeers());
  await firstClosed;
  await w.waitFor(() => w.wsUpgrades.length === 2);
  assert.deepEqual(decodeOptions(w.wsUpgrades[1].headers['x-octopus-options']), { robot_code: 'bot-02', mode: 'stream' });
});

test('C2：external_ids 规范化与全局唯一、未映射外部操作人 fail-closed 与 unmapped_actor_policy 迁移', async t => {
  const w = await createWorld(t);

  // 1. user.create 规范化 external_ids 键为小写；重复映射报 CONFLICT；非法键拒绝
  const created = ok(await w.exec('user.create', {
    account: 'dave',
    display_name: 'Dave',
    role: 'member',
    external_ids: { ' DingTalk ': ' dt-dave ' },
  })) as { user: { id: string; external_ids: Record<string, string> } };
  assert.deepEqual(created.user.external_ids, { dingtalk: 'dt-dave' });
  assert.equal(w.store.getUserByExternalId('DINGTALK', 'dt-dave')?.id, 'dave');

  assert.equal(failed(await w.exec('user.create', {
    account: 'erin',
    display_name: 'Erin',
    role: 'member',
    external_ids: { dingtalk: 'dt-dave' },
  })).code, 'CONFLICT');
  assert.equal(failed(await w.exec('user.update', {
    id: 'carol',
    external_ids: { dingtalk: 'dt-dave' },
  })).code, 'CONFLICT');
  assert.equal(failed(await w.exec('user.update', {
    id: 'carol',
    external_ids: { 'bad.key!': 'x1' },
  })).code, 'INVALID_ARGUMENTS');

  // 2. RESTRICTED_TRIGGERER 严格 fail-closed
  assert.deepEqual(resolveTurnActor(w.store, RESTRICTED_TRIGGERER), { isOwner: false, actor: undefined });
  assert.equal(w.store.isOwnerId(RESTRICTED_TRIGGERER), false);

  // 3. 项目订阅默认 unmapped_actor_policy = ignore，未映射外部事件不投递
  const subDefault = w.store.events.subscribeProject(OWNER, {
    project_id: 'p1', channel_id: 'ch1', event_type: 'dingtalk.message', target_role: 'main', enabled: true,
  });
  assert.equal(subDefault.unmapped_actor_policy, 'ignore');

  const unmapped = w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.message', actor_id: 'unknown-ext', payload: { text: 'stranger' }, dedupe_key: 'u-1',
  });
  assert.equal(unmapped.duplicate, false);
  assert.equal(w.store.events.pending(MAIN, 10).length, 0);

  // 4. 显式配置 unmapped_actor_policy = restricted 时以 RESTRICTED_TRIGGERER 投递
  w.store.events.updateProject(OWNER, subDefault.id, {
    project_id: 'p1', channel_id: 'ch1', event_type: 'dingtalk.message', target_role: 'main', enabled: true, unmapped_actor_policy: 'restricted',
  });
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.message', actor_id: 'unknown-ext-2', payload: { text: 'stranger-2' }, dedupe_key: 'u-2',
  });
  const pending1 = w.store.events.pending(MAIN, 10);
  assert.equal(pending1.length, 1);
  assert.equal(pending1[0].delivery_triggered_by, RESTRICTED_TRIGGERER);

  // 5. 无 actor_id 的外部事件按订阅创建者身份投递，绝不留 null
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.message', payload: { text: 'system-notice' }, dedupe_key: 'u-3',
  });
  const pending2 = w.store.events.pending(MAIN, 10);
  const sysItem = pending2.find(p => p.dedupe_key === 'u-3');
  assert.equal(sysItem?.delivery_triggered_by, 'admin');

  // 6. 旧 project_event_subscriptions 记录原位幂等迁移补齐 unmapped_actor_policy = ignore
  const legacyDir = mkdtempSync(join(tmpdir(), 'octopus-legacy-events-'));
  const legacyPath = join(legacyDir, 'legacy.sqlite');
  t.after(() => rmSync(legacyDir, { recursive: true, force: true }));
  const initStore = openStore(legacyPath);
  initStore.close();
  const rawDb = new DatabaseSync(legacyPath);
  rawDb.exec(`
    INSERT INTO project_event_subscriptions VALUES ('00000000-0000-4000-8000-000000000010', 'user:admin', 0, '{"project_id":"p1","channel_id":"ch1","event_type":"dingtalk.*","target_role":"main","enabled":true}');
  `);
  rawDb.close();
  const reopened1 = openStore(legacyPath);
  reopened1.close();
  const reopened2 = openStore(legacyPath);
  t.after(() => reopened2.close());
  const migrated = reopened2.events.listOwned('user:admin');
  assert.equal(migrated[0]?.unmapped_actor_policy, 'ignore');
  const checkDb = new DatabaseSync(legacyPath);
  t.after(() => checkDb.close());
  const rawConfig = checkDb.prepare("SELECT json_extract(config, '$.unmapped_actor_policy') AS p FROM project_event_subscriptions").get() as { p: string };
  assert.equal(rawConfig.p, 'ignore');
});

test('C3：card.action_bind 边界校验、审批卡确定性拦截与 Web 同步', async t => {
  const w = await createWorld(t);
  w.http.followEvents(() => w.apps.eventPeers());
  await w.waitFor(() => w.wsUpgrades.length === 1);

  // 订阅 dingtalk.card.action 到 main，验证绑定卡片回调不会误投递给 LLM
  w.store.events.subscribeProject(OWNER, {
    project_id: 'p1', channel_id: 'ch1', event_type: 'dingtalk.card.action', target_role: 'main', enabled: true, unmapped_actor_policy: 'restricted',
  });

  // 触发一条待审批调用（spug.deploy）
  const pendingDeploy = w.exec('spug.deploy', { host: 'spug_ops', body: { env: 'prod' } }, W1, 'req-deploy-1');
  await w.waitFor(() => w.store.waitingCalls().length === 1);
  const callId = w.store.waitingCalls()[0].id;

  // 校验拦截：敏感命令、非 source_app 连接器 update_cmd、跨目标 update_base_args.host、非管理员审批人、非管理员绑定扩展命令
  assert.equal(failed(await w.exec('card.action_bind', {
    source_app: 'dingtalk_ops', card_id: 'bad-1', channel_id: 'ch1', kind: 'command',
    actions: { run: { cmd: 'credential.add', args: {} } },
  })).code, 'FORBIDDEN');
  assert.equal(failed(await w.exec('card.action_bind', {
    source_app: 'dingtalk_ops', card_id: 'bad-2', channel_id: 'ch1', kind: 'approval', approval_call_id: callId,
    actions: { ok: { decision: 'approve' } },
    update_cmd: 'spug.deploy',
  })).code, 'FORBIDDEN');
  assert.equal(failed(await w.exec('card.action_bind', {
    source_app: 'dingtalk_ops', card_id: 'bad-3', channel_id: 'ch1', kind: 'approval', approval_call_id: callId,
    actions: { ok: { decision: 'approve' } },
    update_cmd: 'dingtalk.card_update',
    update_base_args: { host: 'other_dingtalk' },
  })).code, 'FORBIDDEN');
  assert.equal(failed(await w.exec('card.action_bind', {
    source_app: 'dingtalk_ops', card_id: 'bad-4', channel_id: 'ch1', kind: 'approval', approval_call_id: callId,
    actions: { ok: { decision: 'approve' } },
    allowed_users: ['bob'],
  })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.exec('card.action_bind', {
    source_app: 'dingtalk_ops', card_id: 'bad-5', channel_id: 'ch1', kind: 'command',
    actions: { go: { cmd: 'spug.deploy', args: { host: 'spug_ops', body: { env: 'dev' } } } },
  }, MEMBER)).code, 'FORBIDDEN');

  // 正常绑定审批卡
  const bound = ok(await w.exec('card.action_bind', {
    source_app: 'dingtalk_ops',
    card_id: 'card-approve-1',
    channel_id: 'ch1',
    kind: 'approval',
    approval_call_id: callId,
    actions: {
      approve: { decision: 'approve' },
      reject: { decision: 'reject' },
    },
    update_cmd: 'dingtalk.card_update',
    update_base_args: { body: { template_id: 'tpl-1' } },
  }, W1)) as { id: number; state: string };
  assert.equal(bound.state, 'pending');

  // 未授权点击（非 owner 成员 bob、未映射用户、未知 action_id）均保持 pending，且不投递给 main
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.card.action', actor_id: 'dt-bob', payload: { out_track_id: 'card-approve-1', action_id: 'approve' }, dedupe_key: 'click-unauth-1',
  });
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.card.action', actor_id: 'unmapped', payload: { out_track_id: 'card-approve-1', action_id: 'approve' }, dedupe_key: 'click-unauth-2',
  });
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.card.action', actor_id: 'dt-owner', payload: { out_track_id: 'card-approve-1', action_id: 'hack' }, dedupe_key: 'click-unauth-3',
  });
  assert.equal(w.store.cardActions.get(bound.id)?.state, 'pending');
  assert.equal(w.store.events.pending(MAIN, 10).length, 0);

  // 合法管理员点击 approve：原子抢占 + 执行 approval.decide + 原调用完成 + 刷新卡片 + 发 card.action_resolved
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.card.action', actor_id: 'dt-owner', payload: { out_track_id: 'card-approve-1', action_id: 'approve' }, dedupe_key: 'click-ok-1',
  });
  // 紧接着第二次重复点击（不同 dedupe_key）不应重复执行
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.card.action', actor_id: 'dt-owner', payload: { out_track_id: 'card-approve-1', action_id: 'approve' }, dedupe_key: 'click-ok-2',
  });

  const deployResult = ok(await pendingDeploy) as { status: number; body: { deployed: string } };
  assert.deepEqual([deployResult.status, deployResult.body.deployed], [200, 'prod']);
  await w.waitFor(() => w.store.cardActions.get(bound.id)?.state === 'succeeded');
  await w.waitFor(() => w.wsFrames.some(f => f.path === '/cards/update'));

  const refreshFrame = w.wsFrames.find(f => f.path === '/cards/update');
  assert.deepEqual(refreshFrame?.body, {
    template_id: 'tpl-1',
    card_id: 'card-approve-1',
    state: 'succeeded',
    summary: 'Owner 已同意',
    action_id: 'approve',
    actor_name: 'Owner',
  });
  const mainPending = w.store.events.pending(MAIN, 10);
  assert.equal(mainPending.some(e => e.type === 'dingtalk.card.action'), false, '绑定卡片回调不进入普通订阅投递');
  assert.equal(mainPending.some(e => e.type === 'card.action_resolved'), true, '完成后应向频道 main 投递 card.action_resolved');
  assert.equal(isReservedSystemEvent('card.action_resolved'), true);
  assert.ok(w.store.events.query('p1', 'ch1', 0, 20).some(e => e.type === 'card.action_resolved' && e.payload.card_action_id === bound.id));

  // Web 端直接处理审批时，已绑定的待点卡片同步转为 resolved 并刷新
  const pending2 = w.exec('spug.deploy', { host: 'spug_ops', body: { env: 'staging' } }, W1, 'req-deploy-2');
  await w.waitFor(() => w.store.waitingCalls().length === 1);
  const callId2 = w.store.waitingCalls()[0].id;
  const bound2 = ok(await w.exec('card.action_bind', {
    source_app: 'dingtalk_ops', card_id: 'card-approve-2', channel_id: 'ch1', kind: 'approval', approval_call_id: callId2,
    actions: { approve: { decision: 'approve' }, reject: { decision: 'reject' } },
    update_cmd: 'dingtalk.card_update',
  })) as { id: number };
  const framesBefore = w.wsFrames.length;
  ok(await w.exec('approval.decide', { id: callId2, decision: 'reject', note: '暂缓' }));
  assert.equal(failed(await pending2).code, 'FORBIDDEN');
  assert.equal(w.store.cardActions.get(bound2.id)?.state, 'resolved');
  await w.waitFor(() => w.wsFrames.length > framesBefore);
  assert.equal((w.wsFrames.at(-1)?.body as { state?: string })?.state, 'resolved');
});

test('C3：命令卡执行（含 followup 失败进入终态 failed、脱敏 ERROR 日志与过期拦截）', async t => {
  const w = await createWorld(t);
  w.http.followEvents(() => w.apps.eventPeers());
  await w.waitFor(() => w.wsUpgrades.length === 1);

  // 1. 管理员绑定命令卡（允许频道成员 bob 点击），未命中放行规则时拒绝执行，命中规则后成功执行主命令 + followup
  const cmdCard = ok(await w.exec('card.action_bind', {
    source_app: 'dingtalk_ops',
    card_id: 'card-cmd-ok',
    channel_id: 'ch1',
    kind: 'command',
    allowed_users: ['bob'],
    actions: {
      deploy_dev: {
        cmd: 'spug.deploy',
        args: { host: 'spug_ops', body: { env: 'dev' } },
        followup: { cmd: 'dingtalk.send_dm', args: { host: 'dingtalk_ops', body: { to: 'dt-bob', text: 'done' } } },
        label: '发布测试环境',
      },
    },
    update_cmd: 'dingtalk.card_update',
  })) as { id: number };

  // 不在频道的成员 carol 即使在 allowed_users 外也不可点
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.card.action', actor_id: 'dt-carol', payload: { card_id: 'card-cmd-ok', action_id: 'deploy_dev' }, dedupe_key: 'cmd-c1',
  });
  assert.equal(w.store.cardActions.get(cmdCard.id)?.state, 'pending');

  // 无放行规则的普通成员 bob 点击被策略引擎拒绝，保持 pending 且不触发外部写命令
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.card.action', actor_id: 'dt-bob', payload: { card_id: 'card-cmd-ok', action_id: 'deploy_dev' }, dedupe_key: 'cmd-c1b',
  });
  assert.equal(w.store.cardActions.get(cmdCard.id)?.state, 'pending');
  assert.equal(w.httpCalls.filter(c => c.path === '/spug/deploy').length, 0);

  // 为主命令与 followup 添加成员放行规则后，bob 点击即可确定性执行
  const ruleAt = w.now().toISOString();
  w.store.addRule({ scope: 'project', project: 'p1', cmd: 'spug.deploy', target_id: 'app:spug_ops', created_from: null, created_at: ruleAt, grantee_type: 'user', grantee_id: 'bob', app: 'spug_ops', source: 'pregrant' });
  w.store.addRule({ scope: 'project', project: 'p1', cmd: 'dingtalk.send_dm', target_id: 'app:dingtalk_ops', created_from: null, created_at: ruleAt, grantee_type: 'user', grantee_id: 'bob', app: 'dingtalk_ops', source: 'pregrant' });

  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.card.action', actor_id: 'dt-bob', payload: { card_id: 'card-cmd-ok', action_id: 'deploy_dev' }, dedupe_key: 'cmd-c2',
  });
  await w.waitFor(() => w.store.cardActions.get(cmdCard.id)?.state === 'succeeded');
  assert.ok(w.httpCalls.some(c => c.path === '/spug/deploy'));
  assert.ok(w.wsFrames.some(f => f.path === '/messages/send'));

  // 2. followup 失败进入终态 failed（不回 pending），记脱敏 ERROR 日志
  const failCard = ok(await w.exec('card.action_bind', {
    source_app: 'dingtalk_ops',
    card_id: 'card-cmd-fail',
    channel_id: 'ch1',
    kind: 'command',
    actions: {
      go: {
        cmd: 'spug.deploy',
        args: { host: 'spug_ops', body: { env: 'dev' } },
        followup: { cmd: 'dingtalk.send_dm', args: { host: 'dingtalk_ops', body: { to: 'dt-owner', text: 'FAIL' } } },
      },
    },
    update_cmd: 'dingtalk.card_update',
  })) as { id: number };
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.card.action', actor_id: 'dt-owner', payload: { card_id: 'card-cmd-fail', action_id: 'go' }, dedupe_key: 'cmd-fail-1',
  });
  await w.waitFor(() => w.store.cardActions.get(failCard.id)?.state === 'failed');
  const errLog = w.logs.find(l => l.level === 'error' && l.component === 'card' && l.message.includes(`card_action=${failCard.id}`));
  assert.ok(errLog, '失败时须记录脱敏 ERROR 日志');
  assert.doesNotMatch(errLog.message, /FAKE-CONNECTOR-TOKEN|127\.0\.0\.1|Error:/);

  // 3. 过期卡片点击进入 expired，不执行命令
  const expCard = ok(await w.exec('card.action_bind', {
    source_app: 'dingtalk_ops',
    card_id: 'card-expired',
    channel_id: 'ch1',
    kind: 'command',
    expires_in_sec: 60,
    actions: {
      go: { cmd: 'spug.deploy', args: { host: 'spug_ops', body: { env: 'dev' } } },
    },
    update_cmd: 'dingtalk.card_update',
  })) as { id: number };
  const deploysBefore = w.httpCalls.filter(c => c.path === '/spug/deploy').length;
  w.advanceMs(61_000);
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.card.action', actor_id: 'dt-owner', payload: { card_id: 'card-expired', action_id: 'go' }, dedupe_key: 'cmd-exp-1',
  });
  assert.equal(w.store.cardActions.get(expCard.id)?.state, 'expired');
  assert.equal(w.httpCalls.filter(c => c.path === '/spug/deploy').length, deploysBefore);
});

test('C4：update_cmd 白名单与身份锁定（P1 #1）及停用应用/归档频道拦截（P1 #4）', async t => {
  const w = await createWorld(t);
  w.http.followEvents(() => w.apps.eventPeers());
  await w.waitFor(() => w.wsUpgrades.length === 1);

  // 1. update_cmd 不允许绑定非卡片更新命令（如 dingtalk.send_dm）
  const badUpdate = failed(await w.exec('card.action_bind', {
    source_app: 'dingtalk_ops',
    card_id: 'card-bad-update',
    channel_id: 'ch1',
    kind: 'command',
    actions: {
      go: { cmd: 'spug.deploy', args: { host: 'spug_ops', body: { env: 'dev' } } },
    },
    update_cmd: 'dingtalk.send_dm',
  }));
  assert.equal(badUpdate.code, 'FORBIDDEN');

  // 2. 即使 update_base_args 试图覆盖 card_id，刷新时仍无条件锁死为绑定的 card_id
  const lockedCard = ok(await w.exec('card.action_bind', {
    source_app: 'dingtalk_ops',
    card_id: 'card-locked-id',
    channel_id: 'ch1',
    kind: 'command',
    actions: {
      go: { cmd: 'spug.deploy', args: { host: 'spug_ops', body: { env: 'dev' } } },
    },
    update_cmd: 'dingtalk.card_update',
    update_base_args: { body: { card_id: 'hijacked-card-id', template_id: 'tpl-1' } },
  })) as { id: number };

  const framesBefore = w.wsFrames.length;
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.card.action', actor_id: 'dt-owner', payload: { card_id: 'card-locked-id', action_id: 'go' }, dedupe_key: 'c4-lock',
  });
  await w.waitFor(() => w.store.cardActions.get(lockedCard.id)?.state === 'succeeded' && w.wsFrames.length > framesBefore);
  const updateFrame = w.wsFrames.find(f => f.path === '/cards/update');
  assert.equal((updateFrame?.body as { card_id?: string })?.card_id, 'card-locked-id');

  // 3. 来源应用在频道停用时，点击回调被拒绝且保持 pending
  const disabledAppCard = ok(await w.exec('card.action_bind', {
    source_app: 'dingtalk_ops',
    card_id: 'card-app-disabled',
    channel_id: 'ch1',
    kind: 'command',
    actions: {
      go: { cmd: 'spug.deploy', args: { host: 'spug_ops', body: { env: 'dev' } } },
    },
    update_cmd: 'dingtalk.card_update',
  })) as { id: number };
  w.store.setChannelApps('ch1', { dingtalk_ops: false });
  const deploysBeforeDisable = w.httpCalls.filter(c => c.path === '/spug/deploy').length;
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.card.action', actor_id: 'dt-owner', payload: { card_id: 'card-app-disabled', action_id: 'go' }, dedupe_key: 'c4-disabled',
  });
  assert.equal(w.store.cardActions.get(disabledAppCard.id)?.state, 'pending');
  assert.equal(w.httpCalls.filter(c => c.path === '/spug/deploy').length, deploysBeforeDisable);
  w.store.setChannelApps('ch1', { dingtalk_ops: true });

  // 4. 频道归档后禁止新绑定，也拒绝既有待点卡片执行
  w.store.updateChannel('ch1', { archived_at: w.now().getTime() });
  const bindArchived = failed(await w.exec('card.action_bind', {
    source_app: 'dingtalk_ops',
    card_id: 'card-after-archive',
    channel_id: 'ch1',
    kind: 'command',
    actions: {
      go: { cmd: 'spug.deploy', args: { host: 'spug_ops', body: { env: 'dev' } } },
    },
  }));
  assert.equal(bindArchived.code, 'NOT_FOUND');

  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.card.action', actor_id: 'dt-owner', payload: { card_id: 'card-app-disabled', action_id: 'go' }, dedupe_key: 'c4-archived',
  });
  assert.equal(w.store.cardActions.get(disabledAppCard.id)?.state, 'pending');
});

test('C5：多应用 external_ids 按应用名隔离，重复映射 fail-closed（P1 #3）', async t => {
  const w = await createWorld(t);
  const at = w.now().toISOString();

  // 安装第二个同连接器应用 dingtalk_alt -> 多启用应用时不再回退按连接器名 'dingtalk' 查找
  const cred = ok(await w.exec('credential.add', { name: 'conn-token-2', type: 'token', secret: TOKEN })) as { id: string };
  ok(await w.exec('app.add', {
    name: 'dingtalk_alt',
    connector: 'dingtalk',
    credential: cred.id,
    config: { base_url: w.origin, robot_code: 'bot-alt' },
    cmds: ['dingtalk.card_update'],
  }));

  // bob 仅绑定通用键 'dingtalk'，未绑定应用键 'dingtalk_ops' -> 多应用下不得命中
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.message', actor_id: 'dt-bob', payload: { text: 'multi-app-fallback-blocked' }, dedupe_key: 'c5-multi-1',
  });
  const ev1 = w.store.events.query(null, undefined, 0, 20).find(e => e.dedupe_key === 'c5-multi-1');
  assert.equal(ev1?.triggered_by, RESTRICTED_TRIGGERER);

  // 为 bob 绑定应用级键 'dingtalk_ops' -> 精确命中 bob
  w.store.updateUser('bob', { external_ids: { dingtalk_ops: 'dt-bob-scoped' }, updated_at: at });
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.message', actor_id: 'dt-bob-scoped', payload: { text: 'app-scoped-ok' }, dedupe_key: 'c5-scoped-1',
  });
  const ev2 = w.store.events.query(null, undefined, 0, 20).find(e => e.dedupe_key === 'c5-scoped-1');
  assert.equal(ev2?.triggered_by, 'bob');

  // 直接构造历史库中两个用户共享同一 external_id -> fail-closed 映射到 RESTRICTED_TRIGGERER
  w.store.updateUser('carol', { external_ids: { dingtalk_ops: 'dt-bob-scoped' }, updated_at: at });
  w.mailbox.ingestEvent('dingtalk_ops', {
    event_type: 'dingtalk.message', actor_id: 'dt-bob-scoped', payload: { text: 'dup-blocked' }, dedupe_key: 'c5-dup-1',
  });
  const ev3 = w.store.events.query(null, undefined, 0, 20).find(e => e.dedupe_key === 'c5-dup-1');
  assert.equal(ev3?.triggered_by, RESTRICTED_TRIGGERER);
  assert.equal(w.store.getUserByExternalId('dingtalk_ops', 'dt-bob-scoped'), undefined);
});

test('C6：重启恢复将残留 executing 卡片转为 failed 并通知频道，不重放命令（P1 #7）', async t => {
  const w = await createWorld(t);
  w.http.followEvents(() => w.apps.eventPeers());
  await w.waitFor(() => w.wsUpgrades.length === 1);

  const stuck = ok(await w.exec('card.action_bind', {
    source_app: 'dingtalk_ops',
    card_id: 'card-stuck-exec',
    channel_id: 'ch1',
    kind: 'command',
    actions: {
      go: { cmd: 'spug.deploy', args: { host: 'spug_ops', body: { env: 'prod' } } },
    },
    update_cmd: 'dingtalk.card_update',
  })) as { id: number };

  // 模拟进程在 executing 态崩溃
  assert.equal(w.store.cardActions.claim(stuck.id, 'admin', 'go'), true);
  assert.equal(w.store.cardActions.get(stuck.id)?.state, 'executing');

  const deploysBefore = w.httpCalls.filter(c => c.path === '/spug/deploy').length;
  const framesBefore = w.wsFrames.length;
  w.mailbox.recoverStaleCards();

  const recovered = w.store.cardActions.get(stuck.id);
  assert.equal(recovered?.state, 'failed');
  assert.equal(recovered?.result_summary, '服务重启中断，执行结果需人工核对');
  assert.equal(w.httpCalls.filter(c => c.path === '/spug/deploy').length, deploysBefore, '重启恢复绝不重放外部命令');

  await w.waitFor(() => w.wsFrames.length > framesBefore);
  const resolvedEv = w.store.events.query('p1', 'ch1', 0, 20).find(
    e => e.type === 'card.action_resolved' && e.payload.card_action_id === stuck.id && e.payload.state === 'failed',
  );
  assert.ok(resolvedEv, '应发布 card.action_resolved 通知频道');
});
