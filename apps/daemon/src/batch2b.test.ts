import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { openAgentConfig } from './agent-config.ts';
import { createApps } from './apps.ts';
import { artifactPath } from './artifact.ts';
import { createAuth, openPasswords } from './auth.ts';
import { createConnectors, registerConnectors, type Connector, type CmdSnapshot, type Manifest } from './connector.ts';
import { validateGrepRegex } from './fs.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { registerManageCmds } from './manage.ts';
import { openAgentModels } from './agent-models.ts';
import { openProviders } from './ai-provider.ts';
import { buildAppIndex } from './prompt-context.ts';
import { createRunner, createTurns, type RunnerContainers, type TurnRequest } from './runner.ts';
import { createShell } from './shell.ts';
import { openStore } from './store.ts';
import { enlistAgent } from './worker.ts';
import { callAs, failed, ok } from './testing.ts';

const AT = '2026-12-06T10:00:00.000Z';
const USER = 'user:admin';

function setupWorld(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-b2b-'));
  const store = openStore(join(dir, 'octopus.sqlite'));
  const passwords = openPasswords(dir);
  const auth = createAuth({ passwords });
  const providers = openProviders(dir);
  const models = openAgentModels(dir, providers);
  const config = openAgentConfig(dir, models, store);
  const turns = createTurns(store);
  const mailbox = createMailbox({ store, turns });
  const daemon = createDaemon({ auth, mailbox, turns });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, passwords, auth, providers, models, config, turns, mailbox, daemon };
}

