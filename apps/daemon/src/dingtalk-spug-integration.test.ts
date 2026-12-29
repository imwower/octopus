import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import { RESTRICTED_TRIGGERER } from './address.ts';
import { createApps } from './apps.ts';
import { createAuth, openPasswords } from './auth.ts';
import { createConnectors, registerConnectors } from './connector.ts';
import { credentialReader, openCredentialSecrets, redactCredentialArgs, registerCredentialCmds } from './credential.ts';
import { registerEventCmds } from './events.ts';
import { createHttpConnector } from './http-connector.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { createTurns } from './runner.ts';
import { openStore } from './store.ts';
import { ok } from './testing.ts';
import { registerUserCmds } from './user.ts';
import { enlistAgent } from './worker.ts';

const OWNER = 'user:admin';
const W1 = 'w1.ch1.local';
const MAIN = 'main.ch1.local';
const COMMIT_A = 'a'.repeat(40);
const SPUG_TOKEN = 'synthetic-spug-token-e2e-001';
const DT_KEY = 'synthetic-dt-key-e2e';
const DT_SECRET = 'synthetic-dt-secret-e2e';
const TOPIC_ROBOT = '/v1.0/im/bot/messages/get';
const TOPIC_CARD = '/v1.0/card/instances/callback';

interface DingTalkConnectorModule {
  createDingTalkConnector: (opts?: {
    streamGraceMs?: number;
    cardOfflineWaitMs?: number;
    cardAckTimeoutMs?: number;
    baseReconnectMs?: number;
    maxReconnectMs?: number;
    allowHosts?: string[];
    logger?: { error: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
  }) => { server: Server; close: () => Promise<void> };
}

interface SpugConnectorModule {
  createSpugServer: (opts?: {
    pollWaitMs?: number;
    pollIntervalScaleMs?: number;
    allowHosts?: string[];
  }) => Server;
}

async function loadConnectorModules() {
  const dtUrl = new URL('../../../connectors/dingtalk/server.mjs', import.meta.url).href;
  const spugUrl = new URL('../../../connectors/spug/server.mjs', import.meta.url).href;
  const [dtMod, spugMod] = await Promise.all([
    import(dtUrl) as Promise<DingTalkConnectorModule>,
    import(spugUrl) as Promise<SpugConnectorModule>,
  ]);
  return { dtMod, spugMod };
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

async function listenServer(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return `http://127.0.0.1:${addr.port}`;
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

async function waitFor(pred: () => boolean, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise(r => setTimeout(r, 15));
  }
}

async function createMockDingTalkUpstream() {
  const streamSockets: WebSocket[] = [];
  const streamAcks: { code?: number; headers?: { messageId?: string }; data?: string; receivedAt: number }[] = [];
  const cardUpdates: { outTrackId?: string; cardData?: { cardParamMap?: Record<string, string> } }[] = [];
  let baseUrl = '';

  const wss = new WebSocketServer({ noServer: true });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'POST' && path === '/v1.0/oauth2/accessToken') {
      const body = await readJson(req);
      if (body.appKey !== DT_KEY || body.appSecret !== DT_SECRET) {
        send(401, { code: 'InvalidAuthentication', message: 'invalid credentials' });
        return;
      }
      send(200, { accessToken: 'synthetic-dt-access-token', expireIn: 7200 });
      return;
    }

    if (req.method === 'POST' && path === '/v1.0/gateway/connections/open') {
      const body = await readJson(req);
      if (body.clientId !== DT_KEY || body.clientSecret !== DT_SECRET) {
        send(401, { code: 'InvalidAuthentication', message: 'invalid stream credentials' });
        return;
      }
      send(200, {
        endpoint: `${baseUrl.replace(/^http/, 'ws')}/stream`,
        ticket: 'synthetic-stream-ticket-001',
      });
      return;
    }

    if (req.method === 'PUT' && path === '/v1.0/card/instances') {
      if (req.headers['x-acs-dingtalk-access-token'] !== 'synthetic-dt-access-token') {
        send(401, { code: 'InvalidAuthentication', message: 'missing access token' });
        return;
      }
      const body = await readJson(req);
      cardUpdates.push(body as { outTrackId?: string; cardData?: { cardParamMap?: Record<string, string> } });
      send(200, { success: true });
      return;
    }

    send(404, { error: `unexpected mock DingTalk path: ${req.method} ${path}` });
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/stream') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      streamSockets.push(ws);
      ws.on('message', raw => {
        const ack = JSON.parse(String(raw)) as { code?: number; headers?: { messageId?: string }; data?: string };
        streamAcks.push({ ...ack, receivedAt: Date.now() });
      });
    });
  });

  baseUrl = await listenServer(server);
  const close = async () => {
    for (const ws of streamSockets) ws.terminate();
    wss.close();
    await closeServer(server);
  };

  return { baseUrl, streamSockets, streamAcks, cardUpdates, close };
}

