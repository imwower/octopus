import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import WebSocket from 'ws';
import { z } from 'zod';
import { agentAddress } from './address.ts';
import { openAgentConfig } from './agent-config.ts';
import { openAgentModels } from './agent-models.ts';
import { openProviders } from './ai-provider.ts';
import { createApps } from './apps.ts';
import { saveUpload, setMaxUploadMb } from './artifact.ts';
import { createAuth, openPasswords } from './auth.ts';
import { isCanvasPermanentlyDenied, registerCanvasCmds } from './canvas.ts';
import { createConnectors, registerConnectors } from './connector.ts';
import { registerEventCmds, systemTypes } from './events.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { createProject, ensureOctopusProject, registerManageCmds } from './manage.ts';
import { createPeer } from './peer.ts';
import { registerNodeTokenCmds, type ApprovalPolicy } from './node-tokens.ts';
import { openStore } from './store.ts';
import { callAs, failed, ok } from './testing.ts';

const state = z.object({ delegation_id: z.uuid(), run_id: z.uuid(), state: z.string(), accepted: z.boolean().optional(), result: z.string().optional() });
const approvals = z.object({ approvals: z.array(z.object({ id: z.number(), peer: z.string().optional() })) });
const admin = 'user:admin';

async function node(t: TestContext, name: string) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-peer-test-'));
  const artifacts = join(dir, 'artifacts');
  mkdirSync(artifacts);
  const store = openStore(join(dir, 'state.sqlite'));
  const project = createProject(store, name);
  createProject(store, 'private');
  ensureOctopusProject(store, join(dir, 'state.sqlite'));
  const passwords = openPasswords(dir);
  await passwords.set('test-password');
  const secrets = new Map<string, string>();
  const cancelled: string[] = [];
  const errors: string[] = [];
  const requests: string[] = [];
  const transport = { upgrade: true, inbound: true, upgraded: 0 };
  const connectors = createConnectors([]);
  const apps = createApps({ store, connectors, browserEngineStatus: () => 'ready', cmds: () => daemon.cmds(), peerSummary: host => peer.summary(host), peerDiscover: (host, signal) => peer.discover(host, signal), projectOptions: { peer: (app, project, signal) => peer.projectOptions(app.name, project, signal) } });
  const mailbox = createMailbox({
    store,
    approvalRoute: (...args) => peer.approvalRoute(...args),
    peerSummary: host => peer.summary(host),
    peerDiscover: (host, signal) => peer.discover(host, signal),
    peerSeedEventCursor: (host, project, signal) => peer.seedEventCursor(host, project, signal),
    readOnly: apps.readOnly,
    resolveTarget: apps.resolveTarget,
  });
  const peer = createPeer({ store, mailbox, artifacts, readSecret: ref => secrets.get(ref.id), report: () => errors.push('peer failure'), cancelWork: channel => { cancelled.push(channel); }, emitChannelUpdated: channel => { daemon.emitChannelUpdated(channel); } });
  const daemon = createDaemon({ auth: createAuth({ passwords }), mailbox, assets: { store, root: artifacts }, dynamic: apps.dynamic,
    enabled: apps.enabled, visible: apps.visible, disabledReason: apps.disabledReason, uiStore: store,
    peer: { ...peer,
      upgrade(request, socket, head) {
        if (!transport.upgrade || !transport.inbound) return void socket.end('HTTP/1.1 503 Unavailable\r\nConnection: close\r\n\r\n');
        transport.upgraded++;
        peer.upgrade(request, socket, head);
      },
      authorized: header => transport.inbound && peer.authorized(header),
      http(method, ...args) { requests.push(method); return peer.http(method, ...args); },
    },
  });
  peer.register(daemon.register);
  registerCanvasCmds(daemon.register, { store, mailbox, emitCanvas: daemon.emitCanvas });
  apps.register(daemon.register, mailbox, peer.bindingChanged);
  registerConnectors(daemon.register, { connectors, apps, store, mailbox, cmds: daemon.cmds });
  registerEventCmds(daemon.register, store, {
    onEvent: event => mailbox.schedules.receive(event),
    beforeProjectSubscribe: (project, signal) => peer.seedProjectEventCursors(project, signal),
  });
  registerNodeTokenCmds(daemon.register, store);
  const config = openAgentConfig(dir, openAgentModels(dir, openProviders(dir)), store);
  registerManageCmds(daemon.register, store, { list: async () => [] }, config, daemon.sockets, { mailbox, artifacts });
  daemon.register({ name: 'fixture.change', roles: ['main'], risk: 'external', description: '写入测试标记', schema: z.object({}), execute: () => ({ changed: true }) });
  daemon.register({ name: 'fixture.interrupt', roles: ['main'], risk: 'interrupt', description: '测试中断审批', schema: z.object({}), execute: () => ({ changed: true }) });
  daemon.register({ name: 'browser.click', roles: ['main'], risk: 'external', description: '测试浏览器审批', schema: z.object({ host: z.literal('chrome') }), execute: () => ({ page_id: 'test-page', url: 'http://127.0.0.1/' }) });
  store.nodeTokens.setInboundEnabled(true);
  daemon.server.listen(0, '127.0.0.1');
  await once(daemon.server, 'listening');
  const address = daemon.server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  const user = callAs(daemon.catalog, admin);
  const main = callAs(daemon.catalog, agentAddress('main', project.channel.id));
  const at = () => new Date().toISOString();
  const issue = (policy: ApprovalPolicy = 'local', projects = [name]) => store.transaction(() => store.nodeTokens.issue('测试访问令牌', { projects, apps: [], connectors: [] }, policy));
  async function add(host: string, endpoints: string[], secret: string, target: string, inbound_grant?: string) {
    const id = randomUUID();
    secrets.set(id, secret);
    store.addCredential({ id, name: host, type: 'token', fields: {}, has_secret: true, header_names: [], version: 1,
      status: 'unchecked', created_at: at(), updated_at: at(), last_used_at: null });
    ok(await user('app.add', { name: host, connector: 'peer', config: { endpoints, ...(inbound_grant ? { inbound_grant } : {}) }, credential: id }));
    store.setProjectApps(name, [host]);
    store.setProjectOptions(name, host, { target_project: target });
  }
  async function post(path: string, input: object, secret?: string) {
    return fetch(`${origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(secret ? { authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify(input) });
  }
  async function cookie() {
    const login = await post('/login', { account: 'admin', password: 'test-password' });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie');
    assert.ok(cookie);
    return cookie.split(';')[0];
  }
  t.after(async () => {
    peer.stop();
    daemon.sockets.closeAll();
    daemon.server.closeAllConnections();
    await new Promise<void>(resolve => daemon.server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  return { store, project, artifacts, requests, transport, origin, peer, daemon, mailbox, cancelled, main, user, issue, add, post, cookie };
}

type Node = Awaited<ReturnType<typeof node>>;
async function pair(t: TestContext, policy: ApprovalPolicy = 'local', reverse = false) {
  const a = await node(t, 'alpha');
  const b = await node(t, 'beta');
  const grant = b.issue(policy);
  const reverseGrant = a.issue('local');
  await a.add('remote-b', [b.origin], grant.key, 'beta', reverse ? reverseGrant.token.id : undefined);
  if (reverse) await b.add('remote-a', [a.origin], reverseGrant.key, 'alpha', grant.token.id);
  return { a, b, grant, reverseGrant };
}

async function until<T>(read: () => T | Promise<T>, ready: (value: T) => boolean) {
  const deadline = Date.now() + 7_000;
  do {
    const value = await read();
    if (ready(value)) return value;
    await delay(30);
  } while (Date.now() < deadline);
  throw new Error('等待对端状态超时');
}
const pending = async (n: Node) => approvals.parse(ok(await n.user('approval.list', {}))).approvals;
const status = async (n: Node, host: string, delegation_id: string) => state.parse(ok(await n.main('peer.status', { host, delegation_id })));
async function delegate(n: Node, host: string, request: string, body = '处理这个任务') {
  return state.parse(ok(await n.main('peer.delegate', { host, body }, request)));
}
function collab(n: Node) {
  const channel = n.store.listChannels(n.project.project.id).find(ch => ch.source?.kind === 'peer');
  assert.ok(channel);
  return channel;
}
async function reply(n: Node, channel: ReturnType<typeof collab>, body: string, _chain_id: string, attachments?: string[]) {
  return ok(await callAs(n.daemon.catalog, agentAddress('main', channel.id))('peer.complete', {
    result: body, ...(attachments ? { attachments } : {}),
  }));
}

test('HTTP 发现按项目授权，优先端点失败后改走次端点，不再暴露旧工具执行', async t => {
  const { a, b, grant } = await pair(t);
  const unavailable = createServer();
  unavailable.listen(0, '127.0.0.1');
  await once(unavailable, 'listening');
  const address = unavailable.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>(resolve => unavailable.close(() => resolve()));
  ok(await a.user('app.update', { name: 'remote-b', config: { endpoints: [`http://127.0.0.1:${address.port}`, b.origin] } }));
  const found = await a.peer.discover('remote-b');
  const options = z.object({ fields: z.array(z.object({ name: z.string(), options: z.array(z.object({ value: z.string() })) })), values: z.record(z.string(), z.string()) }).parse(ok(await a.user('app.project_options', { name: 'remote-b', project: 'alpha' })));
  assert.deepEqual(options.fields.map(field => [field.name, field.options.map(option => option.value)]), [['target_project', ['beta']]]);
  assert.deepEqual(options.values, { target_project: 'beta' });
  assert.deepEqual(ok(await a.user('connector.list', {})), { connectors: [] });
  const catalog = z.object({ connectors: z.array(z.object({ name: z.string(), builtin: z.boolean(), options_schema: z.object({ events: z.array(z.string()).optional() }) })) });
  const builtinConnectors = catalog.parse(ok(await a.user('connector.list', { include_builtin: true }))).connectors;
  assert.deepEqual(builtinConnectors, [{ name: 'peer', builtin: true, options_schema: { events: [...systemTypes] } }]);
  assert.equal(failed(await a.user('event.emit', { project: 'alpha', event_type: 'ui.capability.granted', payload: {} })).code, 'FORBIDDEN');
  assert.deepEqual(found.projects.map(project => project.id), ['beta']);
  assert.equal((await b.post('/node/v1/discover', { project: 'private' }, grant.key)).status, 403);
  const all = b.issue('auto', ['*']);
  const projects = z.object({ projects: z.array(z.object({ id: z.string() })) }).parse(await (await b.post('/node/v1/discover', {}, all.key)).json());
  assert.ok(projects.projects.some(project => project.id === 'octopus'));
  assert.equal((await b.post('/node/v1/execute', {}, grant.key)).status, 404);
  assert.equal((await b.post('/node/v1/describe', {}, grant.key)).status, 404);
  assert.equal((await b.post('/node/v1/results', {}, grant.key)).status, 404);
  const direct = await b.post('/node/v1/discover', {}, grant.key);
  assert.equal(direct.status, 200);
  assert.deepEqual(z.object({ projects: z.array(z.object({ id: z.string() })) }).parse(await direct.json()).projects.map(p => p.id), ['beta']);
  assert.equal((await delegate(a, 'remote-b', 'failover')).accepted, true);
  assert.equal(b.transport.upgraded, 1);
});