test('channel.delete 与 project.delete：保护内置项目与 default 频道，释放资源并级联清理数据库，支持 HTTP DELETE 路由', async t => {
  const w = setupWorld(t);
  const removedDesktops: string[] = [];
  const removedShared: string[] = [];
  const endedShells: string[] = [];
  const closedBrowsers: string[] = [];
  const killedAgents: string[] = [];
  const removedVolumes: string[] = [];

  w.store.addProject({ id: 'octopus', name: 'octopus', kind: 'internal', auto_run: true, created_at: AT });
  w.store.addChannel({ id: 'ch-sys', project: 'octopus', name: 'default', created_at: AT });
  w.store.addChannel({ id: 'ch-default', project: 'p1', name: 'default', created_at: AT });
  w.store.addChannel({ id: 'ch-work', project: 'p1', name: 'work', created_at: AT });
  enlistAgent(w.store, 'w1.ch-work.local', { grants: ['fs', 'shell'] });
  enlistAgent(w.store, 'w2.ch-default.local', { grants: ['fs'] });
  w.store.insert({
    project: 'p1', channel: 'ch-work', kind: 'message', from: USER, to: 'chat.ch-work.local',
    body: 'hello', status: 'queued', hops: 0, chain_id: 'c1', request_id: null, created_at: AT,
  });

  const artifactsDir = join(w.dir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  const chArtifactFile = 'a1b2c3d4e5f60708';
  const projArtifactFile = '1122334455667788';
  writeFileSync(artifactPath(artifactsDir, chArtifactFile), 'channel-file');
  writeFileSync(artifactPath(artifactsDir, projArtifactFile), 'project-file');
  w.store.addArtifact({
    ref: `artifact:${chArtifactFile}`, file: chArtifactFile, project: 'p1', channel: 'ch-work',
    name: 'ch.txt', size: 12, saved_by: 'w1.ch-work.local', saved_at: AT,
  });
  w.store.addArtifact({
    ref: `artifact:${projArtifactFile}`, file: projArtifactFile, project: 'p1', channel: 'ch-default',
    name: 'proj.txt', size: 12, saved_by: 'w2.ch-default.local', saved_at: AT,
  });
  // 为 ch-work 和 p1 写入 project_event_subscriptions 与 event_deliveries
  const subCh = w.store.events.subscribeProject(USER, { project_id: 'p1', channel_id: 'ch-work', event_type: 'test.ev', target_role: 'chat', enabled: true });
  const subP1 = w.store.events.subscribeProject(USER, { project_id: 'p1', channel_id: 'ch-default', event_type: 'test.ev', target_role: 'chat', enabled: true });
  w.store.transaction(() => {
    const evRes = w.store.events.append('test.ev', {}, { project: 'p1', channel: 'ch-work', origin: { caller: USER, request_id: null, cause_id: null }, at: AT });
    assert.ok('event' in evRes && evRes.event);
    w.store.events.reserve(evRes.event.id, subCh.id, 'chat.ch-work.local', 'handle');
    w.store.events.reserve(evRes.event.id, subP1.id, 'chat.ch-default.local', 'handle');
  });

  registerManageCmds(w.daemon.register, w.store, {
    list: async () => [],
    remove: async id => { removedDesktops.push(id); return true; },
    removeWorkspace: async () => {},
    removeProjectShared: async project => { removedShared.push(project); },
    restart: async id => ({ id, name: `n-${id}`, container_id: `cid-${id}` }),
    health: async id => ({ id, status: 'missing', healthy: false }),
  }, w.config, w.daemon.sockets, {
    mailbox: w.mailbox,
    shell: { end: async addr => { endedShells.push(addr); } },
    browser: { closeFor: async addr => { closedBrowsers.push(addr); } },
    daemon: w.daemon,
    artifacts: artifactsDir,
    turns: {
      kill: async addr => { killedAgents.push(addr); },
      removeVolume: async addr => { removedVolumes.push(addr); },
    },
  });

  const user = callAs(w.daemon.catalog, USER);
  // 非 user 不可见 channel.delete / project.delete
  assert.equal(failed(await callAs(w.daemon.catalog, 'main.ch-work.local')('channel.delete', { id: 'ch-work' })).code, 'NOT_FOUND');
  assert.equal(failed(await callAs(w.daemon.catalog, 'main.ch-work.local')('project.delete', { id: 'p1' })).code, 'NOT_FOUND');

  // 保护 default 频道与内置 octopus 项目
  assert.equal(failed(await user('channel.delete', { id: 'ch-default' })).code, 'FORBIDDEN');
  assert.equal(failed(await user('project.delete', { id: 'octopus' })).code, 'FORBIDDEN');

  // 启动 HTTP 服务测试 DELETE /api/channels/:id 与 DELETE /api/projects/:id
  await new Promise<void>(resolve => w.daemon.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { w.daemon.server.closeAllConnections(); w.daemon.server.close(() => resolve()); }));
  const port = (w.daemon.server.address() as AddressInfo).port;
  await w.auth.setPassword('admin', 'secret-pass-1');
  const login = await w.auth.login('admin', 'secret-pass-1');
  assert.ok('session' in login, JSON.stringify(login));
  const userCookie = `octopus_session=${login.session}`;
  const agentToken = w.daemon.agents.issue('main.ch-work.local');

  // Agent token 拒绝调用 DELETE
  const forbiddenRes = await fetch(`http://127.0.0.1:${port}/api/channels/ch-work`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${agentToken}` },
  });
  assert.equal(forbiddenRes.status, 403);

  // 跨源 Origin 拒绝调用 DELETE
  const crossOriginRes = await fetch(`http://127.0.0.1:${port}/api/channels/ch-work`, {
    method: 'DELETE',
    headers: { cookie: userCookie, origin: 'https://evil.example' },
  });
  assert.equal(crossOriginRes.status, 403);

  // 删除普通频道 ch-work
  const delChRes = await fetch(`http://127.0.0.1:${port}/api/channels/ch-work`, {
    method: 'DELETE',
    headers: { cookie: userCookie },
  });
  assert.equal(delChRes.status, 200);
  const delChBody = z.object({ result: z.object({ deleted: z.boolean(), id: z.string(), project: z.string() }) }).parse(await delChRes.json());
  assert.deepEqual(delChBody.result, { deleted: true, id: 'ch-work', project: 'p1' });
  assert.equal(w.store.getChannel('ch-work'), undefined);
  assert.ok(killedAgents.includes('w1.ch-work.local'));
  assert.ok(killedAgents.includes('chat.ch-work.local'));
  assert.ok(killedAgents.includes('main.ch-work.local'));
  assert.ok(removedVolumes.includes('w1.ch-work.local'));
  assert.ok(removedVolumes.includes('chat.ch-work.local'));
  assert.ok(removedVolumes.includes('main.ch-work.local'));
  assert.ok(endedShells.includes('w1.ch-work.local'));
  assert.ok(closedBrowsers.includes('w1.ch-work.local'));
  assert.ok(removedDesktops.includes('w1.ch-work'));
  assert.equal(existsSync(artifactPath(artifactsDir, chArtifactFile)), false);
  assert.equal(existsSync(artifactPath(artifactsDir, projArtifactFile)), true);
  assert.equal(w.store.events.listOwned(USER).some(s => s.id === subCh.id), false);
  assert.equal(w.store.events.listOwned(USER).some(s => s.id === subP1.id), true);
  assert.equal(w.store.events.pending('chat.ch-work.local', 10).length, 0);

  // 删除项目 p1（连同 default 频道、物理产物、项目事件订阅与共享卷一并清理）
  const delProjRes = await fetch(`http://127.0.0.1:${port}/api/projects/p1`, {
    method: 'DELETE',
    headers: { cookie: userCookie },
  });
  assert.equal(delProjRes.status, 200);
  const delProjBody = z.object({ result: z.object({ deleted: z.boolean(), id: z.string(), deleted_channels: z.array(z.string()) }) }).parse(await delProjRes.json());
  assert.deepEqual(delProjBody.result, { deleted: true, id: 'p1', deleted_channels: ['ch-default'] });
  assert.equal(w.store.getProject('p1'), undefined);
  assert.equal(w.store.getChannel('ch-default'), undefined);
  assert.ok(removedDesktops.includes('w2.ch-default'));
  assert.deepEqual(removedShared, ['p1']);
  assert.equal(existsSync(artifactPath(artifactsDir, projArtifactFile)), false);
  assert.equal(w.store.events.listOwned(USER).some(s => s.id === subP1.id), false);
  assert.equal(w.store.events.pending('chat.ch-default.local', 10).length, 0);
});