async function createMockSpugUpstream() {
  const reviewRequests: { id: string; body: Record<string, unknown> }[] = [];
  let executeCalls = 0;
  const requests = new Map<string, Record<string, unknown>>([
    ['100', {
      id: 100,
      deploy_id: 10,
      app_key: 'demo_api',
      env_key: 'prod',
      branch: 'main',
      commit: COMMIT_A,
      status: '0',
      status_alias: 'pending_review',
      approver_ids: [1],
      reason: '',
      message: 'Prod release candidate',
      created_by: 'alice',
    }],
  ]);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.headers.authorization !== `Bearer ${SPUG_TOKEN}`) {
      send(401, { error: 'Unauthorized' });
      return;
    }
    if (req.method === 'GET' && path === '/api/apis/personal/requests/') {
      send(200, { data: [...requests.values()], error: '' });
      return;
    }
    const getMatch = /^\/api\/apis\/personal\/requests\/([^/]+)\/$/.exec(path);
    if (req.method === 'GET' && getMatch) {
      const item = requests.get(getMatch[1]);
      if (!item) { send(404, { error: 'Not found' }); return; }
      send(200, { data: item, error: '' });
      return;
    }
    const reviewMatch = /^\/api\/apis\/personal\/requests\/([^/]+)\/review\/$/.exec(path);
    if (req.method === 'POST' && reviewMatch) {
      const item = requests.get(reviewMatch[1]);
      if (!item) { send(404, { error: 'Not found' }); return; }
      const body = await readJson(req);
      reviewRequests.push({ id: reviewMatch[1], body });
      item.status = body.decision === 'approve' ? '1' : '-1';
      item.status_alias = body.decision === 'approve' ? 'approved' : 'rejected';
      item.reason = typeof body.reason === 'string' ? body.reason : '';
      send(200, { data: item, error: '' });
      return;
    }
    if (req.method === 'POST' && /^\/api\/apis\/personal\/requests\/([^/]+)\/execute\/$/.test(path)) {
      executeCalls += 1;
      send(200, { data: { status: '2' }, error: '' });
      return;
    }
    send(404, { error: `unexpected mock Spug path: ${req.method} ${path}` });
  });

  const baseUrl = await listenServer(server);
  return { baseUrl, reviewRequests, getExecuteCalls: () => executeCalls, close: () => closeServer(server) };
}