test('一条出站 WS 双向委派，重复 ACK、协作频道、结果、取消及撤销', async t => {
  const { a, b, grant } = await pair(t, 'local', true);
  a.transport.inbound = false;
  const first = await delegate(a, 'remote-b', 'first');
  assert.equal(first.accepted, true);
  assert.deepEqual(await delegate(a, 'remote-b', 'first'), first);
  const channel = collab(b);
  assert.deepEqual(channel.source, { kind: 'peer', peer: 'remote-a', channel: a.project.channel.id });
  const received = b.store.inbox(agentAddress('main', channel.id));
  assert.equal(received.length, 1);
  assert.equal(received[0].hops, 1);
  assert.equal(b.store.inbox(agentAddress('main', b.project.channel.id)).length, 0);
  await reply(b, channel, '完成了', received[0].chain_id ?? '');
  assert.equal((await status(a, 'remote-b', first.delegation_id)).result, '完成了');
  assert.equal(a.store.inbox(agentAddress('main', a.project.channel.id)).length, 1);
  const reverse = await delegate(b, 'remote-a', 'reverse');
  assert.equal(reverse.accepted, true);
  assert.equal(a.transport.upgraded, 0);
  const chain_id = received[0].chain_id;
  assert.ok(chain_id);
  const receipt = a.store.chain(chain_id).find(row => row.body.includes('peer.result'));
  assert.equal(receipt?.hops, 2);
  const blocked = await callAs(b.daemon.catalog, agentAddress('main', channel.id))('peer.delegate', { host: 'remote-a', body: '禁止二次委派', chain_id }, 'no-hop');
  assert.equal(failed(blocked).code, 'FORBIDDEN');
  const inboundChain = randomUUID();
  a.store.insert({ project: 'alpha', channel: a.project.channel.id, from: agentAddress('main', channel.id, 'remote-b'),
    to: agentAddress('main', a.project.channel.id), kind: 'message', body: '入站委派', status: 'done', origin: 'node',
    chain_id: inboundChain, hops: 1, created_at: new Date().toISOString(), request_id: null });
  assert.equal(failed(await a.main('peer.delegate', { host: 'remote-b', body: '禁止入站链路二次委派', chain_id: inboundChain }, 'no-inbound-hop')).code, 'FORBIDDEN');
  const second = state.parse(ok(await a.main('peer.delegate', { host: 'remote-b', body: '同链路继续执行', chain_id }, 'second')));
  assert.equal(second.accepted, true);
  assert.equal(collab(b).id, channel.id);
  assert.equal(state.parse(ok(await a.main('peer.cancel', { host: 'remote-b', delegation_id: second.delegation_id }, 'cancel'))).state, 'cancelled');
  const third = await delegate(a, 'remote-b', 'third');
  assert.equal(b.store.nodeTokens.revoke(grant.token.id).revoked_at !== null, true);
  assert.equal(b.store.peerRuns.get(third.delegation_id)?.state, 'cancelled');
  assert.deepEqual(b.cancelled, [channel.id, channel.id]);
  await until(() => a.store.peerRuns.get(third.delegation_id)?.state, value => value === 'uncertain');
  assert.equal((await status(a, 'remote-b', third.delegation_id)).state, 'uncertain');
  assert.equal(b.store.inbox(agentAddress('main', channel.id)).filter(item => item.body === '处理这个任务').length, 1);
});

for (const policy of ['local', 'delegate', 'auto'] as const) test(`令牌审批策略 ${policy}，并拒绝越权项目`, async t => {
  const { a, b, grant } = await pair(t, policy);
  a.peer.start();
  const run = await delegate(a, 'remote-b', 'request');
  const channel = collab(b);
  const change = callAs(b.daemon.catalog, agentAddress('main', channel.id));
  const action = change('fixture.change', {}, 'approve');
  if (policy === 'auto') {
    b.store.setProjectApps('beta', ['browser']);
    assert.deepEqual(ok(await action), { changed: true });
    for (const [cmd, args] of [['fixture.interrupt', {}], ['browser.click', { host: 'chrome' }]] as const) {
      const result = change(cmd, args, cmd);
      const approval = (await pending(b))[0];
      assert.ok(approval, `${cmd} 仍须本机确认`);
      ok(await b.user('approval.decide', { id: approval.id, decision: 'once' }));
      ok(await result);
    }
  } else {
    assert.equal((await status(a, 'remote-b', run.delegation_id)).state, 'waiting_approval');
    const dest = policy === 'delegate' ? a : b;
    const approve = (await pending(dest))[0];
    assert.ok(approve);
    assert.equal(approve.peer, policy === 'delegate' ? 'remote-b' : undefined);
    assert.equal((await pending(policy === 'delegate' ? b : a)).length, 0);
    ok(await dest.user('approval.decide', { id: approve.id, decision: 'once' }));
    if (policy === 'delegate') await status(a, 'remote-b', run.delegation_id);
    assert.deepEqual(ok(await action), { changed: true });
    const rejectAction = change('fixture.change', {}, 'reject');
    await status(a, 'remote-b', run.delegation_id);
    const reject = (await pending(dest))[0];
    assert.ok(reject);
    ok(await dest.user('approval.decide', { id: reject.id, decision: 'reject' }));
    if (policy === 'delegate') await status(a, 'remote-b', run.delegation_id);
    assert.equal(failed(await rejectAction).code, 'FORBIDDEN');
  }
  for (const method of ['delegate', 'status', 'cancel', 'events', 'artifact', 'approval.decide']) {
    assert.equal((await b.post(`/node/v1/${method}`, { project: 'private', ...(method === 'artifact' ? { ref: 'missing' } : {}) }, grant.key)).status, 403);
  }
});