test('desktop.health / desktop.restart / desktop.recycle：命令权限、项目隔离、运行中/待审批/有信箱消息拒绝回收', async t => {
  const w = setupWorld(t);
  w.store.addChannel({ id: 'ch1', project: 'p1', name: 'ch1', created_at: AT });
  w.store.addChannel({ id: 'ch2', project: 'p2', name: 'ch2', created_at: AT });
  w.store.updateProject('p1', { auto_run: true });
  enlistAgent(w.store, 'w1.ch1.local', { grants: ['fs'] });
  enlistAgent(w.store, 'w1.ch2.local', { grants: ['fs'] });

  let restarted = 0;
  let recycled = 0;
  registerManageCmds(w.daemon.register, w.store, {
    list: async () => [{ id: 'w1.ch1', name: 'oct-w1', container_id: 'cid-1', database: w.store.instanceId, status: 'running', channel: 'ch1', owner: 'w1.ch1.local' }],
    remove: async () => { recycled++; return true; },
    removeWorkspace: async () => {},
    restart: async id => { restarted++; return { id, name: 'oct-w1', container_id: 'cid-1' }; },
    health: async id => ({ id, status: 'running', healthy: true }),
  }, w.config, w.daemon.sockets);

  const user = callAs(w.daemon.catalog, USER);
  const mainP1 = callAs(w.daemon.catalog, 'main.ch1.local');
  const mainP2 = callAs(w.daemon.catalog, 'main.ch2.local');

  // 健康检查
  const h = z.object({ id: z.string(), status: z.string(), healthy: z.boolean() }).parse(ok(await mainP1('desktop.health', { id: 'w1.ch1' })));
  assert.deepEqual(h, { id: 'w1.ch1', status: 'running', healthy: true });
  // 跨项目拒绝
  assert.equal(failed(await mainP2('desktop.health', { id: 'w1.ch1' })).code, 'INVALID_ARGUMENTS');

  // 有未结束轮次时拒绝 recycle
  const openTurn = w.store.addTurn({ address: 'w1.ch1.local', message_ids: [], started_at: AT });
  const refused = failed(await user('desktop.recycle', { id: 'w1.ch1' }));
  assert.equal(refused.code, 'CONFLICT');
  assert.match(refused.message, /正在执行任务/);
  assert.equal(recycled, 0);

  // restart 正常工作
  ok(await user('desktop.restart', { id: 'w1.ch1' }));
  assert.equal(restarted, 1);

  // 轮次结束后，若存在 waiting 待审批请求仍拒绝 recycle
  w.store.finishTurn(openTurn.id, { finished_at: AT, outcome: 'completed', usage: null, error: null });
  const waitingCall = w.store.insert({
    project: 'p1', channel: 'ch1', kind: 'call', from: 'w1.ch1.local', to: 'daemon',
    body: '{}', status: 'done', hops: 0, chain_id: null, request_id: 'req-wait-1',
    created_at: AT, cmd: 'shell.exec', target: 'local', state: 'waiting',
  });
  const refusedWait = failed(await user('desktop.recycle', { id: 'w1.ch1' }));
  assert.equal(refusedWait.code, 'CONFLICT');
  assert.match(refusedWait.message, /待审批/);
  assert.equal(recycled, 0);
  w.store.finishCall(waitingCall.id, { state: 'result', outcome: 'rejected', finished_at: AT });

  // 若信箱存在 queued 消息也拒绝 recycle
  const queuedMsg = w.store.insert({
    project: 'p1', channel: 'ch1', kind: 'message', from: 'main.ch1.local', to: 'w1.ch1.local',
    body: 'pending task', status: 'queued', hops: 1, chain_id: 'c-q', request_id: null, created_at: AT,
  });
  const refusedInbox = failed(await user('desktop.recycle', { id: 'w1.ch1' }));
  assert.equal(refusedInbox.code, 'CONFLICT');
  assert.match(refusedInbox.message, /信箱/);
  assert.equal(recycled, 0);
  w.store.update(queuedMsg.id, { status: 'done' });

  // 全部清空后允许 recycle（复用 desktops.remove）
  const rec = z.object({ id: z.string(), recycled: z.boolean() }).parse(ok(await user('desktop.recycle', { id: 'w1.ch1' })));
  assert.deepEqual(rec, { id: 'w1.ch1', recycled: true });
  assert.equal(recycled, 1);
});