test('跨包端到端集成：真实 DingTalk 连接器 + 真实 Spug 连接器 + 真实 Octopus daemon（Stream 入站身份映射、审批卡确定性执行与卡片回刷）', async t => {
  const { dtMod, spugMod } = await loadConnectorModules();
  const mockDt = await createMockDingTalkUpstream();
  const mockSpug = await createMockSpugUpstream();

  const dtLogs: string[] = [];
  const dtConnector = dtMod.createDingTalkConnector({
    streamGraceMs: 500,
    cardOfflineWaitMs: 120,
    baseReconnectMs: 40,
    maxReconnectMs: 80,
    allowHosts: ['127.0.0.1'],
    logger: {
      error: (...args: unknown[]) => dtLogs.push(args.map(String).join(' ')),
      warn: (...args: unknown[]) => dtLogs.push(args.map(String).join(' ')),
    },
  });
  const dtBaseUrl = await listenServer(dtConnector.server);

  const spugServer = spugMod.createSpugServer({ pollWaitMs: 25, pollIntervalScaleMs: 1000, allowHosts: ['127.0.0.1'] });
  const spugBaseUrl = await listenServer(spugServer);

  const dir = mkdtempSync(join(tmpdir(), 'octopus-dt-spug-e2e-'));
  const store = openStore(join(dir, 'octopus.sqlite'));

  const now = () => new Date('2026-12-29T10:00:00.000Z');
  const at = now().toISOString();
  const existingAdmin = store.getUserByAccount('admin');
  if (existingAdmin) {
    store.updateUser(existingAdmin.id, { display_name: 'Owner', external_ids: { dingtalk: 'dt-owner-01' }, updated_at: at });
  } else {
    store.addUser({
      id: 'admin',
      account: 'admin',
      display_name: 'Owner',
      role: 'owner',
      password_hash: null,
      status: 'active',
      external_ids: { dingtalk: 'dt-owner-01' },
      created_at: at,
      updated_at: at,
    });
  }
  store.addUser({
    id: 'bob',
    account: 'bob',
    display_name: 'Bob',
    role: 'member',
    password_hash: null,
    status: 'active',
    external_ids: { dingtalk: 'dt-bob-01' },
    created_at: at,
    updated_at: at,
  });
  store.addProject({ id: 'p1', name: 'p1', kind: 'user', auto_run: false, created_at: at });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'ops', created_at: at });
  store.addChannelMember('ch1', 'bob', 'admin', at);

  const auth = createAuth({ passwords: openPasswords(dir) });
  const secrets = openCredentialSecrets(dir);
  const turns = createTurns(store);
  const read = credentialReader(store, secrets, ['token', 'password', 'headers', 'key']);
  const daemonLogs: { level: string; component: string; message: string }[] = [];

  let mailboxRef!: ReturnType<typeof createMailbox>;
  const http = createHttpConnector({
    read,
    timeoutMs: 5000,
    receiveEvent: (app, event) => mailboxRef.ingestEvent(app, event),
  });
  t.after(async () => {
    await http.close();
    await dtConnector.close();
    await closeServer(spugServer);
    await mockDt.close();
    await mockSpug.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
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
    log: { write(level, component, message) { daemonLogs.push({ level, component, message }); } },
  });
  registerCredentialCmds(daemonRef.register, { store, secrets, mailbox: mailboxRef });
  apps.register(daemonRef.register, mailboxRef);
  registerConnectors(daemonRef.register, { connectors, apps, store, mailbox: mailboxRef, cmds: daemonRef.cmds });
  registerEventCmds(daemonRef.register, store);
  registerUserCmds(daemonRef.register, auth, store, { now });
  enlistAgent(store, W1, { grants: ['*'], targets: ['*'] });

  const exec = (name: string, args: Record<string, unknown>, caller = OWNER) =>
    daemonRef.catalog.execute({ name, arguments: args }, caller);

  // 1. 安装真实钉钉与 Spug 连接器（通过各自真实 /openapi.json）并创建凭证与应用
  const dtCred = ok(await exec('credential.add', {
    name: 'dt-bot-cred',
    type: 'password',
    fields: { username: DT_KEY },
    secret: DT_SECRET,
  })) as { id: string };
  const spugCred = ok(await exec('credential.add', {
    name: 'spug-personal-cred',
    type: 'token',
    secret: SPUG_TOKEN,
  })) as { id: string };

  ok(await exec('connector.install', { name: 'dingtalk', spec: `${dtBaseUrl}/openapi.json` }));
  ok(await exec('connector.install', { name: 'spug', spec: `${spugBaseUrl}/openapi.json` }));

  ok(await exec('app.add', {
    name: 'dingtalk_ops',
    connector: 'dingtalk',
    credential: dtCred.id,
    config: {
      api_base_url: mockDt.baseUrl,
      oapi_base_url: mockDt.baseUrl,
      robot_code: 'bot_demo_01',
      stream_enabled: true,
    },
    cmds: ['dingtalk.card_update', 'dingtalk.message_send', 'dingtalk.status'],
  }));
  ok(await exec('app.add', {
    name: 'spug_ops',
    connector: 'spug',
    credential: spugCred.id,
    config: {
      upstream_url: mockSpug.baseUrl,
      api_mode: 'personal',
      poll_interval_sec: 300,
    },
    cmds: ['spug.request_review', 'spug.request_get', 'spug.requests_list'],
  }));
  store.setProjectApps('p1', [...new Set([...store.projectApps('p1'), 'dingtalk_ops', 'spug_ops'])]);

  // 订阅入站消息和卡片事件（默认 unmapped_actor_policy = ignore）
  store.events.subscribeProject(OWNER, {
    project_id: 'p1',
    channel_id: 'ch1',
    event_type: 'dingtalk.message.received',
    target_role: 'main',
    enabled: true,
  });
  store.events.subscribeProject(OWNER, {
    project_id: 'p1',
    channel_id: 'ch1',
    event_type: 'dingtalk.card.action',
    target_role: 'main',
    enabled: true,
    unmapped_actor_policy: 'restricted',
  });

  // 2. 启动 followEvents -> 真实连接钉钉连接器 /ws (stream_enabled=true) -> 上游 Mock Stream 建连
  http.followEvents(() => apps.eventPeers());
  await waitFor(() => mockDt.streamSockets.length === 1);
  await waitFor(() => store.events.query(null, undefined, 0, 20).some(e => e.type === 'dingtalk.stream.state'));
  const upstreamWs = mockDt.streamSockets[0];

  // 3. 推送 TOPIC_ROBOT：已映射成员（dt-bob-01）映射到 bob 并投递；未映射陌生人被 ignore
  upstreamWs.send(JSON.stringify({
    type: 'CALLBACK',
    headers: { topic: TOPIC_ROBOT, messageId: 'e2e_msg_mapped' },
    data: JSON.stringify({
      msgId: 'msg_mapped_01',
      msgtype: 'text',
      conversationId: 'cid_demo_01',
      conversationType: '2',
      senderStaffId: 'dt-bob-01',
      senderNick: 'Bob',
      text: { content: '检查发布状态' },
    }),
  }));
  upstreamWs.send(JSON.stringify({
    type: 'CALLBACK',
    headers: { topic: TOPIC_ROBOT, messageId: 'e2e_msg_unmapped' },
    data: JSON.stringify({
      msgId: 'msg_unmapped_01',
      msgtype: 'text',
      conversationId: 'cid_demo_01',
      conversationType: '2',
      senderStaffId: 'dt-stranger-99',
      senderNick: 'Stranger',
      text: { content: '请执行发布' },
    }),
  }));

  await waitFor(() => mockDt.streamAcks.some(a => a.headers?.messageId === 'e2e_msg_mapped')
    && mockDt.streamAcks.some(a => a.headers?.messageId === 'e2e_msg_unmapped'));
  await waitFor(() => store.events.query(null, undefined, 0, 20).filter(e => e.type === 'dingtalk.message.received').length === 2);

  const msgEvents = store.events.query(null, undefined, 0, 20).filter(e => e.type === 'dingtalk.message.received');
  const mappedEv = msgEvents.find(e => e.dedupe_key === 'dingtalk:msg:msg_mapped_01');
  const unmappedEv = msgEvents.find(e => e.dedupe_key === 'dingtalk:msg:msg_unmapped_01');
  assert.equal(mappedEv?.triggered_by, 'bob');
  assert.equal(unmappedEv?.triggered_by, RESTRICTED_TRIGGERER);

  const pendingAfterRobot = store.events.pending(MAIN, 20);
  assert.equal(pendingAfterRobot.filter(e => e.type === 'dingtalk.message.received').length, 1);
  assert.equal(pendingAfterRobot[0]?.delivery_triggered_by, 'bob');

  // 4. 绑定确定性命令卡：点击 approve -> 直接执行真实 spug.request_review -> 真实 dingtalk.card_update 回刷终态
  const bound = ok(await exec('card.action_bind', {
    source_app: 'dingtalk_ops',
    card_id: 'track_spug_100',
    channel_id: 'ch1',
    kind: 'command',
    allowed_users: ['admin'],
    actions: {
      approve: {
        cmd: 'spug.request_review',
        args: {
          host: 'spug_ops',
          request_id: '100',
          body: {
            decision: 'approve',
            expected_commit: COMMIT_A,
            reason: 'Approved via DingTalk card',
          },
        },
        label: '同意发布 #100',
      },
    },
    update_cmd: 'dingtalk.card_update',
    update_base_args: {
      body: {
        card_data: { title: 'Release Request #100' },
        update_by_key: true,
      },
    },
  })) as { id: number; state: string };
  assert.equal(bound.state, 'pending');

  // 4a. 未映射用户点击与未授权成员点击：快速 ACK (<200ms)、保持 pending、不调用 Spug、不刷新卡片
  const sendCardClick = (messageId: string, userId: string, actionId: string) => {
    const sentAt = Date.now();
    upstreamWs.send(JSON.stringify({
      type: 'CALLBACK',
      headers: { topic: TOPIC_CARD, messageId },
      data: JSON.stringify({
        outTrackId: 'track_spug_100',
        userId,
        spaceId: 'cid_demo_01',
        spaceType: 'IM_GROUP',
        content: JSON.stringify({
          cardPrivateData: {
            actionIds: [actionId],
            params: { request_id: '100' },
          },
        }),
      }),
    }));
    return sentAt;
  };

  const tUnmapped = sendCardClick('card_cb_unmapped', 'dt-stranger-99', 'approve');
  await waitFor(() => mockDt.streamAcks.some(a => a.headers?.messageId === 'card_cb_unmapped'));
  const ackUnmapped = mockDt.streamAcks.find(a => a.headers?.messageId === 'card_cb_unmapped')!;
  assert.equal(ackUnmapped.code, 200);
  assert.equal(ackUnmapped.data, '{}');
  assert.ok(ackUnmapped.receivedAt - tUnmapped < 200, `unmapped card ACK too slow: ${ackUnmapped.receivedAt - tUnmapped}ms`);

  const tBob = sendCardClick('card_cb_unauth_bob', 'dt-bob-01', 'approve');
  await waitFor(() => mockDt.streamAcks.some(a => a.headers?.messageId === 'card_cb_unauth_bob'));
  const ackBob = mockDt.streamAcks.find(a => a.headers?.messageId === 'card_cb_unauth_bob')!;
  assert.equal(ackBob.code, 200);
  assert.equal(ackBob.data, '{}');
  assert.ok(ackBob.receivedAt - tBob < 200, `unauth card ACK too slow: ${ackBob.receivedAt - tBob}ms`);

  await new Promise(r => setTimeout(r, 80));
  assert.equal(store.cardActions.get(bound.id)?.state, 'pending');
  assert.equal(mockSpug.reviewRequests.length, 0);
  assert.equal(mockDt.cardUpdates.length, 0);

  // 4b. 合法管理员点击 approve：快速非变更 ACK (<200ms) -> Spug 审批落库 -> 复用同一 WS 回刷钉钉卡片 -> 写 card.action_resolved
  const tOwner = sendCardClick('card_cb_owner_ok', 'dt-owner-01', 'approve');
  await waitFor(() => mockDt.streamAcks.some(a => a.headers?.messageId === 'card_cb_owner_ok'));
  const ackOwner = mockDt.streamAcks.find(a => a.headers?.messageId === 'card_cb_owner_ok')!;
  assert.equal(ackOwner.code, 200);
  assert.equal(ackOwner.data, '{}', 'online card ACK must be non-mutating');
  assert.ok(ackOwner.receivedAt - tOwner < 200, `owner card ACK too slow: ${ackOwner.receivedAt - tOwner}ms`);

  await waitFor(() => store.cardActions.get(bound.id)?.state === 'succeeded');
  await waitFor(() => mockDt.cardUpdates.length === 1);

  // 验证真实 Spug 连接器仅调用了 review，未调用 execute
  assert.equal(mockSpug.reviewRequests.length, 1);
  assert.equal(mockSpug.reviewRequests[0].id, '100');
  assert.equal(mockSpug.reviewRequests[0].body.decision, 'approve');
  assert.equal(mockSpug.getExecuteCalls(), 0);

  // 验证真实钉钉连接器收到了 PUT /v1.0/card/instances 且无 409 重连冲突
  assert.equal(dtLogs.some(line => line.includes('409')), false, `unexpected 409 conflict: ${dtLogs.join('; ')}`);
  assert.equal(daemonLogs.some(l => l.level === 'error'), false, `unexpected daemon error logs: ${JSON.stringify(daemonLogs)}`);
  assert.equal(mockDt.cardUpdates[0].outTrackId, 'track_spug_100');
  assert.deepEqual(mockDt.cardUpdates[0].cardData?.cardParamMap, {
    title: 'Release Request #100',
    state: 'succeeded',
    status: 'succeeded',
    summary: 'Owner 已执行 同意发布 #100',
    action_id: 'approve',
    actor_name: 'Owner',
  });

  // 验证仅投递 card.action_resolved，不把已绑定的原始 dingtalk.card.action 透传给 Agent
  const finalPending = store.events.pending(MAIN, 20);
  assert.equal(finalPending.some(e => e.type === 'dingtalk.card.action'), false);
  const resolvedEv = finalPending.find(e => e.type === 'card.action_resolved');
  assert.ok(resolvedEv, 'expected card.action_resolved event in main pending queue');
  assert.equal(resolvedEv.triggered_by, 'admin');
  assert.equal(resolvedEv.payload.card_action_id, bound.id);
  assert.equal(resolvedEv.payload.state, 'succeeded');
});