for (const tunnel of [false, true]) test(`制品${tunnel ? '反向 WS' : ' HTTP'}流式代理不保存副本`, async t => {
  const { a, b, grant } = await pair(t, 'local', tunnel);
  if (tunnel) {
    b.transport.inbound = false;
    await delegate(b, 'remote-a', 'establish-outbound');
  } else b.transport.upgrade = false;
  const run = await delegate(a, 'remote-b', 'artifact');
  const channel = collab(b);
  const bytes = Buffer.alloc(150_000, 51);
  const file = saveUpload(b.store, b.artifacts, channel, 'attachment.txt', bytes);
  const queued = b.store.inbox(agentAddress('main', channel.id))[0];
  await reply(b, channel, '见附件', queued.chain_id ?? '', [file.ref]);
  assert.equal((await status(a, 'remote-b', run.delegation_id)).state, 'completed');
  const url = `${a.origin}/api/peers/remote-b/artifacts/${encodeURIComponent(file.ref)}?run=${run.delegation_id}`;
  assert.equal((await fetch(url)).status, 401);
  const cookie = await a.cookie();
  const found = await fetch(url, { headers: { cookie } });
  assert.equal(found.status, 200);
  assert.match(found.headers.get('content-disposition') ?? '', /attachment.txt/);
  assert.equal([...found.headers.values()].some(value => value.includes(grant.key)), false);
  assert.deepEqual(Buffer.from(await found.arrayBuffer()), bytes);
  assert.deepEqual(readdirSync(a.artifacts), []);
  assert.equal(a.store.getArtifact(file.ref), undefined);
  assert.equal(b.requests.includes('artifact'), !tunnel);
  ok(await a.user('app.update', { name: 'remote-b', enabled: false }));
  const offline = await fetch(url, { headers: { cookie } });
  assert.equal(offline.status, 503);
  assert.equal(z.object({ error: z.object({ code: z.string() }) }).parse(await offline.json()).error.code, 'PEER_OFFLINE');
  assert.equal(failed(await a.main('peer.delegate', { host: 'remote-b', body: 'blocked' }, 'disabled')).code, 'CMD_DISABLED');
  assert.equal(isCanvasPermanentlyDenied('peer.delegate'), true);
  assert.equal(isCanvasPermanentlyDenied('peer.cancel'), true);
  const canvas = z.object({ canvas: z.object({ id: z.string() }) }).parse(ok(await callAs(a.daemon.catalog, agentAddress('main', a.project.channel.id))('canvas.create', { title: '测试', html: '<div>测试</div>' })));
  const denied = await fetch(`${a.origin}/api/canvas/call`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ canvas_id: canvas.canvas.id, cmd: 'peer.cancel', args: { host: 'remote-b', delegation_id: run.delegation_id } }) });
  assert.equal(denied.status, 403);
  ok(await a.user('app.remove', { name: 'remote-b' }));
  ok(await a.main('inbox.read', {}));
});

test('项目事件走 WS、断线以 HTTP 游标补拉，导入事件不二次导出', async t => {
  const { a, b, reverseGrant } = await pair(t, 'local', true);
  a.peer.start();
  const subscription = a.store.events.subscribeProject(admin, { project_id: 'alpha', channel_id: a.project.channel.id,
    target_role: 'main', enabled: true, event_type: 'custom.*' });
  const received = () => a.store.events.query('alpha', undefined, 0, 100).filter(event => event.node === 'remote-b');
  ok(await b.user('event.emit', { project: 'beta', event_type: 'custom.created', payload: { n: 1 } }));
  await until(received, rows => rows.some(row => row.type === 'custom.created'));
  assert.ok(b.requests.includes('events'));
  assert.ok(a.store.events.pending(agentAddress('main', a.project.channel.id), 10).some(event => event.subscription_id === subscription.id && event.type === 'custom.created'));
  await until(() => b.transport.upgraded, count => count > 0);
  const requests = b.requests.filter(item => item === 'events').length;
  b.store.transaction(() => b.mailbox.systemEvent(b.project.channel.id, '停止测试 worker', { type: 'worker.stopped', object: 'worker:fixture' }));
  await until(received, rows => rows.some(row => row.type === 'worker.stopped'));
  assert.equal(b.requests.filter(item => item === 'events').length, requests);
  const exported = await a.post('/node/v1/events', { project: 'alpha', after: 0 }, reverseGrant.key);
  assert.deepEqual(z.object({ events: z.array(z.unknown()) }).parse(await exported.json()).events, []);
  a.peer.bindingChanged('remote-b');
  b.transport.upgrade = false;
  ok(await b.user('event.emit', { project: 'beta', event_type: 'custom.created', payload: { n: 2 } }));
  await until(received, rows => rows.some(row => row.payload.n === 2));
  assert.ok(b.requests.filter(item => item === 'events').length > requests);
  ok(await a.user('app.update', { name: 'remote-b', enabled: false }));
  ok(await b.user('event.emit', { project: 'beta', event_type: 'custom.created', payload: { n: 3 } }));
  await delay(850);
  assert.equal(received().some(row => row.payload.n === 3), false);
});

test('未订阅项目事件时，启用的事件计划仍从 Peer 补拉并入队', async t => {
  const { a, b } = await pair(t);
  b.transport.upgrade = false;
  a.store.setProjectApps('alpha', ['remote-b', 'schedules']);
  const { schedule } = z.object({ schedule: z.object({ id: z.string() }) }).parse(ok(await a.user('schedule.create', {
    project_id: 'alpha', channel_id: a.project.channel.id, name: '远端停止检查',
    trigger_kind: 'event', event_type: 'worker.stopped', prompt: '检查远端 worker 停止原因',
  })));
  assert.deepEqual(a.store.events.projectSubscriptions(), []);
  b.store.transaction(() => b.mailbox.systemEvent(b.project.channel.id, '停止测试 worker', { type: 'worker.stopped', object: 'worker:fixture' }));
  a.peer.start();
  const run = await until(() => a.store.schedules.active(schedule.id), Boolean);
  const event = a.store.events.query('alpha', undefined, 0, 100).find(event => event.id === run?.event_id);
  assert.equal(event?.node, 'remote-b');
  assert.equal(event?.type, 'worker.stopped');
  assert.ok(b.requests.includes('events'));
  assert.ok(a.store.events.pending(agentAddress('main', a.project.channel.id), 10).some(item => item.id === event.id));
});

test('WS 撤销令牌立即以 4401 断开且未授权项目的 RPC 返回 403', async t => {
  const b = await node(t, 'beta');
  const grant = b.issue();
  const ws = new WebSocket(`${b.origin.replace('http:', 'ws:')}/node/v1/ws`, { headers: { authorization: `Bearer ${grant.key}` } });
  await once(ws, 'open');
  t.after(() => ws.terminate());
  const input = { jsonrpc: '2.0', id: randomUUID(), method: 'events', params: { project: 'private', after: 0 } };
  const result = once(ws, 'message');
  ws.send(JSON.stringify(input));
  const [frame] = await result;
  assert.equal(z.object({ error: z.object({ code: z.number() }) }).parse(JSON.parse(String(frame))).error.code, 403);
  const closed = once(ws, 'close');
  b.store.nodeTokens.revoke(grant.token.id);
  const [code] = await closed;
  assert.equal(code, 4401);
});


async function openArtifactStream(n: Node, channel: ReturnType<typeof collab>, secret: string) {
  const file = saveUpload(n.store, n.artifacts, channel, 'large.txt', Buffer.alloc(16 * 1024 * 1024));
  const req = request(`${n.origin}/node/v1/artifact`, { method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' } });
  const opened = once(req, 'response');
  req.end(JSON.stringify({ project: channel.project, ref: file.ref }));
  const [stream] = await opened;
  assert.equal(stream.statusCode, 200);
  return stream;
}

for (const action of ['禁用', '删除', '禁用并解绑'] as const) test(`Peer 应用${action}终止双向活动任务和入站制品流`, { timeout: 5000 }, async t => {
  const { a, b, grant } = await pair(t, 'delegate', true);
  const inbound = await delegate(a, 'remote-b', 'incoming');
  const outbound = await delegate(b, 'remote-a', 'outgoing');
  const channel = collab(b);
  assert.equal(b.peer.approvalRoute(channel.id), 'delegate');
  const stream = await openArtifactStream(b, channel, grant.key);
  stream.on('error', () => {});
  const closed = new Promise<void>(resolve => stream.once('close', resolve));
  if (action === '删除') ok(await b.user('app.remove', { name: 'remote-a' }));
  else ok(await b.user('app.update', { name: 'remote-a', enabled: false, ...(action === '禁用并解绑' ? { config: { endpoints: [a.origin] } } : {}) }));
  if (action === '禁用') {
    assert.equal((await b.post('/node/v1/discover', { limit: 1 }, grant.key)).status, 401);
  }
  stream.resume();
  await closed;
  assert.equal(stream.complete, false);
  assert.equal(b.store.peerRuns.get(inbound.delegation_id)?.state, 'cancelled');
  assert.equal(b.store.peerRuns.get(outbound.delegation_id)?.state, 'uncertain');
  assert.equal(b.peer.approvalRoute(channel.id), undefined);
  assert.deepEqual(b.cancelled, [channel.id]);
  assert.ok(b.store.inbox(agentAddress('main', b.project.channel.id)).some(row => row.body.includes('peer.result') && row.body.includes('uncertain')));
});

test('令牌范围收窄只取消移出项目的任务、制品流和 WS 订阅', { timeout: 5000 }, async t => {
  const { a, b, grant } = await pair(t, 'auto', true);
  b.store.nodeTokens.setScope(grant.token.id, { ...grant.token.scope, projects: ['*'] });
  const run = await delegate(a, 'remote-b', 'scope');
  const channel = collab(b);
  const stream = await openArtifactStream(b, channel, grant.key);
  stream.on('error', () => {});
  const closed = new Promise<void>(resolve => stream.once('close', resolve));
  const ws = new WebSocket(`${b.origin.replace('http:', 'ws:')}/node/v1/ws`, { headers: { authorization: `Bearer ${grant.key}` } });
  t.after(() => ws.terminate());
  await once(ws, 'open');
  async function subscribe(project: string) {
    const frame = once(ws, 'message');
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'events.subscribe', params: { project, after: 0 } }));
    return z.object({ result: z.unknown().optional(), error: z.object({ code: z.number() }).optional() }).parse(JSON.parse(String((await frame)[0])));
  }
  assert.ok((await subscribe('beta')).result);
  assert.ok((await subscribe('private')).result);
  ok(await b.user('account.token_update', { id: grant.token.id, projects: ['private'] }));
  stream.resume();
  await closed;
  assert.equal(stream.complete, false);
  assert.equal(b.store.peerRuns.get(run.delegation_id)?.state, 'cancelled');
  assert.equal(b.peer.approvalRoute(channel.id), undefined);
  assert.equal((await subscribe('beta')).error?.code, 403);
  // 恢复授权不应自动恢复已移除的订阅。
  ok(await b.user('account.token_update', { id: grant.token.id, projects: ['*'] }));
  const notification = once(ws, 'message');
  for (const project of ['beta', 'private']) {
    b.store.transaction(() => b.store.events.append('test.changed', {}, { project, origin: { caller: admin, request_id: null, cause_id: null }, at: new Date().toISOString() }));
  }
  assert.deepEqual(z.object({ method: z.string(), params: z.object({ project: z.string() }) }).parse(JSON.parse(String((await notification)[0]))), { method: 'events.available', params: { project: 'private' } });
});