test('history.chain_stats：按链路聚合轮数与 token（兼容 Claude 与 Agy/Codex 字段，缺失返回 null）并校验范围', async t => {
  const w = setupWorld(t);
  w.store.addChannel({ id: 'ch1', project: 'p1', name: 'ch1', created_at: AT });
  w.store.addChannel({ id: 'ch2', project: 'p2', name: 'ch2', created_at: AT });

  const m1 = w.store.insert({
    project: 'p1', channel: 'ch1', kind: 'message', from: USER, to: 'chat.ch1.local',
    body: 'start', status: 'done', hops: 0, chain_id: 'chain-1', request_id: null, created_at: AT,
  });
  const m2 = w.store.insert({
    project: 'p1', channel: 'ch1', kind: 'message', from: 'chat.ch1.local', to: 'main.ch1.local',
    body: 'delegate', status: 'done', hops: 1, chain_id: 'chain-1', request_id: null, created_at: AT,
  });

  // Turn 1: Claude 风格 usage (input_tokens / output_tokens) + 元数据与阶段时间戳
  const t1 = w.store.addTurn({ address: 'chat.ch1.local', message_ids: [m1.id], started_at: '2026-12-06T10:00:00.000Z' });
  w.store.setTurnMeta(t1.id, { provider_id: 'claude', model: 'claude-sonnet', effort: 'low' });
  w.store.markReady(t1.id, '2026-12-06T10:00:00.200Z');
  w.store.markFirstDelta(t1.id, '2026-12-06T10:00:00.600Z');
  w.store.markFirstCall(t1.id, '2026-12-06T10:00:00.800Z');
  w.store.finishTurn(t1.id, {
    outcome: 'completed',
    finished_at: '2026-12-06T10:00:01.500Z',
    usage: JSON.stringify({ num_turns: 2, usage: { input_tokens: 100, output_tokens: 40 } }),
    error: null,
  });

  // Turn 2: Agy/Codex 风格 usage (inputTokens / outputTokens)
  const t2 = w.store.addTurn({ address: 'main.ch1.local', message_ids: [m2.id], started_at: '2026-12-06T10:00:02.000Z' });
  w.store.setTurnMeta(t2.id, { provider_id: 'codex', model: 'gpt-5', effort: 'high' });
  w.store.markReady(t2.id, '2026-12-06T10:00:02.300Z');
  w.store.markFirstDelta(t2.id, '2026-12-06T10:00:02.900Z');
  w.store.finishTurn(t2.id, {
    outcome: 'completed',
    finished_at: '2026-12-06T10:00:04.000Z',
    usage: JSON.stringify({ num_turns: 3, usage: { inputTokens: 250, outputTokens: 60 } }),
    error: null,
  });

  const stats = z.object({
    chain_id: z.string(),
    turns: z.number(),
    completed_turns: z.number(),
    model_turns: z.number().nullable(),
    input_tokens: z.number().nullable(),
    output_tokens: z.number().nullable(),
    duration_ms: z.number().nullable(),
    by_agent: z.array(z.object({
      address: z.string(),
      role: z.string().nullable(),
      provider_id: z.string().nullable(),
      model: z.string().nullable(),
      effort: z.string().nullable(),
      turns: z.number(),
      ready_ms: z.number().nullable(),
      first_delta_ms: z.number().nullable(),
      first_call_ms: z.number().nullable(),
      duration_ms: z.number().nullable(),
    })),
    by_role: z.array(z.object({ role: z.string(), turns: z.number(), duration_ms: z.number().nullable() })),
    turn_details: z.array(z.object({
      id: z.number(),
      provider_id: z.string().nullable(),
      model: z.string().nullable(),
      effort: z.string().nullable(),
      ready_ms: z.number().nullable(),
      first_delta_ms: z.number().nullable(),
      first_call_ms: z.number().nullable(),
      duration_ms: z.number().nullable(),
      usage: z.record(z.string(), z.unknown()).nullable(),
    })),
  }).parse(ok(await callAs(w.daemon.catalog, 'main.ch1.local')('history.chain_stats', { chain_id: 'chain-1' })));

  assert.equal(stats.turns, 2);
  assert.equal(stats.completed_turns, 2);
  assert.equal(stats.model_turns, 5);
  assert.equal(stats.input_tokens, 350);
  assert.equal(stats.output_tokens, 100);
  assert.equal(stats.duration_ms, 3500);
  assert.equal(stats.by_agent.length, 2);
  assert.equal(stats.by_role.length, 2);
  assert.equal(stats.turn_details.length, 2);
  assert.equal(stats.turn_details[0].provider_id, 'claude');
  assert.equal(stats.turn_details[0].model, 'claude-sonnet');
  assert.equal(stats.turn_details[0].effort, 'low');
  assert.equal(stats.turn_details[0].ready_ms, 200);
  assert.equal(stats.turn_details[0].first_delta_ms, 600);
  assert.equal(stats.turn_details[0].first_call_ms, 800);
  assert.equal(stats.turn_details[0].duration_ms, 1500);
  assert.deepEqual(stats.turn_details[0].usage, { input_tokens: 100, output_tokens: 40 });
  assert.equal(stats.turn_details[1].ready_ms, 300);
  assert.equal(stats.turn_details[1].first_delta_ms, 900);
  assert.equal(stats.turn_details[1].first_call_ms, null);
  assert.equal(stats.turn_details[1].duration_ms, 2000);

  // 无 usage 时返回 null 而不是伪造 0
  const mNoUsage = w.store.insert({
    project: 'p1', channel: 'ch1', kind: 'message', from: USER, to: 'chat.ch1.local',
    body: 'no usage', status: 'done', hops: 0, chain_id: 'chain-empty-usage', request_id: null, created_at: AT,
  });
  const t3 = w.store.addTurn({ address: 'chat.ch1.local', message_ids: [mNoUsage.id], started_at: AT });
  w.store.finishTurn(t3.id, { outcome: 'completed', finished_at: AT, usage: null, error: null });
  const emptyStats = w.store.chainStats('chain-empty-usage');
  assert.equal(emptyStats.turns, 1);
  assert.equal(emptyStats.input_tokens, null);
  assert.equal(emptyStats.output_tokens, null);

  // 跨项目不可查
  assert.equal(failed(await callAs(w.daemon.catalog, 'main.ch2.local')('history.chain_stats', { chain_id: 'chain-1' })).code, 'INVALID_ARGUMENTS');
});

test('Progress Heartbeat：长静默轮次定时推送脱敏 heartbeat，且 agent.progress 主动汇报不刷屏聊天消息', async t => {
  const w = setupWorld(t);
  w.store.addChannel({ id: 'ch1', project: 'p1', name: 'ch1', created_at: AT });
  w.store.updateProject('p1', { auto_run: true });
  // 配置一个可用的 provider 和默认模型，确保 worker 能进入 runner
  w.providers.repository.save({
    id: 'prov', name: 'Claude', api: 'anthropic', base_url: 'http://127.0.0.1:1',
    models: ['sonnet'], default_model: 'sonnet', status: 'unchecked', checked_at: null, error: null,
  });
  w.providers.keys.write('prov', 'sk-test');
  const firstRef = w.models.refs()[0];
  assert.ok(firstRef);
  w.models.setWorkers([firstRef]);
  enlistAgent(w.store, 'w1.ch1.local', { grants: [], model: firstRef });

  const pushed: Array<Record<string, unknown>> = [];
  const origPush = w.daemon.sockets.push.bind(w.daemon.sockets);
  w.daemon.sockets.push = (data, filter) => {
    try { pushed.push(JSON.parse(data) as Record<string, unknown>); } catch { /* ignore */ }
    origPush(data, filter);
  };

  let finishTurnRun: (() => void) | undefined;
  const containers: RunnerContainers = {
    async start(_req: TurnRequest) {
      await new Promise<void>(resolve => { finishTurnRun = resolve; });
      return { code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', result: 'done' }), stderr: '' };
    },
    async kill() { finishTurnRun?.(); },
    async removeVolume() {},
    async sweep() {},
  };

  const shell = createShell({
    store: w.store,
    desktops: {
      ensure: async () => ({ id: 'w1.ch1', name: 'd', container_id: 'c' }),
      exec: () => { throw new Error('unused'); },
      list: async () => [],
    },
  });
  const runner = createRunner({
    store: w.store,
    daemon: w.daemon,
    mailbox: w.mailbox,
    turns: w.turns,
    models: w.models,
    providers: w.providers.repository,
    config: w.config,
    runtimes: { claude: containers },
    shell,
    url: () => 'http://127.0.0.1:1/mcp',
    scanMs: 10,
    coalesceMs: 0,
    heartbeatMs: 35,
  });
  runner.register(w.daemon.register);
  await runner.start();
  t.after(() => runner.stop());

  w.store.insert({
    project: 'p1', channel: 'ch1', kind: 'message', from: 'main.ch1.local', to: 'w1.ch1.local',
    body: 'long silent work', status: 'queued', hops: 1, chain_id: 'hb-1', request_id: null, created_at: AT,
  });
  runner.wake('w1.ch1.local');
  await new Promise(resolve => setTimeout(resolve, 140));

  // 显式调用 agent.progress 推送脱敏进度，且不写入聊天消息表
  const beforeMsgs = w.store.search({ project: 'p1' }, { kind: 'message' }, { limit: 100, offset: 0, order: 'asc' }).total;
  const prog = z.object({ ok: z.boolean(), summary: z.string() })
    .parse(ok(await callAs(w.daemon.catalog, 'w1.ch1.local')('agent.progress', { summary: '正在分析\n模块 A' })));
  assert.equal(prog.ok, true);
  assert.equal(prog.summary, '正在分析 模块 A');
  const afterMsgs = w.store.search({ project: 'p1' }, { kind: 'message' }, { limit: 100, offset: 0, order: 'asc' }).total;
  assert.equal(afterMsgs, beforeMsgs);

  finishTurnRun?.();
  await new Promise(resolve => setTimeout(resolve, 40));

  const heartbeats = pushed.filter(e => e.type === 'agent.activity' && e.kind === 'heartbeat' && e.address === 'w1.ch1.local');
  assert.ok(heartbeats.length >= 2, `expected >=2 heartbeat events (periodic + explicit), got ${heartbeats.length}`);
  assert.ok(heartbeats.some(h => typeof h.elapsed_ms === 'number' && h.elapsed_ms > 0));
  assert.ok(heartbeats.some(h => typeof h.summary === 'string' && h.summary.includes('正在分析 模块 A')));
});

test('prompt-context 过滤无可用命令的空 ui 应用，并展示 browser 白名单摘要', () => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-pc-'));
  const store = openStore(join(dir, 'octopus.sqlite'));
  try {
    store.addChannel({ id: 'ch1', project: 'p1', name: 'ch1', created_at: AT });
    enlistAgent(store, 'main.ch1.local');
    store.addApp({ name: 'browser', kind: 'builtin', connector: null, credential: null, config: { allow_domains: ['docs.example.com'] }, created_at: AT, updated_at: AT });
    const agent = { address: 'main.ch1.local', name: 'main', role: 'main' as const, channel: 'ch1', project: 'p1', host: 'local' };

    const idxNoUi = buildAppIndex(store, agent, {
      hasReadyBrowser: () => true,
      hasAppCmds: (app) => app !== 'ui',
    });
    assert.ok(!idxNoUi.includes('- ui：'), `should omit empty ui app: ${idxNoUi}`);
    assert.ok(idxNoUi.includes('docs.example.com'), `should include browser allow_domains: ${idxNoUi}`);

    const idxWithUi = buildAppIndex(store, agent, {
      hasReadyBrowser: () => true,
      hasAppCmds: () => true,
    });
    assert.ok(idxWithUi.includes('- ui：'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('连接器调用自动刷新凭证目标状态（成功置 ok + last_used_at，认证失败置 down，非认证失败不误标）', async t => {
  const w = setupWorld(t);
  let failMode: 'none' | 'timeout' | 'auth' = 'none';
  const manifest: Manifest = {
    name: 'http', version: '0.1.0', credential_types: ['token', 'password', 'headers'], reads_target: true, config: [],
    cmds: [],
  };
  const snapshots: CmdSnapshot[] = [
    { name: 'ping', description: 'Ping', input_schema: { type: 'object', properties: {}, additionalProperties: false }, op: 'GET /ping' },
  ];
  const fakeProgram: Connector = {
    manifest: () => manifest,
    async read_target() { return { suggested_name: 'Demo', version: '1.0.0', cmds: snapshots, options_schema: null }; },
    async execute() {
      if (failMode === 'timeout') throw new CmdError('EXECUTION_FAILED', '对方返回 504', { upstreamStatus: 504 });
      if (failMode === 'auth') throw new CmdError('EXECUTION_FAILED', '对方返回 401', { upstreamStatus: 401 });
      return { pong: true };
    },
    async health() { return { status: failMode === 'none' ? 'running' : 'unavailable' }; },
    close: async () => {},
  };
  const connectors = createConnectors([{ program: fakeProgram, source: 'custom' }]);
  w.store.addCredential({
    id: 'crd_demo', name: 'demo-cred', type: 'token', fields: {},
    version: 1, has_secret: true, header_names: [], status: 'unchecked',
    created_at: AT, updated_at: AT, last_used_at: null,
  });

  const apps = createApps({ store: w.store, connectors, cmds: () => daemon.cmds() });
  const mailbox = createMailbox({ store: w.store, turns: w.turns, readOnly: apps.readOnly, resolveTarget: apps.resolveTarget });
  const daemon = createDaemon({
    auth: w.auth, mailbox,
    dynamic: apps.dynamic, enabled: apps.enabled, visible: apps.visible, version: apps.version,
  });
  registerManageCmds(daemon.register, w.store, { list: async () => [] }, w.config, daemon.sockets, { apps, mailbox });
  apps.register(daemon.register, mailbox);
  registerConnectors(daemon.register, { connectors, apps, store: w.store, mailbox, cmds: daemon.cmds });

  w.store.addChannel({ id: 'ch1', project: 'p1', name: 'ch1', created_at: AT });
  w.store.updateProject('p1', { auto_run: true });
  enlistAgent(w.store, 'w1.ch1.local', { grants: ['*'], targets: ['*'] });

  const user = callAs(daemon.catalog, USER);
  ok(await user('connector.install', { name: 'demo_ext', spec: 'https://demo.test/openapi.json', credential: 'demo-cred' }));
  ok(await user('app.add', { name: 'demo_app', connector: 'demo_ext', credential: 'crd_demo', config: { base_url: 'https://demo.test' }, cmds: ['demo_ext.ping'] }));
  ok(await user('project.update', { id: 'p1', apps: ['demo_app'] }));

  const worker = callAs(daemon.catalog, 'w1.ch1.local');
  ok(await worker('demo_ext.ping', { host: 'demo_app' }));
  const afterOk = w.store.getCredential('crd_demo');
  assert.equal(afterOk?.status, 'ok');
  assert.ok(afterOk?.last_used_at !== null);

  failMode = 'timeout';
  assert.equal(failed(await worker('demo_ext.ping', { host: 'demo_app' })).code, 'EXECUTION_FAILED');
  assert.equal(w.store.getCredential('crd_demo')?.status, 'ok');

  failMode = 'auth';
  assert.equal(failed(await worker('demo_ext.ping', { host: 'demo_app' })).code, 'EXECUTION_FAILED');
  assert.equal(w.store.getCredential('crd_demo')?.status, 'down');
});

test('P0-2 validateGrepRegex：复用 safePattern 拒绝嵌套量词、反向引用与多可变重复', () => {
  for (const unsafe of ['(a+)+$', '((a)+)+', '(a|aa)+b', '(?:a+)+', '(foo)\\1', 'a+b+']) {
    assert.throws(() => validateGrepRegex(unsafe), /高回溯风险|无效/, unsafe);
  }
  assert.doesNotThrow(() => validateGrepRegex('const [A-Za-z]+'));
  assert.doesNotThrow(() => validateGrepRegex('export const (Alpha|Beta)'));
});

test('P1-4 history.chain_stats：跨频道与同频道跨 worker 隔离', async t => {
  const w = setupWorld(t);
  w.store.addChannel({ id: 'ch1', project: 'p1', name: 'ch1', created_at: AT });
  w.store.addChannel({ id: 'ch2', project: 'p1', name: 'ch2', created_at: AT });
  enlistAgent(w.store, 'w1.ch1.local', { grants: ['fs'] });
  enlistAgent(w.store, 'w2.ch1.local', { grants: ['fs'] });
  enlistAgent(w.store, 'w3.ch2.local', { grants: ['fs'] });

  const m1 = w.store.insert({
    project: 'p1', channel: 'ch1', kind: 'message', from: USER, to: 'chat.ch1.local',
    body: 'start', status: 'done', hops: 0, chain_id: 'chain-iso', request_id: null, created_at: AT,
  });
  const mW1 = w.store.insert({
    project: 'p1', channel: 'ch1', kind: 'message', from: 'main.ch1.local', to: 'w1.ch1.local',
    body: 'for w1', status: 'done', hops: 2, chain_id: 'chain-iso', request_id: null, created_at: AT,
  });
  const mW2 = w.store.insert({
    project: 'p1', channel: 'ch1', kind: 'message', from: 'main.ch1.local', to: 'w2.ch1.local',
    body: 'for w2', status: 'done', hops: 2, chain_id: 'chain-iso', request_id: null, created_at: AT,
  });
  const mCh2 = w.store.insert({
    project: 'p1', channel: 'ch2', kind: 'message', from: 'main.ch1.local', to: 'w3.ch2.local',
    body: 'for w3', status: 'done', hops: 2, chain_id: 'chain-iso', request_id: null, created_at: AT,
  });

  for (const [address, mid, inp] of [
    ['chat.ch1.local', m1.id, 10],
    ['w1.ch1.local', mW1.id, 20],
    ['w2.ch1.local', mW2.id, 300],
    ['w3.ch2.local', mCh2.id, 4000],
  ] as const) {
    const turn = w.store.addTurn({ address, message_ids: [mid], started_at: AT });
    w.store.finishTurn(turn.id, { outcome: 'completed', finished_at: AT, usage: JSON.stringify({ input_tokens: inp, output_tokens: 1 }), error: null });
  }

  const statsSchema = z.object({
    turns: z.number(),
    input_tokens: z.number().nullable(),
    by_agent: z.array(z.object({ address: z.string(), input_tokens: z.number().nullable() })),
  });
  // w1 看不到同频道 w2 和跨频道 w3 的统计
  const w1Stats = statsSchema.parse(ok(await callAs(w.daemon.catalog, 'w1.ch1.local')('history.chain_stats', { chain_id: 'chain-iso' })));
  assert.deepEqual(w1Stats.by_agent.map(a => a.address), ['chat.ch1.local', 'w1.ch1.local']);
  assert.equal(w1Stats.input_tokens, 30);

  // user 看到全部
  const userStats = statsSchema.parse(ok(await callAs(w.daemon.catalog, USER)('history.chain_stats', { chain_id: 'chain-iso' })));
  assert.equal(userStats.by_agent.length, 4);
  assert.equal(userStats.input_tokens, 4330);
});

test('P1-6 agent.progress：非活跃轮次不广播，活跃轮次 200ms 节流', async t => {
  const w = setupWorld(t);
  w.store.addChannel({ id: 'ch1', project: 'p1', name: 'ch1', created_at: AT });
  enlistAgent(w.store, 'w1.ch1.local', { grants: ['fs'] });
  const pushed: Array<Record<string, unknown>> = [];
  const origPush = w.daemon.sockets.push.bind(w.daemon.sockets);
  w.daemon.sockets.push = (frame, allow) => {
    try { pushed.push(JSON.parse(frame) as Record<string, unknown>); } catch {}
    origPush(frame, allow);
  };
  w.providers.repository.save({
    id: 'prov', name: 'Claude', api: 'anthropic', base_url: 'http://127.0.0.1:1',
    models: ['sonnet'], default_model: 'sonnet', status: 'unchecked', checked_at: null, error: null,
  });
  w.providers.keys.write('prov', 'sk-test');
  const firstRef = w.models.refs()[0];
  assert.ok(firstRef);
  w.models.setWorkers([firstRef]);
  w.store.updateAgent('w1.ch1.local', { model: firstRef });

  let finishTurnRun: (() => void) | undefined;
  const containers: RunnerContainers = {
    async start(_req: TurnRequest) {
      await new Promise<void>(resolve => { finishTurnRun = resolve; });
      return { code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', result: 'done' }), stderr: '' };
    },
    async kill() { finishTurnRun?.(); },
    async removeVolume() {},
    async sweep() {},
  };
  const shell = createShell({
    store: w.store,
    desktops: {
      ensure: async () => ({ id: 'w1.ch1', name: 'd', container_id: 'c' }),
      exec: () => { throw new Error('unused'); },
      list: async () => [],
    },
  });
  const runner = createRunner({
    store: w.store,
    daemon: w.daemon,
    mailbox: w.mailbox,
    turns: w.turns,
    models: w.models,
    providers: w.providers.repository,
    config: w.config,
    runtimes: { claude: containers },
    shell,
    url: () => 'http://127.0.0.1:1/mcp',
    scanMs: 10,
    coalesceMs: 0,
    heartbeatMs: 0,
  });
  runner.register(w.daemon.register);
  await runner.start();
  t.after(() => runner.stop());

  // 1) 非活跃轮次调用 agent.progress：直接返回且不广播
  const idle = z.object({ ok: z.boolean(), elapsed_ms: z.number(), summary: z.string().nullable() })
    .parse(ok(await callAs(w.daemon.catalog, 'w1.ch1.local')('agent.progress', { summary: 'idle call' })));
  assert.deepEqual(idle, { ok: true, elapsed_ms: 0, summary: null });
  assert.equal(pushed.filter(e => e.type === 'agent.activity' && e.kind === 'heartbeat').length, 0);

  // 2) 活跃轮次连续快速调用两次：受 200ms 节流只广播 1 次
  w.store.insert({
    project: 'p1', channel: 'ch1', kind: 'message', from: 'main.ch1.local', to: 'w1.ch1.local',
    body: 'work', status: 'queued', hops: 1, chain_id: 'hb-throttle', request_id: null, created_at: AT,
  });
  runner.wake('w1.ch1.local');
  await new Promise(resolve => setTimeout(resolve, 40));
  ok(await callAs(w.daemon.catalog, 'w1.ch1.local')('agent.progress', { summary: 'step 1' }));
  ok(await callAs(w.daemon.catalog, 'w1.ch1.local')('agent.progress', { summary: 'step 2 throttled' }));
  const afterBurst = pushed.filter(e => e.type === 'agent.activity' && e.kind === 'heartbeat' && e.address === 'w1.ch1.local');
  assert.equal(afterBurst.length, 1);
  assert.equal(afterBurst[0]?.summary, 'step 1');

  // 等待超过 200ms 后再次调用应正常广播
  await new Promise(resolve => setTimeout(resolve, 220));
  ok(await callAs(w.daemon.catalog, 'w1.ch1.local')('agent.progress', { summary: 'step 3 emitted' }));
  const afterWait = pushed.filter(e => e.type === 'agent.activity' && e.kind === 'heartbeat' && e.address === 'w1.ch1.local');
  assert.equal(afterWait.length, 2);
  assert.equal(afterWait[1]?.summary, 'step 3 emitted');

  finishTurnRun?.();
  await new Promise(resolve => setTimeout(resolve, 40));
});