test('删除协作频道取消活动任务，同一来源可以重新委派', async t => {
  const { a, b } = await pair(t);
  const run = await delegate(a, 'remote-b', 'delete-channel');
  const channel = collab(b);
  ok(await b.user('channel.delete', { id: channel.id }));
  assert.equal(b.store.peerRuns.get(run.delegation_id)?.state, 'cancelled');
  assert.equal(b.store.peerRuns.forChannel(channel.id), undefined);
  const next = await delegate(a, 'remote-b', 'recreate-channel');
  assert.equal(next.accepted, true);
  assert.equal(collab(b).id, channel.id);
});

test('旧库令牌保留范围与散列、默认本机审批，退役节点回程表和触发器被移除', t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-peer-token-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'legacy.sqlite');
  const initial = openStore(path);
  createProject(initial, 'alpha');
  const issued = initial.transaction(() => initial.nodeTokens.issue('历史令牌', { projects: ['alpha'], apps: [], connectors: ['browser'] }));
  initial.close();
  const legacy = new DatabaseSync(path);
  legacy.exec(`ALTER TABLE node_tokens DROP COLUMN approval_policy;
    CREATE TABLE node_returns (cursor INTEGER PRIMARY KEY AUTOINCREMENT, call_id INTEGER NOT NULL UNIQUE);
    CREATE TRIGGER node_returns_on_finish AFTER UPDATE OF outcome ON messages
    WHEN NEW.kind = 'call' AND NEW."from" LIKE 'node:%' AND OLD.outcome IS NULL AND NEW.outcome IS NOT NULL
    BEGIN INSERT OR IGNORE INTO node_returns (call_id) VALUES (NEW.id); END;`);
  legacy.close();
  const migrated = openStore(path);
  try {
    const token = migrated.nodeTokens.verify(issued.key);
    assert.equal(token?.id, issued.token.id);
    assert.deepEqual(token?.projects, ['alpha']);
    assert.equal(token?.approval_policy, 'local');
    assert.equal(JSON.stringify(migrated.nodeTokens.list()).includes(issued.key), false);
  } finally { migrated.close(); }
  const inspected = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(inspected.prepare("SELECT name FROM sqlite_schema WHERE name IN ('node_returns', 'node_returns_on_finish')").all(), []);
  } finally { inspected.close(); }
});

test('仅有 HTTP 时，代理审批可经状态轮询审核并签回', async t => {
  const { a, b } = await pair(t, 'delegate');
  b.transport.upgrade = false;
  const run = await delegate(a, 'remote-b', 'http-approval');
  const action = callAs(b.daemon.catalog, agentAddress('main', collab(b).id))('fixture.change', {}, 'http-change');
  assert.equal((await status(a, 'remote-b', run.delegation_id)).state, 'waiting_approval');
  const approve = (await pending(a))[0];
  assert.equal(approve.peer, 'remote-b');
  ok(await a.user('approval.decide', { id: approve.id, decision: 'once' }));
  await status(a, 'remote-b', run.delegation_id);
  assert.deepEqual(ok(await action), { changed: true });
  assert.ok(b.requests.includes('approval.decide'));
});

test('account.node_access_update 关闭入站开关立即断开活跃 Peer WS 并拒绝 /node/v1/discover', async t => {
  const b = await node(t, 'beta');
  const issued = b.issue('local', ['beta']);
  assert.deepEqual(ok(await b.user('account.node_access_get', {})), { enabled: true });

  const ws = new WebSocket(`${b.origin.replace(/^http/, 'ws')}/node/v1/ws`, { headers: { authorization: `Bearer ${issued.key}` } });
  t.after(() => ws.terminate());
  await once(ws, 'open');
  const closed = once(ws, 'close');

  const okRes = await fetch(`${b.origin}/node/v1/discover`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${issued.key}` },
    body: '{}',
  });
  assert.equal(okRes.status, 200);

  assert.deepEqual(ok(await b.user('account.node_access_update', { enabled: false })), { enabled: false });
  assert.deepEqual(ok(await b.user('account.node_access_get', {})), { enabled: false });
  const [code] = await closed;
  assert.equal(code, 4401);

  const deniedRes = await fetch(`${b.origin}/node/v1/discover`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${issued.key}` },
    body: '{}',
  });
  assert.equal(deniedRes.status, 401);
});

test('peer 空闲零轮询：无启用节点与活跃委派时不启定时器，启用后拉起、停用后停止', async t => {
  const a = await node(t, 'alpha');
  const b = await node(t, 'beta');
  a.peer.start();
  assert.equal(a.peer.isPolling(), false, '无启用 peer 应用时不应开启 750ms 轮询');

  const issued = b.issue('auto', ['beta']);
  await a.add('peer-b', [b.origin], issued.key, 'beta');
  assert.equal(a.peer.isPolling(), true, '启用 peer 应用后应自动开启轮询');

  ok(await a.user('app.update', { name: 'peer-b', enabled: false }));
  assert.equal(a.peer.isPolling(), false, '停用全部 peer 应用且无活跃委派后应停止轮询');

  ok(await a.user('app.update', { name: 'peer-b', enabled: true }));
  assert.equal(a.peer.isPolling(), true);
  ok(await a.user('app.remove', { name: 'peer-b' }));
  assert.equal(a.peer.isPolling(), false, '移除全部 peer 应用后应停止轮询');
});

test('peer HTTP 回退复用已 pin 身份：跳过重复 discover 并在对端切换身份时仍触发 409 拦截', async t => {
  let discoverCalls = 0;
  let delegateCalls = 0;
  let statusCalls = 0;
  let serveNodeId = 'node-stable-1';
  const mockServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const url = req.url ?? '';
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'x-octopus-node-id': serveNodeId,
      });
      if (url === '/node/v1/discover') {
        discoverCalls++;
        res.end(JSON.stringify({ node_id: serveNodeId, projects: [{ id: 'beta', name: 'beta', apps: [], events: [] }] }));
      } else if (url === '/node/v1/delegate') {
        delegateCalls++;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { delegation_id: string };
        res.end(JSON.stringify({ accepted: true, delegation_id: body.delegation_id, run_id: body.delegation_id, state: 'running' }));
      } else if (url === '/node/v1/status') {
        statusCalls++;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { delegation_id: string };
        res.end(JSON.stringify({ delegation_id: body.delegation_id, run_id: body.delegation_id, state: 'running' }));
      } else {
        res.end(JSON.stringify({}));
      }
    });
  });
  await new Promise<void>(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  t.after(() => mockServer.close());
  const { port } = mockServer.address() as { port: number };
  const origin = `http://127.0.0.1:${port}`;

  const a = await node(t, 'alpha');
  await a.add('mock-peer', [origin], 'mock-token', 'beta');

  // 首次 discover pin 住 node_id
  await a.peer.discover('mock-peer');
  assert.equal(discoverCalls, 1);

  // 写操作（delegate）始终先发 discover 核验身份；只读轮询（status）复用已 pin 身份跳过重复 discover
  const delegated = z.object({ delegation_id: z.string() }).parse(ok(await a.main('peer.delegate', { host: 'mock-peer', body: 'hi' }, 'req-pin-1')));
  assert.equal(delegateCalls, 1);
  assert.equal(discoverCalls, 2, '写操作 delegate 应在执行前探测 discover 核验身份');
  ok(await a.main('peer.status', { host: 'mock-peer', delegation_id: delegated.delegation_id }));
  assert.equal(statusCalls, 1);
  assert.equal(discoverCalls, 2, '已 pin 身份时只读 status 不应重复发 discover');

  // 对端身份突变（防伪场景）：写操作在触达 /node/v1/delegate 之前即被 CONFLICT 阻断（对端零写执行）
  serveNodeId = 'node-spoofed-2';
  const spoofedDelegate = await a.main('peer.delegate', { host: 'mock-peer', body: 'hi-2' }, 'req-pin-2');
  assert.equal('error' in spoofedDelegate && spoofedDelegate.error.code, 'CONFLICT');
  assert.equal(delegateCalls, 1, '身份冲突时不得触达 /node/v1/delegate');
  assert.equal(discoverCalls, 3);

  // 只读请求响应头 x-octopus-node-id 不匹配时也立即拒绝为 CONFLICT
  const spoofed = await a.main('peer.status', { host: 'mock-peer', delegation_id: delegated.delegation_id });
  assert.equal('error' in spoofed && spoofed.error.code, 'CONFLICT');
});

test('P1 #3：归档后的节点协作频道拒绝接收新委派，既有委派幂等查询保持可用', async t => {
  const b = await node(t, 'node-b');
  const projId = b.project.project.id;
  b.store.nodeTokens.setInboundEnabled(true);
  const issued = b.issue('auto');
  const del1 = randomUUID(), chain1 = randomUUID();
  const req1 = await fetch(`${b.origin}/node/v1/delegate`, {
    method: 'POST',
    headers: { authorization: `Bearer ${issued.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id: del1, project: projId, from: 'main.ch1.local', body: 'first task', chain_id: chain1, hops: 1, request_id: 'r1' }),
  });
  assert.equal(req1.status, 200);

  // 归档对应的协作频道（先结束运行中委派以测试归档态拦截新委派，避免被“已有任务运行中”掩盖）
  const collab = b.store.listChannels(projId).find(c => c.source?.kind === 'peer');
  assert.ok(collab);
  const run1 = b.store.peerRuns.get(del1);
  assert.ok(run1);
  b.store.peerRuns.save({ ...run1, state: 'completed', result: 'ok' });
  b.store.updateChannel(collab.id, { archived_at: Date.now() });

  // 既有委派按同 request_id 幂等查询仍返回 200
  const replay = await fetch(`${b.origin}/node/v1/delegate`, {
    method: 'POST',
    headers: { authorization: `Bearer ${issued.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id: del1, project: projId, from: 'main.ch1.local', body: 'first task', chain_id: chain1, hops: 1, request_id: 'r1' }),
  });
  assert.equal(replay.status, 200);

  // 新委派被 409 CONFLICT 拒绝（且明确因协作频道已归档）
  const req2 = await fetch(`${b.origin}/node/v1/delegate`, {
    method: 'POST',
    headers: { authorization: `Bearer ${issued.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id: randomUUID(), project: projId, from: 'main.ch1.local', body: 'second task', chain_id: randomUUID(), hops: 1, request_id: 'r2' }),
  });
  assert.equal(req2.status, 409);
  assert.match(await req2.text(), /已归档/);
});

test('Agent 通过事件计划发现并订阅对端自定义事件，冷启动不误判停用，禁用对端应用后标记停用', async t => {
  const { a, b } = await pair(t);
  b.transport.upgrade = false;
  a.store.setProjectApps('alpha', ['remote-b', 'schedules']);
  a.store.updateProject('alpha', { auto_run: true });

  // 对端项目产生自定义事件并由本端发现
  b.store.transaction(() => b.store.events.append('report.ready', { batch: 'seed' }, {
    project: 'beta', at: new Date().toISOString(), origin: { caller: 'daemon', request_id: null, cause_id: null },
  }));
  // 本端项目也产生一条本地自定义事件
  a.store.transaction(() => a.store.events.append('local.build_done', { ok: true }, {
    project: 'alpha', at: new Date().toISOString(), origin: { caller: 'daemon', request_id: null, cause_id: null },
  }));
  await a.peer.discover('remote-b');

  // main 调用 schedule.list 可看到本地自定义事件与对端发现的自定义事件
  const listSchema = z.object({
    schedules: z.array(z.object({ id: z.string(), last_status: z.string().nullable() })),
    event_types: z.array(z.object({ event_type: z.string(), source_app: z.string().nullable() })),
  });
  const before = listSchema.parse(ok(await a.main('schedule.list', {})));
  assert.ok(before.event_types.some(e => e.event_type === 'local.build_done' && e.source_app === null));
  assert.ok(before.event_types.some(e => e.event_type === 'report.ready' && e.source_app === 'remote-b'));
  assert.ok(!before.event_types.some(e => e.event_type === 'schedule.fired'));

  // main 创建订阅对端自定义事件的计划，并在对端再次触发时执行
  const created = z.object({ schedule: z.object({ id: z.string(), last_status: z.string().nullable() }) }).parse(ok(await a.main('schedule.create', {
    name: '对端报告就绪处理',
    trigger_kind: 'event',
    source_app: 'remote-b',
    event_type: 'report.ready',
    prompt: '汇总对端报告结果',
  })));
  assert.notEqual(created.schedule.last_status, 'paused_app_disabled');

  a.peer.start();
  b.store.transaction(() => b.store.events.append('report.ready', { batch: 'live-1' }, {
    project: 'beta', at: new Date().toISOString(), origin: { caller: 'daemon', request_id: null, cause_id: null },
  }));
  const run = await until(() => a.store.schedules.active(created.schedule.id), Boolean);
  const pulled = a.store.events.query('alpha', undefined, 0, 100).find(event => event.id === run?.event_id);
  assert.equal(pulled?.type, 'report.ready');
  assert.equal(pulled?.source_app, 'remote-b');
  assert.equal(pulled?.payload.batch, 'live-1');

  // 模拟冷重启且对端暂离线（peerSummary 尚未预热）：已启用的对端事件计划不应被误判为 paused_app_disabled
  b.transport.inbound = false;
  a.peer.bindingChanged('remote-b');
  assert.equal(a.peer.summary('remote-b'), null);
  const cold = listSchema.parse(ok(await a.main('schedule.list', {})));
  assert.notEqual(cold.schedules.find(s => s.id === created.schedule.id)?.last_status, 'paused_app_disabled');
  b.transport.inbound = true;

  // 禁用对端应用后，应准确标记 paused_app_disabled
  ok(await a.user('app.update', { name: 'remote-b', enabled: false }));
  const disabled = listSchema.parse(ok(await a.main('schedule.list', {})));
  assert.equal(disabled.schedules.find(s => s.id === created.schedule.id)?.last_status, 'paused_app_disabled');
});

test('P1 #1: 频道级禁用节点应用阻止创建、标记停用并阻断远端事件触发', async t => {
  const { a, b } = await pair(t);
  b.transport.upgrade = false;
  a.store.setProjectApps('alpha', ['remote-b', 'schedules']);
  a.store.updateProject('alpha', { auto_run: true });
  const ch1 = a.project.channel.id;
  const ch2 = z.object({ id: z.string() }).parse(ok(await a.user('channel.create', { project: 'alpha', name: 'ops' }))).id;
  const mainCh1 = callAs(a.daemon.catalog, agentAddress('main', ch1));
  const mainCh2 = callAs(a.daemon.catalog, agentAddress('main', ch2));

  ok(await b.user('event.emit', { project: 'beta', event_type: 'release.ready', payload: { tag: 'v0' } }));

  const s1 = z.object({ schedule: z.object({ id: z.string(), last_status: z.string().nullable() }) }).parse(ok(await mainCh1('schedule.create', {
    name: '频道一监听', trigger_kind: 'event', source_app: 'remote-b', event_type: 'release.ready', prompt: '处理频道一发布',
  }))).schedule;
  const s2 = z.object({ schedule: z.object({ id: z.string(), last_status: z.string().nullable() }) }).parse(ok(await mainCh2('schedule.create', {
    name: '频道二监听', trigger_kind: 'event', source_app: 'remote-b', event_type: 'release.ready', prompt: '处理频道二发布',
  }))).schedule;

  // 在 ch1 禁用 remote-b，ch2 保持启用
  a.store.setChannelApps(ch1, { 'remote-b': false });
  const listSchema = z.object({
    schedules: z.array(z.object({ id: z.string(), last_status: z.string().nullable() })),
    event_types: z.array(z.object({ event_type: z.string(), source_app: z.string().nullable() })),
  });
  const ch1List = listSchema.parse(ok(await mainCh1('schedule.list', {})));
  assert.equal(ch1List.schedules.find(s => s.id === s1.id)?.last_status, 'paused_app_disabled');
  assert.notEqual(ch1List.schedules.find(s => s.id === s2.id)?.last_status, 'paused_app_disabled');
  assert.equal(ch1List.event_types.some(e => e.source_app === 'remote-b'), false);

  // ch1 禁止新建针对已禁用节点应用的事件计划
  const blocked = failed(await mainCh1('schedule.create', {
    name: '被阻断计划', trigger_kind: 'event', source_app: 'remote-b', event_type: 'release.ready', prompt: '不应创建',
  }));
  assert.equal(blocked.code, 'INVALID_ARGUMENTS');

  // 对端再发事件：ch2 正常触发，ch1 不触发
  a.peer.start();
  ok(await b.user('event.emit', { project: 'beta', event_type: 'release.ready', payload: { tag: 'v1' } }));
  const run2 = await until(() => a.store.schedules.active(s2.id), Boolean);
  assert.ok(run2);
  assert.equal(a.store.schedules.recent(s1.id, 10).length, 0);
});

test('P1 #2: 首次订阅节点事件不重放订阅前历史事件，仅触发订阅后的新事件', async t => {
  const { a, b } = await pair(t);
  b.transport.upgrade = false;
  a.store.setProjectApps('alpha', ['remote-b', 'schedules']);
  a.store.updateProject('alpha', { auto_run: true });

  // 订阅前远端先产生历史事件 deploy.old（即使未提前 discover）
  ok(await b.user('event.emit', { project: 'beta', event_type: 'deploy.old', payload: { seq: 1 } }));

  // 创建默认 skip 策略的 deploy.* 事件计划
  const created = z.object({ schedule: z.object({ id: z.string() }) }).parse(ok(await a.main('schedule.create', {
    name: '监听部署事件', trigger_kind: 'event', source_app: 'remote-b', event_type: 'deploy.*', prompt: '检查部署结果',
  }))).schedule;

  a.peer.start();
  ok(await b.user('event.emit', { project: 'beta', event_type: 'deploy.new', payload: { seq: 2 } }));
  const run = await until(() => a.store.schedules.active(created.id), Boolean);
  const runs = a.store.schedules.recent(created.id, 10);
  assert.equal(runs.length, 1);
  const ev = a.store.events.get(run!.event_id);
  assert.equal(ev?.type, 'deploy.new');
  assert.deepEqual(ev?.payload, { seq: 2 });
  assert.equal(a.store.events.query('alpha', undefined, 0, 100).some(e => e.type === 'deploy.old'), false);
});

test('P1 #3: 冷启动 schedule.list 自动发现远端自定义事件，schedule.create 拒绝未授权项目或不存在的事件', async t => {
  const { a, b } = await pair(t);
  b.transport.upgrade = false;
  a.store.setProjectApps('alpha', ['remote-b', 'schedules']);
  a.store.updateProject('alpha', { auto_run: true });

  ok(await b.user('event.emit', { project: 'beta', event_type: 'metrics.exported', payload: { count: 3 } }));
  assert.equal(a.peer.summary('remote-b'), null);

  // 冷启动直接调用 schedule.list（未访问应用页），自动发现远端自定义事件
  const listSchema = z.object({
    event_types: z.array(z.object({ event_type: z.string(), source_app: z.string().nullable() })),
  });
  const listed = listSchema.parse(ok(await a.main('schedule.list', {})));
  assert.ok(listed.event_types.some(e => e.source_app === 'remote-b' && e.event_type === 'metrics.exported'));

  // 拒绝远端不存在的事件类型
  const missingEvent = failed(await a.main('schedule.create', {
    name: '不存在的事件', trigger_kind: 'event', source_app: 'remote-b', event_type: 'metrics.missing', prompt: '不应创建',
  }));
  assert.equal(missingEvent.code, 'INVALID_ARGUMENTS');

  // 将目标项目指向未授权的 private，拒绝创建
  a.store.setProjectOptions('alpha', 'remote-b', { target_project: 'private' });
  const unauthorized = failed(await a.main('schedule.create', {
    name: '未授权项目', trigger_kind: 'event', source_app: 'remote-b', event_type: 'worker.stopped', prompt: '不应创建',
  }));
  assert.equal(unauthorized.code, 'INVALID_ARGUMENTS');

  // 恢复合法项目但对端离线且冷缓存时，拒绝创建未验证的节点订阅
  a.store.setProjectOptions('alpha', 'remote-b', { target_project: 'beta' });
  b.transport.inbound = false;
  a.peer.bindingChanged('remote-b');
  const offlineCreate = failed(await a.main('schedule.create', {
    name: '离线未验证', trigger_kind: 'event', source_app: 'remote-b', event_type: 'metrics.exported', prompt: '不应创建',
  }));
  assert.equal(offlineCreate.code, 'INVALID_ARGUMENTS');
  b.transport.inbound = true;
});

test('P1 #4: source_app 为空的事件计划在 peerSummary 冷缓存时仍正常排空并执行排队节点事件', async t => {
  const { a, b } = await pair(t);
  b.transport.upgrade = false;
  a.store.setProjectApps('alpha', ['remote-b', 'schedules']);
  a.store.updateProject('alpha', { auto_run: true });

  ok(await b.user('event.emit', { project: 'beta', event_type: 'sync.done', payload: { step: 0 } }));
  const created = z.object({ schedule: z.object({ id: z.string() }) }).parse(ok(await a.main('schedule.create', {
    name: '不限来源排空测试',
    trigger_kind: 'event',
    event_type: 'sync.done',
    overlap_policy: 'queue_latest',
    prompt: '处理同步完成',
  }))).schedule;

  // 注入两条来自 remote-b 的事件：第一条启动运行，第二条排队为 pending_event_id
  const firstEv = a.store.transaction(() => {
    const res = a.store.events.append('sync.done', { step: 1 }, {
      project: 'alpha', source_app: 'remote-b', origin_node: 'remote-b',
      origin: { caller: 'peer:remote-b', request_id: null, cause_id: null }, at: new Date().toISOString(),
    });
    assert.equal(res.duplicate, false);
    a.mailbox.schedules.receive(res.event);
    return res.event;
  });
  const secondEv = a.store.transaction(() => {
    const res = a.store.events.append('sync.done', { step: 2 }, {
      project: 'alpha', source_app: 'remote-b', origin_node: 'remote-b',
      origin: { caller: 'peer:remote-b', request_id: null, cause_id: null }, at: new Date().toISOString(),
    });
    assert.equal(res.duplicate, false);
    a.mailbox.schedules.receive(res.event);
    return res.event;
  });
  const active1 = a.store.schedules.active(created.id);
  assert.equal(active1?.event_id, firstEv.id);
  assert.equal(a.store.schedules.get(created.id)?.pending_event_id, secondEv.id);

  // 清空 peerSummary 缓存并结单第一条运行，tick() 排空队列时不应误判不可用而丢弃 secondEv
  a.peer.bindingChanged('remote-b');
  assert.equal(a.peer.summary('remote-b'), null);
  a.store.transaction(() => { a.store.schedules.finish(active1!, 'done', 'ok', Date.now()); });
  a.mailbox.schedules.tick();
  const active2 = a.store.schedules.active(created.id);
  assert.equal(active2?.event_id, secondEv.id);
});

test('P1 #5: event.emit 发布的本地自定义事件可被发现并触发事件计划运行', async t => {
  const a = await node(t, 'alpha');
  a.store.setProjectApps('alpha', ['schedules']);
  a.store.updateProject('alpha', { auto_run: true });

  ok(await a.main('event.emit', { event_type: 'build.finished', payload: { id: 'seed' } }));
  const listed = z.object({
    event_types: z.array(z.object({ event_type: z.string(), source_app: z.string().nullable() })),
  }).parse(ok(await a.main('schedule.list', {})));
  assert.ok(listed.event_types.some(e => e.event_type === 'build.finished' && e.source_app === null));

  const created = z.object({ schedule: z.object({ id: z.string() }) }).parse(ok(await a.main('schedule.create', {
    name: '构建完成处理', trigger_kind: 'event', event_type: 'build.finished', prompt: '汇报构建结果',
  }))).schedule;
  assert.equal(a.store.schedules.recent(created.id, 10).length, 0);

  const emitted = z.object({ id: z.string(), duplicate: z.boolean() }).parse(ok(await a.main('event.emit', {
    event_type: 'build.finished', payload: { id: 'live' },
  })));
  assert.equal(emitted.duplicate, false);
  const run = a.store.schedules.active(created.id);
  assert.equal(run?.event_id, emitted.id);
});

test('跨节点协作频道展示名：出站附带 from_channel_name，接收端生成 <channel>(<peer>) 且保持稳定 ID、source 与结果回传', async t => {
  const a = await node(t, 'alpha');
  const b = await node(t, 'beta');
  const grant = b.issue('local');
  const reverseGrant = a.issue('local');
  await a.add('remote-b', [b.origin], grant.key, 'beta', reverseGrant.token.id);
  // 接收端 b 将 a 的入站令牌绑定到本机已认证短别名 mini
  await b.add('mini', [a.origin], reverseGrant.key, 'alpha', grant.token.id);
  b.transport.upgrade = false;

  // 1) 通过 mock HTTP 核实出站 delegate 显式附带 from_channel_name
  const seenBodies: Array<Record<string, unknown>> = [];
  const spy = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const parsed = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
    if (req.url === '/node/v1/delegate') seenBodies.push(parsed);
    const forwarded = await b.post(req.url!, parsed, grant.key);
    res.writeHead(forwarded.status, { 'content-type': 'application/json' });
    res.end(await forwarded.text());
  });
  spy.on('upgrade', (_req, socket) => { socket.end('HTTP/1.1 503 Unavailable\r\nConnection: close\r\n\r\n'); });
  spy.listen(0, '127.0.0.1');
  await once(spy, 'listening');
  t.after(() => spy.close());
  const spyAddr = spy.address();
  assert.ok(spyAddr && typeof spyAddr === 'object');
  const spyOrigin = `http://127.0.0.1:${spyAddr.port}`;
  a.store.updateApp('remote-b', { config: { endpoints: [spyOrigin], inbound_grant: reverseGrant.token.id } });
  a.peer.bindingChanged('remote-b');

  const d = await delegate(a, 'remote-b', 'req-readable-1', '请执行跨节点任务');
  assert.equal(d.accepted, true);
  assert.equal(seenBodies.length, 1);
  assert.equal(seenBodies[0]?.from_channel_name, 'default');

  const ch = collab(b);
  assert.match(ch.id, /^beta-collab-[0-9a-f]{24}$/);
  assert.equal(ch.name, 'default(mini)');
  assert.equal(ch.is_default, false);
  assert.deepEqual(ch.source, { kind: 'peer', peer: 'mini', channel: a.project.channel.id });

  // 2) 结果回传仍经稳定通道 id 正常送达发起端
  const inbox = b.store.inbox(agentAddress('main', ch.id));
  assert.equal(inbox.length, 1);
  assert.ok(inbox[0]?.chain_id);
  await reply(b, ch, '协作完成', inbox[0].chain_id);
  const done = await status(a, 'remote-b', d.delegation_id);
  assert.equal(done.state, 'completed');
  assert.equal(done.result, '协作完成');
});

test('跨节点协作频道展示名：旧版省略回退、清洗截断、同项目重名消歧与旧 collab-<24hex> 自动升级（不覆盖手动改名）', async t => {
  const a = await node(t, 'alpha');
  const b = await node(t, 'beta');
  const grant = b.issue('local');
  const reverseGrant = a.issue('local');
  await b.add('mini', [a.origin], reverseGrant.key, 'alpha', grant.token.id);

  const sendDelegate = async (payload: {
    fromChannel: string;
    fromChannelName?: string;
    requestId: string;
  }) => {
    const res = await b.post('/node/v1/delegate', {
      delegation_id: randomUUID(),
      project: 'beta',
      from: agentAddress('main', payload.fromChannel),
      ...(payload.fromChannelName !== undefined ? { from_channel_name: payload.fromChannelName } : {}),
      body: `任务 ${payload.requestId}`,
      request_id: payload.requestId,
      chain_id: randomUUID(),
      hops: 1,
    }, grant.key);
    assert.equal(res.status, 200);
    return state.parse(await res.json());
  };

  // 1) 旧版发起端省略 from_channel_name -> collab-<hash8>(mini)
  await sendDelegate({ fromChannel: 'ch-legacy', requestId: 'req-legacy-1' });
  const chLegacy = b.store.listChannels('beta').find(c => c.source?.channel === 'ch-legacy');
  assert.ok(chLegacy);
  const legacyHash = /^beta-collab-([0-9a-f]{24})$/.exec(chLegacy.id)?.[1];
  assert.ok(legacyHash);
  assert.equal(chLegacy.name, `collab-${legacyHash.slice(0, 8)}(mini)`);

  // 2) 同项目重名冲突（手动已有 default(mini)，以及两个不同远端频道都叫 default）均生成 <= 64 字符的唯一名称
  ok(await b.user('channel.create', { project: 'beta', name: 'default(mini)' }));
  await sendDelegate({ fromChannel: 'ch-dup-a', fromChannelName: 'default', requestId: 'req-dup-a' });
  await sendDelegate({ fromChannel: 'ch-dup-b', fromChannelName: 'default', requestId: 'req-dup-b' });
  const chDupA = b.store.listChannels('beta').find(c => c.source?.channel === 'ch-dup-a');
  const chDupB = b.store.listChannels('beta').find(c => c.source?.channel === 'ch-dup-b');
  assert.ok(chDupA && chDupB);
  const hashA = /^beta-collab-([0-9a-f]{24})$/.exec(chDupA.id)![1]!;
  const hashB = /^beta-collab-([0-9a-f]{24})$/.exec(chDupB.id)![1]!;
  assert.equal(chDupA.name, `default-${hashA.slice(0, 4)}(mini)`);
  assert.equal(chDupB.name, `default-${hashB.slice(0, 4)}(mini)`);
  assert.notEqual(chDupA.name, chDupB.name);
  assert.ok(chDupA.name.length <= 64 && chDupB.name.length <= 64);

  // 3) 长名称、空白、控制字符与 HTML 特殊字符安全清洗且 <= 64 字符
  await sendDelegate({ fromChannel: 'ch-dirty', fromChannelName: '  <script>Alert(1)</script>\x00\x07\t需求 讨论  ', requestId: 'req-dirty' });
  const chDirty = b.store.listChannels('beta').find(c => c.source?.channel === 'ch-dirty');
  assert.ok(chDirty);
  assert.ok(chDirty.name.endsWith('(mini)'));
  assert.ok(chDirty.name.length <= 64);
  assert.ok(!/[<>'"`&/\\\p{Cc}\p{Cf}\s]/u.test(chDirty.name));
  assert.ok(chDirty.name.includes('需求-讨论'));

  await sendDelegate({ fromChannel: 'ch-blank', fromChannelName: '\x00\t <>  ', requestId: 'req-blank' });
  const chBlank = b.store.listChannels('beta').find(c => c.source?.channel === 'ch-blank');
  assert.ok(chBlank);
  const blankHash = /^beta-collab-([0-9a-f]{24})$/.exec(chBlank.id)![1]!;
  assert.equal(chBlank.name, `collab-${blankHash.slice(0, 8)}(mini)`);

  await sendDelegate({ fromChannel: 'ch-long', fromChannelName: 'Very-Long-Channel-Name-'.repeat(5), requestId: 'req-long' });
  const chLong = b.store.listChannels('beta').find(c => c.source?.channel === 'ch-long');
  assert.ok(chLong);
  assert.ok(chLong.name.endsWith('(mini)'));
  assert.ok(chLong.name.length <= 64);
  assert.ok(!chLong.name.includes('-(mini)'));

  // 4) 既有旧 collab-<24hex> 频道在下次委派时自动升级为可读名并广播 channel.updated；非旧名/手动改名不再覆盖也不广播 channel.updated
  const channelUpdatedEvents: Array<{ type: string; channel: Record<string, unknown> }> = [];
  const origPush = b.daemon.sockets.push;
  b.daemon.sockets.push = (text, visible) => {
    if (visible(admin)) {
      const parsed = JSON.parse(text) as { type?: string; channel?: Record<string, unknown> };
      if (parsed.type === 'channel.updated' && parsed.channel) {
        channelUpdatedEvents.push({ type: parsed.type, channel: parsed.channel });
      }
    }
    return origPush(text, visible);
  };

  const dFirst = await sendDelegate({ fromChannel: 'ch-upgrade', requestId: 'req-upg-seed' });
  const chUpgrade = b.store.listChannels('beta').find(c => c.source?.channel === 'ch-upgrade');
  assert.ok(chUpgrade);
  assert.equal(channelUpdatedEvents.length, 0);
  const upgradeHash = /^beta-collab-([0-9a-f]{24})$/.exec(chUpgrade.id)![1]!;
  // 模拟存量旧库里的 collab-<24hex> 名称，并先结束上一轮委派以便复用
  const seedInbox = b.store.inbox(agentAddress('main', chUpgrade.id));
  assert.ok(seedInbox[0]?.chain_id);
  await reply(b, chUpgrade, 'seed done', seedInbox[0].chain_id);
  b.store.updateChannel(chUpgrade.id, { name: `collab-${upgradeHash}` });
  assert.equal(b.store.getChannel(chUpgrade.id)?.name, `collab-${upgradeHash}`);

  const dSecond = await sendDelegate({ fromChannel: 'ch-upgrade', fromChannelName: 'ops', requestId: 'req-upg-2' });
  assert.notEqual(dSecond.delegation_id, dFirst.delegation_id);
  const upgraded = b.store.getChannel(chUpgrade.id);
  assert.equal(upgraded?.id, chUpgrade.id);
  assert.equal(upgraded?.name, 'ops(mini)');
  assert.deepEqual(upgraded?.source, { kind: 'peer', peer: 'mini', channel: 'ch-upgrade' });
  assert.deepEqual(channelUpdatedEvents, [{ type: 'channel.updated', channel: { ...upgraded, apps: {} } }]);

  // 结束第二轮并手动改名后，再收到新委派不得覆盖用户的手动改名，也不广播 channel.updated
  const secondInbox = b.store.inbox(agentAddress('main', chUpgrade.id));
  const secondMsg = secondInbox.find(m => m.peer_run_id === dSecond.delegation_id);
  assert.ok(secondMsg?.chain_id);
  await reply(b, chUpgrade, 'second done', secondMsg.chain_id);
  ok(await b.user('channel.update', { id: chUpgrade.id, name: '手工命名频道' }));
  channelUpdatedEvents.length = 0;
  await sendDelegate({ fromChannel: 'ch-upgrade', fromChannelName: 'ops-v2', requestId: 'req-upg-3' });
  assert.equal(b.store.getChannel(chUpgrade.id)?.name, '手工命名频道');
  assert.equal(channelUpdatedEvents.length, 0);
});

test('peer.complete 契约：非协作频道与无活跃委派报错；协作频道本地发言不误完成活跃委派', async t => {
  const { a, b } = await pair(t, 'local');
  // 非协作频道调用 peer.complete 返回 INVALID_ARGUMENTS
  assert.equal(failed(await b.main('peer.complete', { result: '非协作频道' })).code, 'INVALID_ARGUMENTS');

  const first = await delegate(a, 'remote-b', '第一轮委派任务');
  const channel = collab(b);
  const mainAddr = agentAddress('main', channel.id);
  const mainCollab = callAs(b.daemon.catalog, mainAddr);
  const firstInbound = b.store.inbox(mainAddr).find(m => m.peer_run_id === first.delegation_id);
  assert.ok(firstInbound?.chain_id);
  assert.equal(firstInbound.peer_run_id, first.delegation_id);

  // 1) 活动委派进行中，协作频道收到本地用户 [视图操作] 消息及 main 本地频道发言，均不得完成活动委派
  const posted = z.object({ id: z.number(), chain_id: z.string() }).parse(ok(await b.user('channel.post', { channel: channel.id, body: '[视图操作] 刷新面板' })));
  assert.equal(b.store.get(posted.id)?.peer_run_id, null);
  const localReply = z.object({ id: z.number() }).parse(ok(await mainCollab('channel.post', { channel: channel.id, body: '本地视图已刷新' })));
  assert.equal(b.store.get(localReply.id)?.peer_run_id, null);
  assert.equal(b.store.peerRuns.get(first.delegation_id)?.state, 'running');

  // 2) 调用 peer.complete 显式完成第一轮委派
  const completed = z.object({ delegation_id: z.string(), state: z.literal('completed') }).parse(
    ok(await mainCollab('peer.complete', { result: '第一轮真实结果' })),
  );
  assert.equal(completed.delegation_id, first.delegation_id);
  const firstDone = await status(a, 'remote-b', first.delegation_id);
  assert.equal(firstDone.state, 'completed');
  assert.equal(firstDone.result, '第一轮真实结果');

  // 无活动委派时再次调用 peer.complete 返回 NOT_FOUND
  assert.equal(failed(await mainCollab('peer.complete', { result: '重复完成' })).code, 'NOT_FOUND');

  // 3) 取消第二轮后无活跃委派，peer.complete 返回 NOT_FOUND；开启第三轮后再完成
  const second = await delegate(a, 'remote-b', '第二轮委派任务');
  ok(await a.main('peer.cancel', { host: 'remote-b', delegation_id: second.delegation_id }));
  assert.equal(b.store.peerRuns.get(second.delegation_id)?.state, 'cancelled');
  assert.equal(failed(await mainCollab('peer.complete', { result: '已取消委派' })).code, 'NOT_FOUND');

  const third = await delegate(a, 'remote-b', '第三轮委派任务');
  await reply(b, channel, '第三轮真实结果', '');
  const thirdDone = await status(a, 'remote-b', third.delegation_id);
  assert.equal(thirdDone.state, 'completed');
  assert.equal(thirdDone.result, '第三轮真实结果');
});

test('Peer 代理产物大小上限默认 100 MiB 且随配置动态抬升（下限不低于 100 MiB）', async t => {
  const a = await node(t, 'alpha');
  assert.equal(a.peer.maxArtifactSize(), 100 * 1024 * 1024);
  setMaxUploadMb(a.store, 256);
  assert.equal(a.peer.maxArtifactSize(), 256 * 1024 * 1024);
  setMaxUploadMb(a.store, 10);
  assert.equal(a.peer.maxArtifactSize(), 100 * 1024 * 1024);
});

test('跨节点受限委派：非 owner 触发委派在对端保持受限身份、允许 peer.complete、对端事件带受限标记且不兼容旧节点 fail-closed', async t => {
  const { a, b, grant } = await pair(t, 'auto');
  // 1) discover 广播 restricted_delegation 能力
  const disc = await a.peer.discover('remote-b');
  assert.ok(disc.capabilities?.includes('restricted_delegation'), '新节点 discover 须声明 restricted_delegation 能力');

  // 在 node a 上创建普通成员 alice 并授予 peer 权限，模拟 main 在 alice 触发的轮次里委派给 remote-b
  const nowIso = new Date().toISOString();
  a.store.addUser({
    id: 'alice', account: 'alice', display_name: 'Alice', role: 'member', status: 'active',
    password_hash: 'h', external_ids: {}, created_at: nowIso, updated_at: nowIso,
  });
  a.store.addChannelMember(a.project.channel.id, 'alice', 'admin', nowIso);
  a.store.addRule({
    scope: 'project', project: a.project.project.id, cmd: '*', target_id: null,
    grantee_type: 'user', grantee_id: 'alice', app: 'peer', source: 'pregrant',
    created_from: null, created_at: nowIso, expires_at: null,
  });

  const mainA = agentAddress('main', a.project.channel.id);
  const turnA = a.store.addTurn({ address: mainA, message_ids: [1], started_at: nowIso, triggered_by: 'alice' });
  try {
    const res = await delegate(a, 'remote-b', 'restricted-del-1', '请帮我查状态');
    assert.equal(res.accepted, true);
    const chB = collab(b);
    const runB = b.store.peerRuns.get(res.delegation_id);
    assert.equal(runB?.triggered_by, '__restricted__', '对端 peer_run 必须落为 __restricted__');
    const mainBAddr = agentAddress('main', chB.id);
    const inbound = b.store.inbox(mainBAddr).find(m => m.peer_run_id === res.delegation_id);
    assert.equal(inbound?.triggered_by, '__restricted__', '对端入站消息必须携带 __restricted__');

    // 同一 request_id 以不同受限等级重试必须被拒绝（防止用已接受的受限/非受限委派互顶）
    const retryConflict = await b.post('/node/v1/delegate', {
      delegation_id: res.delegation_id,
      project: 'beta',
      from: a.project.channel.id,
      body: '请帮我查状态',
      request_id: 'restricted-del-1',
      chain_id: inbound!.chain_id ?? randomUUID(),
      hops: 1,
      restricted: false,
    }, grant.key);
    assert.equal(retryConflict.status, 403, '同一 request_id 试图改变 restricted 标志必须返回 403 拒绝');

    // 对端在受限轮次中：peer.complete 可直接执行，但 ownerOnly 命令被拦截
    const turnB = b.store.addTurn({ address: mainBAddr, message_ids: [inbound!.id], started_at: nowIso, triggered_by: '__restricted__' });
    try {
      const mainB = callAs(b.daemon.catalog, mainBAddr);
      assert.equal(failed(await mainB('node_token.create', { name: 'evil', projects: ['beta'] })).code, 'NOT_FOUND');
      const completed = z.object({ delegation_id: z.string(), state: z.literal('completed') }).parse(
        ok(await mainB('peer.complete', { result: '受限委派已完成' })),
      );
      assert.equal(completed.delegation_id, res.delegation_id);
    } finally {
      b.store.finishTurn(turnB.id, { finished_at: new Date().toISOString(), outcome: 'completed', usage: null, error: null });
    }

    // 2) 对端拉取事件时，非 owner 触发的事件须带 restricted: true
    const ev = b.store.transaction(() => b.store.events.append('custom.note', { triggered_by: 'admin', text: 'spoof' }, {
      origin: { caller: 'user:alice', request_id: null, cause_id: null }, project: 'beta', triggered_by: 'alice', at: nowIso,
    }));
    assert.ok(ev.event);
    const evResp = await b.post('/node/v1/events', { project: 'beta', after: 0, limit: 10 }, grant.key);
    assert.equal(evResp.status, 200);
    const evPage = await evResp.json() as { events: { id: string; restricted?: boolean }[] };
    const foundEv = evPage.events.find(e => e.id === ev.event!.id);
    assert.equal(foundEv?.restricted, true, '非 owner 产生的事件对外暴露须带 restricted=true');

    // 3) 不声明 restricted_delegation 能力的旧节点：非 owner 委派必须 fail-closed 拒绝，owner 仍可委派
    const legacyServer = createServer((req, res) => {
      if (req.url === '/node/v1/discover') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ node_id: 'legacy-node-1', projects: [{ id: 'legacy', name: 'legacy', apps: [], events: [] }] }));
        return;
      }
      if (req.url === '/node/v1/delegate') {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(Buffer.from(chunk)));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { delegation_id: string };
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ delegation_id: parsed.delegation_id, run_id: parsed.delegation_id, state: 'running', accepted: true }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    legacyServer.listen(0, '127.0.0.1');
    await once(legacyServer, 'listening');
    t.after(() => legacyServer.close());
    const lAddr = legacyServer.address();
    assert.ok(lAddr && typeof lAddr === 'object');
    await a.add('legacy-peer', [`http://127.0.0.1:${lAddr.port}`], 'legacy-secret', 'legacy');
    const legacyFail = failed(await a.main('peer.delegate', { host: 'legacy-peer', body: '试探旧节点' }, 'legacy-restricted-1'));
    assert.equal(legacyFail.code, 'FORBIDDEN', '不支持 restricted_delegation 的旧节点须对非 owner 委派 fail-closed');
  } finally {
    a.store.finishTurn(turnA.id, { finished_at: new Date().toISOString(), outcome: 'completed', usage: null, error: null });
  }
  // owner（无非 owner triggered_by）仍可向旧节点委派
  const ownerLegacy = state.parse(ok(await a.main('peer.delegate', { host: 'legacy-peer', body: 'owner 委派' }, 'legacy-owner-1')));
  assert.equal(ownerLegacy.accepted, true);
});
