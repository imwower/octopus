import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { agentAddress } from './address.ts';
import { createPeer } from './peer.ts';
import { openAgentModels } from './agent-models.ts';
import { listProviders, openProviders } from './ai-provider.ts';
import { createAuth, openPasswords } from './auth.ts';
import { createDaemon } from './index.ts';
import { createModelProxy } from './model-proxy.ts';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { createApps } from './apps.ts';
import { createConnectors, registerConnectors } from './connector.ts';
import { createHttpConnector } from './http-connector.ts';
import { MAX_EVENT_DEPTH, registerEventCmds } from './events.ts';
import { createHostAgyRuntime } from './host-agy.ts';
import { createHostCodexRuntime } from './host-codex.ts';
import { createMailbox } from './mailbox.ts';
import { registerManageCmds } from './manage.ts';
import { BUILTIN_DUTIES, createRunner, createTurns, PUBLIC_RULES, systemPrompt, type RunnerContainers, type TurnRequest } from './runner.ts';
import type { Runtime, TurnExit } from './runtime.ts';
import { openAgentConfig, registerRoleCmds } from './agent-config.ts';
import { createShell } from './shell.ts';
import { openStore, type Store } from './store.ts';
import { enlistAgent, registerWorkerCmds } from './worker.ts';
import { callAs, failed, ok } from './testing.ts';

// 假 CLI：不起容器、不调模型，按场景用这一轮的令牌真实调用 /mcp，再给出退出码和结果 JSON（第 8.2 节“测试”）。

const REF = 'prov/m1';
const START = Date.parse('2026-11-06T10:00:00.000Z');
const BACKOFF = [60_000, 120_000, 180_000];
const COMPLETED: TurnExit = { code: 0, stdout: `${JSON.stringify({ type: 'result', is_error: false, terminal_reason: 'completed', num_turns: 2, usage: { input_tokens: 10, output_tokens: 3 } })}\n`, stderr: '' };
const CRASHED: TurnExit = { code: 1, stdout: '', stderr: 'CLI 崩溃' };
const forever = () => new Promise<never>(() => {});


function gate() {
  let open = () => {};
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}

async function until(check: () => boolean, label: string, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`等不到：${label}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const rpc = z.object({ result: z.object({ content: z.array(z.object({ text: z.string() })), isError: z.boolean() }) });
const failure = z.object({ error: z.object({ code: z.string() }) });
const resultOf = <T extends z.ZodType>(schema: T, body: unknown): z.output<T> => schema.parse(z.object({ result: z.unknown() }).parse(body).result);
const sent = z.object({ id: z.number(), chain_id: z.string() });
const searched = z.object({ messages: z.array(z.object({ id: z.number(), kind: z.string() })) });

// 这一轮的假 CLI 能做的事：tools/list，按名称 describe 再 execute。
function client(request: TurnRequest, killed: Promise<TurnExit>) {
  let next = 1;
  async function post(method: string, params?: unknown) {
    const response = await fetch(request.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${request.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: next++, method, ...(params === undefined ? {} : { params }) }),
    });
    const body: unknown = response.status === 202 ? undefined : await response.json();
    return { status: response.status, body };
  }
  async function tool(name: string, args: unknown) {
    const { result } = rpc.parse((await post('tools/call', { name, arguments: args })).body);
    const body: unknown = JSON.parse(result.content[0].text);
    return { isError: result.isError, body, text: result.content[0].text, content: result.content };
  }
  return {
    request,
    killed,
    tool,
    async list() {
      return (await post('tools/list')).status;
    },
    async call(name: string, args: unknown, request_id?: string) {
      const described = await tool('describe', { name });
      if (described.isError) return described;
      return tool('execute', { name, arguments: args, ...(request_id === undefined ? {} : { request_id }) });
    },
  };
}
type Run = ReturnType<typeof client>;
type Script = (run: Run) => Promise<TurnExit>;
const idle: Script = async run => {
  await run.list();
  const { messages } = resultOf(searched, (await run.call('inbox.read', {})).body);
  if (messages.length) await run.call('inbox.ack', { ids: messages.map(message => message.id) });
  return COMPLETED;
};

function world(t: TestContext, { roles = ['main', 'worker'] }: { roles?: ('main' | 'worker')[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-runner-'));
  const db = join(dir, 'octopus.sqlite');
  const setup = openStore(db);
  for (const [id, project] of [['ch1', 'p1'], ['ch2', 'p1']]) setup.addChannel({ id, project, name: id, created_at: '2026-11-06T09:00:00.000Z' });
  // 这里测的是执行本身，不是确认：p1 打开自动执行，shell.exec、fs.delete 不等确认（确认见 approval.test.ts）。
  setup.updateProject('p1', { auto_run: true });
  setup.close();
  const providers = openProviders(dir);
  providers.repository.save({ id: 'prov', name: '假', api: 'anthropic', base_url: 'http://127.0.0.1:1', models: ['m1', 'm2'], default_model: 'm1', status: 'unchecked', checked_at: null, error: null });
  providers.keys.write('prov', 'fake-key');
  const models = openAgentModels(dir, providers);
  const config = openAgentConfig(dir, models, { listChannels(project) {
    const store = openStore(db);
    try { return store.listChannels(project); } finally { store.close(); }
  } });
  for (const role of roles) {
    if (role === 'worker') models.setWorkers([REF]);
    else models.set(role, REF);
  }
  t.mock.method(console, 'error', () => {});

  // 假时钟：每读一次走 1 毫秒，记录的先后不会撞在同一毫秒；退避靠 advance 跳过去。
  let clock = START;
  const now = () => new Date(clock++);

  const fake = {
    scripts: new Map<string, Script[]>(),
    starts: [] as TurnRequest[],
    live: new Map<string, () => void>(),
    kills: [] as string[],
    killGate: undefined as Promise<void> | undefined,
    // 容器已经自己退出了：kill 什么也结束不了。
    ignoreKill: false,
    // 这些容器的删除都失败，容器照常跑。
    killFailing: new Set<string>(),
    // 这些容器的删除一直不返回。
    killHanging: new Set<string>(),
    dockerDown: false,
    listFails: false,
    volumes: new Set<string>(),
    sweeps: 0,
    stops: 0,
    ensureGate: undefined as Promise<void> | undefined,
    desktops: new Set<string>(),
    scripts_run: [] as string[],
    shellCommand: undefined as ReturnType<typeof spawn> | undefined,
    holdShell: false,
    browserClosed: [] as string[],
  };
  const containers: RunnerContainers = {
    async start(request: TurnRequest) {
      const id = `${request.agent.name}.${request.agent.channel}`;
      if (fake.dockerDown) throw new Error('docker 不可用');
      // 这个 Agent 的工作目录
      fake.volumes.add(id);
      fake.starts.push(request);
      const script = fake.scripts.get(id)?.shift() ?? idle;
      let kill = () => {};
      const killed = new Promise<TurnExit>(resolve => { kill = () => resolve({ code: 137, stdout: '', stderr: '容器被结束' }); });
      fake.live.set(id, kill);
      try {
        return await Promise.race([script(client(request, killed)), killed]);
      } finally {
        fake.live.delete(id);
      }
    },
    async kill(id: string) {
      fake.kills.push(id);
      await fake.killGate;
      if (fake.killHanging.has(id)) await forever();
      if (fake.killFailing.has(id)) throw new Error('Docker 无法管理 Agent 容器，请确认 Docker 已运行');
      if (!fake.ignoreKill) fake.live.get(id)?.();
    },
    async removeVolume(id: string) {
      fake.volumes.delete(id);
    },
    async sweep() {
      fake.sweeps++;
    },
    async stop() {
      fake.stops++;
    },
  };
  const desktops = {
    async ensure(agent: { name: string; channel: string }) {
      await fake.ensureGate;
      const id = `${agent.name}.${agent.channel}`;
      fake.desktops.add(id);
      return { id, name: id, container_id: id };
    },
    exec(_desktop: unknown, script: string) {
      fake.scripts_run.push(script);
      if (fake.holdShell && script.includes('__octopus_cmd')) {
        const child = spawn(process.execPath, ['-e', 'process.stdin.resume(); console.log("任务输出"); setInterval(() => {}, 1000)']);
        fake.shellCommand = child;
        return child;
      }
      if (script.endsWith('reap "$1"')) fake.shellCommand?.kill();
      return spawn('sh', ['-c', 'cat > /dev/null'], { stdio: 'pipe' });
    },
    async list() {
      if (fake.listFails) throw new Error('Docker 无法管理 desktop，请确认 Docker 已运行');
      return [...fake.desktops].map(id => {
        const [name, channel] = id.split('.');
        return { id, name: id, container_id: id, status: 'running', channel, owner: `${name}.${channel}.local`, database: 'x' };
      });
    },
    removeWorkspace: async () => {},
    remove: async (id: string) => fake.desktops.delete(id),
  };

  const instances: { close(): Promise<void> }[] = [];
  // 起一个 daemon 实例。crash 之后再 boot 一次就是重启：旧实例的轮次留着不收尾，和进程被杀一样。
  async function boot({ scanMs = 10, coalesceMs = 0, userCoalesceMs, internalCoalesceMs, turnTimeoutMs, unreachableBackoffMs, runtimes, beforeStarted, onPresenceClear }: { scanMs?: number; coalesceMs?: number; userCoalesceMs?: number; internalCoalesceMs?: number; turnTimeoutMs?: number; unreachableBackoffMs?: readonly number[]; runtimes?: Partial<Record<Runtime, RunnerContainers>>; beforeStarted?: (daemon: ReturnType<typeof createDaemon>) => Promise<void>; onPresenceClear?: (info: { channel_id: string; agent?: string; role?: 'main' | 'worker'; reason: 'done' | 'interrupted' }) => void } = {}) {
    const store = openStore(db);
    const turns = createTurns(store, now);
    const mailbox = createMailbox({ store, turns, now, approvalRoute: (...args) => peer.approvalRoute(...args) });
    const peer = createPeer({ store, mailbox, artifacts: dir, readSecret: () => undefined, cancelWork: channel => runner.cancelChannelWork(channel), report: () => assert.fail('Peer 处理失败') });
    const daemon = createDaemon({ peer, auth: createAuth({ passwords: openPasswords(dir) }), mailbox, turns, modelProxy: createModelProxy({ repository: providers.repository, keys: providers.keys, providerOf: turns.provider, failureFor: turns.proxyFailure }), onAgentTool: (address, summary) => runner.tool(address, summary) });
    const pushes: { text: string; user: boolean }[] = [];
    daemon.sockets.push = (text, visible) => { pushes.push({ text, user: visible('user:admin') }); };
    const shell = createShell({ store, desktops, now, onOutput: (address, line) => runner.output(address, line) });
    shell.register(daemon.register);
    registerManageCmds(daemon.register, store, desktops, config, daemon.sockets, { backoffMs: BACKOFF, now });
    let url = '';
    const runner = createRunner({ store, mailbox, daemon, turns, models, providers: providers.repository, config, runtimes: { claude: containers, ...runtimes }, shell, url: () => url, scanMs, coalesceMs, userCoalesceMs, internalCoalesceMs, turnTimeoutMs, backoffMs: BACKOFF, ...(unreachableBackoffMs ? { unreachableBackoffMs } : {}), now, onPresenceClear, completePeerRun: (caller, channel, result, at) => peer.completeRun(caller, channel, result, [], { at, deferNotify: true }) });
    peer.register(daemon.register);
    registerWorkerCmds(daemon.register, { store, mailbox, models, providers: providers.repository, config, desktops, shell, browser: { closeFor: async address => { fake.browserClosed.push(address); } }, daemon, turns: runner, now });
    runner.register(daemon.register);
    registerEventCmds(daemon.register, store, { onEvent: event => mailbox.schedules.receive(event) });
    daemon.server.listen(0, '127.0.0.1');
    await once(daemon.server, 'listening');
    const address = daemon.server.address();
    assert.ok(address && typeof address === 'object');
    url = `http://127.0.0.1:${(address satisfies AddressInfo).port}/mcp`;
    let crashed = false;
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      peer.stop();
      daemon.server.closeAllConnections();
      daemon.server.close();
      if (!crashed) {
        fake.ignoreKill = false;
        fake.killGate = undefined;
        await runner.stop();
        await shell.stop();
      }
      store.close();
    }
    instances.push({ close });
    const starting = runner.start();
    await beforeStarted?.(daemon);
    await starting;

    const as = (caller: string) => callAs(daemon.catalog, caller);
    const user = as('user:admin');
    const post = async (body: string) => ok(await user('channel.post', { channel: 'ch1', body }));
    const agentPushes = (address: string) => pushes.map(p => z.object({ type: z.string(), address: z.string().optional(), running_since: z.string().nullable().optional() }).parse(JSON.parse(p.text)))
      .filter(p => p.type === 'agent' && p.address === address).map(p => p.running_since ?? null);
    const reports = () => store.search({ project: 'p1' }, { kind: 'report' }, { limit: 100, offset: 0, order: 'asc' }).rows;
    const spawnWorker = async () => z.object({ address: z.string() }).parse(ok(await as('main.ch1.local')('worker.spawn', { grants: ['shell'] }))).address;
    return {
      store, daemon, mailbox, runner, shell, turns, url, pushes, as, user, post, agentPushes, reports, spawnWorker,
      // 正常退出（SIGINT、SIGTERM）：结束正在跑的容器，关库。
      exit: close,
      // 进程被杀：不收尾，不结束容器，令牌留在旧进程里。
      crash() {
        crashed = true;
        daemon.server.closeAllConnections();
        daemon.server.close();
      },
    };
  }
  t.after(async () => {
    for (const instance of instances.reverse()) await instance.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const script = (id: string, ...steps: Script[]) => fake.scripts.set(id, [...(fake.scripts.get(id) ?? []), ...steps]);
  const startsOf = (id: string) => fake.starts.filter(s => `${s.agent.name}.${s.agent.channel}` === id);
  return { dir, fake, models, providers, config, boot, script, startsOf, advance: (ms: number) => { clock += ms; } };
}

const statusOf = (store: Store, id: number) => store.get(id)?.status;
// 删除卷聚合：一个 runtime 失败时全部 runtime 都清理过一遍、uid 留着；全成功才归还。
test('worker.stop 删卷：一个 runtime 失败时其余的照跑，报聚合错误', async t => {
  const w = world(t);
  let codexFails = true;
  let agyFails = true;
  const codex: RunnerContainers = {
    async start() { throw new Error('不应使用 Codex'); }, async kill() {}, async sweep() {},
    async removeVolume() { if (codexFails) throw new Error('Docker 无法删除 codex 的卷，请确认 Docker 已运行'); },
  };
  const agy: RunnerContainers = {
    async start() { throw new Error('不应使用 agy'); }, async kill() {}, async sweep() {},
    async removeVolume() { if (agyFails) throw new Error('Docker 无法删除 agy 的卷'); },
  };
  const d = await w.boot({ runtimes: { codex, agy } });
  w.fake.volumes.add('main.ch1');
  // 两个失败都进了同一条错误。
  await assert.rejects(d.runner.removeVolume('main.ch1.local'), /codex：Docker 无法删除[\s\S]*；agy：Docker 无法删除/);
  assert.ok(!w.fake.volumes.has('main.ch1'), 'claude 的清理照跑');
  codexFails = false;
  agyFails = false;
  await d.runner.removeVolume('main.ch1.local');
  await d.exit();
});const promptObjects = (prompt: string) => prompt.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
const promptIds = (prompt: string) => promptObjects(prompt).flatMap(row => typeof row.id === 'number' ? [row.id] : []);
const eventLines = (prompt: string) => promptObjects(prompt).filter(row => typeof row.id === 'string')
  .map(row => z.object({ id: z.uuid(), type: z.string(), payload: z.record(z.string(), z.unknown()), instruction: z.string().nullable(), chain_id: z.uuid() }).parse(row));
const newestTurn = (store: Store, address: string) => {
  const turn = store.lastTurn(address);
  assert.ok(turn);
  return turn;
};
const idle0 = (store: Store, address: string) => () => store.openTurn(address) === undefined;

test('启动 sweep 阻塞期间只入队，恢复完成仅处理一次；清理失败不启轮', async t => {
  for (const fail of [false, true]) {
    const w = world(t);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const d = await w.boot({ runtimes: { codex: {
      async start() { throw new Error('不应使用 Codex'); }, async kill() {}, async removeVolume() {},
      async sweep() { await gate; if (fail) throw new Error('fake sweep failed'); },
    } }, async beforeStarted(daemon) {
      const description = daemon.catalog.describe('channel.post', 'user:admin');
      assert.ok(!('error' in description));
      ok(await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: 'startup queued' } }, 'user:admin'));
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(w.fake.starts.length, 0);
      release();
    } });
    if (fail) {
      assert.equal(w.fake.starts.length, 0);
      assert.equal(d.store.inbox('main.ch1.local').length, 1);
    } else {
      await until(() => w.fake.starts.length === 1 && idle0(d.store, 'main.ch1.local')(), '恢复完成处理一次');
      assert.equal(d.store.turnsSinceCompleted('main.ch1.local').length, 0);
      assert.equal(d.store.inbox('main.ch1.local').length, 0);
    }
  }
});

test('turn.revoke 在 start 返回前就作废本轮令牌；重复调用无害，之后再调不影响下一轮的令牌', async t => {
  const w = world(t);
  const statuses: number[][] = [];
  const late: (() => void)[] = [];
  const step: Script = async run => {
    late[0]?.();
    const before = await run.list();
    await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
    assert.ok(run.request.revoke);
    run.request.revoke();
    run.request.revoke();
    statuses.push([before, await run.list().catch(() => 401)]);
    late.push(run.request.revoke);
    return COMPLETED;
  };
  w.script('main.ch1', step, step);
  const d = await w.boot();
  for (const n of [1, 2]) {
    await d.post(`第 ${n} 轮`);
    await until(() => statuses.length === n && idle0(d.store, 'main.ch1.local')(), `第 ${n} 轮结束`);
  }
  assert.deepEqual(statuses, [[200, 401], [200, 401]]);
});


test('kill 和 stop：一轮卡在准备阶段或运行中时，不等 runtime.kill 返回就同步作废本轮令牌', async t => {
  // 场景 1：一轮停在 start 准备阶段（尚未调 tools/list / exec），runner.kill 在 runtime.kill 返回前就作废令牌。
  {
    const w = world(t);
    const setup = gate();
    let probe!: () => Promise<number>;
    w.script('main.ch1', async run => {
      probe = () => run.list().catch(() => 401);
      await setup.opened;
      return await run.killed;
    });
    const d = await w.boot();
    await d.post('准备中就被 kill');
    await until(() => probe !== undefined, '进入 start 准备阶段');
    const kill = gate();
    w.fake.killGate = kill.opened;
    const killing = d.runner.kill('main.ch1.local');
    assert.ok(w.fake.kills.includes('main.ch1'));
    // runtime.kill 还没返回、准备阶段还没放行，令牌已经作废。
    assert.equal(await probe(), 401);
    setup.open();
    kill.open();
    await killing;
    await until(idle0(d.store, 'main.ch1.local'), 'kill 后收尾');
    await d.exit();
  }
  // 场景 2：runner.stop() 在一轮运行中且 runtime.kill 卡住时，不等 runtime.kill 返回就作废令牌。
  {
    const w = world(t);
    const seen: number[] = [];
    let probe!: () => Promise<number>;
    w.script('main.ch1', async run => {
      seen.push(await run.list());
      probe = () => run.list().catch(() => 401);
      return await run.killed;
    });
    const d = await w.boot();
    await d.post('运行中就被 stop');
    await until(() => seen.length === 1, '这一轮开始');
    const kill = gate();
    w.fake.killGate = kill.opened;
    const stopping = d.runner.stop();
    await until(() => w.fake.kills.includes('main.ch1'), '开始杀容器');
    assert.equal(await probe(), 401);
    assert.deepEqual(seen, [200]);
    kill.open();
    await stopping;
    await d.exit();
  }
});

for (const protocol of ['agy', 'codex'] as const) {
  test(`${protocol} 同一宿主进程第二轮复用温会话并使用新令牌，旧令牌在 /mcp 返回 401`, async t => {
    const w = world(t);
    const common = { id: protocol, name: protocol, models: ['fixture'], default_model: 'fixture', status: 'unchecked' as const, checked_at: null, error: null };
    w.providers.repository.save(protocol === 'agy'
      ? { ...common, runtime: 'agy', api: 'cloud_code', auth: 'google' }
      : { ...common, runtime: 'codex', api: 'responses', auth: 'chatgpt' });
    w.models.set('main', `${protocol}/fixture`);
    const binary = join(w.dir, 'stdio-fixture');
    writeFileSync(binary, `#!${process.execPath}
` + String.raw`
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
let mcp;
let sessions = 0;
let turnSeq = 0;
createInterface({ input: process.stdin, terminal: false }).on('line', async line => {
  const { id, method, params, jsonrpc } = JSON.parse(line);
  const send = message => console.log(JSON.stringify({ jsonrpc, ...message }));
  const reply = result => send({ id, result });
  const check = async () => {
    const authorization = mcp.headers?.[0].value ?? mcp.http_headers.Authorization;
    const response = await fetch(mcp.url, { method: 'POST', headers: { authorization, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    await response.text();
    return response.status;
  };
  if (method === 'initialize') { reply({}); return; }
  if (method === 'session/close' || method === 'session/set_config_option' || method === 'thread/unsubscribe') { reply({ status: 'unsubscribed' }); return; }
  if (method === 'session/new' || method === 'session/resume' || method === 'thread/start' || method === 'thread/resume') {
    mcp = params.mcpServers?.[0] ?? params.config.mcp_servers.octopus;
    sessions++;
    reply({ sessionId: 'native', thread: { id: 'native' } });
    return;
  }
  if (method === 'session/prompt') {
    appendFileSync(__filename + '.log', JSON.stringify({ pid: process.pid, sessions, status: await check() }) + '\n');
    reply({ stopReason: 'end_turn' });
    return;
  }
  if (method === 'turn/start') {
    const turnId = 'turn-' + (++turnSeq);
    appendFileSync(__filename + '.log', JSON.stringify({ pid: process.pid, sessions, status: await check() }) + '\n');
    reply({ turn: { id: turnId } });
    send({ method: 'turn/completed', params: { threadId: 'native', turn: { id: turnId, status: 'completed' } } });
  }
});`, { mode: 0o700 });
    const runtime = (protocol === 'agy' ? createHostAgyRuntime : createHostCodexRuntime)({ binary, stateDir: join(w.dir, 'host') });
    const tokens: { url: string; token: string }[] = [];
    const d = await w.boot({ runtimes: { [protocol]: { ...runtime,
      async start(request: TurnRequest) {
        tokens.push({ url: request.url, token: request.token });
        await idle(client(request, forever()));
        return runtime.start(request);
      },
    } } });
    for (const body of ['第一轮', '第二轮']) {
      const { id } = sent.parse(await d.post(body));
      await until(() => statusOf(d.store, id) === 'done' && idle0(d.store, 'main.ch1.local')(), body);
    }
    const record = z.object({ pid: z.number(), sessions: z.number(), status: z.number() });
    const rows = readFileSync(`${binary}.log`, 'utf8').trim().split('\n').map(line => record.parse(JSON.parse(line)));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].pid, rows[1].pid);
    assert.deepEqual(rows.map(row => [row.sessions, row.status]), [[1, 200], [1, 200]]);
    assert.notEqual(tokens[0].token, tokens[1].token);
    const oldCheck = await fetch(tokens[0].url, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens[0].token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(oldCheck.status, 401);
    await d.runner.kill('main.ch1.local');
    assert.throws(() => process.kill(rows[0].pid, 0), { code: 'ESRCH' });
    const { id } = sent.parse(await d.post('第三轮'));
    await until(() => statusOf(d.store, id) === 'done' && idle0(d.store, 'main.ch1.local')(), '第三轮');
    const restarted = record.parse(JSON.parse(readFileSync(`${binary}.log`, 'utf8').trim().split('\n').at(-1) ?? '{}'));
    assert.notEqual(restarted.pid, rows[0].pid);
    await d.exit();
    assert.throws(() => process.kill(restarted.pid, 0), { code: 'ESRCH' });
  });
}

test('按提供商的 runtime 分派：请求不带 key，结果按统一的结果行判定；回收、清理、退出遍及各 runtime；没有配置的 runtime 不起', async t => {
  const w = world(t);
  const common = { models: ['fixture-model'], default_model: 'fixture-model', status: 'unchecked' as const, checked_at: null, error: null };
  w.providers.repository.save({ id: 'codex', name: 'Codex', runtime: 'codex', api: 'responses', auth: 'chatgpt', ...common });
  w.providers.repository.save({ id: 'agy', name: 'Antigravity', runtime: 'agy', api: 'cloud_code', auth: 'google', ...common });
  w.models.set('main', 'codex/fixture-model');
  const requests: TurnRequest[] = [];
  const removed: string[] = [];
  let swept = 0;
  let stopped = 0;
  let result = '{"is_error":false,"terminal_reason":"completed","num_turns":1}';
  const d = await w.boot({ runtimes: { codex: {
    async kill() {}, async removeVolume(id) { removed.push(id); }, async sweep() { swept++; }, async stop() { stopped++; },
    async start(request) { requests.push(request); const run = client(request, forever()); if (JSON.parse(result).is_error) await run.list(); else await idle(run); return { code: 0, stdout: `notice\n${result}\n`, stderr: '' }; },
  } } });
  const sent = z.object({ id: z.number() }).parse(await d.post('Codex fake branch'));
  await until(() => statusOf(d.store, sent.id) === 'done' && idle0(d.store, 'main.ch1.local')(), 'Codex fake 完成');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].provider_id, 'codex');
  assert.deepEqual(Object.keys(requests[0]).sort(), ['agent', 'disableBuiltinTools', 'effort', 'model', 'onOutput', 'onReady', 'onTextDelta', 'onToolBoundary', 'onUsage', 'prompt', 'provider_id', 'revoke', 'session_id', 'signal', 'system', 'token', 'url']);
  assert.ok(requests[0].system.includes(PUBLIC_RULES[0]));
  assert.deepEqual(JSON.parse(d.store.lastTurn('main.ch1.local')?.usage ?? ''), { num_turns: 1, usage: null });
  assert.equal(w.fake.starts.length, 0);
  assert.deepEqual([swept, w.fake.sweeps], [1, 1]);
  await d.runner.removeVolume('main.ch1.local');
  assert.deepEqual(removed, ['main.ch1']);
  // 结果行不是 completed：不确认消息
  result = '{"is_error":true,"terminal_reason":"failed","num_turns":0}';
  const failing = z.object({ id: z.number() }).parse(await d.post('失败的一轮'));
  await until(() => d.store.getAgent('main.ch1.local')?.retries === 1, '失败收尾');
  assert.notEqual(statusOf(d.store, failing.id), 'done');
  // agy 没有配置 runtime：不起，按没能开始运行计
  w.models.set('main', 'agy/fixture-model');
  w.advance(BACKOFF[0]);
  await until(() => d.store.getAgent('main.ch1.local')?.retries === 2, 'agy 没有 runtime');
  assert.equal(newestTurn(d.store, 'main.ch1.local').error, '运行器启动失败');
  assert.equal(requests.length, 2);
  await d.exit();
  assert.deepEqual([stopped, w.fake.stops], [1, 1]);
});

test('运行：有消息就唤醒，同一 Agent 串行，忙时来的消息再跑一轮；轮内只隐藏 inbox.claim，轮后令牌作废；running_since 和推送', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  const first = gate();
  const seen: Record<string, unknown> = {};
  let token = '';
  w.script('main.ch1', async run => {
    token = run.request.token;
    await run.list();
    seen.claim = failure.parse((await run.call('inbox.claim', {})).body).error.code;
    seen.ack = resultOf(z.object({ acked: z.array(z.number()) }), (await run.call('inbox.ack', { ids: promptIds(run.request.prompt) })).body).acked;
    seen.discovered = z.object({ cmds: z.array(z.object({ name: z.string() })) }).parse((await run.tool('discover', { limit: 100 })).body).cmds.map(c => c.name);
    seen.running = resultOf(z.object({ running_since: z.string().nullable() }), (await run.call('agent.get', { address: 'main.ch1.local' })).body).running_since;
    await first.opened;
    // 这一轮只有一条链路：不填 chain_id 就沿用它
    seen.forwarded = sent.parse(resultOf(z.unknown(), (await run.call('outbox.send', { to: w1, body: '用户要一张截图' }, 'f1')).body));
    return COMPLETED;
  });
  const hello = z.object({ id: z.number() }).parse(await d.post('你好'));
  await until(() => w.startsOf('main.ch1').length === 1 && seen.running !== undefined, 'main 第一轮');
  assert.equal(seen.claim, 'NOT_FOUND');
  assert.deepEqual(seen.ack, [hello.id]);
  const running = z.object({ running_since: z.string().nullable() }).parse(ok(await d.user('agent.get', { address: 'main.ch1.local' })));
  assert.ok(running.running_since);
  assert.equal(seen.running, running.running_since);
  const listedRunning = z.object({ agents: z.array(z.object({ address: z.string(), running_since: z.string().nullable() })) }).parse(ok(await d.user('agent.list', { channel: 'ch1' })));
  assert.equal(listedRunning.agents.find(a => a.address === 'main.ch1.local')?.running_since, running.running_since);

  // 忙时来的消息不另起一轮，等这一轮结束
  const again = z.object({ id: z.number() }).parse(await d.post('再补一句'));
  await pause(50);
  assert.equal(w.startsOf('main.ch1').length, 1);
  first.open();
  await until(() => w.startsOf('main.ch1').length === 2 && w.startsOf('w1.ch1').length === 1, '第二轮和 worker');
  await until(idle0(d.store, 'main.ch1.local'), 'main 收尾');

  const [one, two] = w.startsOf('main.ch1');
  assert.deepEqual(promptIds(one.prompt), [hello.id]);
  assert.deepEqual(promptIds(two.prompt), [again.id]);
  assert.equal(one.session_id, two.session_id);
  assert.equal(one.model, 'm1');
  // 请求里只有提供商 id 和本轮令牌，真实 key 留在 daemon（第 6.7.3 节）；main 禁用宿主自带工具，worker 保留
  assert.equal(one.provider_id, 'prov');
  assert.equal(one.disableBuiltinTools, true);
  assert.equal(w.startsOf('w1.ch1')[0].disableBuiltinTools, false);
  assert.ok(one.system.includes('宿主 CLI 内置工具已禁用'));
  assert.ok(!one.system.includes('CLI 自带工具在宿主机上以当前用户权限运行'));
  assert.ok(w.startsOf('w1.ch1')[0].system.includes('CLI 自带工具在宿主机上以当前用户权限运行'));
  assert.ok(!('key' in one) && !('base_url' in one) && !('builtin_tools' in one));
  assert.ok(one.system.includes(PUBLIC_RULES[0]) && one.system.includes(PUBLIC_RULES[1]));
  assert.ok(!JSON.stringify([one, two]).includes('fake-key'));
  assert.match(one.system, /主控/);
  assert.equal(statusOf(d.store, hello.id), 'done');
  assert.equal(statusOf(d.store, again.id), 'done');
  const forwarded = sent.parse(seen.forwarded);
  assert.equal(forwarded.chain_id, d.store.get(hello.id)?.chain_id);
  assert.deepEqual(promptIds(w.startsOf('w1.ch1')[0].prompt), [forwarded.id]);
  // 轮内的工具列表里没有 claim
  const discovered = z.array(z.string()).parse(seen.discovered);
  assert.ok(discovered.includes('outbox.send'));
  assert.ok(!discovered.includes('inbox.claim') && discovered.includes('inbox.ack'));

  // 令牌只在轮内有效
  const after = await fetch(one.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(after.status, 401);
  // 开始和结束各推一条，只推给能读这个频道的 user
  assert.deepEqual(d.agentPushes('main.ch1.local').map(p => p !== null), [true, false, true, false]);
  assert.ok(d.pushes.every(p => p.user));
  assert.equal(z.object({ running_since: z.null() }).parse(ok(await d.user('agent.get', { address: 'main.ch1.local' }))).running_since, null);
  const usage = newestTurn(d.store, 'main.ch1.local');
  assert.equal(usage.outcome, 'completed');
  assert.deepEqual(JSON.parse(usage.usage ?? ''), { num_turns: 2, usage: { input_tokens: 10, output_tokens: 3 } });
  assert.ok(w.fake.volumes.has('main.ch1'));
  assert.equal(w.fake.sweeps, 1);
});

test('续接：daemon 重启后同一个会话 ID；新消息照常唤醒', async t => {
  const w = world(t);
  const d1 = await w.boot();
  await d1.post('第一条');
  await until(() => w.startsOf('main.ch1').length === 1, 'main 第一轮');
  await until(idle0(d1.store, 'main.ch1.local'), 'main 收尾');
  // 正常退出：等各轮收尾再关
  await d1.runner.stop();
  const d2 = await w.boot();
  await d2.post('第二条');
  await until(() => w.startsOf('main.ch1').length === 2, 'main 重启后的一轮');
  const [one, two] = w.startsOf('main.ch1');
  assert.equal(one.session_id, two.session_id);
  assert.equal(w.fake.sweeps, 2);
});

test('daemon 重启前等确认的请求：发起者下一轮的提示列出它、要求同一 request_id 重试；user 停止这个 worker 时作废', async t => {
  const w = world(t);
  // 崩溃的实例不停周期扫描，扫描间隔放长，免得关库后还在扫（同其他崩溃用例）。
  const d1 = await w.boot({ scanMs: 3_600_000 });
  const w1 = await d1.spawnWorker();
  const approval = { risk: 'external', reason: '会在目标上运行命令', cause_id: null };
  const waiting = d1.store.insert({ project: 'p1', channel: 'ch1', from: w1, to: 'daemon', kind: 'call', status: 'done', chain_id: null, hops: 0,
    created_at: new Date(START).toISOString(), body: JSON.stringify({ arguments: { host: 'local', command: 'rm x' }, approval }),
    request_id: 'q', cmd: 'shell.exec', state: 'waiting' }).id;
  d1.crash();
  const d2 = await w.boot();
  ok(await d2.as('main.ch1.local')('outbox.send', { to: w1, body: '继续' }));
  await until(() => w.startsOf('w1.ch1').length === 1 && idle0(d2.store, w1)(), 'worker 跑一轮');
  const prompt = w.startsOf('w1.ch1')[0].prompt;
  assert.match(prompt, /以下调用在 daemon 重启前等待用户确认/);
  assert.ok(prompt.includes(JSON.stringify({ id: waiting, cmd: 'shell.exec', arguments: { host: 'local', command: 'rm x' }, request_id: 'q', approved: false })));
  ok(await d2.user('worker.stop', { address: w1 }));
  assert.equal(d2.store.get(waiting)?.outcome, 'expired');
  assert.deepEqual(z.object({ approvals: z.array(z.unknown()) }).parse(ok(await d2.user('approval.list', {}))).approvals, []);
  // 停止通知和作废的 approval.resolved 唤醒了 main，等它收尾
  await until(() => w.startsOf('main.ch1').length >= 1 && idle0(d2.store, 'main.ch1.local')() && !d2.store.inbox('main.ch1.local').length, 'main 处理通知');
});

test('没开始输出就失败：重试 3 次并退避，退避期间新消息不提前跑，重启后照常退避；用尽后暂停；全程不记 uncertain，消息不丢', async t => {
  const w = world(t);
  // 第 1 次：入口脚本预检 MCP 不通，退出码 20
  w.script('main.ch1', async () => ({ code: 20, stdout: '', stderr: 'mcp 不通' }));
  const d1 = await w.boot();
  d1.store.updateProject('p1', { auto_run: false });
  const first = z.object({ id: z.number() }).parse(await d1.post('第一条'));
  await until(() => newestTurn(d1.store, 'main.ch1.local').finished_at !== null, '第 1 次');
  let turn = newestTurn(d1.store, 'main.ch1.local');
  assert.equal(turn.outcome, 'not_started');
  assert.equal(turn.error, '运行器启动失败');
  assert.equal(d1.store.getAgent('main.ch1.local')?.retries, 1);
  assert.equal(statusOf(d1.store, first.id), 'claimed');

  // 退避期间来新消息，不提前跑
  const second = z.object({ id: z.number() }).parse(await d1.post('第二条'));
  await pause(60);
  assert.equal(w.startsOf('main.ch1').length, 1);

  // 重启后退避照常生效
  await d1.runner.stop();
  const d2 = await w.boot();
  await pause(60);
  assert.equal(w.startsOf('main.ch1').length, 1);

  // 第 2 次：退出码 0 但没收到 tools/list
  w.script('main.ch1', async () => COMPLETED);
  w.advance(BACKOFF[0]);
  await until(() => w.startsOf('main.ch1').length === 2 && idle0(d2.store, 'main.ch1.local')(), '第 2 次');
  turn = newestTurn(d2.store, 'main.ch1.local');
  assert.equal(turn.outcome, 'not_started');
  assert.equal(turn.error, '运行器启动失败');
  // 没开始输出的尝试留下的消息重发正文
  assert.deepEqual(promptIds(w.startsOf('main.ch1')[1].prompt), [first.id, second.id]);

  // 第 3 次：Docker 不可用，报错，不退回本机
  w.fake.dockerDown = true;
  w.advance(BACKOFF[1]);
  await until(() => d2.store.getAgent('main.ch1.local')?.retries === 3 && idle0(d2.store, 'main.ch1.local')(), '第 3 次');
  assert.equal(w.startsOf('main.ch1').length, 2);
  assert.equal(newestTurn(d2.store, 'main.ch1.local').error, '运行器启动失败');
  w.fake.dockerDown = false;

  // 第 4 次：模型在第一次工具调用前报错
  w.script('main.ch1', async run => {
    await run.list();
    return { code: 1, stdout: JSON.stringify({ type: 'result', is_error: true, terminal_reason: 'completed' }), stderr: 'API Error: 500' };
  });
  w.advance(BACKOFF[2]);
  await until(() => d2.store.getAgent('main.ch1.local')?.paused_report !== null, '用尽后暂停');
  const record = d2.store.getAgent('main.ch1.local');
  const report = d2.reports().at(-1);
  assert.equal(record?.paused_report, report?.id);
  assert.equal(report?.body, 'main 已暂停：运行器启动失败');
  assert.equal(report?.to, 'main.ch1.local');
  assert.equal(statusOf(d2.store, first.id), 'claimed');
  assert.equal(statusOf(d2.store, second.id), 'claimed');
  assert.equal(d2.store.search({ project: 'p1' }, { kind: 'call' }, { limit: 100, offset: 0, order: 'asc' }).rows.filter(r => r.outcome === 'uncertain').length, 0);
  assert.equal(record?.failures, 0);

  // 暂停的不跑；继续后清零重试，消息处理完
  w.advance(BACKOFF[2]);
  await pause(60);
  assert.equal(w.startsOf('main.ch1').length, 3);
  assert.deepEqual(ok(await d2.user('agent.resume', { report: report?.id })), { resumed: true, waiting: 0 });
  await until(() => statusOf(d2.store, first.id) === 'done', '继续后处理完');
  assert.equal(statusOf(d2.store, second.id), 'done');
  assert.equal(d2.store.getAgent('main.ch1.local')?.retries, 0);
  assert.deepEqual(ok(await d2.user('agent.resume', { report: report?.id })), { resumed: false, waiting: 0 });
});

test('没配模型：不起容器，直接暂停并发通知；配好后“继续”能跑', async t => {
  const w = world(t, { roles: [] });
  const d = await w.boot();
  const hello = z.object({ id: z.number() }).parse(await d.post('你好'));
  await until(() => d.store.getAgent('main.ch1.local')?.paused_report != null, '暂停');
  assert.equal(w.startsOf('main.ch1').length, 0);
  const report = d.reports().at(-1);
  assert.equal(d.store.getAgent('main.ch1.local')?.paused_report, report?.id);
  assert.equal(report?.body, 'main 已暂停：角色模型未配置或不可用');
  assert.equal(newestTurn(d.store, 'main.ch1.local').outcome, 'not_started');
  assert.equal(statusOf(d.store, hello.id), 'claimed');
  // 暂停期间消息照常入信箱，不唤醒
  await d.post('还在吗');
  await pause(50);
  assert.equal(d.store.lastTurn('main.ch1.local')?.id, newestTurn(d.store, 'main.ch1.local').id);
  w.models.set('main', REF);
  assert.deepEqual(ok(await d.user('agent.resume', { report: report?.id })), { resumed: true, waiting: 0 });
  await until(() => statusOf(d.store, hello.id) === 'done', '配好后跑完');
  assert.equal(w.startsOf('main.ch1').length, 1);
});

test('中断：执行中的非只读记 uncertain，只读的不动，等待确认的失效，晚到的结果不覆盖；按退避续跑并列出结果不明的操作；确定性错误立即暂停；正常结束清零', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  const ensure = gate();
  w.fake.ensureGate = ensure.opened;
  let pending: Promise<unknown> | undefined;
  let waited: Promise<{ isError: boolean; body: unknown }> | undefined;
  let task = 0;
  w.script('w1.ch1',
    async run => {
      await run.list();
      pending = run.call('shell.exec', { host: 'local', command: 'touch /tmp/x' }, 'touch-1');
      await until(() => d.store.search({ project: 'p1' }, { cmd: 'shell.exec' }, { limit: 1, offset: 0, order: 'asc' }).rows.length === 1, '记录 shell.exec');
      // 同一轮里还有一个执行中的只读调用和一个等待确认的请求（暂时关掉自动执行，让它真的等确认）
      const base = { project: 'p1', channel: 'ch1', from: w1, to: 'daemon', kind: 'call' as const, status: 'done' as const, chain_id: null, hops: 0, created_at: new Date(START + 1).toISOString(), authorization: 'auto' as const };
      d.store.insert({ ...base, body: JSON.stringify({ arguments: {} }), request_id: null, cmd: 'history.search', state: 'executing' });
      d.store.updateProject('p1', { auto_run: false });
      waited = run.call('shell.exec', { host: 'local', command: 'rm /tmp/x' }, 'wait-1');
      await until(() => d.store.findCall(w1, 'shell.exec', 'wait-1')?.state === 'waiting', '等确认');
      d.store.updateProject('p1', { auto_run: true });
      return { ...CRASHED, stdout: JSON.stringify({ error: { code: 'rate_limited' } }) };
    },
    async run => {
      await run.list();
      await run.call('history.search', {});
      return { ...CRASHED, stdout: JSON.stringify({ error: { type: 'authentication_error' } }) };
    },
  );
  task = sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '建一个文件' }))).id;
  await until(() => d.store.getAgent(w1)?.retries === 1 && idle0(d.store, w1)(), '首次中断后进入退避');
  assert.equal(w.startsOf('w1.ch1').length, 1);
  w.advance(BACKOFF[0]);
  await until(() => d.store.getAgent(w1)?.paused_report !== null && idle0(d.store, w1)(), '确定性错误暂停');

  const calls = d.store.search({ project: 'p1' }, { kind: 'call' }, { limit: 100, offset: 0, order: 'asc' }).rows.filter(r => r.from === w1);
  assert.equal(calls.find(r => r.request_id === 'touch-1')?.outcome, 'uncertain');
  assert.equal(calls.find(r => r.cmd === 'history.search' && r.request_id === null && r.created_at === new Date(START + 1).toISOString())?.state, 'executing');
  const wait = calls.find(r => r.request_id === 'wait-1');
  assert.equal(wait?.state, 'waiting');
  assert.equal(wait?.outcome, null);
  assert.deepEqual(resultOf(z.object({ state: z.literal('waiting'), id: z.number(), request_id: z.string() }), (await waited)?.body), {
    state: 'waiting', id: wait?.id, request_id: 'wait-1',
  });
  // 晚到的结果不覆盖
  ensure.open();
  await pending;
  assert.equal(d.store.search({ project: 'p1' }, { cmd: 'shell.exec' }, { limit: 10, offset: 0, order: 'asc' }).rows.find(r => r.request_id === 'touch-1')?.outcome, 'uncertain');
  assert.equal(w.fake.scripts_run.filter(s => s.includes('__octopus_cmd')).length, 0);

  const starts = w.startsOf('w1.ch1');
  assert.equal(starts.length, 2);
  const continued = starts[1].prompt;
  assert.match(continued, /^上一轮被中断，以下操作结果不明，先用 history.search、history.get 核对再继续：\n/);
  assert.ok(continued.includes(JSON.stringify({ cmd: 'shell.exec', arguments: { host: 'local', command: 'touch /tmp/x' }, request_id: 'touch-1' })));
  assert.ok(continued.includes('信箱通知') && continued.includes(`"id":${task}`));
  assert.ok(continued.includes('建一个文件'));
  const bodies = d.reports().filter(r => r.event_type !== 'approval.resolved').map(r => r.body);
  assert.deepEqual(bodies, ['处理中断，正在继续', 'w1 已暂停：请登录模型服务或检查 API 密钥']);
  assert.equal(d.store.getAgent(w1)?.paused_report, d.reports().at(-1)?.id);
  assert.equal(d.store.getAgent(w1)?.failures, 2);
  assert.equal(statusOf(d.store, task), 'claimed');
  // 系统回调唤醒 main
  await until(() => w.startsOf('main.ch1').length >= 1, 'main 被唤醒');

  // 正常结束清零
  assert.deepEqual(ok(await d.user('agent.resume', { report: d.store.getAgent(w1)?.paused_report })), { resumed: true, waiting: 0 });
  await until(() => statusOf(d.store, task) === 'done' && idle0(d.store, w1)(), '正常结束');
  assert.equal(d.store.getAgent(w1)?.failures, 0);
  const last = w.startsOf('w1.ch1')[2].prompt;
  assert.match(last, /^上一轮被中断/);
});

test('main 自己暂停：事件留在队列，不再唤醒，“继续”后带着通知跑', async t => {
  const w = world(t);
  const d = await w.boot();
  const crash: Script = async run => {
    await run.list();
    await run.call('agent.list', { channel: 'ch1' });
    return CRASHED;
  };
  w.script('main.ch1', crash, async run => {
    await crash(run);
    return { ...CRASHED, stdout: JSON.stringify({ error: { code: 'quota_exceeded' } }) };
  });
  await d.post('查一下');
  await until(() => d.store.getAgent('main.ch1.local')?.retries === 1 && idle0(d.store, 'main.ch1.local')(), 'main 首次崩溃退避');
  w.advance(BACKOFF[0]);
  await until(() => d.store.getAgent('main.ch1.local')?.paused_report != null && idle0(d.store, 'main.ch1.local')(), 'main 暂停');
  const paused = d.store.getAgent('main.ch1.local')?.paused_report;
  assert.equal(statusOf(d.store, paused ?? 0), 'done');
  // 暂停期间收到新的系统事件，留在队列中不唤醒 main
  d.store.transaction(() => d.mailbox.systemEvent('ch1', 'worker 已停止', { type: 'worker.stopped', object: 'agent:w1.ch1.local' }));
  assert.ok(d.store.events.pending('main.ch1.local', 10).some(event => event.type === 'worker.stopped'));
  const provider = openProviders(w.dir).repository.get('prov');
  assert.ok(provider?.quota_exhausted_at && provider.quota_reset_at);
  assert.equal(Date.parse(provider.quota_reset_at) - Date.parse(provider.quota_exhausted_at), 30 * 60_000);
  assert.equal(provider.quota_reason, '模型服务额度已用完');
  w.advance(30 * 60_000);
  assert.equal(listProviders(w.providers, Date.parse(provider.quota_reset_at))[0].quota_reset_at, undefined);

  await pause(50);
  assert.equal(w.startsOf('main.ch1').length, 2);
  assert.equal(d.store.getAgent('main.ch1.local')?.paused_report, paused);
  assert.deepEqual(ok(await d.user('agent.resume', { report: paused })), { resumed: true, waiting: 0 });
  await until(() => d.store.events.pending('main.ch1.local', 10).length === 0 && idle0(d.store, 'main.ch1.local')(), 'main 处理通知');
  await until(() => w.providers.repository.get('prov')?.quota_reset_at === undefined, '成功轮次清除冷却');
  const prompt = w.startsOf('main.ch1')[2].prompt;
  assert.deepEqual(eventLines(prompt).map(event => event.type), ['worker.stopped']);
});

test('链路规则：一条链路时可不填；多条时必填；填的不在这一轮的链路里 400；只有系统通知的一轮不填就开新链路', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  const w2 = await d.spawnWorker();
  const hold = gate();
  const seen: Record<string, unknown> = {};
  w.script('main.ch1',
    async run => {
      await run.list();
      await hold.opened;
      return COMPLETED;
    },
    async run => {
      await run.list();
      seen.missing = (await run.call('outbox.send', { to: w1, body: '漏了链路' })).body;
      seen.outside = (await run.call('outbox.send', { to: w1, body: '别的链路', chain_id: 'nope' })).body;
      const chain = d.store.get(z.number().parse(seen.secondId))?.chain_id;
      seen.chosen = (await run.call('outbox.send', { to: w1, body: '第二件事', chain_id: chain })).body;
      return COMPLETED;
    },
  );
  await d.post('第一件');
  await until(() => w.startsOf('main.ch1').length === 1, 'main 第一轮');
  seen.secondId = z.object({ id: z.number() }).parse(await d.post('第二件')).id;
  await d.post('第三件');
  hold.open();
  await until(() => seen.chosen !== undefined, 'main 第二轮');
  assert.equal(failure.parse(seen.missing).error.code, 'INVALID_ARGUMENTS');
  assert.equal(failure.parse(seen.outside).error.code, 'INVALID_ARGUMENTS');
  assert.equal(sent.parse(resultOf(z.unknown(), seen.chosen)).chain_id, d.store.get(z.number().parse(seen.secondId))?.chain_id);

  // main 只收到一条系统通知：这一轮没有链路，不填开新链路，填了也不在这一轮里
  await until(() => idle0(d.store, 'main.ch1.local')() && idle0(d.store, w1)(), 'main 与 w1 收尾');
  w.script('main.ch1', async run => {
    await run.list();
    seen.reportOutside = (await run.call('outbox.send', { to: w2, body: '链路', chain_id: 'nope' })).body;
    seen.reportNew = (await run.call('outbox.send', { to: w2, body: 'w1 已经停了' })).body;
    return COMPLETED;
  });
  ok(await d.user('worker.stop', { address: w1 }));
  await until(() => seen.reportNew !== undefined, 'main 处理通知');
  assert.equal(failure.parse(seen.reportOutside).error.code, 'INVALID_ARGUMENTS');
  const fresh = sent.parse(resultOf(z.unknown(), seen.reportNew));
  assert.equal(d.store.chain(fresh.chain_id).filter(r => r.kind === 'message').length, 1);
});

test('agent.interrupt：停掉本频道所有在运行的 Agent，只写一条通知，都指向它；先落库再杀容器；重复调用和收尾前的“继续”都没有副作用；按 stopped 收尾，不计失败、不续跑', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  const w2 = await d.spawnWorker();
  const kill = gate();
  w.fake.killGate = kill.opened;
  // 调用返回后才算在跑：返回前停止会作废令牌，这一轮的调用拿到 401 就提前退出了
  const called = new Set<string>();
  const slow: Script = async run => {
    await run.list();
    await run.call('history.search', {});
    called.add(run.request.agent.name);
    return run.killed;
  };
  w.script('w1.ch1', slow);
  w.script('w2.ch1', slow);
  const main = d.as('main.ch1.local');
  const t1 = sent.parse(ok(await main('outbox.send', { to: w1, body: '慢慢做' }))).id;
  const t2 = sent.parse(ok(await main('outbox.send', { to: w2, body: '也慢慢做' }))).id;
  await until(() => called.has('w1') && called.has('w2'), '都开始输出');

  const interrupting = d.user('agent.interrupt', { channel: 'ch1' });
  await until(() => w.fake.kills.length === 2, '开始杀容器');
  const report = d.reports().at(-1);
  assert.equal(report?.body, '已停止');
  assert.equal(d.reports().length, 1);
  for (const address of [w1, w2]) {
    assert.equal(d.store.getAgent(address)?.paused_report, report?.id);
    assert.equal(z.object({ paused_report: z.number() }).parse(ok(await d.user('agent.get', { address }))).paused_report, report?.id);
  }
  // 通知进 main 的 inbox，main 被唤醒跑完一轮；等它收尾，免得下面的调用把它也停了
  await until(() => w.startsOf('main.ch1').length === 1 && idle0(d.store, 'main.ch1.local')(), 'main 处理通知');
  // 重复调用：都在杀容器，不再写通知，paused_report 不变
  assert.deepEqual(ok(await d.user('agent.interrupt', { channel: 'ch1' })), { running: false });
  assert.equal(d.reports().length, 1);
  // 收尾前“继续”不清标记
  assert.deepEqual(ok(await d.user('agent.resume', { report: report?.id })), { resumed: false, waiting: 2 });
  assert.equal(d.store.getAgent(w1)?.paused_report, report?.id);
  assert.equal(d.store.getAgent(w2)?.paused_report, report?.id);

  kill.open();
  assert.deepEqual(ok(await interrupting), { running: true });
  await until(() => idle0(d.store, w1)() && idle0(d.store, w2)(), '收尾');
  for (const [address, task] of [[w1, t1], [w2, t2]] as const) {
    assert.equal(newestTurn(d.store, address).outcome, 'stopped');
    assert.equal(statusOf(d.store, task), 'claimed');
    assert.equal(d.store.getAgent(address)?.failures, 0);
  }
  await pause(50);
  assert.equal(w.startsOf('w1.ch1').length, 1);
  assert.equal(w.startsOf('w2.ch1').length, 1);
  assert.deepEqual(ok(await d.user('agent.interrupt', { channel: 'ch1' })), { running: false });
  assert.equal(d.reports().length, 1);
  // 不存在的频道、不是系统通知的消息报参数错误
  assert.equal(failed(await d.user('agent.interrupt', { channel: 'ch9' })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await d.user('agent.resume', { report: t1 })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await d.user('agent.resume', { report: 99_999 })).code, 'INVALID_ARGUMENTS');

  // 继续：两个都续原会话，被停止那一轮的消息只列 id
  assert.deepEqual(ok(await d.user('agent.resume', { report: report?.id })), { resumed: true, waiting: 0 });
  await until(() => statusOf(d.store, t1) === 'done' && statusOf(d.store, t2) === 'done', '继续后跑完');
  for (const [id, task] of [['w1.ch1', t1], ['w2.ch1', t2]] as const) {
    const [one, two] = w.startsOf(id);
    assert.equal(one.session_id, two.session_id);
    assert.deepEqual(promptIds(two.prompt), [task]);
  }
  assert.deepEqual(ok(await d.user('agent.resume', { report: report?.id })), { resumed: false, waiting: 0 });
  // 执行记录按频道归属
  for (const cmd of ['agent.interrupt', 'agent.resume']) {
    assert.ok(d.store.search({ project: 'p1' }, { cmd }, { limit: 100, offset: 0, order: 'asc' }).rows.every(r => r.channel === 'ch1'), cmd);
  }
});

test('agent.interrupt 部分杀容器失败：报错，通知和 paused_report 留着；“继续”只继续已收尾的；再点一次只再杀没停下的，不写第二条通知，按 stopped 收尾', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  const w2 = await d.spawnWorker();
  // 调用返回后才算在跑：返回前停止会作废令牌，这一轮的调用拿到 401 就提前退出了
  const called = new Set<string>();
  const slow: Script = async run => {
    await run.list();
    await run.call('history.search', {});
    called.add(run.request.agent.name);
    return run.killed;
  };
  w.script('w1.ch1', slow);
  w.script('w2.ch1', slow);
  const main = d.as('main.ch1.local');
  ok(await main('outbox.send', { to: w1, body: '慢慢做' }));
  ok(await main('outbox.send', { to: w2, body: '也慢慢做' }));
  await until(() => called.has('w1') && called.has('w2'), '都开始输出');
  // w1 杀不掉：直接报错，不盲目重试；w2 照常停下
  w.fake.killFailing.add('w1.ch1');
  assert.equal(failed(await d.user('agent.interrupt', { channel: 'ch1' })).code, 'EXECUTION_FAILED');
  const report = d.reports().at(-1);
  assert.equal(report?.body, '已停止');
  assert.equal(d.store.getAgent(w1)?.paused_report, report?.id);
  assert.equal(d.store.getAgent(w2)?.paused_report, report?.id);
  assert.equal(d.store.openTurn(w1)?.id, newestTurn(d.store, w1).id);
  await until(() => idle0(d.store, w2)() && w.startsOf('main.ch1').length === 1 && idle0(d.store, 'main.ch1.local')(), 'w2 收尾、main 处理通知');
  assert.equal(newestTurn(d.store, w2).outcome, 'stopped');

  // w1 还没收尾：只继续 w2
  assert.deepEqual(ok(await d.user('agent.resume', { report: report?.id })), { resumed: true, waiting: 1 });
  assert.equal(d.store.getAgent(w1)?.paused_report, report?.id);
  assert.equal(d.store.getAgent(w2)?.paused_report, null);
  await until(() => w.startsOf('w2.ch1').length === 2 && idle0(d.store, w2)(), 'w2 继续后跑完');

  // 再点一次：只再杀 w1，不写第二条通知
  w.fake.killFailing.delete('w1.ch1');
  assert.deepEqual(ok(await d.user('agent.interrupt', { channel: 'ch1' })), { running: true });
  await until(idle0(d.store, w1), 'w1 收尾');
  assert.equal(newestTurn(d.store, w1).outcome, 'stopped');
  assert.equal(d.store.getAgent(w1)?.paused_report, report?.id);
  assert.equal(d.reports().length, 1);
  assert.deepEqual(w.fake.kills.filter(id => id === 'w1.ch1').length, 2);
  assert.deepEqual(w.fake.kills.filter(id => id === 'w2.ch1').length, 1);
  assert.deepEqual(ok(await d.user('agent.resume', { report: report?.id })), { resumed: true, waiting: 0 });
});

test('停止和容器自然退出并发：只收尾一次，记 stopped，不续跑、不起新容器', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  const w2 = await d.spawnWorker();
  w.fake.ignoreKill = true;
  const finish = gate();
  const natural: Script = async run => {
    await run.list();
    await run.call('history.search', {});
    await finish.opened;
    return COMPLETED;
  };
  w.script('w1.ch1', natural);
  w.script('w2.ch1', natural);
  const main = d.as('main.ch1.local');
  const t1 = sent.parse(ok(await main('outbox.send', { to: w1, body: '任务一' }))).id;
  const t2 = sent.parse(ok(await main('outbox.send', { to: w2, body: '任务二' }))).id;
  await until(() => newestTurn(d.store, w1).first_call_at !== null && newestTurn(d.store, w2).first_call_at !== null, '两个都开始输出');
  assert.deepEqual(ok(await d.user('agent.interrupt', { channel: 'ch1' })), { running: true });
  ok(await main('worker.stop', { address: w2 }));
  finish.open();
  await until(() => idle0(d.store, w1)() && idle0(d.store, w2)(), '收尾');
  assert.equal(newestTurn(d.store, w1).outcome, 'stopped');
  assert.equal(newestTurn(d.store, w2).outcome, 'stopped');
  assert.equal(statusOf(d.store, t1), 'claimed');
  assert.equal(statusOf(d.store, t2), 'done');
  assert.equal(d.store.getAgent(w1)?.failures, 0);
  await pause(50);
  assert.equal(w.startsOf('w1.ch1').length, 1);
  assert.equal(w.startsOf('w2.ch1').length, 1);
  assert.deepEqual(d.reports().map(r => r.event_type), ['channel.stopped']);
  assert.equal(d.store.getAgent(w1)?.paused_report, d.reports()[0].id);
});

test('worker.stop：结束正在跑的一轮并删卷；main 调用不写通知、不唤醒 main', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  w.script('w1.ch1', async run => {
    await run.list();
    await run.call('agent.get', { address: w1 });
    return run.killed;
  });
  const main = d.as('main.ch1.local');
  ok(await main('outbox.send', { to: w1, body: '做事' }));
  await until(() => newestTurn(d.store, w1).first_call_at !== null, 'w1 开始输出');
  assert.ok(w.fake.volumes.has('w1.ch1'));
  ok(await main('worker.stop', { address: w1 }));
  await until(idle0(d.store, w1), '收尾');
  assert.deepEqual(w.fake.kills, ['w1.ch1']);
  assert.ok(!w.fake.volumes.has('w1.ch1'));
  assert.equal(newestTurn(d.store, w1).outcome, 'stopped');
  assert.equal(d.reports().length, 0);
  await pause(50);
  assert.equal(w.startsOf('main.ch1').length, 0);
  // 已停止的 worker 收不到消息，也不再唤醒
  assert.equal(failed(await main('outbox.send', { to: w1, body: '还在吗' })).code, 'FORBIDDEN');
});

test('调用卡在 desktops.ensure 时中断、再 worker.stop：ensure 延迟完成后 desktop 不在，命令没有执行', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  const ensure = gate();
  w.fake.ensureGate = ensure.opened;
  let pending: Promise<unknown> | undefined;
  w.script('w1.ch1', async run => {
    await run.list();
    pending = run.call('shell.exec', { host: 'local', command: 'echo 不该执行' }, 'echo-1');
    return run.killed;
  });
  ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '跑命令' }));
  await until(() => d.store.search({ project: 'p1' }, { cmd: 'shell.exec' }, { limit: 1, offset: 0, order: 'asc' }).rows.length === 1, '调用已发出');
  assert.deepEqual(ok(await d.user('agent.interrupt', { channel: 'ch1' })), { running: true });
  await until(idle0(d.store, w1), '收尾');
  const stopping = d.user('worker.stop', { address: w1 });
  await pause(30);
  ensure.open();
  ok(await stopping);
  const result = await pending;
  assert.ok(result);
  assert.equal(w.fake.desktops.size, 0);
  assert.equal(w.fake.scripts_run.filter(s => s.includes('__octopus_cmd')).length, 0);
  assert.equal(d.store.search({ project: 'p1' }, { cmd: 'shell.exec' }, { limit: 1, offset: 0, order: 'asc' }).rows[0].outcome, 'uncertain');
});

test('daemon 崩溃：停止标记提交后崩溃，重启后仍暂停或已停止；没开始输出的一轮不算一次尝试，直接重跑；启动时未结束的调用按只读与否分开处理', async t => {
  const w = world(t);
  const d1 = await w.boot({ scanMs: 3_600_000 });
  const w1 = await d1.spawnWorker();
  const w2 = await d1.spawnWorker();
  w.fake.killGate = forever();
  w.script('w1.ch1', async run => {
    await run.list();
    await run.call('history.search', {});
    return forever();
  });
  w.script('w2.ch1', async run => {
    await run.list();
    await run.call('history.search', {});
    return forever();
  });
  // main 稍后在停止之后处理新用户消息且没开始输出就卡住
  const main = d1.as('main.ch1.local');
  const t1 = sent.parse(ok(await main('outbox.send', { to: w1, body: '任务一' }))).id;
  sent.parse(ok(await main('outbox.send', { to: w2, body: '任务二' })));
  await until(() => newestTurn(d1.store, w1).first_call_at !== null && newestTurn(d1.store, w2).first_call_at !== null, '都在跑');
  // 停止标记都提交了，杀容器卡住时进程被杀。w2 先停，频道停止时只剩 w1 在跑
  void d1.user('worker.stop', { address: w2 });
  await until(() => w.fake.kills.length === 1, '开始杀 w2');
  // user 停 worker 的通知唤醒了 main；等它收尾，免得频道停止把它也停了
  await until(() => w.startsOf('main.ch1').length === 1 && idle0(d1.store, 'main.ch1.local')(), 'main 处理通知');
  void d1.user('agent.interrupt', { channel: 'ch1' });
  await until(() => w.fake.kills.length === 2, '开始杀 w1');
  // channel.stopped 系统回调也会唤醒未暂停的 main；等它处理完再发新用户消息并模拟崩溃
  await until(() => w.startsOf('main.ch1').length === 2 && idle0(d1.store, 'main.ch1.local')(), 'main 处理停止通知');
  // main 在停止之后才开始新一轮，不受它影响，且没开始输出就卡住
  w.script('main.ch1', () => forever());
  const hello = z.object({ id: z.number() }).parse(await d1.post('你好'));
  await until(() => w.startsOf('main.ch1').length === 3, 'main 在跑');
  const base = { project: 'p1', channel: 'ch1', from: w1, to: 'daemon', kind: 'call' as const, status: 'done' as const, chain_id: null, hops: 0, created_at: new Date(START).toISOString(), authorization: 'auto' as const, body: JSON.stringify({ arguments: {} }) };
  const write = d1.store.insert({ ...base, request_id: 'x', cmd: 'shell.exec', state: 'executing' }).id;
  const read = d1.store.insert({ ...base, request_id: null, cmd: 'history.search', state: 'executing' }).id;
  const approval = { risk: 'external', reason: '会在目标上运行命令', cause_id: null };
  const waiting = d1.store.insert({ ...base, body: JSON.stringify({ arguments: {}, approval }), authorization: null, request_id: 'y', cmd: 'shell.exec', state: 'waiting' }).id;
  d1.crash();

  w.fake.killGate = undefined;
  const d2 = await w.boot();
  assert.equal(d2.store.get(write)?.outcome, 'uncertain');
  assert.equal(d2.store.get(read)?.outcome, 'failed');
  // 等待确认的留着，重启后仍可处理（第 7 节）
  assert.deepEqual([d2.store.get(waiting)?.state, d2.store.get(waiting)?.outcome], ['waiting', null]);
  assert.deepEqual(z.object({ approvals: z.array(z.object({ id: z.number() })) }).parse(ok(await d2.user('approval.list', {}))).approvals.map(a => a.id), [waiting]);
  // 先是 user 停 w2 的通知，再是频道停止的；新通知都不带名称
  const stops = d2.reports();
  assert.deepEqual(stops.map(r => r.event_type), ['worker.stopped', 'channel.stopped']);
  assert.equal(d2.store.getAgent(w1)?.paused_report, stops[1].id);
  assert.equal(newestTurn(d2.store, w1).outcome, 'stopped');
  assert.equal(newestTurn(d2.store, w2).outcome, 'stopped');
  assert.ok(d2.store.getAgent(w2)?.stopped_at);
  assert.equal(statusOf(d2.store, t1), 'claimed');
  // main 那一轮没开始输出：不计尝试，重跑时重发正文
  await until(() => statusOf(d2.store, hello.id) === 'done', 'main 重跑');
  const mainStarts = w.startsOf('main.ch1');
  assert.equal(mainStarts.length, 4);
  assert.deepEqual(promptIds(mainStarts[3].prompt), [hello.id]);
  assert.equal(d2.store.getAgent('main.ch1.local')?.retries, 0);
  await pause(50);
  assert.equal(w.startsOf('w1.ch1').length, 1);
  assert.equal(w.startsOf('w2.ch1').length, 1);
});

// w1、w2 被同一次频道停止暂停：w2 的容器已经停了、这一轮已收尾，w1 的还在杀，这时进程被杀。
async function crashMidStop(w: ReturnType<typeof world>) {
  const d1 = await w.boot({ scanMs: 3_600_000 });
  const w1 = await d1.spawnWorker();
  const w2 = await d1.spawnWorker();
  w.fake.desktops.add('w1.ch1');
  w.fake.desktops.add('w2.ch1');
  const called = new Set<string>();
  const slow: Script = async run => {
    await run.list();
    await run.call('history.search', {});
    called.add(run.request.agent.name);
    return run.killed;
  };
  w.script('w1.ch1', slow);
  w.script('w2.ch1', slow);
  const main = d1.as('main.ch1.local');
  ok(await main('outbox.send', { to: w1, body: '任务一' }));
  ok(await main('outbox.send', { to: w2, body: '任务二' }));
  await until(() => called.has('w1') && called.has('w2'), '都开始输出');
  w.fake.killHanging.add('w1.ch1');
  void d1.user('agent.interrupt', { channel: 'ch1' });
  // 通知唤醒 main；等它跑完，重启时只剩 w1 这一轮没收尾
  await until(() => w.fake.kills.length === 2 && idle0(d1.store, w2)() && w.startsOf('main.ch1').length === 1 && idle0(d1.store, 'main.ch1.local')(), 'w2 收尾、w1 还在杀');
  const report = d1.reports().at(-1);
  assert.equal(report?.body, '已停止');
  const turns = { w1: newestTurn(d1.store, w1), w2: newestTurn(d1.store, w2) };
  assert.equal(turns.w1.finished_at, null);
  assert.equal(turns.w2.outcome, 'stopped');
  d1.crash();
  w.fake.killHanging.clear();
  assert.ok(report);
  return { w1, w2, report: report.id, turns };
}

test('daemon 崩溃：共用一条停止通知、部分容器已停时崩溃；重启后都还暂停在原通知上，各轮只按 stopped 收尾一次，不续跑，按原通知能继续', async t => {
  const w = world(t);
  const { w1, w2, report, turns } = await crashMidStop(w);
  const d2 = await w.boot();
  for (const address of [w1, w2]) assert.equal(d2.store.getAgent(address)?.paused_report, report);
  const after = { w1: newestTurn(d2.store, w1), w2: newestTurn(d2.store, w2) };
  assert.deepEqual([after.w1.id, after.w1.outcome], [turns.w1.id, 'stopped']);
  // w2 那一轮在崩溃前已收尾，重启不再改它
  assert.deepEqual(after.w2, turns.w2);
  assert.deepEqual(d2.reports().map(r => r.event_type), ['channel.stopped']);
  await pause(50);
  assert.equal(w.startsOf('w1.ch1').length, 1);
  assert.equal(w.startsOf('w2.ch1').length, 1);
  assert.deepEqual(ok(await d2.user('agent.resume', { report })), { resumed: true, waiting: 0 });
  await until(() => w.startsOf('w1.ch1').length === 2 && w.startsOf('w2.ch1').length === 2 && idle0(d2.store, w1)() && idle0(d2.store, w2)(), '都继续后跑完');
  for (const address of [w1, w2]) assert.equal(d2.store.getAgent(address)?.paused_report, null);
  assert.equal(d2.reports().length, 1);
});

test('共用一条通知的 Agent 里有一个清理失败：“继续”报错，这次谁都不继续、都保持暂停；清理恢复后再继续，全部继续', async t => {
  const w = world(t);
  const { w1, w2, report } = await crashMidStop(w);
  // 重启时 Docker 查不了 desktop：只有 w1 有没收尾的一轮，只有它待清理；它已暂停，不另写通知
  w.fake.listFails = true;
  const d2 = await w.boot();
  assert.ok(d2.store.getAgent(w1)?.sweep_failed_at);
  assert.equal(d2.store.getAgent(w2)?.sweep_failed_at, null);
  assert.deepEqual(d2.reports().map(r => r.event_type), ['channel.stopped']);
  assert.equal(failed(await d2.user('agent.resume', { report })).code, 'EXECUTION_FAILED');
  for (const address of [w1, w2]) assert.equal(d2.store.getAgent(address)?.paused_report, report);
  await pause(50);
  assert.equal(w.startsOf('w1.ch1').length, 1);
  assert.equal(w.startsOf('w2.ch1').length, 1);

  w.fake.listFails = false;
  assert.deepEqual(ok(await d2.user('agent.resume', { report })), { resumed: true, waiting: 0 });
  await until(() => w.startsOf('w1.ch1').length === 2 && w.startsOf('w2.ch1').length === 2 && idle0(d2.store, w1)() && idle0(d2.store, w2)(), '都继续后跑完');
  assert.equal(d2.store.getAgent(w1)?.sweep_failed_at, null);
  for (const address of [w1, w2]) assert.equal(d2.store.getAgent(address)?.paused_report, null);
});

test('daemon 崩溃后重启：续跑前先清掉 desktop 里上次遗留的 shell 命令；清不了就暂停，按 stopped 收尾；清理成功之前“继续”报错、不起新一轮，重启后也一样', async t => {
  const w = world(t);
  const d1 = await w.boot({ scanMs: 3_600_000 });
  const w1 = await d1.spawnWorker();
  const w2 = await d1.spawnWorker();
  w.fake.desktops.add('w1.ch1');
  w.fake.desktops.add('w2.ch1');
  // 调用返回后才崩溃：返回前崩溃，旧实例的运行器会拿到连接错误，自己收尾
  const called = new Set<string>();
  const running: Script = async run => {
    await run.list();
    await run.call('history.search', {});
    called.add(run.request.agent.name);
    return forever();
  };
  w.script('w1.ch1', running);
  w.script('w2.ch1', running);
  const main = d1.as('main.ch1.local');
  ok(await main('outbox.send', { to: w1, body: '任务一' }));
  ok(await main('outbox.send', { to: w2, body: '任务二' }));
  await until(() => called.has('w1') && called.has('w2'), '都开始输出');
  d1.crash();

  const sweeps = () => w.fake.scripts_run.filter(s => s.includes('for f in /dev/shm/octopus-run-')).length;
  let sweptBefore = -1;
  w.script('w1.ch1', async run => {
    sweptBefore = sweeps();
    return idle(run);
  });
  w.script('w2.ch1', running);
  // 这个实例之后也要崩溃：不开定时扫描，崩溃后它不再起新的一轮
  const d2 = await w.boot({ scanMs: 3_600_000 });
  called.clear();
  await until(() => w.startsOf('w1.ch1').length === 2 && called.has('w2'), '都自动续跑');
  // w1、w2 都有没收尾的一轮，两个 desktop 各清一次，都在续跑之前
  assert.equal(sweptBefore, 2);
  await until(() => idle0(d2.store, w1)() && idle0(d2.store, 'main.ch1.local')() && d2.store.inbox('main.ch1.local').length === 0, 'w1 和 main 跑完');

  // w2 续跑途中再崩溃一次，这次 Docker 查不了 desktop
  d2.crash();
  w.fake.listFails = true;
  const d3 = await w.boot();
  assert.equal(newestTurn(d3.store, w2).outcome, 'stopped');
  const report = d3.reports().at(-1);
  assert.equal(report?.body, 'w2 已暂停：无法确认上次的桌面命令已经结束，请确认 Docker 已运行后恢复');
  assert.equal(d3.store.getAgent(w2)?.pause_code, 'sweep_failed');
  assert.equal(d3.store.getAgent(w2)?.paused_report, report?.id);
  await pause(50);
  assert.equal(w.startsOf('w2.ch1').length, 2);

  // 继续时还是清不了：报错，保持暂停，不起新一轮
  assert.equal(failed(await d3.user('agent.resume', { report: report?.id })).code, 'EXECUTION_FAILED');
  assert.equal(d3.store.getAgent(w2)?.paused_report, report?.id);
  await pause(50);
  assert.equal(w.startsOf('w2.ch1').length, 2);

  // 待清理期间正常重启：没有没收尾的一轮，待清理仍在，继续照样先清理
  await d3.exit();
  const d4 = await w.boot();
  assert.ok(d4.store.getAgent(w2)?.sweep_failed_at);
  assert.equal(failed(await d4.user('agent.resume', { report: report?.id })).code, 'EXECUTION_FAILED');
  assert.equal(d4.store.getAgent(w2)?.paused_report, report?.id);

  // Docker 恢复后继续：先清理，再起新一轮
  w.fake.listFails = false;
  const before = sweeps();
  let sweptAtStart = -1;
  w.script('w2.ch1', async run => {
    sweptAtStart = sweeps();
    await run.list();
    return COMPLETED;
  });
  assert.deepEqual(ok(await d4.user('agent.resume', { report: report?.id })), { resumed: true, waiting: 0 });
  await until(() => w.startsOf('w2.ch1').length === 3, 'w2 继续');
  assert.equal(sweptAtStart, before + 1);
  assert.equal(d4.store.getAgent(w2)?.sweep_failed_at, null);
  await until(idle0(d4.store, w2), 'w2 跑完');
});

test('daemon 正常退出：没开始输出的一轮不算一次尝试，连续退出 4 次也不暂停；已开始输出的按中断计', async t => {
  const w = world(t);
  const stuck: Script = async run => {
    await run.list();
    return run.killed;
  };
  let d = await w.boot();
  w.script('main.ch1', stuck);
  const hello = z.object({ id: z.number() }).parse(await d.post('你好'));
  for (let i = 1; i <= 4; i++) {
    await until(() => w.startsOf('main.ch1').length === i, `main 第 ${i} 次起来`);
    await d.exit();
    if (i < 4) w.script('main.ch1', stuck);
    d = await w.boot();
    assert.equal(d.store.getAgent('main.ch1.local')?.retries, 0, `第 ${i} 次重启`);
  }
  await until(() => statusOf(d.store, hello.id) === 'done', 'main 跑完');
  assert.equal(d.store.getAgent('main.ch1.local')?.paused_report, null);
  assert.deepEqual(d.reports().map(r => r.body), []);
  assert.deepEqual(promptIds(w.startsOf('main.ch1')[4].prompt), [hello.id]);

  // 开始输出之后正常退出：重启时按中断收尾，计一次失败，自动续跑
  const w1 = await d.spawnWorker();
  w.script('w1.ch1', async run => {
    await run.list();
    await run.call('history.search', {});
    return run.killed;
  });
  ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '做事' }));
  await until(() => newestTurn(d.store, w1).first_call_at !== null, 'w1 开始输出');
  await d.exit();
  d = await w.boot();
  w.advance(BACKOFF[0]);
  await until(() => w.startsOf('w1.ch1').length === 2, 'w1 续跑');
  assert.equal(w.startsOf('w1.ch1').length, 2);
  assert.ok(d.reports().some(r => r.body === '处理中断，正在继续'));
});

test('系统事件进时间线和 main 的轮次，唤醒 main；main 可直接向频道发言', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  w.script('main.ch1', async run => {
    await run.list();
    await run.call('channel.post', { channel: 'ch1', body: 'w1 被用户停了' });
    return COMPLETED;
  });
  ok(await d.user('worker.stop', { address: w1 }));
  await until(() => w.startsOf('main.ch1').length === 1 && idle0(d.store, 'main.ch1.local')(), 'main 处理系统事件');
  const report = d.reports()[0];
  assert.equal(report.body, '已停止');
  assert.deepEqual(eventLines(w.startsOf('main.ch1')[0].prompt).map(event => [event.type, event.payload.object]), [['worker.stopped', `agent:${w1}`]]);
  assert.deepEqual(d.store.inbox(MAIN), []);
  const timeline = z.object({ messages: z.array(z.object({ id: z.number(), body: z.string().optional() })) }).parse(ok(await d.user('channel.read', { channel: 'ch1' }))).messages;
  assert.ok(timeline.some(m => m.id === report.id));
  assert.ok(timeline.some(m => m.body === 'w1 被用户停了'));
});

test('完整流程：用户 → main → worker → main → 用户，同一 chain_id 贯穿；main 没有 shell.exec，worker 没有 channel.post', async t => {
  const w = world(t);
  const d = await w.boot();
  const seen: Record<string, unknown> = {};
  w.script('main.ch1',
    async run => {
      await run.list();
      seen.mainShell = (await run.call('shell.exec', { host: 'local', command: 'pwd' })).body;
      await run.call('channel.post', { channel: 'ch1', body: '收到，正在处理' }, 'ack-1');
      const { address } = resultOf(z.object({ address: z.string() }), (await run.call('worker.spawn', { grants: ['shell'] }, 'spawn-1')).body);
      seen.worker = address;
      seen.dispatch = (await run.call('outbox.send', { to: address, body: '打开 example.com 截图' }, 'task-1')).body;
      return COMPLETED;
    },
    async run => {
      await run.list();
      const worker = z.string().parse(seen.worker);
      // w1 的这一轮收尾之后再停，免得停掉还没结束的一轮
      await until(idle0(d.store, worker), 'w1 收尾');
      await run.call('channel.post', { channel: 'ch1', body: '截图好了：artifact:shot/0000000000000000' }, 'reply-1');
      await run.call('worker.stop', { address: worker }, 'stop-1');
      return COMPLETED;
    },
  );
  w.script('w1.ch1', async run => {
    await run.list();
    seen.workerPost = (await run.call('channel.post', { channel: 'ch1', body: '越权发言' })).body;
    await run.call('outbox.send', { to: 'main.ch1.local', body: 'artifact:shot/0000000000000000' }, 'done-1');
    return COMPLETED;
  });

  const ask = z.object({ id: z.number() }).parse(await d.post('打开 https://example.com 截一张图，把引用发给我'));
  await until(() => w.startsOf('main.ch1').length === 2 && idle0(d.store, 'main.ch1.local')(), '流程走完');

  assert.equal(failure.parse(seen.mainShell).error.code, 'NOT_FOUND');
  assert.equal(failure.parse(seen.workerPost).error.code, 'NOT_FOUND');
  const chain = d.store.get(ask.id)?.chain_id;
  assert.ok(chain);
  const hops = d.store.chain(chain).filter(r => r.kind === 'message').map(r => `${r.from.split('.')[0]}→${r.to.split('.')[0]}`);
  assert.deepEqual(hops, ['user:admin→main', 'main→channel', 'main→w1', 'w1→main', 'main→channel']);
  const timeline = z.object({ messages: z.array(z.object({ kind: z.string(), hops: z.number(), body: z.string().optional() })) }).parse(ok(await d.user('channel.read', { channel: 'ch1' }))).messages
    .filter(m => m.kind === 'message' && m.hops === 0).map(m => m.body);
  assert.deepEqual(timeline, ['打开 https://example.com 截一张图，把引用发给我', '收到，正在处理', '截图好了：artifact:shot/0000000000000000']);
  // 用完的 worker 已停止，卷不在
  const worker = z.string().parse(seen.worker);
  assert.ok(d.store.getAgent(worker)?.stopped_at);
  assert.ok(!w.fake.volumes.has('w1.ch1'));
  assert.equal(d.store.search({ project: 'p1' }, { kind: 'call' }, { limit: 200, offset: 0, order: 'asc' }).rows.filter(r => r.outcome === 'uncertain').length, 0);
  for (const address of ['main.ch1.local', worker]) {
    assert.equal(newestTurn(d.store, address).outcome, 'completed', address);
    assert.deepEqual(d.store.turnsSinceCompleted(address), [], address);
  }
});

test('系统提示：环境、复用 worker、模型和对用户的说法按角色写（main/worker 两角色）', () => {
  const prompt = (role: 'main' | 'worker', name: string) => systemPrompt({ address: `${name}.ch1.local`, name, channel: 'ch1', host: 'local', role, project: 'p1' });
  const main = prompt('main', 'main');
  const worker = prompt('worker', 'w1');
  const only = (line: string, role: 'main' | 'worker') => {
    for (const [name, text] of Object.entries({ main, worker })) assert.equal(text.includes(line), name === role, `${name}：${line}`);
  };
  // 两个角色都知道宿主 CLI 的权限和工作目录，提示最后一行是当前模型
  for (const text of [main, worker]) {
    assert.ok(text.includes('当前目录是你的工作目录'));
    assert.ok(text.includes('最后一行是当前模型'));
  }
  only('给 worker 发任务时让它把结果发回给你：worker 只能发给 main，不能直接发给用户。', 'main');
  only('面向当前频道用户的常规文字回复直接输出最终正文即可', 'main');
  only('worker 第一次运行命令或读写文件时自动创建，worker.stop 时连同文件回收', 'main');
  only('宿主机和 desktop 不互通，读写文件让 worker 用 fs.*', 'main');
  only('desktop.list 为空只说明现在没有在用的 desktop，不说明用不了', 'main');
  only('派任务前先从项目摘要看本频道有没有未停止、未暂停（stopped_at、paused_report 都为空）、grants 够用的 worker', 'main');
  only('暂停的 worker 收不到新任务，用户恢复前不会处理', 'main');
  only('fs（读写文件）', 'main');
  only('你可按需管理本频道 worker 的完整生命周期：worker.spawn 创建、agent.list 查询、worker.update 修改模型/权限/目标、worker.stop 关闭不再需要或失效的 worker', 'main');
  only('遇 worker 因模型禁用暂停时，需保留工作区就用 worker.update 换可用模型恢复，无需保留则直接 worker.stop 关闭', 'main');
  assert.ok(!main.includes('任务做完不停 worker'));
  only('project.get({ summary: true })', 'main');
  only('互不依赖的只读调用，在同一轮并行发出', 'main');
  only('peer.complete({ result, attachments? })', 'main');
  // worker：读写文件用 fs.*，desktop 不和宿主机互通，停止前文件都在
  only('读写文件用 fs.*，运行程序用 shell.exec', 'worker');
  only('desktop 和宿主机不互通，不要去找宿主机的文件', 'worker');
  only('你停止之前 desktop 和里面的文件一直保留', 'worker');
});

test('已配置模型明确不支持 Agent 时不起容器并暂停，不自动选择其他模型', async t => {
  const w = world(t);
  const provider = w.providers.repository.get('prov');
  assert.ok(provider);
  w.providers.repository.save({ ...provider, model_capabilities: { m1: { agent: false }, m2: { agent: true } } });
  const d = await w.boot();
  await d.post('做事');
  await until(() => Boolean(d.store.getAgent('main.ch1.local')?.paused_report), '不兼容模型暂停');
  assert.equal(w.startsOf('main.ch1').length, 0);
  assert.equal(w.models.get('main'), 'prov/m1');
  for (const args of [{ grants: [] }, { grants: [], model: 'prov/m1' }]) {
    const denied = await d.as('main.ch1.local')('worker.spawn', args);
    assert.ok('error' in denied && denied.error.code === 'INVALID_ARGUMENTS');
  }
  assert.equal(d.store.getAgent('w1.ch1.local'), undefined);
});

test('保存职责不重置会话或删除卷，新一轮传入职责和公共规则', async t => {
  const w = world(t);
  const d = await w.boot();
  await d.post('第一轮');
  await until(() => w.startsOf('main.ch1').length === 1 && idle0(d.store, 'main.ch1.local')(), '第一轮结束');
  const session = w.startsOf('main.ch1')[0].session_id;
  const kills = w.fake.kills.length;
  w.config.update({ role: 'main', prompt: '新的职责正文' });
  assert.equal(w.fake.kills.length, kills);
  assert.ok(w.fake.volumes.has('main.ch1'));
  await d.post('第二轮');
  await until(() => w.startsOf('main.ch1').length === 2, '第二轮开始');
  const next = w.startsOf('main.ch1')[1];
  assert.equal(next.session_id, session);
  assert.ok(next.system.startsWith('新的职责正文\n'));
  assert.ok(next.system.includes('有副作用的调用带 request_id'));
  // 传入新提示不意味着续接 CLI 已替换首轮提示，session_id 保持原值。
});

test('运行器由频道项目解析模型和职责，同项目多频道一致且跨项目隔离', async t => {
  const w = world(t);
  const d = await w.boot();
  d.store.addChannel({ id: 'cx', project: 'p2', name: 'default', created_at: new Date().toISOString() });
  w.config.update({ role: 'main', prompt: '系统主控' });
  w.config.update({ project: 'p1', role: 'main', model: 'prov/m2', prompt: '项目主控' });
  for (const channel of ['ch1', 'ch2', 'cx']) ok(await d.user('channel.post', { channel, body: '你好' }));
  await until(() => ['main.ch1', 'main.ch2', 'main.cx'].every(id => w.startsOf(id).length === 1), '三个频道启动');
  for (const id of ['main.ch1', 'main.ch2']) {
    assert.equal(w.startsOf(id)[0].model, 'm2');
    assert.ok(w.startsOf(id)[0].system.startsWith('项目主控\n'));
  }
  assert.equal(w.startsOf('main.cx')[0].model, 'm1');
  assert.ok(w.startsOf('main.cx')[0].system.startsWith('系统主控\n'));
  await until(idle0(d.store, 'main.ch1.local'), '项目主控结束');
  const session = w.startsOf('main.ch1')[0].session_id;
  w.config.update({ project: 'p1', role: 'main', model: null, prompt: null });
  await d.post('再来一次');
  await until(() => w.startsOf('main.ch1').length === 2, '继承恢复后启动');
  assert.equal(w.startsOf('main.ch1')[1].model, 'm1');
  assert.ok(w.startsOf('main.ch1')[1].system.startsWith('系统主控\n'));
  assert.equal(w.startsOf('main.ch1')[1].session_id, session);
});

test('main 与 worker 使用频道项目职责，已派生 worker 不随项目模型更新', async t => {
  const w = world(t);
  const d = await w.boot();
  w.config.update({ project: 'p1', role: 'main', model: 'prov/m2', prompt: '项目调度' });
  w.config.update({ project: 'p1', role: 'worker', models: ['prov/m2'], prompt: '项目执行' });
  w.script('main.ch1', async run => {
    await run.list();
    const { address } = resultOf(z.object({ address: z.string() }), (await run.call('worker.spawn', { grants: [] }, 'project-spawn')).body);
    w.config.update({ project: 'p1', role: 'worker', models: [REF] });
    await run.call('outbox.send', { to: address, body: '执行' }, 'project-task');
    return COMPLETED;
  });
  await d.post('项目任务');
  await until(() => w.startsOf('w1.ch1').length === 1, '项目 worker 运行');
  assert.equal(w.startsOf('main.ch1')[0].model, 'm2');
  assert.ok(w.startsOf('main.ch1')[0].system.startsWith('项目调度\n'));
  assert.equal(w.startsOf('w1.ch1')[0].model, 'm2');
  assert.ok(w.startsOf('w1.ch1')[0].system.startsWith('项目执行\n'));
  assert.equal(d.store.getAgent('w1.ch1.local')?.model, 'prov/m2');
});

test('项目模型选中后不兼容不回退、不起容器', async t => {
  const w = world(t);
  const d = await w.boot();
  w.config.update({ project: 'p1', role: 'main', model: 'prov/m2' });
  const provider = w.providers.repository.get('prov');
  assert.ok(provider);
  w.providers.repository.save({ ...provider, model_capabilities: { m2: { agent: false } } });
  await d.post('不应运行');
  await until(() => d.store.getAgent('main.ch1.local')?.paused_report !== null, '模型不兼容暂停');
  assert.equal(w.startsOf('main.ch1').length, 0);
  assert.equal(d.store.lastTurn('main.ch1.local')?.outcome, 'not_started');
});

test('项目配置损坏按真实失败结束轮次且不起容器', async t => {
  const w = world(t);
  const d = await w.boot({ scanMs: 60_000 });
  writeFileSync(join(w.dir, 'project-agent-config.json'), '{broken');
  await d.post('配置损坏');
  await until(() => d.store.lastTurn('main.ch1.local')?.finished_at !== null && d.store.lastTurn('main.ch1.local') !== undefined, '失败轮次收尾');
  assert.equal(w.startsOf('main.ch1').length, 0);
  assert.equal(d.store.openTurn('main.ch1.local'), undefined);
  assert.equal(d.store.lastTurn('main.ch1.local')?.outcome, 'not_started');
  assert.equal(d.store.lastTurn('main.ch1.local')?.error, '运行器启动失败');
});

test('当前模型：每一轮按配置写在提示最后一行，main 改配置下一轮生效，worker 用派生时定的', async t => {
  const w = world(t);
  const d = await w.boot();
  w.models.setWorkers([REF, 'prov/m2']);
  w.script('main.ch1', async run => {
    await run.list();
    const { address } = resultOf(z.object({ address: z.string() }), (await run.call('worker.spawn', { grants: [], model: 'prov/m2' }, 'spawn-1')).body);
    await run.call('outbox.send', { to: address, body: '做事' }, 'task-1');
    return COMPLETED;
  });
  await d.post('帮我做件事');
  await until(() => w.startsOf('w1.ch1').length === 1 && idle0(d.store, 'w1.ch1.local')(), 'w1 跑完');
  const lastLine = (id: string, index: number) => w.startsOf(id)[index].prompt.split('\n').at(-1);
  assert.equal(lastLine('main.ch1', 0), '当前模型：prov/m1');
  assert.equal(lastLine('w1.ch1', 0), '当前模型：prov/m2');
  assert.equal(w.startsOf('w1.ch1')[0].model, 'm2');

  w.models.set('main', 'prov/m2');
  await until(idle0(d.store, 'main.ch1.local'), 'main 收尾');
  await d.post('你是什么模型');
  await until(() => w.startsOf('main.ch1').length === 2, 'main 第二轮');
  assert.equal(lastLine('main.ch1', 1), '当前模型：prov/m2');
});

// ---- main sleep（第 8.2.2 节）----

type Booted = Awaited<ReturnType<ReturnType<typeof world>['boot']>>;
const MAIN = 'main.ch1.local';
// 给本频道 main 投一条用户消息，会唤醒它。
const poke = async (d: Pick<Booted, 'post'>, body: string) => sent.parse(await d.post(body));
// main 这一轮 sleep 之后，假 CLI 并不自己退出：一直挂着，只有运行器结束容器它才返回。
const sleeping = (minutes: number, before?: (run: Run) => Promise<void>): Script => async run => {
  await run.list();
  await before?.(run);
  await run.call('agent.sleep', { minutes });
  return run.killed;
};
const asleep = (d: Booted) => () => d.store.sleepOf(MAIN) !== undefined && d.store.openTurn(MAIN) === undefined;

test('agent.sleep：运行器真的结束这一轮，按正常完成收尾（不算中断、不通知、不重试），消息 done，到期时间持久，之后不再起容器', async t => {
  const w = world(t);
  const d = await w.boot();
  w.script('main.ch1', sleeping(5));
  const first = await poke(d, '开始');
  await until(asleep(d), 'main 进入 sleep');
  assert.ok(w.fake.kills.includes('main.ch1'), '运行器结束了容器');
  assert.equal(w.fake.live.has('main.ch1'), false);
  const turn = newestTurn(d.store, MAIN);
  assert.equal(turn.outcome, 'completed');
  assert.equal(d.store.getAgent(MAIN)?.failures, 0);
  assert.equal(d.store.getAgent(MAIN)?.paused_report, null);
  assert.equal(statusOf(d.store, first.id), 'done');
  assert.equal(d.reports().length, 0);
  assert.equal(d.store.uncertainCalls(MAIN, null).length, 0);
  const deadline = d.store.sleepOf(MAIN) ?? '';
  const offset = Date.parse(deadline) - START - 5 * 60_000;
  assert.ok(offset >= 0 && offset < 60_000, deadline);
  // 没有新消息、没到期：不再起容器
  await pause(100);
  assert.equal(w.startsOf('main.ch1').length, 1);
  assert.equal(d.store.lastTurn(MAIN)?.id, turn.id);
});

test('sleep 可见：agent.list/get 和收尾推送带 sleep_until；运行中、醒来、停止后为空，chat 和 worker 恒为空', async t => {
  const w = world(t);
  const d = await w.boot();
  const sleepView = z.object({ address: z.string(), sleep_until: z.string().nullable(), running_since: z.string().nullable() });
  const listed = async () => z.object({ agents: z.array(sleepView) }).parse(ok(await d.user('agent.list', { channel: 'ch1' }))).agents;
  const got = async (address: string) => sleepView.parse(ok(await d.user('agent.get', { address })));
  const sleepPushes = () => d.pushes.map(p => z.object({ type: z.string(), address: z.string().optional(), sleep_until: z.string().nullable().optional() }).parse(JSON.parse(p.text)))
    .filter(p => p.type === 'agent' && p.address === MAIN).map(p => p.sleep_until);
  const w1 = await d.spawnWorker();
  assert.equal((await got(MAIN)).sleep_until, null);

  const inTurn = gate();
  let during: z.output<typeof sleepView> | undefined;
  w.script('main.ch1', sleeping(5, async () => { during = await got(MAIN); }), sleeping(5, async () => { await inTurn.opened; }));
  await poke(d, '开始');
  await until(asleep(d), 'main 进入 sleep');
  assert.equal(during?.sleep_until, null, '运行中不算 sleep');
  const deadline = d.store.sleepOf(MAIN);
  assert.ok(deadline);
  assert.equal((await got(MAIN)).sleep_until, deadline);
  assert.equal((await got(MAIN)).running_since, null);
  const all = await listed();
  assert.equal(all.find(a => a.address === MAIN)?.sleep_until, deadline);
  assert.equal(all.find(a => a.address === w1)?.sleep_until, null);
  // 开始时推送为空，收尾时推送带上到期时间
  assert.deepEqual(sleepPushes(), [null, deadline]);
  // 本频道 worker 也看得到
  assert.equal(z.object({ sleep_until: z.string().nullable() }).parse(ok(await d.as(w1)('agent.get', { address: MAIN }))).sleep_until, deadline);

  // 消息唤醒：运行中为空
  await poke(d, '醒醒');
  await until(() => w.startsOf('main.ch1').length === 2 && d.store.openTurn(MAIN) !== undefined, '醒来运行');
  assert.equal((await got(MAIN)).sleep_until, null);
  inTurn.open();
  await until(asleep(d), '再次 sleep');
  assert.notEqual((await got(MAIN)).sleep_until, null);

  // 频道停止：已暂停，sleep 到期不再起作用，不显示
  ok(await d.user('agent.interrupt', { channel: 'ch1' }));
  assert.equal((await got(MAIN)).sleep_until, null);
  assert.notEqual(d.store.sleepOf(MAIN), undefined);

  // 到期唤醒、还没成功收尾（没开始输出、等退避）的不算 sleep
  const w2 = world(t);
  const d2 = await w2.boot();
  w2.script('main.ch1', sleeping(5), async () => CRASHED);
  await poke(d2, '开始');
  await until(asleep(d2), 'main 进入 sleep');
  w2.advance(6 * 60_000);
  await until(() => w2.startsOf('main.ch1').length === 2 && idle0(d2.store, MAIN)(), '到期唤醒的一轮失败');
  assert.notEqual(d2.store.sleepOf(MAIN), undefined);
  assert.equal(z.object({ sleep_until: z.string().nullable() }).parse(ok(await d2.user('agent.get', { address: MAIN }))).sleep_until, null);
});

test('agent.sleep 只给 main、须在运行的一轮里、时长是正整数分钟；这一轮之后的调用被拒绝；提示写明用法和 reply_to', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  failed(await d.as(w1)('agent.sleep', { minutes: 1 }));
  assert.equal(failed(await d.as(MAIN)('agent.sleep', { minutes: 1 })).code, 'FORBIDDEN');
  for (const minutes of [0, -1, 1.5, '5']) assert.equal(failed(await d.as(MAIN)('agent.sleep', { minutes })).code, 'INVALID_ARGUMENTS', String(minutes));
  assert.equal(failed(await d.as(MAIN)('agent.sleep', { minutes: 1, extra: 1 })).code, 'INVALID_ARGUMENTS');
  assert.equal(d.store.sleepOf(MAIN), undefined);

  const turns = createTurns(d.store);
  turns.begin(MAIN, 1, []);
  assert.equal(turns.allows(MAIN, 'history.search'), true);
  turns.sleep(MAIN);
  for (const name of ['history.search', 'outbox.send', 'agent.sleep', 'worker.spawn']) assert.equal(turns.allows(MAIN, name), false, name);
  assert.equal(turns.allows(w1, 'outbox.send'), true);

  assert.match(BUILTIN_DUTIES.main.join('\n'), /agent\.sleep/);
  assert.match(BUILTIN_DUTIES.main.join('\n'), /reply_to/);
});

test('入睡时 inbox 里已有的消息不会漏：这一轮结束后立即醒来处理，不进入 sleep', async t => {
  const w = world(t);
  const d = await w.boot();
  let late = 0;
  w.script('main.ch1', sleeping(60, async () => { late = (await poke(d, '入睡前刚到的')).id; }));
  const first = await poke(d, '开始');
  await until(() => w.startsOf('main.ch1').length === 2 && idle0(d.store, MAIN)(), '醒来处理');
  assert.deepEqual(promptIds(w.startsOf('main.ch1')[1].prompt), [late]);
  assert.equal(statusOf(d.store, first.id), 'done');
  assert.equal(statusOf(d.store, late), 'done');
  assert.equal(d.store.sleepOf(MAIN), undefined);
});

test('任意新消息唤醒 sleeping 的 main（含 worker 的消息），提前唤醒后旧到期不再触发，再 sleep 用新的到期时间', async t => {
  const w = world(t);
  const d = await w.boot();
  w.script('main.ch1', sleeping(5));
  await poke(d, '开始');
  await until(asleep(d), 'main 进入 sleep');
  const w1 = await d.spawnWorker();
  const report = sent.parse(ok(await d.as(w1)('outbox.send', { to: MAIN, body: 'worker 回报' })));
  await until(() => w.startsOf('main.ch1').length === 2 && idle0(d.store, MAIN)(), '消息唤醒');
  assert.deepEqual(promptIds(w.startsOf('main.ch1')[1].prompt), [report.id]);
  assert.equal(d.store.sleepOf(MAIN), undefined);
  // 越过旧的到期时间，扫描多次：不会再起
  w.advance(10 * 60_000);
  await pause(150);
  assert.equal(w.startsOf('main.ch1').length, 2);
  w.script('main.ch1', sleeping(5));
  await poke(d, '再来一条');
  await until(asleep(d), '再次 sleep');
  const again = d.store.sleepOf(MAIN);
  assert.ok(again && Date.parse(again) > START + 10 * 60_000);
});

test('sleep 到期（没有消息）唤醒 main，提示说明到期；没到期不醒', async t => {
  const w = world(t);
  const d = await w.boot();
  w.script('main.ch1', sleeping(5));
  await poke(d, '开始');
  await until(asleep(d), 'main 进入 sleep');
  w.advance(4 * 60_000);
  await pause(100);
  assert.equal(w.startsOf('main.ch1').length, 1);
  w.advance(2 * 60_000);
  await until(() => w.startsOf('main.ch1').length === 2 && idle0(d.store, MAIN)(), '到期唤醒');
  const prompt = w.startsOf('main.ch1')[1].prompt;
  assert.match(prompt, /sleep 已到期/);
  assert.deepEqual(promptIds(prompt), []);
  assert.deepEqual(newestTurn(d.store, MAIN).message_ids, []);
  assert.equal(d.store.sleepOf(MAIN), undefined);
  assert.equal(newestTurn(d.store, MAIN).outcome, 'completed');
});

for (const wake of ['approval.resolved', 'sleep'] as const) test(`Peer 协作频道从 ${wake} 唤醒，按持久化 peer_run_id 恢复原链路与审批策略并返回结果，不启动 chat`, async t => {
  const w = world(t);
  const d = await w.boot();
  d.store.updateProject('p1', { auto_run: false });
  d.store.nodeTokens.setInboundEnabled(true);
  const grant = d.store.transaction(() => d.store.nodeTokens.issue('协作令牌', { projects: ['p1'], connectors: [], apps: [] }, 'auto'));
  d.daemon.register({ name: 'test.peer_change', description: '测试外部变更', schema: z.object({}), roles: ['main'], risk: 'external', execute: () => ({ changed: true }) });
  d.daemon.register({ name: 'test.peer_interrupt', description: '测试中断审批', schema: z.object({}), roles: ['main'], risk: 'interrupt', execute: () => ({ changed: true }) });
  const delegation_id = randomUUID();
  const chain_id = randomUUID();
  const peerHost = grant.token.id.replaceAll('_', '-');
  const channel = `p1-collab-${createHash('sha256').update(JSON.stringify([peerHost, 'source'])).digest('hex').slice(0, 24)}`;
  const address = agentAddress('main', channel);
  const name = `main.${channel}`;
  let usedChains: string[] | undefined;
  let usedPeerRun: string | null | undefined;
  let sentResult = false;
  let sentChain: string | undefined;
  const finish: Script = async run => {
    usedChains = [...(d.turns.chains(address) ?? [])];
    usedPeerRun = d.turns.unambiguousPeerRun(address);
    const approved = await run.call('test.peer_change', {}, 'once-awake');
    if (approved.isError) return CRASHED;
    const sentMsg = await run.call('peer.complete', { result: '完成协作' });
    sentResult = !sentMsg.isError;
    if (!sentMsg.isError) sentChain = chain_id;
    return COMPLETED;
  };
  if (wake === 'approval.resolved') {
    w.script(name, async run => {
      await idle(run);
      const approval = await run.call('test.peer_interrupt', {}, 'trigger-approval');
      assert.equal(approval.isError, false);
      assert.equal(resultOf(z.object({ state: z.string() }), approval.body).state, 'waiting');
      return COMPLETED;
    }, finish);
  } else {
    w.script(name, sleeping(5), finish);
  }
  const accepted = await fetch(new URL('/node/v1/delegate', d.url), { method: 'POST', headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id, project: 'p1', chain_id, from: 'main.source.local', request_id: 'wake', body: '开始协作', hops: 1 }) });
  assert.equal(accepted.status, 200);
  await accepted.json();
  const peerRun = d.store.peerRuns.get(delegation_id);
  assert.ok(peerRun);
  assert.equal(peerRun.channel, channel);
  if (wake === 'approval.resolved') {
    await until(() => d.store.findCall(address, 'test.peer_interrupt', 'trigger-approval')?.state === 'waiting' && idle0(d.store, address)(), '本轮返回并留下待审批操作');
    const [{ id }] = z.object({ approvals: z.array(z.object({ id: z.number() })) }).parse(ok(await d.user('approval.list', {}))).approvals;
    assert.equal(d.store.get(id)?.chain_id, chain_id);
    assert.equal(d.store.get(id)?.peer_run_id, delegation_id);
    ok(await d.user('approval.decide', { id, decision: 'once' }));
  } else {
    await until(() => d.store.sleepOf(address) !== undefined && idle0(d.store, address)(), '协作 main 进入休眠');
    assert.deepEqual(d.store.sleepContext(address), { chain_id, peer_run_id: delegation_id });
    w.advance(6 * 60_000);
  }
  await until(() => d.store.peerRuns.get(delegation_id)?.state === 'completed' && idle0(d.store, address)(), '唤醒轮回传协作结果');
  assert.deepEqual(usedChains, [chain_id]);
  assert.equal(usedPeerRun, delegation_id);
  assert.equal(sentResult, true);
  assert.equal(sentChain, chain_id);
  assert.equal(d.store.findCall(address, 'test.peer_change', 'once-awake')?.authorization, 'auto');
  assert.equal(d.store.findCall(address, 'test.peer_change', 'once-awake')?.peer_run_id, delegation_id);
  assert.equal(d.store.peerRuns.get(delegation_id)?.result, '完成协作');
  assert.equal(d.store.sleepOf(address), undefined);
});

test('消息和到期同时发生只恢复一轮，消息保留；sleep 时长不设上限（远超 setTimeout 的上限也照常到期）', async t => {
  const w = world(t);
  // 扫描间隔很长：到期不靠周期扫描，只由消息触发，才能让两者同时出现在同一次唤醒里
  const d = await w.boot({ scanMs: 3_600_000 });
  const year = 365 * 24 * 60;
  w.script('main.ch1', sleeping(year));
  await poke(d, '开始');
  await until(asleep(d), 'main 进入 sleep');
  assert.ok(Date.parse(d.store.sleepOf(MAIN) ?? '') - START > 2 ** 31, '到期时间超过 setTimeout 的上限');
  w.advance(year * 60_000 + 1);
  const message = await poke(d, '到期的同时来的');
  await until(() => w.startsOf('main.ch1').length === 2 && idle0(d.store, MAIN)(), '恢复一轮');
  const prompt = w.startsOf('main.ch1')[1].prompt;
  assert.deepEqual(promptIds(prompt), [message.id]);
  assert.match(prompt, /sleep 已到期/);
  await pause(100);
  assert.equal(w.startsOf('main.ch1').length, 2);
  assert.equal(statusOf(d.store, message.id), 'done');
});

test('重启：未到期的继续等待，到期的启动后恢复；sleep 中途 daemon 退出的一轮按 sleep 收尾而不是重放', async t => {
  const w = world(t);
  const d1 = await w.boot({ scanMs: 3_600_000 });
  w.script('main.ch1', sleeping(5));
  await poke(d1, '开始');
  await until(asleep(d1), 'main 进入 sleep');
  const deadline = d1.store.sleepOf(MAIN);
  d1.crash();

  const d2 = await w.boot({ scanMs: 3_600_000 });
  await pause(100);
  assert.equal(d2.store.sleepOf(MAIN), deadline);
  assert.equal(w.startsOf('main.ch1').length, 1);
  d2.crash();

  w.advance(10 * 60_000);
  const d3 = await w.boot({ scanMs: 3_600_000 });
  await until(() => w.startsOf('main.ch1').length === 2 && idle0(d3.store, MAIN)(), '启动后恢复到期的');
  assert.match(w.startsOf('main.ch1')[1].prompt, /sleep 已到期/);
  assert.equal(d3.store.sleepOf(MAIN), undefined);
  d3.crash();

  // 调了 agent.sleep、轮还没收尾 daemon 就退出：重启按 sleep 完成收尾，消息 done，不起容器重放
  const stale = openStore(join(w.dir, 'octopus.sqlite'));
  const row = stale.insert({ project: 'p1', channel: 'ch1', from: 'chat.ch1.local', to: MAIN, kind: 'message', body: '睡前的', status: 'claimed', request_id: null, chain_id: 'c-1', hops: 1, created_at: '2026-11-06T10:00:00.000Z' });
  stale.update(row.id, { claimed_at: '2026-11-06T10:00:00.000Z' });
  const open = stale.addTurn({ address: MAIN, message_ids: [row.id], started_at: '2026-11-06T10:00:00.000Z' });
  stale.markFirstCall(open.id, '2026-11-06T10:00:01.000Z');
  stale.setSleep(MAIN, new Date(START + 60 * 60_000).toISOString());
  stale.close();
  const starts = w.startsOf('main.ch1').length;
  const d4 = await w.boot({ scanMs: 3_600_000 });
  assert.equal(statusOf(d4.store, row.id), 'done');
  assert.equal(newestTurn(d4.store, MAIN).outcome, 'completed');
  assert.equal(d4.store.getAgent(MAIN)?.failures, 0);
  assert.equal(d4.store.sleepOf(MAIN), new Date(START + 60 * 60_000).toISOString());
  assert.equal(w.startsOf('main.ch1').length, starts);
});

test('频道停止包含 sleeping 的 main：和 worker 共用一条通知、写同一个 paused_report；通知和到期都不唤醒它，只有“继续”才恢复，worker 照常被停', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  const output = gate();
  // worker 在 main sleep 期间照常运行
  w.script('w1.ch1', async run => {
    await run.list();
    await run.call('history.search', {});
    output.open();
    return run.killed;
  });
  w.script('main.ch1', sleeping(30, async () => { ok(await d.as(MAIN)('outbox.send', { to: w1, body: '慢慢做' })); }));
  await poke(d, '开始');
  await output.opened;
  await until(asleep(d), 'main 进入 sleep');
  assert.equal(w.fake.live.has('main.ch1'), false);
  assert.equal(d.store.openTurn(w1) !== undefined, true, 'worker 仍在运行');

  assert.deepEqual(ok(await d.user('agent.interrupt', { channel: 'ch1' })), { running: true });
  const report = d.reports().at(-1);
  assert.equal(report?.body, '已停止');
  assert.equal(d.reports().length, 1);
  assert.equal(d.store.getAgent(MAIN)?.paused_report, report?.id);
  assert.equal(d.store.getAgent(w1)?.paused_report, report?.id);
  assert.equal(z.object({ paused_report: z.number() }).parse(ok(await d.user('agent.get', { address: MAIN }))).paused_report, report?.id);
  // 停止事件等 main 恢复后消费
  assert.deepEqual(d.store.inbox(MAIN), []);
  assert.deepEqual(d.store.events.pending(MAIN, 10).map(event => event.type), ['channel.stopped']);
  w.advance(24 * 60 * 60_000);
  await pause(150);
  assert.equal(w.startsOf('main.ch1').length, 1);
  assert.deepEqual(d.store.inbox(MAIN), []);
  assert.deepEqual(d.store.events.pending(MAIN, 10).map(event => event.type), ['channel.stopped']);
  assert.equal(d.store.openTurn(MAIN), undefined);
  // 重复点击没有副作用
  assert.deepEqual(ok(await d.user('agent.interrupt', { channel: 'ch1' })), { running: false });
  assert.equal(d.reports().length, 1);

  await until(idle0(d.store, w1), 'worker 按 stopped 收尾');
  assert.equal(newestTurn(d.store, w1).outcome, 'stopped');
  // 用户继续：main 带着通知醒来，worker 继续
  assert.deepEqual(ok(await d.user('agent.resume', { report: report?.id })), { resumed: true, waiting: 0 });
  await until(() => w.startsOf('main.ch1').length === 2, 'main 恢复');
  assert.deepEqual(eventLines(w.startsOf('main.ch1')[1].prompt).map(event => event.type), ['channel.stopped']);
  assert.equal(d.store.sleepOf(MAIN), undefined);
  assert.equal(d.store.getAgent(MAIN)?.paused_report, null);
});

test('只有 sleeping 的 main 时频道停止也生效，重启后仍暂停，到期不恢复', async t => {
  const w = world(t);
  const d1 = await w.boot({ scanMs: 3_600_000 });
  w.script('main.ch1', sleeping(5));
  await poke(d1, '开始');
  await until(asleep(d1), 'main 进入 sleep');
  assert.deepEqual(ok(await d1.user('agent.interrupt', { channel: 'ch1' })), { running: true });
  const report = d1.reports().at(-1);
  assert.equal(d1.store.getAgent(MAIN)?.paused_report, report?.id);
  assert.equal(w.fake.kills.length, 1, '只有 sleep 时的那次结束，停止没有再杀容器');
  d1.crash();

  w.advance(60 * 60_000);
  const d2 = await w.boot({ scanMs: 20 });
  await pause(150);
  assert.equal(w.startsOf('main.ch1').length, 1);
  assert.equal(d2.store.getAgent(MAIN)?.paused_report, report?.id);
  assert.deepEqual(ok(await d2.user('agent.resume', { report: report?.id })), { resumed: true, waiting: 0 });
  await until(() => w.startsOf('main.ch1').length === 2, '继续后恢复');
});

test('agent.interrupt：本频道 daemon 重启前留下的确认请求和停止一起提交作废，作废失败时停止也不提交', async t => {
  const w = world(t);
  const d = await w.boot();
  w.script('main.ch1', sleeping(5));
  await poke(d, '开始');
  await until(asleep(d), 'main 进入 sleep');
  const approval = { risk: 'interrupt', reason: '会中断正在运行的 Agent', cause_id: null };
  const waiting = d.store.insert({ project: 'p1', channel: 'ch1', from: MAIN, to: 'daemon', kind: 'call', status: 'done', chain_id: null, hops: 0,
    created_at: new Date(START).toISOString(), body: JSON.stringify({ arguments: {}, approval }), request_id: 'q', cmd: 'desktop.restart', state: 'waiting' }).id;
  // 作废写到一半失败（如 daemon 在这里崩溃）：暂停没有单独提交
  const finishCall = d.store.finishCall;
  const crash = t.mock.method(d.store, 'finishCall', (id: number, change: Parameters<typeof finishCall>[1]) => {
    if (id === waiting) throw new Error('daemon 崩溃');
    finishCall(id, change);
  });
  assert.equal(failed(await d.user('agent.interrupt', { channel: 'ch1' })).code, 'EXECUTION_FAILED');
  crash.mock.restore();
  assert.deepEqual([d.store.getAgent(MAIN)?.paused_report, d.store.get(waiting)?.state], [null, 'waiting']);
  assert.ok(!d.reports().some(r => r.event_type === 'channel.stopped'));

  assert.deepEqual(ok(await d.user('agent.interrupt', { channel: 'ch1' })), { running: true });
  const stopped = d.reports().find(r => r.event_type === 'channel.stopped');
  assert.equal(d.store.getAgent(MAIN)?.paused_report, stopped?.id);
  assert.equal(d.store.get(waiting)?.outcome, 'expired');
});

test('系统事件投给本频道 main：包含事件类型和对象，唤醒 sleep 中的 main 并写进提示；不投别的频道；不能绕过暂停', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  w.script('main.ch1', sleeping(30), sleeping(30), sleeping(30));
  await poke(d, '开始');
  await until(asleep(d), 'main 进入 sleep');

  // worker 没能运行而暂停：事件唤醒 sleep 中的 main
  d.store.updateAgent(w1, { model: 'prov/gone' });
  ok(await d.as(MAIN)('outbox.send', { to: w1, body: '干活' }));
  await until(() => w.startsOf('main.ch1').length === 2 && asleep(d)(), 'worker 暂停的事件唤醒 main');
  const paused = d.reports().at(-1);
  assert.ok(paused);
  assert.deepEqual([paused.origin, paused.from, paused.to, paused.event_type, paused.event_object], ['system', 'daemon', MAIN, 'agent.paused', `agent:${w1}`]);
  assert.deepEqual(eventLines(w.startsOf('main.ch1')[1].prompt).map(e => [e.type, e.payload.object]), [['agent.paused', `agent:${w1}`]]);
  // 不广播：别的频道的 main 收不到
  assert.deepEqual(d.store.inbox('main.ch2.local'), []);
  assert.equal(d.store.claimed('main.ch2.local').length, 0);

  // 用户停止 worker：事件对象是那个 worker；main 能从提示里看出停的是谁
  ok(await d.user('worker.stop', { address: w1 }));
  await until(() => w.startsOf('main.ch1').length === 3 && asleep(d)(), 'worker 停止的事件唤醒 main');
  const stopped = d.reports().at(-1);
  assert.deepEqual([stopped?.body, stopped?.event_type, stopped?.event_object], ['已停止', 'worker.stopped', `agent:${w1}`]);
  assert.deepEqual(eventLines(w.startsOf('main.ch1')[2].prompt).map(e => [e.type, e.payload.object]), [['worker.stopped', `agent:${w1}`]]);
  // main 自己停的 worker 不写事件
  const w2 = await d.spawnWorker();
  ok(await d.as(MAIN)('worker.stop', { address: w2 }));
  assert.equal(d.reports().at(-1)?.id, stopped?.id);

  // 频道停止：一条通知，对象是频道；之后的事件照常进队列，但不能绕过暂停唤醒 main
  ok(await d.user('agent.interrupt', { channel: 'ch1' }));
  const channelStop = d.reports().at(-1);
  assert.deepEqual([channelStop?.event_type, channelStop?.event_object], ['channel.stopped', 'channel:ch1']);
  const w3 = await d.spawnWorker();
  ok(await d.user('worker.stop', { address: w3 }));
  const later = d.reports().at(-1);
  assert.equal(later?.event_object, `agent:${w3}`);
  await pause(150);
  assert.equal(w.startsOf('main.ch1').length, 3);
  assert.deepEqual(d.store.inbox(MAIN), []);
  assert.deepEqual(d.store.events.pending(MAIN, 10).map(event => event.type), ['channel.stopped', 'worker.stopped']);
});

test('worker 一轮被中断：事件类型 agent.interrupted、对象是这个 worker', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  w.script('w1.ch1', async run => {
    await run.list();
    await run.call('history.search', {});
    return CRASHED;
  });
  ok(await d.as(MAIN)('outbox.send', { to: w1, body: '干活' }));
  await until(() => d.reports().length === 1, '中断通知');
  assert.deepEqual([d.reports()[0].body, d.reports()[0].event_type, d.reports()[0].event_object], ['处理中断，正在继续', 'agent.interrupted', `agent:${w1}`]);
});

test('没有 sleep 的一轮被用户停止仍按 stopped 收尾，不产生 sleep 状态', async t => {
  const w = world(t);
  const d = await w.boot();
  const output = gate();
  w.script('main.ch1', async run => {
    await run.list();
    await run.call('history.search', {});
    output.open();
    return run.killed;
  });
  const first = await poke(d, '开始');
  await output.opened;
  ok(await d.user('agent.interrupt', { channel: 'ch1' }));
  await until(idle0(d.store, MAIN), 'main 收尾');
  assert.equal(newestTurn(d.store, MAIN).outcome, 'stopped');
  assert.equal(statusOf(d.store, first.id), 'claimed');
  assert.equal(d.store.sleepOf(MAIN), undefined);
});

test('到期唤醒的一轮没能开始输出：到期记录保留，退避后重试，成功后只消费一次，旧到期不再开轮', async t => {
  const w = world(t);
  const d = await w.boot();
  w.script('main.ch1', sleeping(5));
  await poke(d, '开始');
  await until(asleep(d), 'main 进入 sleep');
  w.script('main.ch1', async () => CRASHED);
  w.advance(6 * 60_000);
  await until(() => w.startsOf('main.ch1').length === 2 && idle0(d.store, MAIN)(), '到期唤醒的一轮失败');
  assert.equal(newestTurn(d.store, MAIN).outcome, 'not_started');
  assert.deepEqual(newestTurn(d.store, MAIN).message_ids, []);
  assert.notEqual(d.store.sleepOf(MAIN), undefined, '失败后到期记录还在');
  // 退避期内不重试
  await pause(100);
  assert.equal(w.startsOf('main.ch1').length, 2);
  w.advance(61_000);
  await until(() => w.startsOf('main.ch1').length === 3 && idle0(d.store, MAIN)(), '退避后重试');
  assert.match(w.startsOf('main.ch1')[2].prompt, /sleep 已到期/);
  assert.equal(newestTurn(d.store, MAIN).outcome, 'completed');
  assert.equal(d.store.sleepOf(MAIN), undefined);
  w.advance(10 * 60_000);
  await pause(150);
  assert.equal(w.startsOf('main.ch1').length, 3);
});

test('到期唤醒的一轮在首次输出前 daemon 退出：重启后到期记录仍在，再次唤醒，成功后清掉', async t => {
  const w = world(t);
  const d1 = await w.boot({ scanMs: 3_600_000 });
  w.script('main.ch1', sleeping(5));
  await poke(d1, '开始');
  await until(asleep(d1), 'main 进入 sleep');
  d1.crash();
  w.advance(10 * 60_000);
  // 到期唤醒的一轮已经开始、还没输出就被杀
  const stale = openStore(join(w.dir, 'octopus.sqlite'));
  const open = stale.addTurn({ address: MAIN, message_ids: [], started_at: new Date(START + 6 * 60_000).toISOString() });
  stale.markSleepWoken(MAIN, open.id);
  stale.close();
  const d2 = await w.boot({ scanMs: 3_600_000 });
  await until(() => w.startsOf('main.ch1').length === 2 && idle0(d2.store, MAIN)(), '重启后再次唤醒');
  assert.match(w.startsOf('main.ch1')[1].prompt, /sleep 已到期/);
  assert.equal(d2.store.lastTurn(MAIN, 'not_started')?.id, open.id);
  assert.equal(newestTurn(d2.store, MAIN).outcome, 'completed');
  assert.equal(d2.store.sleepOf(MAIN), undefined);
});

test('sleep 时还没结束的调用记为结果不明，不被 completed 藏起来：下次唤醒的提示列出它们，原 request_id 不重放', async t => {
  const w = world(t);
  const d = await w.boot();
  w.script('main.ch1', sleeping(60, async () => {
    const started = d.store.openTurn(MAIN)?.started_at;
    assert.ok(started);
    // 和 sleep 并行、还没返回的 worker.stop
    d.store.insert({
      project: 'p1', channel: 'ch1', from: MAIN, to: 'daemon', kind: 'call', body: JSON.stringify({ arguments: { address: 'w1.ch1.local' } }),
      status: 'done', request_id: 'stop-1', chain_id: null, hops: 0, created_at: new Date(Date.parse(started) + 1).toISOString(),
      cmd: 'worker.stop', state: 'executing', authorization: 'auto',
    });
  }));
  const first = await poke(d, '开始');
  await until(asleep(d), 'main 进入 sleep');
  assert.equal(d.store.findCall(MAIN, 'worker.stop', 'stop-1')?.outcome, 'uncertain');
  assert.equal(newestTurn(d.store, MAIN).outcome, 'stopped');
  assert.equal(statusOf(d.store, first.id), 'done');
  assert.equal(d.store.getAgent(MAIN)?.failures, 0);
  assert.equal(d.reports().length, 0);

  await poke(d, '醒来');
  await until(() => w.startsOf('main.ch1').length === 2 && idle0(d.store, MAIN)(), '醒来');
  const prompt = w.startsOf('main.ch1')[1].prompt;
  assert.match(prompt, /结果不明/);
  assert.ok(prompt.includes('"cmd":"worker.stop"') && prompt.includes('"request_id":"stop-1"'), prompt);
  assert.equal(d.store.findCall(MAIN, 'worker.stop', 'stop-1')?.outcome, 'uncertain');
  // 核对后这一轮正常完成，边界前进：再下一轮不再列出
  assert.equal(newestTurn(d.store, MAIN).outcome, 'completed');
  await poke(d, '又一条');
  await until(() => w.startsOf('main.ch1').length === 3 && idle0(d.store, MAIN)(), '第三次');
  assert.ok(!w.startsOf('main.ch1')[2].prompt.includes('worker.stop'));
});

test('approval.resolved 不唤醒已停止或已暂停的 main：照常进事件队列，不起新的一轮', async t => {
  const w = world(t);
  const d = await w.boot();
  // 这里测确认结果的投递，p1 关掉自动执行，shell.exec 才会等确认。
  d.store.updateProject('p1', { auto_run: false });
  const worker = await d.spawnWorker();
  enlistAgent(d.store, MAIN);
  const starts = w.startsOf('main.ch1').length;
  const pending = async () => z.object({ approvals: z.array(z.object({ id: z.number() })) }).parse(ok(await d.user('approval.list', {}))).approvals;
  const resolved = () => d.reports().filter(r => r.event_type === 'approval.resolved');

  // 已停止
  d.store.updateAgent(MAIN, { stopped_at: '2026-11-06T10:00:00.000Z' });
  const first = d.as(worker)('shell.exec', { host: 'local', command: 'true' });
  const [a] = await pending();
  ok(await d.user('approval.decide', { id: a.id, decision: 'reject' }));
  assert.equal(failed(await first).code, 'FORBIDDEN');
  const [r1] = resolved();
  assert.deepEqual([r1.to, r1.status], [MAIN, 'done']);
  await pause(50);
  assert.equal(w.startsOf('main.ch1').length, starts);

  // 已暂停（用上一条通知作暂停原因，状态改动本身不唤醒）
  d.store.updateAgent(MAIN, { stopped_at: null, paused_report: r1.id });
  const second = d.as(worker)('shell.exec', { host: 'local', command: 'true' });
  const [b] = await pending();
  ok(await d.user('approval.decide', { id: b.id, decision: 'reject' }));
  failed(await second);
  assert.deepEqual(resolved().map(r => [r.to, r.status]), [[MAIN, 'done'], [MAIN, 'done']]);
  assert.deepEqual(d.store.events.pending(MAIN, 10).map(event => event.type), ['approval.resolved', 'approval.resolved']);
  assert.deepEqual(d.store.inbox(MAIN), []);
  await pause(50);
  assert.equal(w.startsOf('main.ch1').length, starts);
});

test('确认结果作为结构化回调交给 main，无需读取信箱', async t => {
  const w = world(t);
  const d = await w.boot();
  // 这里测确认结果怎样交给 main，p1 关掉自动执行，shell.exec 才会等确认。
  d.store.updateProject('p1', { auto_run: false });
  const worker = await d.spawnWorker();
  enlistAgent(d.store, MAIN);
  const call = d.as(worker)('shell.exec', { host: 'local', command: 'true' });
  const [{ id }] = z.object({ approvals: z.array(z.object({ id: z.number() })) }).parse(ok(await d.user('approval.list', {}))).approvals;
  ok(await d.user('approval.decide', { id, decision: 'reject' }));
  failed(await call);
  const resolved = d.reports().find(r => r.event_type === 'approval.resolved');
  assert.ok(resolved);
  await until(() => w.startsOf('main.ch1').length === 1 && statusOf(d.store, resolved.id) === 'done', 'main 处理确认结果');
  const prompt = w.startsOf('main.ch1')[0].prompt;
  const [event] = eventLines(prompt);
  assert.deepEqual([event.type, event.payload.object, event.payload.decision], ['approval.resolved', `approval:${id}`, 'rejected']);
  assert.doesNotMatch(prompt, /信箱通知|event_object/);
  assert.deepEqual(d.store.inbox(MAIN), []);
});

test('连接器事件经 HTTP 与空闲 WebSocket 进入项目订阅，展示时间线并由 chat 通知后交给 main', { timeout: 10000 }, async t => {
  const w = world(t);
  const d = await w.boot();
  const eventType = 'hooks.message.received';
  const otherType = 'hooks.message.sent';
  const payload_schema = { type: 'object', properties: { room: { type: 'string' } } };
  let declaration: unknown[] = [eventType];
  const peer = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ openapi: '3.0.0', paths: {}, 'x-octopus': {
      id: 'hooks', events: declaration, ws: { path: '/ws', protocol: 'octopus-http-ws-v1' },
    } }));
  });
  const sockets = new WebSocketServer({ server: peer, path: '/ws' });
  const http = createHttpConnector({ read: () => { throw new Error('测试连接器无需出站凭证'); },
    receiveEvent: (app, frame) => { d.mailbox.ingestEvent(app, frame); } });
  t.after(async () => {
    await http.close();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await new Promise<void>(resolve => peer.close(() => resolve()));
  });
  peer.listen(0, '127.0.0.1');
  await once(peer, 'listening');
  const endpoint = peer.address();
  assert.ok(endpoint && typeof endpoint === 'object');
  const spec = `http://127.0.0.1:${endpoint.port}/openapi.json`;
  const connectors = createConnectors([{ program: http, source: 'builtin' }]);
  const apps = createApps({ store: d.store, connectors });
  apps.register(d.daemon.register, d.mailbox);
  registerConnectors(d.daemon.register, { connectors, apps, store: d.store, mailbox: d.mailbox, cmds: d.daemon.cmds });
  declaration = ['approval.resolved'];
  assert.equal(failed(await d.user('connector.install', { name: 'hooks', spec })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await d.user('connector.install', { name: 'approval', spec })).code, 'INVALID_ARGUMENTS');
  declaration = [{ name: 'other.message' }];
  assert.equal(failed(await d.user('connector.install', { name: 'hooks', spec })).code, 'INVALID_ARGUMENTS');
  declaration = [eventType, { name: eventType }];
  assert.equal(failed(await d.user('connector.install', { name: 'hooks', spec })).code, 'INVALID_ARGUMENTS');
  declaration = [{ name: eventType, description: '收到消息', payload_schema }, otherType];
  ok(await d.user('connector.install', { name: 'hooks', spec }));
  assert.deepEqual(d.store.getConnector('hooks')?.options_schema.events, [eventType, otherType]);
  const at = new Date(START).toISOString();
  d.store.addApp({ name: 'bot', kind: 'connector', connector: 'hooks', credential: null, config: { base_url: new URL(spec).origin }, created_at: at, updated_at: at });
  d.store.setProjectApps('p1', ['bot']);
  const details = z.object({ description: z.string().optional(), payload_schema: z.record(z.string(), z.unknown()) });
  const types = z.object({ types: z.array(details.partial().extend({ type: z.string(), schema: z.unknown() })) });
  const catalog = types.parse(ok(await d.user('event.types', {}))).types.filter(event => event.type.startsWith('hooks.'));
  assert.deepEqual(catalog[0], { type: eventType, schema: payload_schema, description: '收到消息', payload_schema });
  assert.equal(catalog[1]?.type, otherType);
  assert.equal(catalog[1]?.description, undefined);
  assert.equal(catalog[1]?.payload_schema?.type, 'object');
  assert.deepEqual(catalog[1]?.schema, catalog[1]?.payload_schema);
  const schedules = z.object({ event_types: z.array(details.partial().extend({ source_app: z.string().nullable(), event_type: z.string() })) });
  assert.deepEqual(schedules.parse(ok(await d.user('schedule.list', { project_id: 'p1' }))).event_types.filter(event => event.source_app === 'bot'), [
    { source_app: 'bot', event_type: eventType, description: '收到消息', payload_schema },
    { source_app: 'bot', event_type: otherType, payload_schema: catalog[1]?.payload_schema },
  ]);
  d.store.setProjectApps('p1', []);
  assert.ok(!schedules.parse(ok(await d.user('schedule.list', { project_id: 'p1' }))).event_types.some(event => event.source_app === 'bot'));
  d.store.setProjectApps('p1', ['bot']);
  const appView = z.looseObject({ name: z.string(), event_ingest_key_set: z.boolean().optional() });
  async function checkIngestStatus(set: boolean, token?: string) {
    const { apps } = z.object({ apps: z.array(appView) }).parse(ok(await d.user('app.list', {})));
    const bot = apps.find(app => app.name === 'bot');
    const fetched = appView.parse(ok(await d.user('app.get', { name: 'bot' })));
    assert.equal(bot?.event_ingest_key_set, set);
    assert.deepEqual(fetched, bot);
    assert.ok(apps.every(app => app.name === 'bot' || !Object.hasOwn(app, 'event_ingest_key_set')));
    if (token) {
      const encoded = JSON.stringify([apps, fetched]);
      const hash = createHash('sha256').update(token).digest('hex');
      assert.ok(!encoded.includes(token) && !encoded.includes(hash));
    }
  }
  await checkIngestStatus(false);
  assert.equal(failed(await d.as(MAIN)('app.get', { name: 'bot' })).code, 'NOT_FOUND');
  d.store.addChannel({ id: 'cx', project: 'p2', name: 'cx', created_at: at });
  const settings = { project_id: 'p1', channel_id: 'ch1', event_type: 'hooks.*', target_role: 'main', filter_json: { room: 'ops' }, prompt: '检查服务' };
  assert.equal(failed(await d.as(MAIN)('event.subscribe', settings)).code, 'NOT_FOUND');
  assert.equal(failed(await d.user('event.subscribe', { ...settings, channel_id: 'cx' })).code, 'NOT_FOUND');
  const subscription = z.object({ subscription: z.object({ id: z.uuid() }) });
  const mainSub = subscription.parse(ok(await d.user('event.subscribe', settings))).subscription;
  const streamSub = subscription.parse(ok(await d.user('event.subscribe', { ...settings, event_type: eventType, target_role: 'stream' }))).subscription;
  ok(await d.user('event.subscribe', { ...settings, project_id: 'p2', channel_id: 'cx' }));
  assert.equal(failed(await d.as('user:other')('event.unsubscribe', mainSub)).code, 'NOT_FOUND');
  const issue = async () => z.object({ token: z.string() }).parse(ok(await d.user('event.ingest_key_issue', { app: 'bot' }, randomUUID()))).token;
  const initial = await issue();
  const token = await issue();
  await checkIngestStatus(true, token);
  assert.ok(!JSON.stringify(d.store.search({ project: null }, { cmd: 'event.ingest_key_issue' }, { limit: 20, offset: 0, order: 'asc' }).rows).includes(token));
  const local = d.daemon.server.address();
  assert.ok(local && typeof local === 'object');
  const post = (frame: unknown, key = token) => fetch(`http://127.0.0.1:${local.port}/events/ingest`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(frame),
  });
  const frame = { event_type: eventType, dedupe_key: 'http-1', payload: { room: 'ops', text: '消息' } };
  assert.equal((await post(frame, initial)).status, 401);
  assert.equal((await post({ ...frame, event_type: 'approval.resolved' })).status, 403);
  assert.equal((await post({ ...frame, event_type: 'hooks.unknown' })).status, 403);
  assert.equal((await post({ ...frame, app: 'other' })).status, 400);
  assert.equal((await post({ ...frame, depth: MAX_EVENT_DEPTH + 1 })).status, 400);
  assert.equal((await post({ ...frame, chain_id: randomUUID(), depth: 1 })).status, 400);
  const nested = JSON.parse('{"child":'.repeat(2000) + 'null' + '}'.repeat(2000));
  assert.equal((await post({ ...frame, payload: nested })).status, 400);

  const mainScript: Script = async run => {
    await run.list();
    assert.match(run.request.prompt, /instruction 是用户设置/);
    const [event] = eventLines(run.request.prompt);
    assert.equal(event.instruction, '检查服务');
    assert.equal(event.payload.room, 'ops');
    assert.deepEqual(resultOf(searched, (await run.call('inbox.read', {})).body).messages, []);
    assert.equal((await run.call('channel.post', { channel: 'ch1', body: '开始检查' })).isError, false);
    return COMPLETED;
  };
  w.script('main.ch1', mainScript, mainScript);
  const accepted = z.object({ id: z.uuid(), duplicate: z.boolean() });
  const first = await post(frame);
  assert.equal(first.status, 200);
  const event = accepted.parse(await first.json());
  assert.equal(event.duplicate, false);
  assert.deepEqual(accepted.parse(await (await post(frame)).json()), { id: event.id, duplicate: true });
  await until(() => w.startsOf('main.ch1').length === 1 && d.store.events.pending('main.ch1.local', 1).length === 0 && idle0(d.store, 'main.ch1.local')(), '第一次订阅执行完成');
  assert.equal(w.startsOf('main.cx').length, 0);
  assert.equal(d.reports().filter(row => row.event_type === eventType).length, 1);
  assert.ok(d.pushes.some(push => push.user && push.text.includes(`系统事件：${eventType} 已触发`)));
  const eventPage = z.object({ events: z.array(z.object({ id: z.uuid(), cursor: z.number() })) });
  const result = eventPage.parse(ok(await d.user('event.read', { id: streamSub.id }))).events;
  assert.deepEqual(result.map(row => row.id), [event.id]);
  assert.deepEqual(eventPage.parse(ok(await d.user('event.list', { project_id: 'p1', channel_id: 'ch1' }))).events, result);
  ok(await d.user('event.ack', { id: streamSub.id, cursor: result[0].cursor }));

  const connecting = once(sockets, 'connection', { signal: AbortSignal.timeout(3000) });
  http.followEvents(apps.eventPeers);
  const [socket] = await connecting;
  socket.send(JSON.stringify({ type: 'event', ...frame, dedupe_key: 'ws-1', chain_id: event.id, depth: 1 }));
  await until(() => w.startsOf('main.ch1').length === 2 && d.store.events.pending('main.ch1.local', 1).length === 0 && idle0(d.store, 'main.ch1.local')(), 'WebSocket 事件执行完成');
  socket.send(JSON.stringify({ type: 'event', ...frame, dedupe_key: 'ws-1', chain_id: event.id, depth: 1 }));
  socket.send(JSON.stringify({ type: 'event', ...frame, dedupe_key: 'ws-ignored', payload: { room: 'other' } }));
  await until(() => d.store.events.query(null, undefined, 0, 20).some(event => event.dedupe_key === 'ws-ignored'), '合法事件帧未关闭 WebSocket');
  assert.equal(d.reports().filter(row => row.event_type === eventType).length, 2);
  assert.ok(w.startsOf('main.ch1').every(request => eventLines(request.prompt)[0].chain_id === event.id));

  d.store.setDisabledApps('p1', ['bot']);
  assert.equal((await post({ ...frame, dedupe_key: 'disabled' })).status, 200);
  assert.deepEqual(eventPage.parse(ok(await d.user('event.read', { id: streamSub.id }))).events, []);
  assert.deepEqual(d.store.events.pending('main.ch1.local', 10), []);
  assert.equal(d.reports().filter(row => row.event_type === eventType).length, 2);
  for (let depth = 2; depth <= MAX_EVENT_DEPTH; depth++) {
    assert.equal((await post({ ...frame, dedupe_key: `depth-${depth}`, chain_id: event.id, depth })).status, 200);
  }
  assert.equal((await post({ ...frame, dedupe_key: 'loop', chain_id: event.id, depth: MAX_EVENT_DEPTH + 1 })).status, 400);
  ok(await d.user('event.ingest_key_revoke', { app: 'bot' }));
  await checkIngestStatus(false, token);
  assert.equal((await post(frame)).status, 401);
});

test('schedule.fired 只交给目标频道的 main，事件与时间线共同回滚', async t => {
  const w = world(t);
  const d = await w.boot();
  for (const channel_id of ['ch1', 'ch2']) ok(await d.user('event.subscribe', { project_id: 'p1', channel_id, event_type: 'schedule.fired', target_role: 'main' }));
  const fire = () => d.mailbox.systemEvent('ch1', '备份', { type: 'schedule.fired', object: 'schedule:daily', dedupe_key: 'daily/2026-12-05' });
  assert.throws(() => d.store.transaction(() => { fire(); throw new Error('rollback'); }), /rollback/);
  assert.deepEqual(d.store.events.query('p1', undefined, 0, 10), []);
  assert.deepEqual(d.reports(), []);
  w.script('main.ch1', async run => {
    await run.list();
    assert.equal(eventLines(run.request.prompt)[0].type, 'schedule.fired');
    assert.equal((await run.call('channel.post', { channel: 'ch1', body: '备份已开始' })).isError, false);
    return COMPLETED;
  });
  const event = d.store.transaction(fire);
  assert.deepEqual(d.store.transaction(fire), { id: event.id, duplicate: true });
  await until(() => w.startsOf('main.ch1').length === 1 && idle0(d.store, 'main.ch1.local')(), 'main 执行计划事件');
  assert.deepEqual(d.reports().map(row => row.body), ['定时任务：备份 已触发']);
  assert.equal(w.startsOf('main.ch2').length, 0);
  const messages = d.store.search({ project: 'p1' }, { kind: 'message' }, { limit: 20, offset: 0, order: 'asc' }).rows;
  assert.deepEqual(messages.map(row => row.body), ['备份已开始']);
});

const scheduled = { project_id: 'p1', channel_id: 'ch1', name: '发布检查', prompt: '检查发布进度' };
const scheduleIdentity = z.object({ schedule: z.object({ id: z.string(), enabled: z.boolean(), next_run_at: z.number().nullable(), last_status: z.string(), notify_mode: z.string(), overlap_policy: z.string() }) });
const runNowResult = z.object({ event_id: z.uuid(), run: z.object({ id: z.string(), status: z.string() }).nullable() });

test('计划 CRUD、项目隔离和单次自动停用', async t => {
  const w = world(t);
  const d = await w.boot();
  const args = { ...scheduled, trigger_kind: 'once', run_at: START + 60_000, notify_mode: 'on_error', overlap_policy: 'queue_latest' };
  assert.equal(failed(await d.as(MAIN)('schedule.create', { ...args, project_id: 'p2' })).code, 'FORBIDDEN');
  assert.equal(failed(await d.user('schedule.create', { ...args, project_id: 'p2' })).code, 'NOT_FOUND');
  const { schedule: { id } } = scheduleIdentity.parse(ok(await d.user('schedule.create', args)));
  const { schedule } = scheduleIdentity.parse(ok(await d.user('schedule.update', { project_id: 'p1', id, name: '例行检查' })));
  assert.equal(schedule.notify_mode, 'on_error');
  assert.equal(schedule.overlap_policy, 'queue_latest');
  assert.equal(schedule.next_run_at, START + 60_000);
  assert.equal(failed(await d.user('schedule.get', { project_id: 'p2', id })).code, 'NOT_FOUND');
  assert.equal(failed(await d.user('schedule.delete', { project_id: 'p2', id })).code, 'NOT_FOUND');
  w.advance(60_000);
  d.mailbox.schedules.tick();
  assert.equal(d.store.schedules.get(id)?.enabled, false);
  assert.equal(d.store.schedules.get(id)?.next_run_at, null);
  d.mailbox.schedules.tick();
  await until(() => d.store.schedules.recent(id, 10)[0]?.status === 'done', '单次计划完成');
  assert.equal(d.store.schedules.recent(id, 10).length, 1);
  assert.ok(!d.reports().some(r => r.event_type === 'schedule.done'));
  const sub = d.store.schedules.get(id)?.subscription_id;
  ok(await d.user('schedule.delete', { project_id: 'p1', id }));
  assert.equal(d.store.schedules.get(id), undefined);
  assert.deepEqual(d.store.schedules.recent(id, 10), []);
  assert.equal(d.store.events.pending('main.ch1.local', 10).some(event => event.subscription_id === sub), false);
});

test('Cron 的到期时刻和运行记录跨重启去重', async t => {
  const w = world(t);
  const first = await w.boot();
  const { schedule: { id, next_run_at } } = scheduleIdentity.parse(ok(await first.user('schedule.create', { ...scheduled, trigger_kind: 'cron', cron_expr: '* * * * *' })));
  assert.ok(next_run_at);
  w.advance(60_000);
  first.mailbox.schedules.tick();
  await until(() => first.store.schedules.recent(id, 10)[0]?.status === 'done', 'Cron 首次运行');
  const prior = first.store.schedules.recent(id, 10)[0];
  const settings = first.store.schedules.get(id);
  assert.ok(settings);
  await first.exit();
  const restarted = await w.boot();
  restarted.store.schedules.advance(id, next_run_at, true);
  restarted.mailbox.schedules.tick();
  assert.deepEqual(restarted.store.schedules.recent(id, 10), [prior]);
  assert.equal(restarted.store.schedules.get(id)?.next_run_at, next_run_at + 60_000);
  assert.equal(restarted.store.events.get(prior.event_id)?.dedupe_key, `schedule:${id}:${next_run_at}`);
});

for (const overlap_policy of ['skip', 'queue_latest'] as const) {
  test(`计划重叠策略 ${overlap_policy}：只允许一个运行`, async t => {
    const w = world(t);
    const d = await w.boot();
    const { schedule: { id } } = scheduleIdentity.parse(ok(await d.user('schedule.create', { ...scheduled, trigger_kind: 'cron', cron_expr: '* * * * *', overlap_policy })));
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    w.script('main.ch1', async run => { await gate; return idle(run); }, idle);
    const fire = async () => runNowResult.parse(ok(await d.user('schedule.run_now', { project_id: 'p1', id }, randomUUID())));
    const first = await fire();
    assert.equal(first.run?.status, 'running');
    const older = await fire();
    const latest = await fire();
    assert.equal(older.run?.status ?? null, overlap_policy === 'skip' ? 'skipped' : null);
    assert.equal(latest.run?.status ?? null, older.run?.status ?? null);
    release();
    await until(() => d.store.schedules.knownRun(id, first.event_id)?.status === 'done', '首次运行完成');
    d.mailbox.schedules.tick();
    if (overlap_policy === 'queue_latest') {
      await until(() => d.store.schedules.knownRun(id, latest.event_id)?.status === 'done', '最新的排队运行完成');
      assert.equal(d.store.schedules.knownRun(id, older.event_id), undefined);
    }
    assert.deepEqual(d.store.schedules.recent(id, 10).map(run => run.status).sort(), overlap_policy === 'skip' ? ['done', 'skipped', 'skipped'] : ['done', 'done']);
  });
}

test('项目事件计划检查来源应用、前缀和等值条件；禁用或移除后暂停', async t => {
  const w = world(t);
  const d = await w.boot();
  const at = new Date(START).toISOString();
  const event_type = 'hooks.finished';
  d.store.addConnector({ name: 'hooks', protocol: 'http', spec: 'https://example.invalid/openapi.json', description: '', version: '1',
    options_schema: { auth: { mode: 'none' }, events: [event_type] }, created_at: at, updated_at: at, read_at: at });
  for (const name of ['bot', 'other']) d.store.addApp({ name, kind: 'connector', connector: 'hooks', credential: null, config: {}, created_at: at, updated_at: at });
  const args = { ...scheduled, trigger_kind: 'event', event_type: 'hooks.*', source_app: 'bot', filter_json: { outcome: 'ready' } };
  assert.equal(failed(await d.user('schedule.create', args)).code, 'INVALID_ARGUMENTS');
  d.store.setProjectApps('p1', ['bot', 'other']);
  const { schedule: { id } } = scheduleIdentity.parse(ok(await d.user('schedule.create', args)));
  const push = (app: string, outcome: string) => d.mailbox.ingestEvent(app, { event_type, payload: { outcome } });
  push('other', 'ready');
  push('bot', 'pending');
  assert.deepEqual(d.store.schedules.recent(id, 10), []);
  const accepted = push('bot', 'ready');
  await until(() => d.store.schedules.knownRun(id, accepted.id)?.status === 'done', '连接器事件执行完成');
  assert.ok(d.reports().some(report => report.body === '系统事件：发布检查 已触发'));
  d.store.setDisabledApps('p1', ['bot']);
  const suppressed = push('bot', 'ready');
  assert.equal(d.store.schedules.knownRun(id, suppressed.id), undefined);
  assert.equal(scheduleIdentity.parse(ok(await d.user('schedule.get', { project_id: 'p1', id }))).schedule.last_status, 'paused_app_disabled');
  d.store.setProjectApps('p1', ['other']);
  assert.equal(scheduleIdentity.parse(ok(await d.user('schedule.get', { project_id: 'p1', id }))).schedule.last_status, 'paused_app_disabled');
});

test('手动计划即时投影，main 直接执行，完成时汇报结果', async t => {
  const w = world(t);
  const d = await w.boot();
  const { schedule: { id } } = scheduleIdentity.parse(ok(await d.user('schedule.create', { ...scheduled, trigger_kind: 'cron', cron_expr: '* * * * *' })));
  w.script('main.ch1', async run => {
    await run.list();
    const summary = z.object({ run_id: z.string(), notify_mode: z.literal('always') });
    summary.parse(JSON.parse(run.request.prompt.split('\n').find(line => line.startsWith('{"run_id"')) ?? '{}'));
    assert.equal((await run.call('channel.post', { channel: 'ch1', body: '检查通过' })).isError, false);
    return COMPLETED;
  });
  const result = runNowResult.parse(ok(await d.user('schedule.run_now', { project_id: 'p1', id }, 'manual-1')));
  assert.equal(result.run?.status, 'running');
  assert.equal(d.store.events.get(result.event_id)?.type, 'schedule.fired');
  assert.ok(d.reports().some(report => report.body === '定时任务：发布检查 已触发'));
  await until(() => d.store.schedules.knownRun(id, result.event_id)?.status === 'done', '执行完成并结算');
  assert.ok(d.reports().some(report => report.body === '计划：发布检查 已完成'));
  assert.ok(d.store.search({ project: 'p1', channel: 'ch1' }, { kind: 'message' }, { limit: 20, offset: 0, order: 'asc' }).rows.some(r => r.body === '检查通过'));
  assert.equal(w.startsOf('main.ch2').length, 0);
});

test('系统事件按频道触发计划，main 无法继续时记录失败', async t => {
  const w = world(t, { roles: [] });
  const d = await w.boot();
  const { schedule: { id } } = scheduleIdentity.parse(ok(await d.user('schedule.create', { ...scheduled, trigger_kind: 'event', event_type: 'worker.*' })));
  const fire = (channel: string) => d.store.transaction(() => d.mailbox.systemEvent(channel, '停止', { type: 'worker.stopped', object: 'agent:w1', deliver: false }));
  fire('ch2');
  assert.deepEqual(d.store.schedules.recent(id, 10), []);
  fire('ch1');
  await until(() => d.store.getAgent(MAIN)?.paused_report != null && d.store.openTurn(MAIN) === undefined, 'main 缺少模型并暂停');
  d.mailbox.schedules.tick();
  assert.equal(d.store.schedules.recent(id, 10)[0].status, 'failed');
  assert.ok(d.reports().some(report => report.event_type === 'schedule.failed'));
  assert.deepEqual(d.store.inbox(MAIN), []);
});

test('计划等待真实审批，异常汇报模式在正常完成时保持安静', async t => {
  const w = world(t);
  const d = await w.boot();
  d.store.updateProject('p1', { auto_run: false });
  d.daemon.register({ name: 'fixture.approval', roles: ['main'], risk: 'external', description: '确认流程测试', schema: z.strictObject({}), execute: () => ({ ok: true }) });
  const { schedule: { id } } = scheduleIdentity.parse(ok(await d.user('schedule.create', { ...scheduled, trigger_kind: 'cron', cron_expr: '* * * * *', notify_mode: 'on_error' })));
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let approvalReqId = '';
  w.script('main.ch1', async run => {
    await run.list();
    const res = resultOf(z.object({ state: z.literal('waiting'), id: z.number(), request_id: z.string() }), (await run.call('fixture.approval', {})).body);
    approvalReqId = res.request_id;
    z.object({ run_id: z.string() }).parse(JSON.parse(run.request.prompt.split('\n').find(line => line.startsWith('{"run_id"')) ?? '{}'));
    assert.equal((await run.call('agent.sleep', { minutes: 5 })).isError, false);
    return COMPLETED;
  }, async run => {
    await run.list();
    assert.equal((await run.call('fixture.approval', {}, approvalReqId)).isError, false);
    await gate;
    return COMPLETED;
  });
  const { event_id } = runNowResult.parse(ok(await d.user('schedule.run_now', { project_id: 'p1', id })));
  await until(() => d.reports().some(row => row.event_type === 'schedule.approval'), '频道提示需要确认');
  assert.equal(d.store.schedules.knownRun(id, event_id)?.status, 'running');
  const { approvals: [approval] } = z.object({ approvals: z.array(z.object({ id: z.number() })) }).parse(ok(await d.user('approval.list', {})));
  ok(await d.user('approval.decide', { id: approval.id, decision: 'once' }));
  await until(() => w.startsOf('main.ch1').length === 2, '审批通过后 main 续跑');
  assert.equal(d.store.schedules.knownRun(id, event_id)?.status, 'running');
  release();
  await until(() => d.store.schedules.knownRun(id, event_id)?.status === 'done', 'main 轮次结算');
  assert.equal(d.reports().some(row => row.event_type === 'schedule.done'), false);
});

test('删除目标频道时，SQLite 一并回收运行、订阅和投递，保留 schema 版本', async t => {
  const w = world(t);
  const d = await w.boot();
  const { schedule: { id } } = scheduleIdentity.parse(ok(await d.user('schedule.create', { ...scheduled, trigger_kind: 'cron', cron_expr: '* * * * *' })));
  const { event_id } = runNowResult.parse(ok(await d.user('schedule.run_now', { project_id: 'p1', id })));
  const subscription = d.store.schedules.get(id)?.subscription_id;
  assert.ok(subscription);
  await d.exit();
  const db = new DatabaseSync(join(w.dir, 'octopus.sqlite'));
  try {
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, 'connector_app_v1');
    assert.equal(db.prepare('DELETE FROM channels WHERE id = ?').run('ch1').changes, 1);
    assert.equal(db.prepare('SELECT 1 FROM schedules WHERE id = ?').get(id), undefined);
    assert.equal(db.prepare('SELECT 1 FROM schedule_runs WHERE schedule_id = ?').get(id), undefined);
    assert.equal(db.prepare('SELECT 1 FROM project_event_subscriptions WHERE id = ?').get(subscription), undefined);
    assert.equal(db.prepare('SELECT 1 FROM event_deliveries WHERE event_id = ?').get(event_id), undefined);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
});

test('Round 8 P1 #1 removeVolume 按地址并发去重，失败后清理记录并允许重试', async t => {
  const w = world(t);
  let claudeCalls = 0;
  let codexCalls = 0;
  let agyCalls = 0;
  let codexFails = false;
  let hold = gate();
  const claude: RunnerContainers = {
    async start() { throw new Error('不应启动 claude'); }, async kill() {}, async sweep() {},
    async removeVolume() { claudeCalls++; },
  };
  const codex: RunnerContainers = {
    async start() { throw new Error('不应启动 codex'); }, async kill() {}, async sweep() {},
    async removeVolume() {
      codexCalls++;
      await hold.opened;
      if (codexFails) throw new Error('codex volume busy');
    },
  };
  const agy: RunnerContainers = {
    async start() { throw new Error('不应启动 agy'); }, async kill() {}, async sweep() {},
    async removeVolume() { agyCalls++; },
  };
  const d = await w.boot({ runtimes: { claude, codex, agy } });

  // 1) 两次并发 removeVolume 复用同一个 in-flight Promise：各 runtime 只调一次。
  const p1 = d.runner.removeVolume('main.ch1.local');
  const p2 = d.runner.removeVolume('main.ch1.local');
  assert.equal(p1, p2, '并发 removeVolume 应返回同一个 Promise');
  await pause(20);
  hold.open();
  await Promise.all([p1, p2]);
  assert.deepEqual([claudeCalls, codexCalls, agyCalls], [1, 1, 1]);

  codexFails = true;
  hold = gate();
  const f1 = d.runner.removeVolume('main.ch1.local');
  const f2 = d.runner.removeVolume('main.ch1.local');
  assert.equal(f1, f2);
  hold.open();
  await assert.rejects(f1, /codex：codex volume busy/);
  await assert.rejects(f2, /codex：codex volume busy/);
  assert.deepEqual([claudeCalls, codexCalls, agyCalls], [2, 2, 2]);

  codexFails = false;
  hold = gate();
  hold.open();
  await d.runner.removeVolume('main.ch1.local');
  assert.deepEqual([claudeCalls, codexCalls, agyCalls], [3, 3, 3]);
  await d.exit();
});

test('Round 8 P1 #2 runner.kill 不盲目重试掩盖 selected.kill 失败；失败后清掉 stopping 允许显式重试', async t => {
  const w = world(t);
  let killCalls = 0;
  let releaseTurn = () => {};
  const turnEntered = gate();
  const claude: RunnerContainers = {
    async start() {
      turnEntered.open();
      return await new Promise<TurnExit>(resolve => { releaseTurn = () => resolve({ code: 137, stdout: '', stderr: '被结束' }); });
    },
    async kill() {
      killCalls++;
      // 模拟脏 UID 清理在轮次已进入 active.completed 后失败：若 runner.kill 盲目重试第二次，第二次会成功并掩盖第一次失败。
      if (killCalls === 1) throw new Error('dirty uid kill failed');
      releaseTurn();
    },
    async removeVolume() {},
    async sweep() {},
  };
  const d = await w.boot({ runtimes: { claude } });
  await d.post('触发一轮');
  await turnEntered.opened;

  await assert.rejects(d.runner.kill('main.ch1.local'), /dirty uid kill failed/);
  assert.equal(killCalls, 1, 'runner.kill 不得盲目调用第二次 selected.kill 掩盖失败');

  // 失败后 handle.stopping 已清除，调用方显式重试时可以再次杀容器并成功。
  await d.runner.kill('main.ch1.local');
  assert.equal(killCalls, 2);
  await until(idle0(d.store, 'main.ch1.local'), '重试 kill 后收尾');
  await d.exit();
});


test('agent.interrupt 拒绝已移除的接管模式', async t => {
  const w = world(t);
  const d = await w.boot();
  assert.equal(failed(await d.user('agent.interrupt', { channel: 'ch1', mode: 'takeover' })).code, 'INVALID_ARGUMENTS');
});

test('两层暂停保留 worker、会话和卷，频道恢复所有暂停的 Agent', async t => {
  const w = world(t);
  const d = await w.boot();
  const worker = await d.spawnWorker();
  const main = 'main.ch1.local';
  const active: Script = async run => { await run.list(); return run.killed; };
  w.fake.holdShell = true;
  w.script('main.ch1', active);
  let shellCall: Promise<unknown> | undefined;
  w.script('w1.ch1', async run => {
    await run.list();
    shellCall = run.call('shell.exec', { host: 'local', command: 'git status' });
    return run.killed;
  });
  await d.post('对话');
  ok(await d.as(main)('outbox.send', { to: worker, body: '后台任务' }));
  await until(() => w.fake.live.size === 2, '主对话和 worker 开始');
  const workerToken = w.startsOf('w1.ch1')[0].token;
  const mainSession = d.store.getAgent(main)?.session_id;
  const workerSession = d.store.getAgent(worker)?.session_id;
  w.fake.desktops.add('w1.ch1');
  assert.deepEqual(ok(await d.user('agent.interrupt', { channel: 'ch1', mode: 'main' })), { running: true });
  assert.equal(d.store.getAgent(main)?.pause_code, 'manual');
  assert.equal(d.store.getAgent(worker)?.pause_code, null);
  assert.equal(d.daemon.agents.caller(workerToken), worker);
  assert.match(d.reports().at(-1)?.body ?? '', /已暂停$/);
  await until(() => d.pushes.some(p => p.text.includes('任务输出')), 'shell 实时输出');
  assert.equal(w.fake.shellCommand?.killed, false);
  await pause(210);
  d.runner.output(worker, 'Bearer secret-placeholder');
  d.runner.output(worker, '\x1b[31m运行正常\x1b[0m');
  d.runner.output(worker, '被节流');
  assert.deepEqual(ok(await d.user('agent.interrupt', { channel: 'ch1', mode: 'emergency' })), { running: true });
  assert.equal(d.daemon.agents.caller(workerToken), undefined);
  assert.match(d.reports().at(-1)?.body ?? '', /已紧急暂停$/);
  for (const address of [main, worker]) {
    assert.equal(d.store.getAgent(address)?.pause_code, address === worker ? 'emergency_stop' : 'manual');
    assert.equal(d.store.getAgent(address)?.stopped_at, null);
  }
  assert.deepEqual([d.store.getAgent(main)?.session_id, d.store.getAgent(worker)?.session_id], [mainSession, workerSession]);
  assert.deepEqual([...w.fake.volumes].sort(), ['main.ch1', 'w1.ch1']);
  assert.ok(w.fake.desktops.has('w1.ch1'));
  assert.deepEqual(w.fake.browserClosed, []);
  assert.equal(w.fake.shellCommand?.killed, true);
  await shellCall;
  const events = d.pushes.map(p => JSON.parse(p.text)).filter(p => p.address === worker);
  assert.deepEqual(events.filter(p => p.type === 'agent.activity').map(p => [p.kind, p.summary ?? p.line]), [
    ['tool', 'shell.exec'], ['tool', 'shell.exec · git'], ['output', '任务输出'], ['output', '运行正常'], ['clear', undefined],
  ]);
  assert.ok(events.some(p => p.type === 'agent' && p.channel === 'ch1' && p.role === 'worker' && p.pause_code === 'emergency_stop' && p.stopped_at === null));
  await until(() => [main, worker].every(address => !d.store.openTurn(address)), '暂停收尾');
  assert.deepEqual(ok(await d.user('agent.resume', { channel: 'ch1' })), { resumed: true, waiting: 0 });
  for (const address of [main, worker]) {
    const record = d.store.getAgent(address);
    assert.deepEqual([record?.paused_report, record?.pause_code, record?.pause_message, record?.retries], [null, null, null, 0]);
  }
  const replay = ok(await d.user('agent.resume', { channel: 'ch1' }));
  assert.deepEqual(replay, { resumed: false, waiting: 0 });
});

test('代理在本轮关联已脱敏的上游错误，首次失败立即暂停', async t => {
  const w = world(t);
  const upstream = createServer((_request, response) => {
    response.writeHead(400).end(JSON.stringify({ error: { code: 'model_not_found', detail: 'sensitive-fixture' } }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const provider = w.providers.repository.get('prov');
  assert.ok(provider?.auth === 'api_key');
  w.providers.repository.save({ ...provider, base_url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` });
  const d = await w.boot();
  w.config.update({ role: 'main', effort: 'high' });
  w.script('main.ch1', async run => {
    const response = await fetch(new URL('/ai/prov/v1/messages', run.request.url), { headers: { authorization: `Bearer ${run.request.token}` } });
    assert.equal(response.status, 400);
    await response.text();
    return { ...CRASHED, stderr: '[claude-code:unrecognized_model] ignored warning' };
  });
  await d.post('模型失败');
  await until(() => d.store.getAgent('main.ch1.local')?.paused_report != null, '模型错误暂停');
  assert.equal(w.startsOf('main.ch1').length, 1);
  assert.equal(w.startsOf('main.ch1')[0].effort, 'high');
  assert.equal(d.store.getAgent('main.ch1.local')?.pause_code, 'model_unrecognized');
  assert.equal(newestTurn(d.store, 'main.ch1.local').error, '模型服务不支持当前模型');
  assert.ok(d.reports().every(report => !report.body.includes('sensitive-fixture')));
});


test('紧急急停保留额度用尽的 worker 的原暂停记录', async t => {
  const w = world(t);
  const d = await w.boot();
  const worker = await d.spawnWorker();
  w.script('w1.ch1', async run => {
    await run.list();
    return { ...CRASHED, stdout: JSON.stringify({ error: { code: 'quota_exceeded' } }) };
  });
  ok(await d.as('main.ch1.local')('outbox.send', { to: worker, body: '后台任务' }));
  await until(() => d.store.getAgent(worker)?.pause_code === 'quota_exceeded' && idle0(d.store, worker)(), 'worker 因额度暂停');
  const before = d.store.getAgent(worker);
  assert.ok(before?.paused_report);
  assert.equal(before.pause_message, '模型服务额度已用完');
  const token = d.daemon.agents.issue(worker);
  ok(await d.user('agent.interrupt', { channel: 'ch1', mode: 'emergency' }));
  const after = d.store.getAgent(worker);
  assert.equal(after?.pause_code, before.pause_code);
  assert.equal(after?.pause_message, before.pause_message);
  assert.equal(after?.paused_report, before.paused_report);
  assert.equal(d.daemon.agents.caller(token), undefined);
});


test('已选角色模型禁用时按 no_model 暂停，重新启用后使用原模型', async t => {
  const w = world(t);
  const provider = w.providers.repository.get('prov');
  assert.ok(provider);
  w.providers.repository.save({ ...provider, default_model: 'm2', disabled_models: ['m1'] });
  const d = await w.boot();
  const hello = z.object({ id: z.number() }).parse(await d.post('你好'));
  const address = 'main.ch1.local';
  await until(() => d.store.getAgent(address)?.paused_report != null, '禁用模型暂停');
  const record = d.store.getAgent(address);
  assert.equal(record?.pause_code, 'no_model');
  assert.match(record?.pause_message ?? '', /换选或重新启用/);
  assert.equal(newestTurn(d.store, address).outcome, 'not_started');
  assert.equal(w.startsOf('main.ch1').length, 0);
  assert.equal(w.models.get('main'), REF);
  w.providers.repository.save({ ...provider, default_model: 'm2' });
  ok(await d.user('agent.resume', { report: record?.paused_report }));
  await until(() => statusOf(d.store, hello.id) === 'done', '原模型恢复');
  assert.deepEqual(w.startsOf('main.ch1').map(run => run.model), ['m1']);
});


test('已派生 worker 的模型被禁用后按 no_model 暂停', async t => {
  const w = world(t);
  const d = await w.boot();
  const address = await d.spawnWorker();
  const provider = w.providers.repository.get('prov');
  assert.ok(provider);
  w.providers.repository.save({ ...provider, disabled_models: ['m1'] });
  ok(await d.as('main.ch1.local')('outbox.send', { to: address, body: '处理任务' }));
  await until(() => d.store.getAgent(address)?.paused_report != null, 'worker 禁用模型暂停');
  assert.equal(d.store.getAgent(address)?.pause_code, 'no_model');
  assert.match(d.store.getAgent(address)?.pause_message ?? '', /角色模型已禁用/);
  assert.equal(newestTurn(d.store, address).outcome, 'not_started');
  assert.equal(w.startsOf('w1.ch1').length, 0);
});


test('信箱纯内部消息使用短窗口，用户加入后切换到长窗口且后续信件不延期', async t => {
  const w = world(t);
  const d = await w.boot({ scanMs: 60_000, internalCoalesceMs: 200, userCoalesceMs: 800 });
  const worker = await d.spawnWorker();
  const internal = async (body: string) => sent.parse(ok(await d.as(worker)('outbox.send', { to: 'main.ch1.local', body })));
  w.script('main.ch1', idle, idle, idle);
  const firstAt = performance.now();
  const first = await internal('内部一');
  const next = await internal('内部二');
  await pause(100);
  assert.equal(w.startsOf('main.ch1').length, 0);
  await until(() => w.startsOf('main.ch1').length === 1, '内部窗口', 600);
  assert.ok(performance.now() - firstAt >= 190);
  assert.deepEqual(promptIds(w.startsOf('main.ch1')[0].prompt), [first.id, next.id]);
  await until(idle0(d.store, 'main.ch1.local'), '第一轮结束');

  const pending = await internal('内部先到');
  await pause(50);
  const userAt = performance.now();
  const user = sent.parse(await d.post('用户随后到'));
  await pause(500);
  const joined = await internal('内部再到');
  assert.equal(w.startsOf('main.ch1').length, 1);
  await until(() => w.startsOf('main.ch1').length === 2, '混合窗口', 650);
  assert.ok(performance.now() - userAt >= 790);
  assert.deepEqual(promptIds(w.startsOf('main.ch1')[1].prompt), [pending.id, user.id, joined.id]);
  await until(idle0(d.store, 'main.ch1.local'), '混合轮结束');

  const userFirstAt = performance.now();
  const userFirst = sent.parse(await d.post('用户先到'));
  await pause(500);
  const internalLast = await internal('内部随后到');
  assert.equal(w.startsOf('main.ch1').length, 2);
  await until(() => w.startsOf('main.ch1').length === 3, '用户窗口', 650);
  assert.ok(performance.now() - userFirstAt >= 790);
  assert.deepEqual(promptIds(w.startsOf('main.ch1')[2].prompt), [userFirst.id, internalLast.id]);
});

test('信箱通知合并并限制每轮 20 封，批量查收正文且拒绝轮外信件', async t => {
  const w = world(t);
  const d = await w.boot({ coalesceMs: 120 });
  const read = z.object({ messages: z.array(z.object({ id: z.number(), body: z.string(), attachments: z.array(z.unknown()) })) });
  const received: number[][] = [];
  let overflow: number;
  const handle: Script = async run => {
    await run.list();
    const ids = promptIds(run.request.prompt);
    assert.match(run.request.prompt, /只在信件正文中的标记/);
    const { messages } = resultOf(read, (await run.call('inbox.read', {})).body);
    assert.deepEqual(messages.map(message => message.id), ids);
    assert.ok(messages.every(message => message.body.startsWith('只在信件正文中的标记')));
    const last = ids.at(-1);
    assert.deepEqual(resultOf(read, (await run.call('inbox.read', { ids: [last, ids[0]] })).body).messages.map(m => m.id), [ids[0], last]);
    if (!received.length) {
      d.store.update(overflow, { status: 'claimed' });
      assert.equal(failure.parse((await run.call('inbox.ack', { ids: [ids[0], overflow] })).body).error.code, 'INVALID_ARGUMENTS');
      assert.equal(statusOf(d.store, ids[0]), 'claimed');
      d.store.update(overflow, { status: 'queued' });
      assert.equal(failure.parse((await run.call('inbox.read', { ids: [overflow] })).body).error.code, 'INVALID_ARGUMENTS');
      assert.equal(failure.parse((await run.call('inbox.read', { ids: [ids[0], ids[0]] })).body).error.code, 'INVALID_ARGUMENTS');
    }
    if (received.length) assert.equal(failure.parse((await run.call('inbox.ack', { ids: [received[0][0]] })).body).error.code, 'INVALID_ARGUMENTS');
    await run.call('inbox.ack', { ids });
    received.push(ids);
    return COMPLETED;
  };
  w.script('main.ch1', handle, handle);
  const ids: number[] = [];
  for (let i = 0; i < 22; i++) ids.push(sent.pick({ id: true }).parse(await d.post(`只在信件正文中的标记 ${i}`)).id);
  overflow = ids[20];
  assert.equal(w.startsOf('main.ch1').length, 0);
  await until(() => received.length === 2 && idle0(d.store, 'main.ch1.local')(), '批次接续完成');
  assert.deepEqual(received, [ids.slice(0, 20), ids.slice(20)]);
  assert.equal(w.startsOf('main.ch1').length, 2);
});

test('只读后补跑一次，显式确认结单，仍未处理则暂停', async t => {
  for (const ack of [true, false]) {
    const w = world(t);
    const d = await w.boot();
    d.store.updateProject('p1', { auto_run: false });
    const address = 'main.ch1.local';
    const justRead: Script = async run => {
      await run.list();
      assert.equal((await run.call('inbox.read', {})).isError, false);
      return COMPLETED;
    };
    w.script('main.ch1', justRead, ack ? idle : justRead);
    const { id } = sent.pick({ id: true }).parse(await d.post('待处理信件'));
    await until(() => w.startsOf('main.ch1').length === 2 && idle0(d.store, address)(), '自动补跑完成');
    assert.match(w.startsOf('main.ch1')[1].prompt, /上一轮已结束但未调用处理或发信工具/);
    assert.equal(statusOf(d.store, id), ack ? 'done' : 'claimed');
    assert.equal(d.store.getAgent(address)?.pause_code, ack ? null : 'unhandled_turn');
    if (!ack) assert.equal(d.store.getAgent(address)?.pause_message, '信件未处理，请恢复后查收并回复、转交或确认无需回复');
  }
});

test('部分确认只结单指定信件，恢复后重新获得一次自动补跑', async t => {
  const w = world(t);
  const d = await w.boot({ coalesceMs: 120 });
  d.store.updateProject('p1', { auto_run: false });
  const address = 'main.ch1.local';
  const justList: Script = async run => { await run.list(); return COMPLETED; };
  w.script('main.ch1', async run => {
    await run.list();
    const [id] = promptIds(run.request.prompt);
    assert.equal((await run.call('inbox.ack', { ids: [id] })).isError, false);
    return COMPLETED;
  }, justList, justList, idle);
  const first = sent.pick({ id: true }).parse(await d.post('本轮确认')).id;
  const second = sent.pick({ id: true }).parse(await d.post('等待补跑')).id;
  await until(() => w.startsOf('main.ch1').length === 2 && idle0(d.store, address)(), '部分确认后补跑并暂停');
  assert.deepEqual(promptIds(w.startsOf('main.ch1')[1].prompt), [second]);
  assert.equal(statusOf(d.store, first), 'done');
  assert.equal(statusOf(d.store, second), 'claimed');
  assert.equal(d.store.getAgent(address)?.pause_code, 'unhandled_turn');
  assert.equal(d.store.getAgent(address)?.unhandled_count, 2);
  assert.deepEqual(ok(await d.user('agent.resume', { channel: 'ch1' })), { resumed: true, waiting: 0 });
  await until(() => w.startsOf('main.ch1').length === 4 && idle0(d.store, address)(), '恢复后重新补跑并结单');
  assert.deepEqual(promptIds(w.startsOf('main.ch1')[3].prompt), [second]);
  assert.equal(statusOf(d.store, second), 'done');
  assert.equal(d.store.getAgent(address)?.pause_code, null);
  assert.equal(d.store.getAgent(address)?.unhandled_count, 0);
});

test('inbox.read 按 MCP 字符预算分批，超长单封保留合法 JSON', async t => {
  const w = world(t);
  const d = await w.boot({ coalesceMs: 120 });
  const read = z.object({ messages: z.array(z.object({ id: z.number(), body: z.string(), truncated: z.literal(true).optional() })), remaining_ids: z.array(z.number()) });
  const long = '长'.repeat(30_000);
  const oversized = '🦑"\\'.repeat(20_000);
  let verified = false;
  w.script('main.ch1', async run => {
    await run.list();
    const ids = promptIds(run.request.prompt);
    const fetchPage = async (ids?: number[]) => {
      const page = await run.call('inbox.read', ids ? { ids } : {});
      assert.ok(page.text.length <= 48_000);
      return resultOf(read, page.body);
    };
    const first = await fetchPage();
    assert.deepEqual(first, { messages: [{ id: ids[0], body: long }], remaining_ids: ids.slice(1) });
    const second = await fetchPage(first.remaining_ids);
    assert.deepEqual(second, { messages: [{ id: ids[1], body: long }], remaining_ids: ids.slice(2) });
    const third = await fetchPage(second.remaining_ids);
    assert.deepEqual(third.remaining_ids, []);
    assert.equal(third.messages[0].id, ids[2]);
    assert.equal(third.messages[0].truncated, true);
    assert.ok(third.messages[0].body.length < oversized.length && oversized.startsWith(third.messages[0].body));
    assert.doesNotMatch(third.messages[0].body, /[\uD800-\uDBFF]$/);
    assert.equal((await run.call('inbox.ack', { ids })).isError, false);
    verified = true;
    return COMPLETED;
  });
  for (const body of [long, long, oversized]) await d.post(body);
  await until(() => verified && idle0(d.store, 'main.ch1.local')(), '分批和截断校验完成');
});

test('轮次超时立即撤销令牌并中断 CLI，保留信件供下一轮处理', async t => {
  const w = world(t);
  const d = await w.boot({ turnTimeoutMs: 50 });
  d.store.updateProject('p1', { auto_run: false });
  const address = 'main.ch1.local';
  w.script('main.ch1', run => run.killed, idle);
  const { id } = sent.pick({ id: true }).parse(await d.post('超时后续跑'));
  await until(() => statusOf(d.store, id) === 'done' && idle0(d.store, address)(), '超时后自动续跑');
  assert.deepEqual(w.fake.kills, ['main.ch1']);
  assert.equal(w.startsOf('main.ch1')[0].signal?.aborted, true);
  assert.equal(w.startsOf('main.ch1').length, 2);
  assert.equal(d.store.lastTurn(address, 'interrupted')?.error, '处理过程中断');
  assert.equal(await client(w.startsOf('main.ch1')[0], forever()).list(), 401);
});


test('agent.interrupt evicts the selected runtime while an attempt is still preparing', async t => {
  const w = world(t, { roles: ['main'] });
  const entered = gate();
  const release = gate();
  const evicted: string[] = [];
  w.providers.repository.save({ id: 'local', name: 'Codex', api: 'responses', runtime: 'codex', auth: 'chatgpt', models: ['m1'], default_model: 'm1', status: 'unchecked', checked_at: null, error: null });
  w.models.set('main', 'local/m1');
  const codex: RunnerContainers = {
    async start() { assert.fail('停止后不应启动'); }, async kill() { assert.fail('准备中应驱逐空闲进程'); },
    async evictIdle(id) { evicted.push(id); }, async sweep() {}, async removeVolume() {},
  };
  const agy: RunnerContainers = {
    ...codex,
    async evictIdle() { entered.open(); await release.opened; },
  };
  const d = await w.boot({ runtimes: { codex, agy } });
  await d.post('准备启动');
  await entered.opened;
  try {
    const pending = d.user('agent.interrupt', { channel: 'ch1' });
    await until(() => evicted.includes('main.ch1'), '目标运行器的空闲进程已在准备阶段驱逐');
    release.open();
    assert.deepEqual(ok(await pending), { running: true });
  } finally {
    release.open();
  }
});

for (const mode of ['main', 'chat', 'emergency']) {
  test(`agent.interrupt ${mode} evicts stopped and paused agents without reporting a running turn`, async t => {
    const w = world(t);
    const evicted: string[] = [];
    const codex: RunnerContainers = {
      async start() { assert.fail('不应启动'); }, async kill() { assert.fail('无运行中轮次'); },
      async evictIdle(id) { evicted.push(id); }, async sweep() {}, async removeVolume() {},
    };
    const d = await w.boot({ runtimes: { codex } });
    assert.deepEqual(ok(await d.user('agent.interrupt', { channel: 'ch1', mode })), { running: true });
    d.store.updateAgent('main.ch1.local', { stopped_at: new Date(START).toISOString() });
    evicted.length = 0;
    assert.deepEqual(ok(await d.user('agent.interrupt', { channel: 'ch1', mode })), { running: false });
    assert.deepEqual(evicted.sort(), ['main.ch1']);
  });
}

test('main 真流式输出：工具边界重置、正常完成自动落库与标记 handled、重连快照、channel.post 去重、失败清理与权限隔离', async t => {
  const w = world(t);
  const d = await w.boot();
  d.store.addProject({ id: 'p2', name: '项目二', kind: 'user', auto_run: true, created_at: new Date(START).toISOString() });
  d.store.addChannel({ id: 'ch_other', project: 'p2', name: '他项频道', created_at: new Date(START).toISOString() });
  const pushed: Array<{ frame: Record<string, unknown>; canUser: boolean; canOtherProjectMain: boolean }> = [];
  const origPush = d.daemon.sockets.push.bind(d.daemon.sockets);
  d.daemon.sockets.push = (text, visible) => {
    const frame = JSON.parse(text) as Record<string, unknown>;
    if (String(frame.type ?? '').startsWith('stream.') || frame.type === 'message') {
      pushed.push({ frame, canUser: visible('user:admin'), canOtherProjectMain: visible('main.ch_other.local') });
    }
    return origPush(text, visible);
  };
  const mainMessages = () => d.store.search({ project: 'p1', channel: 'ch1' }, { kind: 'message' }, { limit: 100, offset: 0, order: 'asc' }).rows
    .filter(r => r.origin === 'main' && r.to === 'channel');

  // 1. main 直接流式输出：前导语 -> 工具边界重置 -> 最终文本 -> 正常结束自动落库且标记 handled
  let snapFrames: string[] = [];
  let unauthSnapFrames: string[] = [];
  w.script('main.ch1', async run => {
    await run.list();
    run.request.onTextDelta?.('思考前导');
    run.request.onToolBoundary?.();
    await run.call('inbox.read', {});
    run.request.onTextDelta?.('你好，');
    snapFrames = d.runner.streamSnapshots('user:admin');
    unauthSnapFrames = d.runner.streamSnapshots('main.ch_other.local');
    run.request.onTextDelta?.('世界！');
    return COMPLETED;
  });
  const m1 = z.object({ id: z.number() }).parse(await d.post('打个招呼'));
  await until(() => statusOf(d.store, m1.id) === 'done' && idle0(d.store, 'main.ch1.local')(), '流式自动落库完成');
  const timeline1 = await mainMessages();
  assert.equal(timeline1.length, 1);
  assert.equal(timeline1[0].body, '你好，世界！');
  assert.equal(snapFrames.length, 1);
  assert.equal(JSON.parse(snapFrames[0]).type, 'stream.snapshot');
  assert.equal(JSON.parse(snapFrames[0]).text, '你好，');
  assert.deepEqual(unauthSnapFrames, []);
  const streamTypes1 = pushed.filter(p => String(p.frame.type).startsWith('stream.')).map(p => p.frame.type);
  assert.ok(streamTypes1.includes('stream.delta'));
  assert.ok(streamTypes1.includes('stream.reset'));
  const end1 = pushed.find(p => p.frame.type === 'stream.end');
  assert.equal(end1?.frame.message_id, timeline1[0].id);
  assert.ok(pushed.filter(p => String(p.frame.type).startsWith('stream.')).every(p => p.canUser && !p.canOtherProjectMain));

  // 2. main 已调用 channel.post：重置预览且回合结束不重复落库末尾文本
  pushed.length = 0;
  w.script('main.ch1', async run => {
    await run.list();
    run.request.onTextDelta?.('暂态预览');
    await run.call('channel.post', { channel: 'ch1', body: '显式发送的消息' });
    run.request.onTextDelta?.('不应落库的尾随文本');
    return COMPLETED;
  });
  const m2 = z.object({ id: z.number() }).parse(await d.post('显式发送'));
  await until(() => statusOf(d.store, m2.id) === 'done' && idle0(d.store, 'main.ch1.local')(), 'channel.post 回合完成');
  const timeline2 = await mainMessages();
  assert.equal(timeline2.length, 2);
  assert.equal(timeline2[1].body, '显式发送的消息');
  assert.ok(pushed.some(p => p.frame.type === 'stream.reset'));
  assert.ok(!pushed.some(p => p.frame.type === 'stream.delta' && p.frame.delta === '不应落库的尾随文本'));

  // 3. main 仅静默 inbox.ack 且无最终文本：不落库任何空白消息
  pushed.length = 0;
  w.script('main.ch1', async run => {
    await run.list();
    await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
    return COMPLETED;
  });
  const m3 = z.object({ id: z.number() }).parse(await d.post('无需回复'));
  await until(() => statusOf(d.store, m3.id) === 'done' && idle0(d.store, 'main.ch1.local')(), '静默 ack 完成');
  assert.equal((await mainMessages()).length, 2);

  // 4. main 回合失败：发出 stream.end(null) 清理暂态预览，不落库
  pushed.length = 0;
  w.script('main.ch1', async run => {
    await run.list();
    run.request.onTextDelta?.('半截输出');
    return { code: 1, stdout: '{"is_error":true,"terminal_reason":"failed"}\n', stderr: 'boom' };
  });
  await d.post('触发失败');
  await until(() => d.store.getAgent('main.ch1.local')?.retries === 1 && idle0(d.store, 'main.ch1.local')(), '失败收尾');
  const endFail = pushed.find(p => p.frame.type === 'stream.end');
  assert.equal(endFail?.frame.message_id, null);
  assert.equal((await mainMessages()).length, 2);
  assert.deepEqual(d.runner.streamSnapshots('user:admin'), []);

  // 5. worker 角色记录 onTextDelta 首字延迟（first_delta_at），但不传 onToolBoundary 且绝不向 WS 推送 stream.* 帧
  const worker = await d.spawnWorker();
  let workerHasToolBoundary = true;
  let workerHasTextDelta = false;
  const wsBeforeWorker = pushed.length;
  w.script('w1.ch1', async run => {
    await run.list();
    workerHasToolBoundary = Boolean(run.request.onToolBoundary);
    workerHasTextDelta = Boolean(run.request.onTextDelta);
    run.request.onTextDelta?.('worker 内部思考/输出不应推送到频道');
    await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
    return COMPLETED;
  });
  const toWorker = sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: worker, body: '交给 worker' })));
  await until(() => statusOf(d.store, toWorker.id) === 'done' && idle0(d.store, worker)(), 'worker 回合完成');
  assert.equal(workerHasToolBoundary, false);
  assert.equal(workerHasTextDelta, true);
  assert.ok(d.store.lastTurn(worker)?.first_delta_at !== null, 'worker 也应记录 first_delta_at');
  assert.deepEqual(pushed.slice(wsBeforeWorker).filter(entry => String(entry.frame.type ?? '').startsWith('stream.')), [], 'worker 不得推送任何 WS stream 帧');
});

test('main 轮内先 channel.post 后继续干活或产出全新长终稿时恢复流式与自动落库，且不重复发复述或短尾随', async t => {
  const w = world(t);
  const d = await w.boot();
  const pushed: Array<Record<string, unknown>> = [];
  const origPush = d.daemon.sockets.push.bind(d.daemon.sockets);
  d.daemon.sockets.push = (text, allow) => {
    try { pushed.push(JSON.parse(text)); } catch {}
    return origPush(text, allow);
  };
  const mainMessages = () => d.store.search({ project: 'p1', channel: 'ch1' }, { kind: 'message' }, { limit: 100, offset: 0, order: 'asc' }).rows
    .filter(r => r.origin === 'main' && r.to === 'channel');
  const streamedText = () => pushed.filter(f => f.type === 'stream.delta').map(f => String(f.delta ?? '')).join('');

  // Case A1: channel.post + inbox.ack（收尾 housekeeping）+ 短尾随 -> 静默抑制
  pushed.length = 0;
  w.script('main.ch1', async run => {
    await run.list();
    await run.call('channel.post', { channel: 'ch1', body: '最终结论已发送' });
    await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
    run.request.onTextDelta?.('已处理完毕');
    return COMPLETED;
  });
  const m1 = z.object({ id: z.number() }).parse(await d.post('用例A1'));
  await until(() => statusOf(d.store, m1.id) === 'done' && idle0(d.store, 'main.ch1.local')(), 'A1完成');
  assert.deepEqual(mainMessages().map(m => m.body), ['最终结论已发送']);
  assert.equal(streamedText(), '');

  // Case A2: channel.post 长文案 + 紧跟重复复述（>=80字）-> 防重复，不流式不二次落库
  pushed.length = 0;
  const longPosted = '这是通过 channel.post 已经完整发给频道的正式巡检报告正文，包含全部节点状态、磁盘余量、核心服务健康检查与告警统计，字数足够长以触发重复检测阈值。';
  w.script('main.ch1', async run => {
    await run.list();
    await run.call('channel.post', { channel: 'ch1', body: longPosted });
    run.request.onTextDelta?.(longPosted);
    return COMPLETED;
  });
  const m2 = z.object({ id: z.number() }).parse(await d.post('用例A2'));
  await until(() => statusOf(d.store, m2.id) === 'done' && idle0(d.store, 'main.ch1.local')(), 'A2完成');
  assert.deepEqual(mainMessages().map(m => m.body), ['最终结论已发送', longPosted]);
  assert.equal(streamedText(), '');

  // Case B1: channel.post 中间回执 + 后续实质工作（project.get）+ 新终稿 -> 恢复实时流式并自动落库终稿
  pushed.length = 0;
  w.script('main.ch1', async run => {
    await run.list();
    await run.call('channel.post', { channel: 'ch1', body: '收到，正在巡检' });
    await run.call('project.get', { summary: true });
    run.request.onTextDelta?.('巡检完成：');
    await pause(40);
    run.request.onTextDelta?.('全部服务健康。');
    await pause(40);
    return COMPLETED;
  });
  const m3 = z.object({ id: z.number() }).parse(await d.post('用例B1'));
  await until(() => statusOf(d.store, m3.id) === 'done' && idle0(d.store, 'main.ch1.local')(), 'B1完成');
  const msgsAfterB1 = mainMessages();
  assert.deepEqual(msgsAfterB1.map(m => m.body), ['最终结论已发送', longPosted, '收到，正在巡检', '巡检完成：全部服务健康。']);
  assert.equal(streamedText(), '巡检完成：全部服务健康。');
  const endB1 = [...pushed].reverse().find(f => f.type === 'stream.end');
  assert.equal(endB1?.message_id, msgsAfterB1[3].id);

  // Case B2: channel.post 中间回执 + 无额外工具但产出全新实质长终稿（>=80字且不重复）-> 恢复流式并自动落库
  pushed.length = 0;
  const freshReport = '以下是完整分析报告：一、过去 24 小时核心接口响应耗时均低于 80 毫秒；二、数据库连接池峰值占用 34%，无慢查询堆积；三、队列消费无积压，本次巡检未发现阻塞项。';
  w.script('main.ch1', async run => {
    await run.list();
    await run.call('channel.post', { channel: 'ch1', body: '收到，开始汇总分析' });
    run.request.onTextDelta?.(freshReport.slice(0, 40));
    run.request.onTextDelta?.(freshReport.slice(40));
    await pause(40);
    return COMPLETED;
  });
  const m4 = z.object({ id: z.number() }).parse(await d.post('用例B2'));
  await until(() => statusOf(d.store, m4.id) === 'done' && idle0(d.store, 'main.ch1.local')(), 'B2完成');
  const msgsAfterB2 = mainMessages();
  assert.equal(msgsAfterB2[msgsAfterB2.length - 1].body, freshReport);
  assert.equal(streamedText(), freshReport);

  // Case B3: channel.post 中间回执 + 实质工作 + 再次 channel.post 终稿 + 短尾随 -> 不重复发短尾随
  pushed.length = 0;
  w.script('main.ch1', async run => {
    await run.list();
    await run.call('channel.post', { channel: 'ch1', body: '开始复核' });
    await run.call('project.get', { summary: true });
    run.request.onTextDelta?.('准备发送终稿');
    await run.call('channel.post', { channel: 'ch1', body: '二次显式发送的终稿' });
    run.request.onTextDelta?.('已发到频道');
    return COMPLETED;
  });
  const m5 = z.object({ id: z.number() }).parse(await d.post('用例B3'));
  await until(() => statusOf(d.store, m5.id) === 'done' && idle0(d.store, 'main.ch1.local')(), 'B3完成');
  const msgsAfterB3 = mainMessages();
  assert.deepEqual(msgsAfterB3.slice(-2).map(m => m.body), ['开始复核', '二次显式发送的终稿']);
  assert.ok(!pushed.some(f => f.type === 'stream.delta' && f.delta === '已发到频道'));
});

test('P1-1：事件生成期间被取消订阅时安全结单且外层 finally 清理流气泡，不卡死频道 main', async t => {
  const w = world(t);
  const d = await w.boot();
  const pushed: Array<Record<string, unknown>> = [];
  const origPush = d.daemon.sockets.push;
  d.daemon.sockets.push = (text: string, allow: (caller: string) => boolean) => {
    pushed.push(JSON.parse(text));
    return origPush(text, allow);
  };
  const { schedule: { id } } = scheduleIdentity.parse(ok(await d.user('schedule.create', {
    ...scheduled, trigger_kind: 'event', event_type: 'worker.*',
  })));
  const entered = gate();
  const deleted = gate();
  w.script('main.ch1', async run => {
    await run.list();
    run.request.onTextDelta?.('正在处理事件回执');
    entered.open();
    await deleted.opened;
    return COMPLETED;
  }, async run => {
    await run.list();
    await run.call('inbox.read', {});
    run.request.onTextDelta?.('后续正常回复');
    return COMPLETED;
  });
  d.store.transaction(() => d.mailbox.systemEvent('ch1', '停止', { type: 'worker.stopped', object: 'agent:w1', deliver: false }));
  await entered.opened;
  ok(await d.user('schedule.delete', { project_id: 'p1', id }));
  deleted.open();
  await until(idle0(d.store, 'main.ch1.local'), '事件取消后轮次正常关闭');
  assert.equal(d.store.openTurn('main.ch1.local'), undefined);
  assert.deepEqual(d.runner.streamSnapshots('user:admin'), []);
  const endFrame = pushed.find(f => f.type === 'stream.end');
  assert.ok(endFrame, '应广播 stream.end 清理前端流气泡');
  assert.equal(endFrame.message_id, null);
  const afterCancel = z.object({ messages: z.array(z.object({ kind: z.string(), to: z.string(), origin: z.string().nullable(), body: z.string().optional() })) })
    .parse(ok(await d.user('channel.read', { channel: 'ch1' }))).messages.filter(m => m.kind === 'message' && m.to === 'channel' && m.origin === 'main');
  assert.equal(afterCancel.length, 0, '已取消事件的回执不应自动落库');

  // 后续正常用户消息仍可唤醒并回复，证明频道 main 未被卡死
  const nextMsg = z.object({ id: z.number() }).parse(await d.post('继续对话'));
  await until(() => statusOf(d.store, nextMsg.id) === 'done' && idle0(d.store, 'main.ch1.local')(), '后续消息正常回复');
  const afterNext = z.object({ messages: z.array(z.object({ kind: z.string(), to: z.string(), origin: z.string().nullable(), body: z.string().optional() })) })
    .parse(ok(await d.user('channel.read', { channel: 'ch1' }))).messages.filter(m => m.kind === 'message' && m.to === 'channel' && m.origin === 'main');
  assert.equal(afterNext.length, 1);
  assert.equal(afterNext[0].body, '后续正常回复');
});

test('P1-2：main 未调用 inbox.read 或存在未读 remaining_ids 时，禁止自动正文将未读信件标为 done', async t => {
  const w = world(t);
  const d = await w.boot({ coalesceMs: 80 });
  const mainMessages = async () => z.object({ messages: z.array(z.object({ id: z.number(), kind: z.string(), origin: z.string().nullable(), body: z.string().optional() })) })
    .parse(ok(await d.user('channel.read', { channel: 'ch1' }))).messages.filter(m => m.kind === 'message' && m.origin === 'main');

  // 1) 超出内联阈值且未调用 inbox.read 只输出文本：进入 unhandled 并保留 claimed，不自动落库；下一轮查收后正常完成
  w.script('main.ch1', async run => {
    await run.list();
    run.request.onTextDelta?.('没能读取消息');
    return COMPLETED;
  }, async run => {
    await run.list();
    await run.call('inbox.read', {});
    run.request.onTextDelta?.('读完后正式回复');
    return COMPLETED;
  });
  const m1 = z.object({ id: z.number() }).parse(await d.post('超长未读'.repeat(5000)));
  await until(() => w.startsOf('main.ch1').length === 2 && statusOf(d.store, m1.id) === 'done' && idle0(d.store, 'main.ch1.local')(), '未读重试并在第二轮查收完成');
  assert.equal(d.store.lastTurn('main.ch1.local', 'unhandled')?.outcome, 'unhandled');
  const after1 = await mainMessages();
  assert.deepEqual(after1.map(m => m.body), ['读完后正式回复']);

  // 2) 多封超预算信件：第一轮 inbox.read 只返回第一封（remaining_ids 含第二封），未读第二封直接输出文本：
  //    仅第一封标 done 并落库，第二封保持 claimed 并在下一轮继续投递
  const big = '长'.repeat(30_000);
  const secondTurnIds: number[] = [];
  w.script('main.ch1', async run => {
    await run.list();
    const res = await run.call('inbox.read', {});
    const page = resultOf(z.object({ messages: z.array(z.object({ id: z.number() })), remaining_ids: z.array(z.number()) }), res.body);
    assert.equal(page.messages.length, 1);
    assert.equal(page.remaining_ids.length, 1);
    run.request.onTextDelta?.('先回第一封');
    return COMPLETED;
  }, async run => {
    await run.list();
    secondTurnIds.push(...promptIds(run.request.prompt));
    await run.call('inbox.read', {});
    run.request.onTextDelta?.('再回第二封');
    return COMPLETED;
  });
  const big1 = z.object({ id: z.number() }).parse(await d.post(big)).id;
  const big2 = z.object({ id: z.number() }).parse(await d.post(big)).id;
  await until(() => statusOf(d.store, big2) === 'done' && idle0(d.store, 'main.ch1.local')(), '两封超长消息分两轮全部处理完成');
  assert.equal(statusOf(d.store, big1), 'done');
  assert.deepEqual(secondTurnIds, [big2]);
  const after2 = await mainMessages();
  assert.deepEqual(after2.map(m => m.body), ['读完后正式回复', '先回第一封', '再回第二封']);
});

test('P1-4：幂等重放 channel.post（单条与批量）在命令成功出口打标，不重复自动落库', async t => {
  const w = world(t);
  const d = await w.boot();
  const mainMessages = async () => z.object({ messages: z.array(z.object({ id: z.number(), kind: z.string(), origin: z.string().nullable(), body: z.string().optional() })) })
    .parse(ok(await d.user('channel.read', { channel: 'ch1' }))).messages.filter(m => m.kind === 'message' && m.origin === 'main');

  // 1) 单条 execute：首轮 channel.post 成功后崩溃，续跑带同一 request_id 幂等重放再输出尾随正文，绝不重复落库
  w.script('main.ch1', async run => {
    await run.list();
    assert.equal((await run.call('channel.post', { channel: 'ch1', body: '单条显式回复' }, 'idem-single-1')).isError, false);
    return CRASHED;
  }, async run => {
    await run.list();
    run.request.onTextDelta?.('重放前预览');
    assert.equal((await run.call('channel.post', { channel: 'ch1', body: '单条显式回复' }, 'idem-single-1')).isError, false);
    run.request.onTextDelta?.('重放后不应自动落库');
    return COMPLETED;
  });
  const m1 = z.object({ id: z.number() }).parse(await d.post('测试单条幂等重放'));
  await until(() => d.store.getAgent('main.ch1.local')?.retries === 1 && idle0(d.store, 'main.ch1.local')(), '单条崩溃后进入退避');
  w.advance(BACKOFF[0]);
  await until(() => statusOf(d.store, m1.id) === 'done' && idle0(d.store, 'main.ch1.local')(), '单条幂等重放回合完成');
  assert.deepEqual((await mainMessages()).map(m => m.body), ['单条显式回复']);

  // 2) execute_batch：首轮批量内 channel.post 成功后崩溃，续跑批量带同一 request_id 幂等重放再输出尾随正文，绝不重复落库
  w.script('main.ch1', async run => {
    await run.list();
    const res = await run.tool('execute_batch', { calls: [{ name: 'channel.post', arguments: { channel: 'ch1', body: '批量显式回复' }, request_id: 'idem-batch-1' }] });
    assert.equal(res.isError, false);
    return CRASHED;
  }, async run => {
    await run.list();
    run.request.onTextDelta?.('批量重放前预览');
    const res = await run.tool('execute_batch', { calls: [{ name: 'channel.post', arguments: { channel: 'ch1', body: '批量显式回复' }, request_id: 'idem-batch-1' }] });
    assert.equal(res.isError, false);
    run.request.onTextDelta?.('批量重放后不应自动落库');
    return COMPLETED;
  });
  const m2 = z.object({ id: z.number() }).parse(await d.post('测试批量幂等重放'));
  await until(() => d.store.getAgent('main.ch1.local')?.retries === 1 && idle0(d.store, 'main.ch1.local')(), '批量崩溃后进入退避');
  w.advance(BACKOFF[0]);
  await until(() => statusOf(d.store, m2.id) === 'done' && idle0(d.store, 'main.ch1.local')(), '批量幂等重放回合完成');
  assert.deepEqual((await mainMessages()).map(m => m.body), ['单条显式回复', '批量显式回复']);
});

test('auto_run 长跑：worker 仅执行进展动作不误结单并自动续跑，main 仅 worker.spawn 不误结单', async t => {
  const w = world(t);
  const d = await w.boot();
  d.daemon.register({ name: 'fixture.work', roles: ['worker'], risk: 'recoverable', description: 'worker 局部写入进展测试', schema: z.strictObject({}), execute: () => ({ ok: true }) });
  const w1 = await d.spawnWorker();
  // 1) worker 调局部写入动作未发 outbox.send：保留 claimed，auto_run 自动续跑并注入推进提示
  w.script('w1.ch1', async run => {
    await run.list();
    await run.call('inbox.read', {});
    assert.equal((await run.call('fixture.work', {})).isError, false);
    return COMPLETED;
  }, async run => {
    await run.list();
    await run.call('outbox.send', { to: 'main.ch1.local', body: '全部完成' });
    return COMPLETED;
  });
  w.script('main.ch1', idle);
  const wTask = sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '多步执行' }))).id;
  await until(() => w.startsOf('w1.ch1').length === 2 && statusOf(d.store, wTask) === 'done' && idle0(d.store, w1)(), 'worker 两轮推进后结单');
  await until(() => w.startsOf('main.ch1').length === 1 && idle0(d.store, 'main.ch1.local')(), 'main 收完 worker 汇报');
  assert.match(w.startsOf('w1.ch1')[1].prompt, /上一轮已执行中间步骤但尚未发信结单/);
  assert.equal(d.store.getAgent(w1)?.paused_report, null);

  // 2) main 调 worker.spawn 未发 outbox.send/agent.sleep/channel.post：不误结单，自动续跑
  w.script('main.ch1', async run => {
    await run.list();
    await run.call('inbox.read', {});
    assert.equal((await run.call('worker.spawn', { grants: ['*'], targets: ['*'] })).isError, false);
    return COMPLETED;
  }, async run => {
    await run.list();
    await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
    return COMPLETED;
  });
  const mTask = sent.parse(await d.post('派生并跟进')).id;
  await until(() => statusOf(d.store, mTask) === 'done' && idle0(d.store, 'main.ch1.local')(), 'main 推进后自动续跑并结单');
  assert.match(w.startsOf('main.ch1').at(-1)?.prompt ?? '', /上一轮已执行中间步骤但尚未发信结单/);
});

test('反例 1：轮内新信件到达时 MCP 附带 [信箱提示]，早期 outbox.send 绝不搭便车误结单后续 inbox.read 吸收的新信件', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  const sentFirst = gate();
  const queuedSecond = gate();
  let hintBlocks: { text: string }[] = [];
  let secondId = 0;

  w.script('w1.ch1', async run => {
    await run.list();
    await run.call('inbox.read', {});
    // 先针对第一封信发出 outbox.send（结单第一封）
    assert.equal((await run.call('outbox.send', { to: 'main.ch1.local', body: '第一封已完成' })).isError, false);
    sentFirst.open();
    await queuedSecond.opened;
    // 下一条工具调用应返回合法 JSON content[0] + 附带 [信箱提示] 的 content[1]
    const probe = await run.tool('execute', { name: 'history.search', arguments: {} });
    assert.equal(probe.isError, false);
    hintBlocks = probe.content;
    // 动态吸收新到达的第二封信，但本轮不再 outbox.send / inbox.ack
    const absorbed = resultOf(searched, (await run.call('inbox.read', {})).body);
    assert.ok(absorbed.messages.some(m => m.id === secondId));
    return COMPLETED;
  }, async run => {
    await run.list();
    assert.deepEqual(promptIds(run.request.prompt), [secondId]);
    await run.call('outbox.send', { to: 'main.ch1.local', body: '第二封也完成' });
    return COMPLETED;
  });
  w.script('main.ch1', idle, idle);

  const firstId = sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '第一封任务' }))).id;
  await sentFirst.opened;
  secondId = sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '插队第二封' }))).id;
  queuedSecond.open();

  await until(() => w.startsOf('w1.ch1').length === 2 && statusOf(d.store, secondId) === 'done' && idle0(d.store, w1)(), '第二封在下一轮被续跑并结单');
  assert.equal(statusOf(d.store, firstId), 'done');
  assert.equal(hintBlocks.length, 2);
  assert.doesNotThrow(() => JSON.parse(hintBlocks[0].text));
  assert.match(hintBlocks[1].text, /\[信箱提示\]/);
  assert.ok(hintBlocks[1].text.includes(`#${secondId}`));
});

test('反例 2 与 3：auto_run 时间片切轮连续超时不暂停、切轮前执行 shell.killRunning，且 agent.interrupt 100% 立即停机', async t => {
  // 反例 3 + 连续两次时间片切轮不触发 failures>=2 暂停
  const w1World = world(t);
  const d1 = await w1World.boot({ turnTimeoutMs: 60 });
  const worker1 = await d1.spawnWorker();
  const killRunningCalls: string[] = [];
  const origKillRunning = d1.shell.killRunning.bind(d1.shell);
  d1.shell.killRunning = async (addr: string) => {
    killRunningCalls.push(addr);
    return origKillRunning(addr);
  };
  w1World.script('w1.ch1',
    run => run.killed,
    run => run.killed,
    async run => {
      await run.list();
      await run.call('outbox.send', { to: 'main.ch1.local', body: '两轮切轮后完成' });
      return COMPLETED;
    },
  );
  w1World.script('main.ch1', idle);
  const task1 = sent.parse(ok(await d1.as('main.ch1.local')('outbox.send', { to: worker1, body: '长任务切轮' }))).id;
  await until(() => w1World.startsOf('w1.ch1').length === 3 && statusOf(d1.store, task1) === 'done' && idle0(d1.store, worker1)(), '两次超时切轮后自动完成');
  assert.equal(d1.store.getAgent(worker1)?.paused_report, null);
  assert.match(w1World.startsOf('w1.ch1')[1].prompt, /上一轮因「轮次时间片到期，自动续跑」切轮/);
  assert.match(w1World.startsOf('w1.ch1')[2].prompt, /上一轮因「轮次时间片到期，自动续跑」切轮/);
  assert.ok(killRunningCalls.filter(a => a === worker1).length >= 2, '每次时间片切轮前须调用 shell.killRunning');

  // 反例 2：时间片到期并发用户紧急急停，100% 立刻按 stopped 落盘且绝不再起下一轮
  const w2World = world(t);
  const d2 = await w2World.boot({ turnTimeoutMs: 80 });
  const worker2 = await d2.spawnWorker();
  const entered = gate();
  w2World.script('w1.ch1', async run => {
    await run.list();
    entered.open();
    return run.killed;
  });
  await d2.as('main.ch1.local')('outbox.send', { to: worker2, body: '准备急停' });
  await entered.opened;
  ok(await d2.user('agent.interrupt', { channel: 'ch1', mode: 'emergency' }));
  await until(idle0(d2.store, worker2), '急停后收尾');
  await pause(120);
  assert.equal(w2World.startsOf('w1.ch1').length, 1);
  assert.equal(d2.store.lastTurn(worker2)?.outcome, 'stopped');
  assert.equal(d2.store.getAgent(worker2)?.pause_code, 'emergency_stop');
});

test('Slice A：短消息内联免 inbox.read（<=16 KiB 自动已读且 inbox.read 幂等）、大消息回退截断、main 派发 worker 与精确 sleep 唤醒', async t => {
  const w = world(t);
  const d = await w.boot();

  // 1) 短消息（<= 16 KiB）直接内联正文并自动标记已读；不调 inbox.read 即可发信，再调 inbox.read 仍幂等返回
  let inboxReadIds: number[] = [];
  w.script('main.ch1', async run => {
    await run.list();
    assert.ok(run.request.prompt.includes('短消息正文内容'));
    const readRes = resultOf(searched, (await run.call('inbox.read', {})).body);
    inboxReadIds = readRes.messages.map(m => m.id);
    assert.equal((await run.call('channel.post', { channel: 'ch1', body: '收到，处理中。' })).isError, false);
    // main 直接通过 worker.spawn 复合派发 + sleep_minutes
    const spawnedRes = await run.call('worker.spawn', {
      grants: ['*'], targets: ['*'],
      task: { body: '执行快速任务' },
      sleep_minutes: 5,
    });
    assert.equal(spawnedRes.isError, false);
    return COMPLETED;
  }, async run => {
    await run.list();
    // worker 汇报提前唤醒 sleep 中的 main，main 直接 channel.post 回复用户并脱敏内部代号
    assert.ok(run.request.prompt.includes('快速任务已完成'));
    const postRes = await run.call('channel.post', {
      channel: 'ch1',
      body: '快速任务已完成（w1.ch1.local），结果已整理。',
    });
    assert.equal(postRes.isError, false);
    return COMPLETED;
  });
  w.script('w1.ch1', async run => {
    await run.list();
    assert.ok(run.request.prompt.includes('执行快速任务'));
    await run.call('outbox.send', { to: 'main.ch1.local', body: '快速任务已完成' });
    return COMPLETED;
  });

  const userMsg = z.object({ id: z.number() }).parse(await d.post('短消息正文内容'));
  await until(() => w.startsOf('main.ch1').length === 2 && idle0(d.store, 'main.ch1.local')() && idle0(d.store, 'w1.ch1.local')(), '完整 2 角色直达闭环完成');
  assert.deepEqual(inboxReadIds, [userMsg.id]);
  const dialogue = z.object({ messages: z.array(z.object({ body: z.string() })) }).parse(ok(await d.as('main.ch1.local')('channel.dialogue', {})));
  assert.deepEqual(dialogue.messages.map(m => m.body), ['短消息正文内容', '收到，处理中。', '快速任务已完成，结果已整理。']);

  // 2) 超 16 KiB 消息不内联，标 truncated: true，需显式 inbox.read 后才已读
  const hugeBody = 'a'.repeat(17_000);
  w.script('main.ch1', async run => {
    await run.list();
    assert.ok(!run.request.prompt.includes(hugeBody));
    assert.ok(run.request.prompt.includes('"truncated":true'));
    const msgId = promptIds(run.request.prompt)[0];
    assert.equal(statusOf(d.store, msgId), 'claimed');
    const readRes = resultOf(z.object({ messages: z.array(z.object({ id: z.number(), body: z.string() })) }), (await run.call('inbox.read', {})).body);
    assert.equal(readRes.messages[0]?.body, hugeBody);
    await run.call('channel.post', { channel: 'ch1', body: '超长消息已读完' });
    return COMPLETED;
  });
  const hugeMsg = z.object({ id: z.number() }).parse(await d.post(hugeBody));
  await until(() => statusOf(d.store, hugeMsg.id) === 'done' && idle0(d.store, 'main.ch1.local')(), '超长消息回退 inbox.read 完成');

  // 3) 精确 sleep 唤醒定时器：scanMs=60s 时，sleep_until 仅 60ms 后到期应立即精确唤醒，不必等 60s 巡检
  const w2 = world(t);
  const d2 = await w2.boot({ scanMs: 60_000 });
  const wakeAt = new Date(START + 60).toISOString();
  d2.store.setSleep('main.ch1.local', wakeAt);
  await d2.exit();
  w2.script('main.ch1', async run => {
    await run.list();
    assert.ok(run.request.prompt.includes('你设的 sleep 已到期'));
    return COMPLETED;
  });
  // 重启恢复精确 sleep 定时器；推进逻辑时钟后等待 60ms 定时器自然触发（远小于 scanMs=60s）
  const d2b = await w2.boot({ scanMs: 60_000 });
  w2.advance(100);
  await until(() => w2.startsOf('main.ch1').length === 1 && d2b.store.sleepOf('main.ch1.local') === undefined && idle0(d2b.store, 'main.ch1.local')(), '精确定时器在 scanMs 之前唤醒 sleep 中的 main', 2000);
});

test('auto_run 长跑：连续只读探索不暂停、纯空转 3 轮暂停、瞬态重试超过 4 次按封顶退避续跑并暴露 retry_at、main 受控恢复 worker', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();

  // 1) 连续 3 轮只读探测不触发 unhandled_turn 暂停，第 4 轮结单
  const readOnlyTurn: Script = async run => {
    await run.list();
    await run.call('history.search', {});
    return COMPLETED;
  };
  w.script('w1.ch1', readOnlyTurn, readOnlyTurn, readOnlyTurn, async run => {
    await run.list();
    await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
    return COMPLETED;
  });
  const mRead = sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '多轮只读探索' }))).id;
  await until(() => w.startsOf('w1.ch1').length === 4 && statusOf(d.store, mRead) === 'done' && idle0(d.store, w1)(), '连续只读不暂停并结单');
  assert.equal(d.store.getAgent(w1)?.paused_report, null);

  // 2) 连续 3 轮完全空转（不调用任何工具）触发 unhandled_turn 暂停；main 可调用 agent.resume({ address }) 恢复该 worker
  const emptyTurn: Script = async run => { await run.list(); return COMPLETED; };
  w.script('w1.ch1', emptyTurn, emptyTurn, emptyTurn, async run => {
    await run.list();
    await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
    return COMPLETED;
  });
  const mEmpty = sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '空转测试' }))).id;
  await until(() => d.store.getAgent(w1)?.pause_code === 'unhandled_turn' && idle0(d.store, w1)(), '3 轮空转后暂停');
  assert.equal(w.startsOf('w1.ch1').length, 7);
  // main 恢复同频道非人工/非确定性暂停的 worker
  assert.deepEqual(ok(await d.as('main.ch1.local')('agent.resume', { address: w1 })), { resumed: true, waiting: 0 });
  await until(() => statusOf(d.store, mEmpty) === 'done' && idle0(d.store, w1)(), 'main 恢复 worker 后结单');

  // 3) main 禁止恢复 manual / emergency_stop / 确定性错误暂停的 worker 或非 worker
  d.store.updateAgent(w1, { paused_report: 999, pause_code: 'manual', pause_message: '用户暂停' });
  assert.equal(failure.parse(await d.as('main.ch1.local')('agent.resume', { address: w1 })).error.code, 'FORBIDDEN');
  d.store.updateAgent(w1, { paused_report: 999, pause_code: 'auth_required', pause_message: '需要登录' });
  assert.equal(failure.parse(await d.as('main.ch1.local')('agent.resume', { address: w1 })).error.code, 'FORBIDDEN');
  d.store.updateAgent(w1, { paused_report: null, pause_code: null, pause_message: null });
  d.store.updateAgent('main.ch1.local', { paused_report: 999, pause_code: 'unhandled_turn', pause_message: '未处理' });
  assert.equal(failure.parse(await d.as('main.ch1.local')('agent.resume', { address: 'main.ch1.local' })).error.code, 'FORBIDDEN');
  d.store.updateAgent('main.ch1.local', { paused_report: null, pause_code: null, pause_message: null });

  // 4) 瞬态限流错误连续失败 5 次（超过 BACKOFF.length=3）不暂停，按封顶退避继续并在 agent.get/agent.list 暴露 retry_at
  const rateLimited: Script = async () => ({ code: 1, stdout: JSON.stringify({ error: { code: 'rate_limited' } }), stderr: '' });
  w.script('w1.ch1', rateLimited, rateLimited, rateLimited, rateLimited, rateLimited, async run => {
    await run.list();
    await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
    return COMPLETED;
  });
  const mRetry = sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '限流重试' }))).id;
  for (let attempt = 1; attempt <= 5; attempt++) {
    await until(() => d.store.getAgent(w1)?.retries === attempt && idle0(d.store, w1)(), `第 ${attempt} 次限流退避`);
    assert.equal(d.store.getAgent(w1)?.paused_report, null);
    const info = z.object({ retry_at: z.string().nullable() }).parse(ok(await d.user('agent.get', { address: w1 })));
    assert.ok(info.retry_at !== null, `第 ${attempt} 次退避应暴露 retry_at`);
    const listed = z.object({ agents: z.array(z.object({ address: z.string(), retry_at: z.string().nullable() })) }).parse(ok(await d.user('agent.list', { channel: 'ch1' })));
    assert.equal(listed.agents.find(a => a.address === w1)?.retry_at, info.retry_at);
    w.advance(BACKOFF[Math.min(attempt - 1, BACKOFF.length - 1)]);
  }
  await until(() => statusOf(d.store, mRetry) === 'done' && idle0(d.store, w1)(), '第 6 次重试成功结单');
  assert.equal(z.object({ retry_at: z.string().nullable() }).parse(ok(await d.user('agent.get', { address: w1 }))).retry_at, null);
});

test('单条 MCP execute 命中审批时非阻塞返回 waiting，轮次结束后不作废，审批同意后按原 request_id 认领执行', async t => {
  const w = world(t);
  const d = await w.boot();
  d.store.updateProject('p1', { auto_run: false });
  let executed = 0;
  d.daemon.register({
    name: 'fixture.mcp_wait',
    roles: ['main'],
    risk: 'external',
    description: 'MCP 非阻塞审批测试',
    schema: z.strictObject({ tag: z.string() }),
    execute: ({ tag }) => ({ ok: true, tag, count: ++executed }),
  });
  let waitRes: { state: 'waiting'; id: number; request_id: string } | undefined;
  let retryRes: { ok: boolean; tag: string; count: number } | undefined;
  w.script('main.ch1', async run => {
    await run.list();
    waitRes = resultOf(z.object({ state: z.literal('waiting'), id: z.number(), request_id: z.string() }), (await run.call('fixture.mcp_wait', { tag: 'v1' }, 'mcp-wait-1')).body);
    assert.equal((await run.call('agent.sleep', { minutes: 10 })).isError, false);
    return COMPLETED;
  }, async run => {
    await run.list();
    retryRes = resultOf(z.object({ ok: z.boolean(), tag: z.string(), count: z.number() }), (await run.call('fixture.mcp_wait', { tag: 'v1' }, 'mcp-wait-1')).body);
    return COMPLETED;
  });
  await d.post('需要审批的调用');
  await until(() => waitRes !== undefined && idle0(d.store, 'main.ch1.local')(), '首轮非阻塞返回 waiting 并入睡');
  assert.equal(waitRes?.request_id, 'mcp-wait-1');
  // 轮次结束后等待审批记录不被作废
  const waitingRow = d.store.findCall('main.ch1.local', 'fixture.mcp_wait', 'mcp-wait-1');
  assert.equal(waitingRow?.state, 'waiting');
  assert.equal(waitingRow?.outcome, null);
  assert.equal(executed, 0);
  // 审批通过后唤醒 main，原 request_id 认领并成功执行一次
  ok(await d.user('approval.decide', { id: waitRes!.id, decision: 'once' }));
  await until(() => retryRes !== undefined && idle0(d.store, 'main.ch1.local')(), '审批通过后重试成功');
  assert.deepEqual(retryRes, { ok: true, tag: 'v1', count: 1 });
  assert.equal(executed, 1);
});

test('P1-1：紧急急停给全频道未停止 Agent 加 emergency_locked，保留原 pause_code，禁止 main 绕过恢复直到用户恢复', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  // 先让 w1 因 unhandled_turn 暂停
  const emptyTurn: Script = async run => { await run.list(); return COMPLETED; };
  w.script('w1.ch1', emptyTurn, emptyTurn, emptyTurn, async run => {
    await run.list();
    await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
    return COMPLETED;
  });
  const m1 = sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '先触发空转暂停' }))).id;
  await until(() => d.store.getAgent(w1)?.pause_code === 'unhandled_turn' && idle0(d.store, w1)(), 'w1 因 unhandled_turn 暂停');

  // 用户触发紧急急停：w1 保留原 pause_code，但 emergency_locked=true，main 被暂停且无法恢复 w1
  ok(await d.user('agent.interrupt', { channel: 'ch1', mode: 'emergency' }));
  assert.equal(d.store.getAgent(w1)?.pause_code, 'unhandled_turn');
  assert.equal(d.store.getAgent(w1)?.emergency_locked, true);
  assert.equal(d.store.getAgent('main.ch1.local')?.emergency_locked, true);
  // 即使手动解除了 main 的暂停，main 也绝对不能在 emergency_locked 期间恢复 w1
  d.store.updateAgent('main.ch1.local', { paused_report: null, pause_code: null, pause_message: null, emergency_locked: false });
  assert.equal(failure.parse(await d.as('main.ch1.local')('agent.resume', { address: w1 })).error.code, 'FORBIDDEN');

  // 用户恢复后解除 emergency_locked，w1 恢复运行并结单
  ok(await d.user('agent.resume', { channel: 'ch1' }));
  assert.equal(d.store.getAgent(w1)?.emergency_locked, false);
  await until(() => statusOf(d.store, m1) === 'done' && idle0(d.store, w1)(), '用户恢复后 w1 完成结单');
});

test('P1-2：execute_batch 内 outbox.send 瞬间锁定结单集合，同批后续 inbox.read 吸收的新信件绝不被误结单', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  const secondReady = gate();
  let secondId = 0;

  // 注册一个仅用于在 execute_batch 内同步等待第二封信入库的探针命令
  d.daemon.register({
    name: 'fixture.wait_second',
    roles: ['worker'],
    risk: 'internal',
    description: '等待第二封信入库',
    schema: z.strictObject({}),
    execute: async () => {
      secondId = sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '批内新到达第二封' }))).id;
      secondReady.open();
      return { secondId };
    },
  });

  w.script('w1.ch1', async run => {
    await run.list();
    await run.call('inbox.read', {});
    // 同一个 execute_batch 内先 outbox.send（只结单第一封），再入库第二封，再 inbox.read 吸收第二封
    const batch = await run.tool('execute_batch', {
      calls: [
        { name: 'outbox.send', arguments: { to: 'main.ch1.local', body: '第一封回复' } },
        { name: 'fixture.wait_second', arguments: {} },
        { name: 'inbox.read', arguments: {} },
      ],
    });
    assert.equal(batch.isError, false);
    return COMPLETED;
  }, async run => {
    await run.list();
    assert.deepEqual(promptIds(run.request.prompt), [secondId]);
    await run.call('outbox.send', { to: 'main.ch1.local', body: '第二封回复' });
    return COMPLETED;
  });
  w.script('main.ch1', idle, idle);

  const firstId = sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '批内第一封' }))).id;
  await secondReady.opened;
  await until(() => w.startsOf('w1.ch1').length === 2 && statusOf(d.store, secondId) === 'done' && idle0(d.store, w1)(), '第二封在下一轮被续跑结单');
  assert.equal(statusOf(d.store, firstId), 'done');
});

test('P1-3：agent.sleep 不吞掉未读的 claimed 信件，保留未结单信件并清除睡眠等待下轮投递', async t => {
  const w = world(t);
  const d = await w.boot();
  const main = 'main.ch1.local';
  const beforeSleep = gate();
  const secondClaimed = gate();
  let extraId = 0;

  w.script('main.ch1', async run => {
    await run.list();
    await run.call('inbox.read', {});
    beforeSleep.open();
    await secondClaimed.opened;
    // 在不读取 extraId 的情况下直接入睡
    assert.equal((await run.call('agent.sleep', { minutes: 10 })).isError, false);
    return COMPLETED;
  }, async run => {
    await run.list();
    assert.deepEqual(promptIds(run.request.prompt), [extraId]);
    await run.call('inbox.ack', { ids: [extraId] });
    return COMPLETED;
  });

  const firstId = sent.parse(await d.post('第一封')).id;
  await beforeSleep.opened;
  // 模拟一封已处于 claimed（例如分页/早先 claim 未被本轮读取）的新信件
  extraId = sent.parse(await d.post('未读的 claimed 信件')).id;
  d.store.update(extraId, { status: 'claimed' });
  secondClaimed.open();

  await until(() => w.startsOf('main.ch1').length === 2 && statusOf(d.store, extraId) === 'done' && idle0(d.store, main)(), '未读信件未被 sleep 吞掉并在下轮送达');
  assert.equal(statusOf(d.store, firstId), 'done');
  assert.equal(d.store.sleepUntil(main), undefined);
});

test('P1-4：auto_run 下 worker 命中审批返回 waiting 不空转也不误暂停，审批决断后直接唤醒 worker 认领执行', async t => {
  const w = world(t);
  const d = await w.boot();
  let executed = 0;
  d.daemon.register({
    name: 'fixture.worker_approval',
    roles: ['worker'],
    risk: 'interrupt',
    description: 'worker 审批直达唤醒测试',
    schema: z.strictObject({ tag: z.string() }),
    execute: ({ tag }) => ({ ok: true, tag, count: ++executed }),
  });
  const w1 = await d.spawnWorker();
  let waitRes: { state: 'waiting'; id: number; request_id: string } | undefined;
  let finalRes: { ok: boolean; tag: string; count: number } | undefined;

  w.script('w1.ch1', async run => {
    await run.list();
    waitRes = resultOf(z.object({ state: z.literal('waiting'), id: z.number(), request_id: z.string() }), (await run.call('fixture.worker_approval', { tag: 'w-v1' }, 'w-wait-1')).body);
    return COMPLETED;
  }, async run => {
    await run.list();
    finalRes = resultOf(z.object({ ok: z.boolean(), tag: z.string(), count: z.number() }), (await run.call('fixture.worker_approval', { tag: 'w-v1' }, 'w-wait-1')).body);
    await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
    return COMPLETED;
  });
  w.script('main.ch1', idle);

  const taskId = sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '执行需审批操作' }))).id;
  await until(() => waitRes !== undefined && idle0(d.store, w1)(), 'worker 返回 waiting 后干净停泊');
  await pause(80);
  // 未审批前绝不空转第二轮，也不误暂停
  assert.equal(w.startsOf('w1.ch1').length, 1);
  assert.equal(d.store.getAgent(w1)?.paused_report, null);
  assert.equal(executed, 0);

  // 审批同意后直接推送 approval.resolved 唤醒 worker 认领并结单
  ok(await d.user('approval.decide', { id: waitRes!.id, decision: 'once' }));
  await until(() => finalRes !== undefined && statusOf(d.store, taskId) === 'done' && idle0(d.store, w1)(), '审批后 worker 被直接唤醒并完成执行');
  assert.deepEqual(finalRes, { ok: true, tag: 'w-v1', count: 1 });
  assert.equal(executed, 1);
});

test('P1-6：auto_run 下进程异常崩溃走指数退避而不是 0ms 紧密死循环', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  w.script('w1.ch1',
    async run => { await run.list(); return CRASHED; },
    async run => { await run.list(); await run.call('inbox.ack', { ids: promptIds(run.request.prompt) }); return COMPLETED; },
  );
  const taskId = sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '触发崩溃退避' }))).id;
  await until(() => d.store.getAgent(w1)?.retries === 1 && idle0(d.store, w1)(), '崩溃后进入退避');
  await pause(60);
  // 未过退避窗口前绝不立即拉起第 2 轮
  assert.equal(w.startsOf('w1.ch1').length, 1);
  assert.ok(z.object({ retry_at: z.string().nullable() }).parse(ok(await d.user('agent.get', { address: w1 }))).retry_at !== null);
  w.advance(BACKOFF[0]);
  await until(() => statusOf(d.store, taskId) === 'done' && idle0(d.store, w1)(), '退避到期后重试并结单');
});

test('P1-7：worker 切轮时 killRunning 失败转入 sweep_failed 暂停，且重启恢复时残留 sweep_failed_at 立即阻断', async t => {
  const w = world(t);
  const d = await w.boot({ turnTimeoutMs: 60 });
  const w1 = await d.spawnWorker();
  d.shell.killRunning = async () => false;
  w.script('w1.ch1', run => run.killed);
  await d.as('main.ch1.local')('outbox.send', { to: w1, body: '触发收割失败' });
  await until(() => d.store.getAgent(w1)?.pause_code === 'sweep_failed' && idle0(d.store, w1)(), 'killRunning 失败后转入 sweep_failed 暂停');
  assert.ok(d.store.getAgent(w1)?.sweep_failed_at !== null);
  await pause(80);
  assert.equal(w.startsOf('w1.ch1').length, 1, 'sweep_failed 后不得再调度下一轮');

  // 模拟崩溃残留：worker 未设 paused_report 但 sweep_failed_at 非空，daemon 重启恢复时若 sweep 仍失败必须立即阻断并补报 sweep_failed
  d.store.updateAgent(w1, { paused_report: null, pause_code: null, pause_message: null, sweep_failed_at: new Date(START).toISOString() });
  await d.exit();
  w.fake.listFails = true;
  const d2 = await w.boot();
  assert.equal(d2.store.getAgent(w1)?.pause_code, 'sweep_failed');
  assert.ok(d2.store.getAgent(w1)?.paused_report !== null);
  await pause(80);
  assert.equal(w.startsOf('w1.ch1').length, 1, '启动恢复后不得放行残留 sweep_failed_at 的 worker');
});

test('P1-8：auto_run 下调了工具却无推进（报错调用、重复读信或查目录）不清零计数、按封顶退避不紧循环，换路径成功后清零续跑，纯空转仍 3 轮暂停', async t => {
  const w = world(t);
  const d = await w.boot();
  d.daemon.register({ name: 'fixture.work', roles: ['worker'], risk: 'recoverable', description: 'worker 业务推进回归测试', schema: z.strictObject({}), execute: () => ({ ok: true }) });
  const w1 = await d.spawnWorker();
  const agentOf = () => d.store.getAgent(w1);
  const emptyTurn: Script = async run => { await run.list(); return COMPLETED; };
  const failingCall = (id: number): Script => async run => {
    await run.list();
    assert.equal((await run.tool('execute', { name: 'history.get', arguments: { id } })).isError, true);
    return COMPLETED;
  };
  const probeOnly: Script = async run => {
    await run.list();
    assert.equal((await run.call('inbox.read', {})).isError, false);
    assert.equal((await run.call('inbox.read', {})).isError, false);
    assert.equal((await run.tool('discover', { query: 'history' })).isError, false);
    assert.equal((await run.tool('describe', { names: ['nonexistent.cmd'] })).isError, false);
    return COMPLETED;
  };
  const retryAt = async () => z.object({ retry_at: z.string().nullable() }).parse(ok(await d.user('agent.get', { address: w1 }))).retry_at;

  // 先一轮纯空转记下 unhandled_count=1，之后无推进的工具调用轮既不清零它，也不再累加。
  w.script('w1.ch1', emptyTurn, failingCall(999999), probeOnly, failingCall(888888), failingCall(777777), async run => {
    await run.list();
    assert.equal((await run.call('fixture.work', {})).isError, false);
    return COMPLETED;
  }, async run => {
    await run.list();
    await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
    return COMPLETED;
  });
  const taskId = sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '排查任务' }))).id;
  // 退避档位用尽后按末档持续重试，不硬暂停。
  for (const [index, delay] of [BACKOFF[0], BACKOFF[1], BACKOFF[2], BACKOFF[2]].entries()) {
    const retries = index + 1;
    await until(() => agentOf()?.retries === retries && idle0(d.store, w1)(), `第 ${retries} 轮无推进进入退避`);
    await pause(60);
    assert.equal(w.startsOf('w1.ch1').length, retries + 1, '退避未到期不得零等待续跑');
    assert.equal(agentOf()?.unhandled_count, 1, '无推进的工具调用轮不清零也不累加 unhandled_count');
    assert.equal(agentOf()?.paused_report, null, '多轮不同报错排查不触发硬暂停');
    assert.equal(statusOf(d.store, taskId), 'claimed');
    assert.ok(await retryAt() !== null);
    w.advance(delay);
  }
  // 换路径执行成功的工具：清零计数并立即续跑结单。
  await until(() => statusOf(d.store, taskId) === 'done' && idle0(d.store, w1)(), '成功推进后清零续跑并结单');
  assert.equal(w.startsOf('w1.ch1').length, 7);
  assert.match(w.startsOf('w1.ch1')[6].prompt, /上一轮已执行中间步骤但尚未发信结单/);
  assert.equal(agentOf()?.retries, 0);
  assert.equal(agentOf()?.unhandled_count, 0);
  assert.equal(await retryAt(), null);

  // 纯 0 调用空转仍在第 3 轮触发硬暂停。
  w.script('w1.ch1', emptyTurn, emptyTurn, emptyTurn);
  sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body: '空转任务' })));
  await until(() => agentOf()?.pause_code === 'unhandled_turn' && idle0(d.store, w1)(), '纯空转 3 轮暂停');
  assert.equal(w.startsOf('w1.ch1').length, 10);
  assert.equal(agentOf()?.retries, 0);
});

test('P1-9：auto_run 下逐封 inbox.ack 结单算真实推进，重复 ack 已结单信件不算', async t => {
  const w = world(t);
  const d = await w.boot({ internalCoalesceMs: 100 });
  const w1 = await d.spawnWorker();
  const agentOf = () => d.store.getAgent(w1);
  const ids: number[] = [];
  const ackOne = (pick: (prompt: number[]) => number, check: () => void): Script => async run => {
    check();
    await run.list();
    assert.equal((await run.call('inbox.ack', { ids: [pick(promptIds(run.request.prompt))] })).isError, false);
    return COMPLETED;
  };
  w.script('w1.ch1',
    ackOne(p => { assert.equal(p.length, 3); return p[0]; }, () => {}),
    ackOne(() => ids[0], () => assert.deepEqual([agentOf()?.unhandled_count, agentOf()?.retries], [0, 0])),
    ackOne(p => p[0], () => assert.deepEqual([agentOf()?.unhandled_count, agentOf()?.retries], [0, 1])),
    ackOne(p => p[0], () => assert.deepEqual([agentOf()?.unhandled_count, agentOf()?.retries], [0, 0])),
  );
  for (const body of ['任务一', '任务二', '任务三']) ids.push(sent.parse(ok(await d.as('main.ch1.local')('outbox.send', { to: w1, body }))).id);
  // 第 2 轮只重复 ack 已结单的第一封：没有新进展，进入退避而不是零等待续跑。
  await until(() => agentOf()?.retries === 1 && idle0(d.store, w1)(), '重复 ack 进入退避');
  await pause(60);
  assert.equal(w.startsOf('w1.ch1').length, 2);
  assert.deepEqual(ids.map(id => statusOf(d.store, id)), ['done', 'claimed', 'claimed']);
  w.advance(BACKOFF[0]);
  await until(() => ids.every(id => statusOf(d.store, id) === 'done') && idle0(d.store, w1)(), '逐封 ack 全部结单');
  assert.equal(w.startsOf('w1.ch1').length, 4);
  assert.equal(agentOf()?.paused_report, null);
  assert.deepEqual([agentOf()?.unhandled_count, agentOf()?.retries], [0, 0]);
});

test('P1-10：auto_run 下 main 订阅 schedule.fired 事件直达一跳完成，不再经过 chat 转发', async t => {
  const w = world(t);
  const d = await w.boot();
  ok(await d.user('event.subscribe', { project_id: 'p1', channel_id: 'ch1', event_type: 'schedule.fired', target_role: 'main' }));
  const counts = () => [d.store.getAgent(MAIN)?.unhandled_count ?? 0, d.store.getAgent(MAIN)?.retries ?? 0];
  const fire = (key: string) => d.store.transaction(() => d.mailbox.systemEvent('ch1', '备份', { type: 'schedule.fired', object: 'schedule:daily', dedupe_key: key }));
  const settled = () => d.store.events.pending(MAIN, 10).length === 0 && idle0(d.store, MAIN)();

  w.script('main.ch1', async run => {
    assert.deepEqual(counts(), [0, 0]);
    await run.list();
    assert.equal(eventLines(run.request.prompt)[0]?.type, 'schedule.fired');
    assert.equal((await run.call('channel.post', { channel: 'ch1', body: '备份已开始' })).isError, false);
    return COMPLETED;
  });
  fire('daily/1');
  await until(() => settled() && w.startsOf('main.ch1').length === 1, 'main 一跳直达完成事件');
  assert.deepEqual(counts(), [0, 0]);
  assert.equal(d.store.getAgent(MAIN)?.paused_report, null);
  assert.ok(d.store.search({ project: 'p1', channel: 'ch1' }, { kind: 'message' }, { limit: 20, offset: 0, order: 'asc' }).rows.some(r => r.body === '备份已开始'));
});

test('P1-11：auto_run 下 main 对未暂停 worker 调 agent.resume（resumed: false）不算推进', async t => {
  const w = world(t);
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  w.script('main.ch1', async run => {
    await run.list();
    await run.call('inbox.read', {});
    assert.deepEqual(resultOf(z.object({ resumed: z.boolean(), waiting: z.number() }), (await run.call('agent.resume', { address: w1 })).body), { resumed: false, waiting: 0 });
    return COMPLETED;
  }, async run => {
    await run.list();
    await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
    return COMPLETED;
  });
  const task = await poke(d, '跟进 worker');
  await until(() => d.store.getAgent(MAIN)?.retries === 1 && idle0(d.store, MAIN)(), '无操作 resume 进入退避');
  await pause(60);
  assert.equal(w.startsOf('main.ch1').length, 1);
  assert.equal(statusOf(d.store, task.id), 'claimed');
  w.advance(BACKOFF[0]);
  await until(() => statusOf(d.store, task.id) === 'done' && idle0(d.store, MAIN)(), '退避后结单');
  assert.equal(d.store.getAgent(MAIN)?.retries, 0);
});

test('线 5 回归：worker 因 MODEL_DISABLED 暂停后，main 可 worker.update 换模型保留工作区恢复，或直接 worker.stop 关闭', async t => {
  const w = world(t);
  w.models.setWorkers(['prov/m1', 'prov/m2']);
  const d = await w.boot();
  const wsFrames: Record<string, unknown>[] = [];
  const origPush = d.daemon.sockets.push.bind(d.daemon.sockets);
  t.mock.method(d.daemon.sockets, 'push', (payload: string, allow: (caller: string) => boolean) => {
    wsFrames.push(JSON.parse(payload) as Record<string, unknown>);
    return origPush(payload, allow);
  });

  // 场景 1：worker.update 换模型恢复，清除暂停态、重置 session_id、推送状态并保留 desktop 工作区
  const w1 = z.object({ address: z.string() }).parse(ok(await d.as(MAIN)('worker.spawn', { grants: ['shell'], model: 'prov/m1' }))).address;
  const oldSession = d.store.getAgent(w1)?.session_id;
  assert.ok(oldSession);
  await until(() => w.fake.desktops.has('w1.ch1'), 'w1 预热 desktop');
  const provider = w.providers.repository.get('prov')!;
  w.providers.repository.save({ ...provider, disabled_models: ['m1'] });

  const msg1 = z.object({ id: z.number() }).parse(ok(await d.as(MAIN)('outbox.send', { to: w1, body: '继续保留工作区完成任务' })));
  await until(() => d.store.getAgent(w1)?.pause_code === 'no_model' && idle0(d.store, w1)(), 'w1 因模型禁用暂停');
  assert.ok(d.store.getAgent(w1)?.paused_report !== null);

  let ranModel: string | undefined;
  let ranSession: string | undefined;
  w.script('w1.ch1', async run => {
    ranModel = run.request.model;
    ranSession = run.request.session_id;
    await run.list();
    await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
    return COMPLETED;
  });

  wsFrames.length = 0;
  const updated = z.object({ address: z.string(), model: z.string(), resumed: z.boolean() })
    .parse(ok(await d.as(MAIN)('worker.update', { address: w1, model: 'prov/m2' })));
  assert.deepEqual(updated, { address: w1, model: 'prov/m2', resumed: true });
  assert.equal(d.store.getAgent(w1)?.paused_report, null);
  assert.equal(d.store.getAgent(w1)?.pause_code, null);
  assert.equal(d.store.getAgent(w1)?.pause_message, null);
  assert.notEqual(d.store.getAgent(w1)?.session_id, oldSession, '换模型应重置 session_id');
  assert.ok(wsFrames.some(f => f.type === 'agent' && f.address === w1 && f.paused_report === null && f.pause_code === null), '应推送清除暂停态的 agent 状态帧');

  await until(() => statusOf(d.store, msg1.id) === 'done' && idle0(d.store, w1)(), 'w1 换模型后自动唤醒并完成未处理消息');
  assert.equal(ranModel, 'm2');
  assert.equal(ranSession, d.store.getAgent(w1)?.session_id);
  assert.ok(w.fake.desktops.has('w1.ch1'), 'worker.update 恢复应完整保留 desktop 工作区');

  // 场景 2：worker 因 MODEL_DISABLED 暂停后，main 直接 worker.stop 关闭并推送停止状态
  w.providers.repository.save({ ...provider, disabled_models: [] });
  const w2 = z.object({ address: z.string() }).parse(ok(await d.as(MAIN)('worker.spawn', { grants: ['shell'], model: 'prov/m1' }))).address;
  await until(() => w.fake.desktops.has('w2.ch1'), 'w2 预热 desktop');
  w.providers.repository.save({ ...provider, disabled_models: ['m1'] });
  ok(await d.as(MAIN)('outbox.send', { to: w2, body: '无需保留工作区' }));
  await until(() => d.store.getAgent(w2)?.pause_code === 'no_model' && idle0(d.store, w2)(), 'w2 因模型禁用暂停');

  wsFrames.length = 0;
  ok(await d.as(MAIN)('worker.stop', { address: w2 }));
  assert.ok(d.store.getAgent(w2)?.stopped_at !== null);
  assert.ok(!w.fake.desktops.has('w2.ch1'), 'worker.stop 应回收 desktop');
  assert.ok(wsFrames.some(f => f.type === 'agent' && f.address === w2 && f.stopped_at !== null), 'worker.stop 应推送停止状态帧');
});

test('重新启用被禁用模型后自动清除活跃 worker 的 no_model 暂停状态，不强行唤醒且尊重急停/清理失败门禁', async t => {
  const w = world(t, { roles: ['main', 'worker'] });
  const provider = {
    ...w.providers.repository.get('prov')!,
    models: ['m1', 'm2'],
    default_model: 'm1',
    disabled_models: [] as string[],
  };
  w.providers.repository.save(provider);
  const d = await w.boot();
  const wsFrames: Array<{ type?: string; address?: string; paused_report?: number | null }> = [];
  const origPush = d.daemon.sockets.push.bind(d.daemon.sockets);
  d.daemon.sockets.push = (frame, allow) => {
    try { wsFrames.push(JSON.parse(frame)); } catch {}
    origPush(frame, allow);
  };

  const w1 = z.object({ address: z.string() }).parse(ok(await d.as(MAIN)('worker.spawn', { grants: ['shell'], model: 'prov/m1' }))).address;
  const wLocked = z.object({ address: z.string() }).parse(ok(await d.as(MAIN)('worker.spawn', { grants: ['shell'], model: 'prov/m1' }))).address;

  // 禁用 m1 并让 w1 和 wLocked 都因 no_model 暂停
  w.providers.repository.save({ ...provider, disabled_models: ['m1'] });
  ok(await d.as(MAIN)('outbox.send', { to: w1, body: '等待恢复' }));
  ok(await d.as(MAIN)('outbox.send', { to: wLocked, body: '急停保护' }));
  await until(() => d.store.getAgent(w1)?.pause_code === 'no_model' && d.store.getAgent(wLocked)?.pause_code === 'no_model', '两个 worker 因模型禁用暂停');
  d.store.updateAgent(wLocked, { emergency_locked: true });

  // 清空 w1 收件箱（模拟无需再跑的空闲暂停 worker），重新启用 m1 并调用 clearRecoveredNoModelPauses
  d.store.closeInbox(w1);
  const startsBefore = w.startsOf('w1.ch1').length;
  wsFrames.length = 0;
  w.providers.repository.save({ ...provider, disabled_models: [] });
  const cleared = d.runner.clearRecoveredNoModelPauses();

  assert.ok(cleared.includes(w1), '应清除未锁定的 w1');
  assert.ok(!cleared.includes(wLocked), '不应清除急停锁定的 wLocked');
  const rec1 = d.store.getAgent(w1)!;
  assert.equal(rec1.paused_report, null);
  assert.equal(rec1.pause_code, null);
  assert.equal(rec1.pause_message, null);
  assert.equal(rec1.failures, 0);
  assert.equal(rec1.retries, 0);
  assert.equal(rec1.unhandled_count, 0);
  assert.ok(wsFrames.some(f => f.type === 'agent' && f.address === w1 && f.paused_report === null), '应推送清除暂停后的 agent 状态');
  assert.ok(d.store.getAgent(wLocked)?.paused_report !== null, '急停锁定的 worker 不得被自动解除暂停');
  await pause(80);
  assert.equal(w.startsOf('w1.ch1').length, startsBefore, '自动清除暂停状态时不得强行唤醒 worker');
});

test('禁用整个提供商后引用它的 worker 按禁用模型暂停，重新启用后自动清除暂停态', async t => {
  const w = world(t, { roles: ['main', 'worker'] });
  const d = await w.boot();
  const w1 = z.object({ address: z.string() }).parse(ok(await d.as(MAIN)('worker.spawn', { grants: ['shell'], model: 'prov/m1' }))).address;

  w.providers.repository.save({ ...w.providers.repository.get('prov')!, enabled: false });
  ok(await d.as(MAIN)('outbox.send', { to: w1, body: '触发禁用提供商暂停' }));
  await until(() => d.store.getAgent(w1)?.pause_code === 'no_model', '禁用提供商后暂停');
  assert.equal(d.store.getAgent(w1)?.pause_message, '角色模型已禁用，请换选或重新启用模型');

  d.store.closeInbox(w1);
  w.providers.repository.save({ ...w.providers.repository.get('prov')!, enabled: true });
  const cleared = d.runner.clearRecoveredNoModelPauses();
  assert.ok(cleared.includes(w1));
  assert.equal(d.store.getAgent(w1)?.paused_report, null);
  assert.equal(d.store.getAgent(w1)?.pause_code, null);
});

test('role.update 切换系统/频道模型或清除频道覆盖后自动清除已恢复的 no_model 暂停并推送 agent 与 system.alert', async t => {
  const w = world(t, { roles: ['main', 'worker'] });
  const provider = {
    ...w.providers.repository.get('prov')!,
    models: ['m1', 'm2'],
    default_model: 'm1',
    disabled_models: [] as string[],
  };
  w.providers.repository.save(provider);
  const d = await w.boot();
  // ch2 显式覆盖 main 为 prov/m1（禁用前设置）
  w.config.update({ project: 'p1', channel: 'ch2', role: 'main', model: 'prov/m1' });

  const clearRecoveredPauses = () => {
    if (d.runner.clearRecoveredNoModelPauses().length) d.daemon.emitAlert();
  };
  registerRoleCmds(d.daemon.register, w.config, { onChanged: clearRecoveredPauses });

  // 禁用 prov/m1，让 ch1/ch2 的 main 因 no_model 暂停
  w.providers.repository.save({ ...provider, disabled_models: ['m1'] });
  ok(await d.user('channel.post', { channel: 'ch1', body: '触发 ch1 main 暂停' }));
  ok(await d.user('channel.post', { channel: 'ch2', body: '触发 ch2 main 暂停' }));
  await until(
    () => d.store.getAgent('main.ch1.local')?.pause_code === 'no_model'
      && d.store.getAgent('main.ch2.local')?.pause_code === 'no_model',
    'ch1/ch2 的 main 均因模型禁用暂停',
  );
  for (const addr of ['main.ch1.local', 'main.ch2.local']) d.store.closeInbox(addr);

  const frames = () => d.pushes.map(p => JSON.parse(p.text) as { type?: string; address?: string; paused_report?: number | null; pause_code?: string | null });

  // 1) 更新系统默认 main 为有效模型 prov/m2：清除继承系统默认的 main.ch1，不清除频道覆盖仍指禁用模型的 main.ch2
  d.pushes.length = 0;
  ok(await d.user('role.update', { role: 'main', model: 'prov/m2' }));
  assert.equal(d.store.getAgent('main.ch1.local')?.paused_report, null);
  assert.equal(d.store.getAgent('main.ch1.local')?.pause_code, null);
  assert.equal(d.store.getAgent('main.ch2.local')?.pause_code, 'no_model', '频道覆盖指向禁用模型时不得随系统默认被清除');
  assert.ok(frames().some(f => f.type === 'agent' && f.address === 'main.ch1.local' && f.paused_report === null && f.pause_code === null));
  assert.ok(frames().some(f => f.type === 'system.alert'));

  // 2) 清除 ch2 的 main 频道覆盖（model: null），使其继承有效系统默认 prov/m2：自动清除 main.ch2
  d.pushes.length = 0;
  ok(await d.user('role.update', { project: 'p1', channel: 'ch2', role: 'main', model: null }));
  assert.equal(d.store.getAgent('main.ch2.local')?.paused_report, null);
  assert.equal(d.store.getAgent('main.ch2.local')?.pause_code, null);
  assert.ok(frames().some(f => f.type === 'agent' && f.address === 'main.ch2.local' && f.paused_report === null));
  assert.ok(frames().some(f => f.type === 'system.alert'));

  // 3) 重新禁用 m2 并恢复 m1，让 ch1/ch2 的 main 再次因 no_model 暂停，再单独覆盖 ch2 为 prov/m1：仅清除 main.ch2
  w.providers.repository.save({ ...provider, disabled_models: ['m2'] });
  ok(await d.user('channel.post', { channel: 'ch1', body: '再次触发 ch1 暂停' }));
  ok(await d.user('channel.post', { channel: 'ch2', body: '再次触发 ch2 暂停' }));
  await until(
    () => d.store.getAgent('main.ch1.local')?.pause_code === 'no_model'
      && d.store.getAgent('main.ch2.local')?.pause_code === 'no_model',
    'ch1/ch2 的 main 再次因模型禁用暂停',
  );
  for (const addr of ['main.ch1.local', 'main.ch2.local']) d.store.closeInbox(addr);
  d.pushes.length = 0;
  ok(await d.user('role.update', { project: 'p1', channel: 'ch2', role: 'main', model: 'prov/m1' }));
  assert.equal(d.store.getAgent('main.ch2.local')?.paused_report, null);
  assert.equal(d.store.getAgent('main.ch2.local')?.pause_code, null);
  assert.equal(d.store.getAgent('main.ch1.local')?.pause_code, 'no_model', '未覆盖且仍继承禁用模型的 main.ch1 应保持暂停');
  assert.ok(frames().some(f => f.type === 'agent' && f.address === 'main.ch2.local' && f.paused_report === null));
  assert.ok(frames().some(f => f.type === 'system.alert'));
});

test('role.update 自动清理尊重已停止、急停锁定、非 no_model 暂停与 sweep_failed_at 门禁', async t => {
  const w = world(t, { roles: ['main', 'worker'] });
  const provider = {
    ...w.providers.repository.get('prov')!,
    models: ['m1', 'm2'],
    default_model: 'm1',
    disabled_models: [] as string[],
  };
  w.providers.repository.save(provider);
  const d = await w.boot();
  for (const ch of ['ch3', 'ch4', 'ch5', 'ch6']) {
    d.store.addChannel({ id: ch, project: 'p1', name: ch, created_at: new Date(START).toISOString() });
  }
  const clearRecoveredPauses = () => {
    if (d.runner.clearRecoveredNoModelPauses().length) d.daemon.emitAlert();
  };
  registerRoleCmds(d.daemon.register, w.config, { onChanged: clearRecoveredPauses });

  const seed = (address: string, channel: string, role: 'main' | 'worker', patch: Parameters<Store['updateAgent']>[1]) => {
    d.store.addAgent({
      address, channel, role, session_id: randomUUID(), model: role === 'worker' ? 'prov/m1' : null,
      grants: [], targets: [], failures: 1, retries: 1, paused_report: null,
      created_at: new Date(START).toISOString(), stopped_at: null, sweep_failed_at: null,
    });
    d.store.updateAgent(address, patch);
  };

  seed('main.ch1.local', 'ch1', 'main', { paused_report: 101, pause_code: 'no_model', pause_message: '模型已禁用' });
  seed('main.ch2.local', 'ch2', 'main', { paused_report: 102, pause_code: 'no_model', pause_message: '模型已禁用', stopped_at: new Date(START).toISOString() });
  seed('main.ch3.local', 'ch3', 'main', { paused_report: 103, pause_code: 'no_model', pause_message: '模型已禁用', emergency_locked: true });
  seed('main.ch4.local', 'ch4', 'main', { paused_report: 104, pause_code: 'auth_required', pause_message: '需要登录' });
  seed('main.ch5.local', 'ch5', 'main', { paused_report: 105, pause_code: 'quota_exceeded', pause_message: '额度不足' });
  seed('main.ch6.local', 'ch6', 'main', { paused_report: 106, pause_code: 'no_model', pause_message: '模型已禁用', sweep_failed_at: new Date(START).toISOString() });

  w.providers.repository.save({ ...provider, disabled_models: ['m1'] });
  d.pushes.length = 0;
  ok(await d.user('role.update', { role: 'main', model: 'prov/m2' }));

  assert.equal(d.store.getAgent('main.ch1.local')?.paused_report, null, '正常 no_model 暂停应被清除');
  assert.equal(d.store.getAgent('main.ch2.local')?.paused_report, 102, '已停止 Agent 不得清除');
  assert.equal(d.store.getAgent('main.ch3.local')?.paused_report, 103, '急停锁定 Agent 不得清除');
  assert.equal(d.store.getAgent('main.ch4.local')?.paused_report, 104, 'auth_required 暂停不得清除');
  assert.equal(d.store.getAgent('main.ch5.local')?.paused_report, 105, 'quota_exceeded 暂停不得清除');
  assert.equal(d.store.getAgent('main.ch6.local')?.paused_report, 106, '存在 sweep_failed_at 的 Agent 不得清除');

  // 再次更新且无可清除项时不应误发 system.alert
  d.pushes.length = 0;
  ok(await d.user('role.update', { role: 'main', effort: 'high' }));
  assert.ok(!d.pushes.some(p => JSON.parse(p.text).type === 'system.alert'), '无可清除项时不应触发 system.alert');
});

test('daemon 启动（runner.start）自动清除解析模型已恢复可用的陈旧 no_model 暂停并推送 system.alert，保留仍失效或受门禁保护的暂停并跳过历史 chat 行', async t => {
  const w = world(t, { roles: ['main', 'worker'] });
  const provider = {
    ...w.providers.repository.get('prov')!,
    models: ['m1', 'm2'],
    default_model: 'm1',
    disabled_models: [] as string[],
  };
  w.providers.repository.save(provider);
  const d1 = await w.boot();
  w.models.setWorkers(['prov/m1', 'prov/m2']);
  const wDisabled = z.object({ address: z.string() }).parse(ok(await d1.as(MAIN)('worker.spawn', { grants: ['shell'], model: 'prov/m1' }))).address;
  const wRecovered = z.object({ address: z.string() }).parse(ok(await d1.as(MAIN)('worker.spawn', { grants: ['shell'], model: 'prov/m2' }))).address;
  const wLocked = z.object({ address: z.string() }).parse(ok(await d1.as(MAIN)('worker.spawn', { grants: ['shell'], model: 'prov/m2' }))).address;

  // 模拟停机前存在多个陈旧暂停态（含旧库遗留的 role = 'chat' 行，重启打开库时由启动迁移清理）
  d1.store.addAgent({
    address: 'main.ch1.local', channel: 'ch1', role: 'main', session_id: randomUUID(), model: null,
    grants: [], targets: [], failures: 2, retries: 1, paused_report: null,
    created_at: new Date(START).toISOString(), stopped_at: null, sweep_failed_at: null,
  });
  d1.store.addAgent({
    address: 'main.ch2.local', channel: 'ch2', role: 'main', session_id: randomUUID(), model: null,
    grants: [], targets: [], failures: 1, retries: 0, paused_report: null,
    created_at: new Date(START).toISOString(), stopped_at: null, sweep_failed_at: null,
  });
  d1.store.updateAgent('main.ch1.local', { paused_report: 201, pause_code: 'no_model', pause_message: '模型已禁用' });
  d1.store.updateAgent(wDisabled, { paused_report: 202, pause_code: 'no_model', pause_message: '模型已禁用' });
  d1.store.updateAgent(wRecovered, { paused_report: 203, pause_code: 'no_model', pause_message: '模型已禁用' });
  d1.store.updateAgent(wLocked, { paused_report: 204, pause_code: 'no_model', pause_message: '模型已禁用', emergency_locked: true });
  d1.store.updateAgent('main.ch2.local', { paused_report: 205, pause_code: 'quota_exceeded', pause_message: '额度不足' });
  await d1.exit();

  const legacyRaw = new DatabaseSync(join(w.dir, 'octopus.sqlite'));
  legacyRaw.prepare(`INSERT INTO agents (address, channel, role, session_id, model, grants, targets, failures, retries, paused_report, pause_code, pause_message, created_at, stopped_at, sweep_failed_at)
    VALUES ('chat.ch1.local', 'ch1', 'chat', ?, NULL, '[]', '[]', 1, 0, 206, 'no_model', '历史 chat 暂停', ?, NULL, NULL)`).run(randomUUID(), new Date(START).toISOString());
  legacyRaw.close();

  // 重启前：m1 仍禁用，m2 有效可用，且系统 main 已切到 prov/m2
  w.providers.repository.save({ ...provider, disabled_models: ['m1'] });
  w.config.update({ role: 'main', model: 'prov/m2' });

  const d2 = await w.boot();
  assert.equal(d2.store.getAgent('main.ch1.local')?.paused_report, null, '启动应清除已切到有效模型的 main');
  assert.equal(d2.store.getAgent('main.ch1.local')?.pause_code, null);
  assert.equal(d2.store.getAgent(wRecovered)?.paused_report, null, '启动应清除模型已恢复可用的 worker');
  assert.equal(d2.store.getAgent(wRecovered)?.pause_code, null);
  assert.equal(d2.store.getAgent(wDisabled)?.pause_code, 'no_model', '模型仍禁用的 worker 应保持暂停');
  assert.equal(d2.store.getAgent(wLocked)?.pause_code, 'no_model', '急停锁定的 worker 应保持暂停');
  assert.equal(d2.store.getAgent('main.ch2.local')?.pause_code, 'quota_exceeded', '非 no_model 暂停应保持不变');
  assert.equal(d2.store.getAgent('chat.ch1.local'), undefined, '历史 role=chat 行已在启动迁移中清理');
  const frames = d2.pushes.map(p => JSON.parse(p.text) as { type?: string; address?: string; paused_report?: number | null });
  assert.ok(frames.some(f => f.type === 'agent' && f.address === 'main.ch1.local' && f.paused_report === null));
  assert.ok(frames.some(f => f.type === 'agent' && f.address === wRecovered && f.paused_report === null));
  assert.ok(!frames.some(f => f.type === 'agent' && f.address === 'chat.ch1.local'));
  assert.ok(frames.some(f => f.type === 'system.alert'));
});

test('Peer 因果归因：协作频道本地消息不劫持活动委派，worker 往返透传 peer_run_id 并经 peer.complete 正常结单', async t => {
  const w = world(t);
  const d = await w.boot();
  d.store.nodeTokens.setInboundEnabled(true);
  const grant = d.store.transaction(() => d.store.nodeTokens.issue('协作令牌', { projects: ['p1'], connectors: [], apps: [] }, 'local'));
  const delegation_id = randomUUID();
  const peerChain = randomUUID();
  const peerHost = grant.token.id.replaceAll('_', '-');
  const channel = `p1-collab-${createHash('sha256').update(JSON.stringify([peerHost, 'source-rt'])).digest('hex').slice(0, 24)}`;
  const mainAddr = agentAddress('main', channel);
  const mainName = `main.${channel}`;
  const workerGate = gate();
  let workerAddr = '';
  let workerTaskId = 0;
  let workerReplyId = 0;
  let localReplyId = 0;

  // Turn 1: 收到委派，派生 worker 并派单后入睡
  // Turn 2: 收到本地 [视图操作] 消息，channel.post 回复本地频道（不应完成 peer_run）
  // Turn 3: 收到 worker 回传结果，调用 peer.complete 完成 peer_run
  w.script(mainName,
    async run => {
      await run.list();
      const spawned = resultOf(
        z.object({ address: z.string(), message_id: z.number(), chain_id: z.string() }),
        (await run.call('worker.spawn', { grants: ['shell'], task: { body: '执行远端任务' }, sleep_minutes: 5 })).body,
      );
      workerAddr = spawned.address;
      workerTaskId = spawned.message_id;
      return COMPLETED;
    },
    async run => {
      await run.list();
      const res = sent.parse(resultOf(sent, (await run.call('channel.post', { channel, body: '本地视图已处理' })).body));
      localReplyId = res.id;
      return COMPLETED;
    },
    async run => {
      await run.list();
      const res = await run.call('peer.complete', { result: 'worker 委派结论' });
      assert.equal(res.isError, false);
      return COMPLETED;
    },
  );
  w.script(`w1.${channel}`, async run => {
    await run.list();
    await workerGate.opened;
    const res = sent.parse(resultOf(sent, (await run.call('outbox.send', { to: mainAddr, body: 'worker 已完成' })).body));
    workerReplyId = res.id;
    return COMPLETED;
  });

  const accepted = await fetch(new URL('/node/v1/delegate', d.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id, project: 'p1', chain_id: peerChain, from: 'main.source-rt.local', request_id: 'rt-1', body: '请处理委派', hops: 1 }),
  });
  assert.equal(accepted.status, 200);
  await until(() => workerAddr !== '' && d.store.sleepOf(mainAddr) !== undefined && idle0(d.store, mainAddr)(), 'main 派生 worker 并入睡');
  assert.equal(d.store.get(workerTaskId)?.chain_id, peerChain);
  assert.equal(d.store.get(workerTaskId)?.peer_run_id, delegation_id);
  assert.deepEqual(d.store.sleepContext(mainAddr), { chain_id: peerChain, peer_run_id: delegation_id });

  // 在 worker 执行期间，插入一条本地 [视图操作] 链路消息
  const localMsg = sent.parse(ok(await d.user('channel.post', { channel, body: '[视图操作] 展开详情' })));
  assert.equal(d.store.get(localMsg.id)?.peer_run_id, null);
  await until(() => localReplyId > 0 && idle0(d.store, mainAddr)(), 'main 回复本地消息');
  assert.equal(d.store.get(localReplyId)?.peer_run_id, null);
  assert.equal(d.store.peerRuns.get(delegation_id)?.state, 'running', '本地回复绝不能完成活动委派');

  // 放行 worker 回传结果，验证 peer_run_id 完整透传并最终完成委派
  workerGate.open();
  await until(() => d.store.peerRuns.get(delegation_id)?.state === 'completed' && idle0(d.store, mainAddr)(), 'worker 往返完成委派');
  assert.equal(d.store.get(workerReplyId)?.chain_id, peerChain);
  assert.equal(d.store.get(workerReplyId)?.peer_run_id, delegation_id);
  assert.equal(d.store.peerRuns.get(delegation_id)?.result, 'worker 委派结论');
});

test('Peer 因果归因：协作频道内无关本地审批不继承 peer_run_id 或自动放行策略，也不劫持活动委派', async t => {
  const w = world(t);
  const d = await w.boot();
  d.store.updateProject('p1', { auto_run: false });
  d.store.nodeTokens.setInboundEnabled(true);
  const grant = d.store.transaction(() => d.store.nodeTokens.issue('协作令牌', { projects: ['p1'], connectors: [], apps: [] }, 'auto'));
  d.daemon.register({ name: 'test.peer_change', description: '测试外部变更', schema: z.object({}), roles: ['main'], risk: 'external', execute: () => ({ changed: true }) });
  const delegation_id = randomUUID();
  const peerChain = randomUUID();
  const peerHost = grant.token.id.replaceAll('_', '-');
  const channel = `p1-collab-${createHash('sha256').update(JSON.stringify([peerHost, 'source-app'])).digest('hex').slice(0, 24)}`;
  const mainAddr = agentAddress('main', channel);
  const mainName = `main.${channel}`;
  let resumedChains: string[] | undefined;
  let resumedPeerRun: string | null | undefined;
  let localReplyId = 0;

  w.script(mainName,
    // Turn 1: 接收委派，先挂起不结束委派
    sleeping(60),
    // Turn 2: 收到无关本地消息，调用需外部审批的 cmd（不能命中 peer 的 auto 策略！）
    async run => {
      await idle(run);
      const res = await run.call('test.peer_change', {}, 'local-change-1');
      assert.equal(res.isError, false);
      assert.equal(resultOf(z.object({ state: z.string() }), res.body).state, 'waiting');
      return COMPLETED;
    },
    // Turn 3: approval.resolved 唤醒后，不得猜测 peer_run.chain_id 或 peer_run_id
    async run => {
      await run.list();
      resumedChains = [...(d.turns.chains(mainAddr) ?? [])];
      resumedPeerRun = d.turns.unambiguousPeerRun(mainAddr);
      const res = sent.parse(resultOf(sent, (await run.call('channel.post', { channel, body: '本地审批完成回复' })).body));
      localReplyId = res.id;
      return COMPLETED;
    },
  );

  const accepted = await fetch(new URL('/node/v1/delegate', d.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id, project: 'p1', chain_id: peerChain, from: 'main.source-app.local', request_id: 'app-1', body: '委派中', hops: 1 }),
  });
  assert.equal(accepted.status, 200);
  await until(() => d.store.sleepOf(mainAddr) !== undefined && idle0(d.store, mainAddr)(), '委派进入休眠');

  const localMsg = sent.parse(ok(await d.user('channel.post', { channel, body: '本地外部操作请求' })));
  await until(() => d.store.findCall(mainAddr, 'test.peer_change', 'local-change-1')?.state === 'waiting' && idle0(d.store, mainAddr)(), '本地调用应进入本地审批而非 peer auto 放行');
  const waitCall = d.store.findCall(mainAddr, 'test.peer_change', 'local-change-1')!;
  assert.equal(waitCall.chain_id, localMsg.chain_id);
  assert.equal(waitCall.peer_run_id, null);

  // 远端 status 不得暴露本地待审批
  const remoteStatus = await fetch(new URL('/node/v1/status', d.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'p1', delegation_id }),
  });
  assert.equal(remoteStatus.status, 200);
  assert.equal((await remoteStatus.json() as { state: string }).state, 'running');

  ok(await d.user('approval.decide', { id: waitCall.id, decision: 'once' }));
  await until(() => localReplyId > 0 && idle0(d.store, mainAddr)(), '本地审批回调唤醒并回复');
  assert.deepEqual(resumedChains, [localMsg.chain_id]);
  assert.equal(resumedPeerRun, null);
  assert.equal(d.store.get(localReplyId)?.peer_run_id, null);
  assert.equal(d.store.peerRuns.get(delegation_id)?.state, 'running', '本地审批回调不得完成活动委派');
});

test('Peer 因果归因：纯定时器 sleep 唤醒跨重启恢复持久化 sleep_chain_id 与 sleep_peer_run_id 并完成委派', async t => {
  const w = world(t);
  const d1 = await w.boot();
  d1.store.nodeTokens.setInboundEnabled(true);
  const grant = d1.store.transaction(() => d1.store.nodeTokens.issue('协作令牌', { projects: ['p1'], connectors: [], apps: [] }, 'local'));
  const delegation_id = randomUUID();
  const peerChain = randomUUID();
  const peerHost = grant.token.id.replaceAll('_', '-');
  const channel = `p1-collab-${createHash('sha256').update(JSON.stringify([peerHost, 'source-restart'])).digest('hex').slice(0, 24)}`;
  const mainAddr = agentAddress('main', channel);
  const mainName = `main.${channel}`;

  w.script(mainName, sleeping(5));
  const accepted = await fetch(new URL('/node/v1/delegate', d1.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id, project: 'p1', chain_id: peerChain, from: 'main.source-restart.local', request_id: 'sleep-restart-1', body: '睡一会儿再回报', hops: 1 }),
  });
  assert.equal(accepted.status, 200);
  await until(() => d1.store.sleepOf(mainAddr) !== undefined && idle0(d1.store, mainAddr)(), '重启前 main 进入休眠');
  assert.deepEqual(d1.store.sleepContext(mainAddr), { chain_id: peerChain, peer_run_id: delegation_id });
  await d1.exit();

  // 模拟重启 / 重新打开 SQLite 存储，纯定时器唤醒（无新消息）
  const d2 = await w.boot();
  assert.deepEqual(d2.store.sleepContext(mainAddr), { chain_id: peerChain, peer_run_id: delegation_id });
  let wokeChains: string[] | undefined;
  let wokePeerRun: string | null | undefined;
  w.script(mainName, async run => {
    await run.list();
    wokeChains = [...(d2.turns.chains(mainAddr) ?? [])];
    wokePeerRun = d2.turns.unambiguousPeerRun(mainAddr);
    assert.equal((await run.call('peer.complete', { result: '重启后到期回报' })).isError, false);
    return COMPLETED;
  });

  w.advance(6 * 60_000);
  await until(() => d2.store.peerRuns.get(delegation_id)?.state === 'completed' && idle0(d2.store, mainAddr)(), '重启后到期唤醒并完成委派');
  assert.deepEqual(wokeChains, [peerChain]);
  assert.equal(wokePeerRun, delegation_id);
  assert.equal(d2.store.peerRuns.get(delegation_id)?.result, '重启后到期回报');
  assert.equal(d2.store.sleepOf(mainAddr), undefined);
  assert.equal(d2.store.sleepContext(mainAddr), undefined);
});

test('Peer 因果归因：混合批次轮次按 chain_id 严格区分 peer_run_id，本地链回复不完成委派、peer.complete 才完成', async t => {
  const w = world(t);
  const d = await w.boot({ coalesceMs: 120 });
  d.store.nodeTokens.setInboundEnabled(true);
  const grant = d.store.transaction(() => d.store.nodeTokens.issue('协作令牌', { projects: ['p1'], connectors: [], apps: [] }, 'local'));
  const delegation_id = randomUUID();
  const peerChain = randomUUID();
  const peerHost = grant.token.id.replaceAll('_', '-');
  const channel = `p1-collab-${createHash('sha256').update(JSON.stringify([peerHost, 'source-mix'])).digest('hex').slice(0, 24)}`;
  const mainAddr = agentAddress('main', channel);
  const mainName = `main.${channel}`;
  let missingChainRejected = false;
  let localReplyId = 0;
  let workerPeerMsgId = 0;
  let stateAfterLocalReply: string | undefined;

  let localChain = '';
  w.script(mainName, async run => {
    await run.list();
    const spawned = resultOf(z.object({ address: z.string() }), (await run.call('worker.spawn', { grants: [] })).body);
    // 混合批次未指定 chain_id 向 worker 发信必须报错
    const bad = await run.call('outbox.send', { to: spawned.address, body: '未指定链路' });
    missingChainRejected = bad.isError === true;
    // 指定 peerChain 向 worker 发信携带 delegation_id
    workerPeerMsgId = sent.parse(resultOf(sent, (await run.call('outbox.send', { to: spawned.address, body: '委派子任务', chain_id: peerChain })).body)).id;
    // 先回复本地链：peer_run_id 必须为 null，且不能完成 peer_run
    const localSent = sent.parse(resultOf(sent, (await run.call('channel.post', { channel, body: '本地链回复', chain_id: localChain })).body));
    localReplyId = localSent.id;
    stateAfterLocalReply = d.store.peerRuns.get(delegation_id)?.state;
    // 再调用 peer.complete 完成委派
    assert.equal((await run.call('peer.complete', { result: '委派链回复' })).isError, false);
    return COMPLETED;
  });

  const accepted = await fetch(new URL('/node/v1/delegate', d.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id, project: 'p1', chain_id: peerChain, from: 'main.source-mix.local', request_id: 'mix-1', body: '委派消息', hops: 1 }),
  });
  assert.equal(accepted.status, 200);
  // 在 coalesce 窗口内追加一条无关本地链消息，使两者进入同一批次轮次
  localChain = sent.parse(ok(await d.user('channel.post', { channel, body: '本地混批消息' }))).chain_id;

  await until(() => d.store.peerRuns.get(delegation_id)?.state === 'completed' && idle0(d.store, mainAddr)(), '混合批次轮次完成');
  assert.equal(w.startsOf(mainName).length, 1, '委派消息与本地消息应在同一轮处理');
  assert.equal(missingChainRejected, true);
  assert.equal(stateAfterLocalReply, 'running');
  assert.equal(d.store.get(localReplyId)?.peer_run_id, null);
  assert.equal(d.store.get(workerPeerMsgId)?.peer_run_id, delegation_id);
  assert.equal(d.store.peerRuns.get(delegation_id)?.result, '委派链回复');
});

test('Peer 因果归因：取消委派清理 sleep，且旧委派迟到消息（即使复用同一 chain_id）绝不劫持新委派', async t => {
  const w = world(t);
  const d = await w.boot();
  d.store.nodeTokens.setInboundEnabled(true);
  const grant = d.store.transaction(() => d.store.nodeTokens.issue('协作令牌', { projects: ['p1'], connectors: [], apps: [] }, 'local'));
  const firstId = randomUUID();
  const secondId = randomUUID();
  const sharedChain = randomUUID();
  const peerHost = grant.token.id.replaceAll('_', '-');
  const channel = `p1-collab-${createHash('sha256').update(JSON.stringify([peerHost, 'source-stale'])).digest('hex').slice(0, 24)}`;
  const mainAddr = agentAddress('main', channel);
  const mainName = `main.${channel}`;
  let staleTurnPeerRun: string | null | undefined;

  w.script(mainName,
    // Turn 1 (firstId): 入睡，随后被取消
    sleeping(10),
    // Turn 2 (secondId): 入睡，等待后续测试迟到消息
    sleeping(10),
    // Turn 3 (迟到的 firstId 消息): 仅输出文本并 ack，兜底守卫绝不能劫持 secondId
    async run => {
      await run.list();
      staleTurnPeerRun = d.turns.unambiguousPeerRun(mainAddr);
      run.request.onTextDelta?.('旧委派迟到结果');
      await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
      return COMPLETED;
    },
    // Turn 4 (真正的 secondId 消息): 调用 peer.complete 正常完成 secondId
    async run => {
      await run.list();
      assert.equal((await run.call('peer.complete', { result: '新委派真实结果' })).isError, false);
      return COMPLETED;
    },
  );

  const r1 = await fetch(new URL('/node/v1/delegate', d.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id: firstId, project: 'p1', chain_id: sharedChain, from: 'main.source-stale.local', request_id: 'stale-1', body: '旧委派', hops: 1 }),
  });
  assert.equal(r1.status, 200);
  await until(() => d.store.sleepOf(mainAddr) !== undefined && idle0(d.store, mainAddr)(), '旧委派入睡');

  // 取消旧委派，确认清理了旧的 sleep 记录
  const cancelled = await fetch(new URL('/node/v1/cancel', d.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'p1', delegation_id: firstId }),
  });
  assert.equal(cancelled.status, 200);
  await until(() => d.store.sleepOf(mainAddr) === undefined, '取消委派时应清理残留 sleep 状态');

  // 在同一协作频道以相同 chain_id 开启新委派
  const r2 = await fetch(new URL('/node/v1/delegate', d.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id: secondId, project: 'p1', chain_id: sharedChain, from: 'main.source-stale.local', request_id: 'stale-2', body: '新委派', hops: 1 }),
  });
  assert.equal(r2.status, 200);
  await until(() => d.store.sleepOf(mainAddr) !== undefined && idle0(d.store, mainAddr)(), '新委派入睡');
  assert.deepEqual(d.store.sleepContext(mainAddr), { chain_id: sharedChain, peer_run_id: secondId });

  // 投递一条携带旧 peer_run_id (firstId) 但同 chain_id 的迟到消息
  const staleMsg = d.store.insert({
    project: 'p1', channel, from: agentAddress('w99', channel), to: mainAddr,
    kind: 'message', body: '旧 worker 迟到回报', status: 'queued',
    request_id: null, chain_id: sharedChain, peer_run_id: firstId, hops: 2,
    created_at: new Date().toISOString(), origin: 'worker',
  });
  d.mailbox.publish(staleMsg);
  await until(() => statusOf(d.store, staleMsg.id) === 'done' && idle0(d.store, mainAddr)(), 'main 处理迟到消息');
  assert.equal(staleTurnPeerRun, firstId);
  assert.equal(d.store.peerRuns.get(secondId)?.state, 'running', '已取消旧委派的迟到消息绝不能完成新委派');

  // 投递真正属于 secondId 的消息，新委派正常完成
  const realMsg = d.store.insert({
    project: 'p1', channel, from: agentAddress('w100', channel), to: mainAddr,
    kind: 'message', body: '新 worker 真实回报', status: 'queued',
    request_id: null, chain_id: sharedChain, peer_run_id: secondId, hops: 2,
    created_at: new Date().toISOString(), origin: 'worker',
  });
  d.mailbox.publish(realMsg);
  await until(() => d.store.peerRuns.get(secondId)?.state === 'completed' && idle0(d.store, mainAddr)(), '新委派正常完成');
  assert.equal(d.store.peerRuns.get(secondId)?.result, '新委派真实结果');
});

test('Peer 因果归因：混合批次轮次回复本地链后未派 worker 直接 sleep，跨重启纯定时器唤醒保留委派归因且吸收新本地链仍隔离', async t => {
  const w = world(t);
  const d1 = await w.boot({ coalesceMs: 120 });
  d1.store.nodeTokens.setInboundEnabled(true);
  const grant = d1.store.transaction(() => d1.store.nodeTokens.issue('协作令牌', { projects: ['p1'], connectors: [], apps: [] }, 'local'));
  const delegation_id = randomUUID();
  const peerChain = randomUUID();
  const peerHost = grant.token.id.replaceAll('_', '-');
  const channel = `p1-collab-${createHash('sha256').update(JSON.stringify([peerHost, 'source-mix-sleep'])).digest('hex').slice(0, 24)}`;
  const mainAddr = agentAddress('main', channel);
  const mainName = `main.${channel}`;

  let localChain = '';
  let localReplyId = 0;
  let stateBeforeSleep: string | undefined;

  w.script(mainName, async run => {
    await run.list();
    // 混合批次中先回复本地链（不完成 peer_run），不派 worker 直接入睡
    const localSent = sent.parse(resultOf(sent, (await run.call('channel.post', { channel, body: '先回复本地消息', chain_id: localChain })).body));
    localReplyId = localSent.id;
    stateBeforeSleep = d1.store.peerRuns.get(delegation_id)?.state;
    await run.call('agent.sleep', { minutes: 5 });
    return COMPLETED;
  });

  const accepted = await fetch(new URL('/node/v1/delegate', d1.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id, project: 'p1', chain_id: peerChain, from: 'main.source-mix-sleep.local', request_id: 'mix-sleep-1', body: '委派稍后完成', hops: 1 }),
  });
  assert.equal(accepted.status, 200);
  // 在 coalesce 窗口内追加本地链消息，形成 (peerChain, delegation_id) + (localChain, null) 混合批次
  localChain = sent.parse(ok(await d1.user('channel.post', { channel, body: '本地并发消息' }))).chain_id;

  await until(() => d1.store.sleepOf(mainAddr) !== undefined && idle0(d1.store, mainAddr)(), '混合批次回复本地链后进入休眠');
  assert.equal(w.startsOf(mainName).length, 1, '委派消息与本地消息应在同一混合批次处理');
  assert.equal(d1.store.get(localReplyId)?.peer_run_id, null);
  assert.equal(stateBeforeSleep, 'running');
  assert.equal(d1.store.peerRuns.get(delegation_id)?.state, 'running');
  assert.deepEqual(d1.store.sleepContext(mainAddr), { chain_id: peerChain, peer_run_id: delegation_id });
  await d1.exit();

  // 模拟重启 / 重新打开 SQLite 存储，纯定时器唤醒后在轮内吸收一条新本地消息，再分别回复两链
  const d2 = await w.boot({ coalesceMs: 120 });
  assert.deepEqual(d2.store.sleepContext(mainAddr), { chain_id: peerChain, peer_run_id: delegation_id });
  let wokeChains: string[] | undefined;
  let wokePeerRun: string | null | undefined;
  let secondLocalChain = '';
  let secondLocalReplyId = 0;
  let stateAfterSecondLocal: string | undefined;
  let sleepContextAfterComplete: { chain_id: string | null; peer_run_id: string | null } | undefined;

  w.script(mainName, async run => {
    await run.list();
    wokeChains = [...(d2.turns.chains(mainAddr) ?? [])];
    wokePeerRun = d2.turns.unambiguousPeerRun(mainAddr);
    // 轮内新到本地消息并经 inbox.read 吸收，再次形成混合批次
    secondLocalChain = sent.parse(ok(await d2.user('channel.post', { channel, body: '唤醒期新本地消息' }))).chain_id;
    await run.call('inbox.read', {});
    const localSent = sent.parse(resultOf(sent, (await run.call('channel.post', { channel, body: '回复新本地消息', chain_id: secondLocalChain })).body));
    secondLocalReplyId = localSent.id;
    stateAfterSecondLocal = d2.store.peerRuns.get(delegation_id)?.state;
    // 调用 peer.complete 完成委派
    assert.equal((await run.call('peer.complete', { result: '混合批次休眠后委派结论' })).isError, false);
    // 委派已完成（终态）后，同一混合批次的 sleepContext 不得继续携带已完成的 peer_run_id
    sleepContextAfterComplete = d2.turns.sleepContext(mainAddr);
    return COMPLETED;
  });

  w.advance(6 * 60_000);
  await until(() => d2.store.peerRuns.get(delegation_id)?.state === 'completed' && idle0(d2.store, mainAddr)(), '重启后纯定时器唤醒恢复归因并完成委派');
  assert.deepEqual(wokeChains, [peerChain]);
  assert.equal(wokePeerRun, delegation_id);
  assert.equal(d2.store.get(secondLocalReplyId)?.peer_run_id, null);
  assert.equal(stateAfterSecondLocal, 'running');
  assert.equal(d2.store.peerRuns.get(delegation_id)?.result, '混合批次休眠后委派结论');
  assert.deepEqual(sleepContextAfterComplete, { chain_id: null, peer_run_id: null });
});

test('Peer 因果归因：频道内存在活动委派时，仅含本地消息的轮次调用 agent.sleep 唤醒后仍为 null 且绝不劫持委派', async t => {
  const w = world(t);
  const d = await w.boot();
  d.store.nodeTokens.setInboundEnabled(true);
  const grant = d.store.transaction(() => d.store.nodeTokens.issue('协作令牌', { projects: ['p1'], connectors: [], apps: [] }, 'local'));
  const delegation_id = randomUUID();
  const peerChain = randomUUID();
  const peerHost = grant.token.id.replaceAll('_', '-');
  const channel = `p1-collab-${createHash('sha256').update(JSON.stringify([peerHost, 'source-local-sleep'])).digest('hex').slice(0, 24)}`;
  const mainAddr = agentAddress('main', channel);
  const mainName = `main.${channel}`;

  let wokeChains: string[] | undefined;
  let wokePeerRun: string | null | undefined;
  let localWakeReplyId = 0;

  w.script(mainName,
    // Turn 1: 收到远端委派后入睡（保持 delegation_id 处于 running）
    sleeping(60),
    // Turn 2: 收到纯本地消息唤醒，直接调用 agent.sleep（本轮没有任何 peer_run 输入）
    sleeping(5),
    // Turn 3: 纯本地 sleep 定时器到期唤醒并回复频道（绝不能劫持 delegation_id）
    async run => {
      await run.list();
      wokeChains = [...(d.turns.chains(mainAddr) ?? [])];
      wokePeerRun = d.turns.unambiguousPeerRun(mainAddr);
      const res = sent.parse(resultOf(sent, (await run.call('channel.post', { channel, body: '本地休眠到期回复' })).body));
      localWakeReplyId = res.id;
      return COMPLETED;
    },
  );

  const accepted = await fetch(new URL('/node/v1/delegate', d.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id, project: 'p1', chain_id: peerChain, from: 'main.source-local-sleep.local', request_id: 'local-sleep-1', body: '活动委派等待中', hops: 1 }),
  });
  assert.equal(accepted.status, 200);
  await until(() => d.store.sleepOf(mainAddr) !== undefined && idle0(d.store, mainAddr)(), '委派入睡');
  assert.deepEqual(d.store.sleepContext(mainAddr), { chain_id: peerChain, peer_run_id: delegation_id });

  // 发送纯本地消息，提前唤醒 main；main 仅收到 (localChain, null) 并再次 sleep
  const localMsg = sent.parse(ok(await d.user('channel.post', { channel, body: '无关本地消息' })));
  await until(() => w.startsOf(mainName).length === 2 && d.store.sleepOf(mainAddr) !== undefined && idle0(d.store, mainAddr)(), '纯本地轮次入睡');
  assert.deepEqual(d.store.sleepContext(mainAddr), { chain_id: localMsg.chain_id, peer_run_id: null });

  // 推进时钟触发纯本地 sleep 到期唤醒
  w.advance(6 * 60_000);
  await until(() => localWakeReplyId > 0 && idle0(d.store, mainAddr)(), '纯本地 sleep 到期唤醒并回复');
  assert.deepEqual(wokeChains, [localMsg.chain_id]);
  assert.equal(wokePeerRun, null);
  assert.equal(d.store.get(localWakeReplyId)?.peer_run_id, null);
  assert.equal(d.store.peerRuns.get(delegation_id)?.state, 'running', '纯本地 sleep 唤醒回复绝不能完成活动委派');
});

test('Peer 协作频道兜底守卫与流式抑制：不推送 stream.*、派发 worker 不误结单、未调 peer.complete 终态正文自动完成并脱敏', async t => {
  const w = world(t);
  const d = await w.boot();
  const streamFrames: Record<string, unknown>[] = [];
  const origPush = d.daemon.sockets.push.bind(d.daemon.sockets);
  d.daemon.sockets.push = (text, visible) => {
    const frame = JSON.parse(text) as Record<string, unknown>;
    if (String(frame.type ?? '').startsWith('stream.')) streamFrames.push(frame);
    return origPush(text, visible);
  };
  d.store.nodeTokens.setInboundEnabled(true);
  const grant = d.store.transaction(() => d.store.nodeTokens.issue('协作令牌', { projects: ['p1'], connectors: [], apps: [] }, 'local'));
  const delegation_id = randomUUID();
  const peerChain = randomUUID();
  const peerHost = grant.token.id.replaceAll('_', '-');
  const channel = `p1-collab-${createHash('sha256').update(JSON.stringify([peerHost, 'source-fallback'])).digest('hex').slice(0, 24)}`;
  const mainAddr = agentAddress('main', channel);
  const mainName = `main.${channel}`;
  const workerGate = gate();
  let sawPeerPrompt = false;

  w.script(mainName,
    // Turn 1: 派发 worker 并输出文本：因已派发子任务，兜底守卫不得误结单，也不应推送 stream.* 帧
    async run => {
      await run.list();
      sawPeerPrompt = run.request.prompt.includes('peer.complete');
      run.request.onTextDelta?.('正在派发子任务处理');
      assert.equal((await run.call('worker.spawn', { grants: ['shell'], task: { body: '收集数据' } })).isError, false);
      run.request.onTextDelta?.('已派发给 worker');
      return COMPLETED;
    },
    // Turn 2: 收到 worker 回报后忘记调用 peer.complete，仅输出最终文本：兜底守卫自动完成并脱敏内部代号
    async run => {
      await run.list();
      run.request.onTextDelta?.(`委派兜底结论（w1.${channel}.local）`);
      return COMPLETED;
    },
  );
  w.script(`w1.${channel}`, async run => {
    await run.list();
    await workerGate.opened;
    assert.equal((await run.call('outbox.send', { to: mainAddr, body: '数据已收集' })).isError, false);
    return COMPLETED;
  });

  const accepted = await fetch(new URL('/node/v1/delegate', d.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id, project: 'p1', chain_id: peerChain, from: 'main.source-fallback.local', request_id: 'fallback-1', body: '请汇总结果', hops: 1 }),
  });
  assert.equal(accepted.status, 200);
  await until(() => w.startsOf(mainName).length === 1 && idle0(d.store, mainAddr)(), 'Turn 1 派发 worker 完成');
  assert.equal(sawPeerPrompt, true, '协作频道提示应引导调用 peer.complete');
  assert.equal(d.store.peerRuns.get(delegation_id)?.state, 'running', '派发 worker 后输出文本不得提前完成委派');
  assert.deepEqual(streamFrames, [], '协作频道不得推送 stream.* 流式帧');

  workerGate.open();
  await until(() => d.store.peerRuns.get(delegation_id)?.state === 'completed' && idle0(d.store, mainAddr)(), 'Turn 2 兜底自动完成委派');
  assert.equal(d.store.peerRuns.get(delegation_id)?.result, '委派兜底结论');
  assert.deepEqual(streamFrames, [], '协作频道全程不得推送 stream.* 帧');
});

test('Live Control：轮次完成与 agent.interrupt 立即触发 onPresenceClear（state=idle）', async t => {
  const { createUiBridge } = await import('./ui-copilot.ts');
  const w = world(t);
  const bridge = createUiBridge();
  const frames: Record<string, unknown>[] = [];
  bridge.onConnect('conn-1', 'user:admin', text => { frames.push(JSON.parse(text)); return true; });
  const cleared: Array<{ channel_id: string; agent?: string; role?: 'main' | 'worker'; reason: 'done' | 'interrupted' }> = [];

  const d = await w.boot({
    onPresenceClear: info => {
      cleared.push(info);
      bridge.clearPresence(info);
    },
  });
  const ch = 'ch-presence';
  d.store.addChannel({ id: ch, project: 'p1', name: 'presence', created_at: '2026-12-11T00:00:00.000Z' });
  const mainAddr = agentAddress('main', ch);

  // 1. 正常轮次完成 -> 触发 onPresenceClear(reason: 'done') + WS ui.presence(idle)
  let releaseSecondTurn!: () => void;
  const secondTurnStarted = new Promise<void>(resolve => {
    w.script(`main.${ch}`,
      async run => {
        await run.list();
        await run.call('channel.post', { channel: ch, body: '第一轮完成' });
        return COMPLETED;
      },
      async run => {
        await run.list();
        resolve();
        await new Promise<void>(r => { releaseSecondTurn = r; });
        return { code: 143, stdout: '', stderr: 'interrupted' };
      },
    );
  });

  ok(await d.user('channel.post', { channel: ch, body: '请处理任务 1' }));
  await until(() => cleared.some(c => c.channel_id === ch && c.agent === mainAddr && c.reason === 'done'), '轮次完成后触发 onPresenceClear');
  const doneFrame = frames.find(f => f.type === 'ui.presence' && f.reason === 'done' && f.agent === mainAddr);
  assert.ok(doneFrame, '轮次完成应通过 UiBridge 广播 idle ui.presence');
  assert.equal(doneFrame.state, 'idle');
  assert.equal(doneFrame.phase, 'idle');
  assert.equal(doneFrame.channel_id, ch);
  assert.equal(doneFrame.role, 'main');
  assert.equal(typeof doneFrame.at, 'string');

  // 2. agent.interrupt -> 立即触发频道级 onPresenceClear(reason: 'interrupted')，不等子进程退出
  frames.length = 0;
  cleared.length = 0;
  ok(await d.user('channel.post', { channel: ch, body: '请处理长任务 2' }));
  await secondTurnStarted;
  const interruptCall = d.user('agent.interrupt', { channel: ch });
  await until(() => cleared.some(c => c.channel_id === ch && c.agent === undefined && c.reason === 'interrupted'), 'agent.interrupt 应立即触发频道级 clearPresence');
  const interruptFrame = frames.find(f => f.type === 'ui.presence' && f.reason === 'interrupted' && f.channel_id === ch);
  assert.ok(interruptFrame, 'agent.interrupt 应立即下发 idle ui.presence');
  assert.equal(interruptFrame.state, 'idle');
  assert.equal(interruptFrame.phase, 'idle');
  assert.equal(interruptFrame.agent, undefined);
  releaseSecondTurn();
  ok(await interruptCall);
});

test('Live Control 回归：agent.interrupt(mode=main/chat) 逐 Agent 清理 presence 保留并行 worker，emergency 触发频道级清场', async t => {
  const w = world(t);
  const cleared: Array<{ channel_id: string; agent?: string; role?: 'main' | 'worker'; reason: 'done' | 'interrupted' }> = [];
  const d = await w.boot({
    onPresenceClear: info => {
      cleared.push(info);
    },
  });
  const ch = 'ch-mode-split';
  d.store.addChannel({ id: ch, project: 'p1', name: 'mode-split', created_at: '2026-12-11T00:00:00.000Z' });
  const mainAddr = agentAddress('main', ch);
  const workerAddr = `w1.${ch}`;
  d.store.addAgent({
    address: workerAddr,
    channel: ch,
    role: 'worker',
    session_id: 'sid-worker-1',
    model: 'codex/gpt-5',
    grants: [],
    targets: [],
    failures: 0,
    retries: 0,
    created_at: '2026-12-11T00:00:00.000Z',
    stopped_at: null,
    paused_report: null,
    sweep_failed_at: null,
  });

  let releaseMain!: () => void;
  const mainStarted = new Promise<void>(resolve => {
    w.script(`main.${ch}`, async run => {
      await run.list();
      resolve();
      await new Promise<void>(r => { releaseMain = r; });
      return { code: 143, stdout: '', stderr: 'interrupted' };
    });
  });

  ok(await d.user('channel.post', { channel: ch, body: '长任务' }));
  await mainStarted;

  // 1. mode='main'（以及兼容别名 mode='chat'）只按被中断的 main 清理 presence，不发频道级无 agent 清场，也不包含 worker
  cleared.length = 0;
  const mainInterrupt = d.user('agent.interrupt', { channel: ch, mode: 'main' });
  await until(() => cleared.some(c => c.agent === mainAddr && c.reason === 'interrupted'), 'main interrupt 应逐 Agent 清理');
  assert.equal(cleared.some(c => c.agent === undefined && c.reason === 'interrupted'), false, 'mode=main 不得广播频道级无 agent 清场');
  assert.equal(cleared.some(c => c.agent === workerAddr), false, 'mode=main 不得清理并行 worker presence');
  assert.ok(cleared.some(c => c.agent === mainAddr && c.role === 'main' && c.reason === 'interrupted'));
  releaseMain();
  ok(await mainInterrupt);

  // 2. 兼容别名 mode='chat' 同样仅清理 main，不广播频道级清场
  cleared.length = 0;
  ok(await d.user('agent.interrupt', { channel: ch, mode: 'chat' }));
  assert.equal(cleared.some(c => c.agent === undefined && c.reason === 'interrupted'), false);
  assert.equal(cleared.some(c => c.agent === workerAddr), false);
  assert.ok(cleared.some(c => c.agent === mainAddr && c.role === 'main' && c.reason === 'interrupted'));

  // 3. mode='emergency' 广播频道级无 agent 清场
  cleared.length = 0;
  ok(await d.user('agent.interrupt', { channel: ch, mode: 'emergency' }));
  assert.ok(
    cleared.some(c => c.channel_id === ch && c.agent === undefined && c.reason === 'interrupted'),
    'mode=emergency 应广播频道级无 agent 清场',
  );
});

test('改进 2+3+5：全角色记录 provider/model/effort/ready_at/first_delta_at 及全路径 usage（含 agent.sleep 与失败），main 自动回复按单链/混链写入 chain_id', async t => {
  const w = world(t);
  const d = await w.boot({ coalesceMs: 60 });
  w.config.update({ role: 'main', effort: 'high' });
  w.config.update({ role: 'worker', effort: 'low' });

  w.script('main.ch1', async run => {
    // 1) main 派生 worker + agent.sleep，由 runtime 在中途通过 onUsage 上报用量
    await run.list();
    run.request.onReady?.();
    run.request.onTextDelta?.('先派发并挂起等待');
    run.request.onUsage?.({ input_tokens: 120, output_tokens: 30 });
    assert.equal((await run.call('worker.spawn', { grants: [], task: { body: '执行统计任务' }, sleep_minutes: 5 })).isError, false);
    return run.killed;
  }, async run => {
    // 2) worker 回报唤醒 main；main 失败路径仍保留 partial usage
    await run.list();
    run.request.onReady?.();
    run.request.onUsage?.({ input_tokens: 77, output_tokens: 11 });
    return { code: 1, stdout: JSON.stringify({ is_error: true, terminal_reason: 'failed', error: 'auth_required' }), stderr: '' };
  }, async run => {
    // 3) 恢复后收尾 worker 回报
    await run.list();
    await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
    return COMPLETED;
  }, async run => {
    // 4) main 单链自动流式回复：写入该链 chain_id
    await run.list();
    run.request.onReady?.();
    run.request.onTextDelta?.('单链直接回答');
    return COMPLETED;
  }, async run => {
    // 5) main 混链自动流式回复：chain_id 记 null
    await run.list();
    run.request.onReady?.();
    run.request.onTextDelta?.('混链直接回答');
    return COMPLETED;
  });

  w.script('w1.ch1', async run => {
    await run.list();
    run.request.onReady?.();
    run.request.onTextDelta?.('worker 计算中');
    await run.call('outbox.send', { to: MAIN, body: '统计完成' });
    return { code: 0, stdout: JSON.stringify({ is_error: false, terminal_reason: 'completed', num_turns: 1, usage: { input_tokens: 55, output_tokens: 15 } }), stderr: '' };
  });

  const m1 = z.object({ id: z.number(), chain_id: z.string() }).parse(await d.post('帮我排查任务'));
  await until(() => d.store.getAgent(MAIN)?.pause_code === 'auth_required' && idle0(d.store, MAIN)() && idle0(d.store, 'w1.ch1.local')(), 'main 失败暂停且 worker 完成');
  const workerTurn = d.store.lastTurn('w1.ch1.local');
  assert.equal(workerTurn?.provider_id, 'prov');
  assert.equal(workerTurn?.model, 'm1');
  assert.equal(workerTurn?.effort, 'low');
  assert.ok(workerTurn?.ready_at !== null);
  assert.ok(workerTurn?.first_delta_at !== null);
  const mainFailTurn = d.store.lastTurn(MAIN);
  assert.equal(mainFailTurn?.provider_id, 'prov');
  assert.equal(mainFailTurn?.model, 'm1');
  assert.equal(mainFailTurn?.effort, 'high');
  assert.ok(mainFailTurn?.ready_at !== null);
  assert.deepEqual(JSON.parse(mainFailTurn?.usage ?? 'null'), { num_turns: null, usage: { input_tokens: 77, output_tokens: 11 } });

  const stats = d.store.chainStats(m1.chain_id);
  assert.equal(stats.input_tokens, 252);
  assert.equal(stats.output_tokens, 56);
  assert.equal(stats.by_role.length, 2);
  assert.equal(stats.turn_details.length, 3);

  // 恢复 main 并收尾 worker 回报
  ok(await d.user('agent.resume', { channel: 'ch1' }));
  await until(() => w.startsOf('main.ch1').length === 3 && idle0(d.store, MAIN)(), '恢复后收尾 worker 回报');

  // 单链自动回复：写入该链 chain_id
  const mSingle = z.object({ id: z.number(), chain_id: z.string() }).parse(await d.post('你好'));
  await until(() => statusOf(d.store, mSingle.id) === 'done' && idle0(d.store, 'main.ch1.local')(), '单链自动回复完成');
  const singleReply = d.store.search({ project: 'p1' }, { kind: 'message' }, { limit: 100, offset: 0, order: 'asc' }).rows.find(r => r.body === '单链直接回答');
  assert.equal(singleReply?.chain_id, mSingle.chain_id);

  // 混链自动回复（同一 coalesce 批收到两条不同链）：chain_id 记 null
  const [mA, mB] = await Promise.all([d.post('链A'), d.post('链B')]).then(list => list.map(item => z.object({ id: z.number(), chain_id: z.string() }).parse(item)));
  assert.notEqual(mA.chain_id, mB.chain_id);
  await until(() => statusOf(d.store, mA.id) === 'done' && statusOf(d.store, mB.id) === 'done' && idle0(d.store, 'main.ch1.local')(), '混链自动回复完成');
  const mixedReply = d.store.search({ project: 'p1' }, { kind: 'message' }, { limit: 100, offset: 0, order: 'asc' }).rows.find(r => r.body === '混链直接回答');
  assert.equal(mixedReply?.chain_id, null);
});

test('改进 5：proxy_unreachable 按 5s/15s 快速退避并在第 3 次失败后即暂停（含 auto_run），不破坏 rate_limited 退避', async t => {
  const w = world(t);
  const d = await w.boot();
  // auto_run 默认 true：proxy_unreachable 也应在快速退避 5s -> 15s 后第 3 次失败暂停
  const unreachableTurn: Script = async () => ({ code: 1, stdout: '', stderr: 'TypeError: fetch failed (ECONNREFUSED)' });
  w.script('main.ch1', unreachableTurn, unreachableTurn, unreachableTurn);
  await d.post('测试连接不可达');

  await until(() => d.store.getAgent('main.ch1.local')?.retries === 1 && idle0(d.store, 'main.ch1.local')(), '第 1 次不可达进入 5s 快速退避');
  assert.equal(d.store.getAgent('main.ch1.local')?.paused_report, null);
  const firstTurn = newestTurn(d.store, 'main.ch1.local');
  const firstRetryAt = z.object({ retry_at: z.string().nullable() }).parse(ok(await d.user('agent.get', { address: 'main.ch1.local' }))).retry_at;
  assert.ok(firstRetryAt !== null);
  assert.equal(Date.parse(firstRetryAt) - Date.parse(firstTurn.finished_at!), 5_000);

  w.advance(5_000);
  await until(() => d.store.getAgent('main.ch1.local')?.retries === 2 && idle0(d.store, 'main.ch1.local')(), '第 2 次不可达进入 15s 快速退避');
  assert.equal(d.store.getAgent('main.ch1.local')?.paused_report, null);
  const secondTurn = newestTurn(d.store, 'main.ch1.local');
  const secondRetryAt = z.object({ retry_at: z.string().nullable() }).parse(ok(await d.user('agent.get', { address: 'main.ch1.local' }))).retry_at;
  assert.ok(secondRetryAt !== null);
  assert.equal(Date.parse(secondRetryAt) - Date.parse(secondTurn.finished_at!), 15_000);

  w.advance(15_000);
  await until(() => d.store.getAgent('main.ch1.local')?.pause_code === 'proxy_unreachable' && idle0(d.store, 'main.ch1.local')(), '第 3 次不可达立即暂停');
  assert.equal(w.startsOf('main.ch1').length, 3);
  assert.equal(d.store.getAgent('main.ch1.local')?.pause_message, '无法连接模型服务');
});

test('零值 onUsage 或零值终态 result.usage 不覆盖此前已观测到的正数用量', async t => {
  const w = world(t);
  const d = await w.boot();
  w.script('main.ch1', async run => {
    await run.list();
    run.request.onUsage?.({ input_tokens: 88, output_tokens: 22 });
    run.request.onUsage?.({ input_tokens: 0, output_tokens: 0 });
    run.request.onTextDelta?.('已完成');
    return {
      code: 0,
      stdout: `${JSON.stringify({ type: 'result', is_error: false, terminal_reason: 'completed', num_turns: 1, usage: { input_tokens: 0, output_tokens: 0 } })}\n`,
      stderr: '',
    };
  });
  const m = z.object({ id: z.number(), chain_id: z.string() }).parse(await d.post('测试零值用量保护'));
  await until(() => statusOf(d.store, m.id) === 'done' && idle0(d.store, 'main.ch1.local')(), '轮次完成');
  assert.deepEqual(JSON.parse(d.store.lastTurn('main.ch1.local')?.usage ?? 'null'), {
    num_turns: 1,
    usage: { input_tokens: 88, output_tokens: 22 },
  });
});

test('scheduleRetryWake 定时器提前触发时自动重排而非丢失重试唤醒', async t => {
  const w = world(t);
  const d = await w.boot({ scanMs: 60_000, unreachableBackoffMs: [30, 60] });
  w.script('main.ch1', async () => ({ code: 1, stdout: '', stderr: 'TypeError: fetch failed (ECONNREFUSED)' }), async run => {
    await run.list();
    run.request.onTextDelta?.('重试成功');
    return COMPLETED;
  });
  const m = z.object({ id: z.number() }).parse(await d.post('测试提前触发重排'));
  await until(() => d.store.getAgent('main.ch1.local')?.retries === 1 && idle0(d.store, 'main.ch1.local')(), '首次失败进入短退避');
  // 真实墙钟经过 45ms 后首轮 30ms 定时器已提前触发，但假时钟未推进，应重排而非提前开跑
  await pause(45);
  assert.equal(w.startsOf('main.ch1').length, 1);
  // 推进假时钟越过退避截止时间后，依赖重排后的 retry 定时器自动唤醒（scanMs=60s 不会介入）
  w.advance(35);
  await until(() => statusOf(d.store, m.id) === 'done' && idle0(d.store, 'main.ch1.local')(), '重排定时器到点自动唤醒完成', 2000);
  assert.equal(w.startsOf('main.ch1').length, 2);
});

test('Must-fix 1a：Peer 协作频道 CLI 运行时触发解绑待审批并输出解释文本时，不触发 canPeerFallback 且不作废远端审批', async t => {
  const w = world(t);
  const d = await w.boot();
  d.store.updateProject('p1', { auto_run: false });
  d.store.nodeTokens.setInboundEnabled(true);
  const grant = d.store.transaction(() => d.store.nodeTokens.issue('协作令牌', { projects: ['p1'], connectors: [], apps: [] }, 'delegate'));
  d.daemon.register({ name: 'test.peer_approval_op', description: '需审批外部动作', schema: z.strictObject({}), roles: ['main'], risk: 'external', execute: () => ({ ok: true }) });
  const delegation_id = randomUUID();
  const peerChain = randomUUID();
  const peerHost = grant.token.id.replaceAll('_', '-');
  const channel = `p1-collab-${createHash('sha256').update(JSON.stringify([peerHost, 'source-wait'])).digest('hex').slice(0, 24)}`;
  const mainAddr = agentAddress('main', channel);
  const mainName = `main.${channel}`;

  w.script(mainName, async run => {
    await run.list();
    const res = await run.call('test.peer_approval_op', {}, 'peer-wait-req-1');
    assert.equal(res.isError, false);
    assert.equal(resultOf(z.object({ state: z.literal('waiting') }), res.body).state, 'waiting');
    // CLI 收到 waiting 后输出解释性正文并正常退出
    run.request.onTextDelta?.('该操作需要发起节点确认，正在等待审批。');
    return COMPLETED;
  });

  const accepted = await fetch(new URL('/node/v1/delegate', d.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id, project: 'p1', chain_id: peerChain, from: 'main.source-wait.local', request_id: 'wait-1', body: '请执行需审批操作', hops: 1 }),
  });
  assert.equal(accepted.status, 200);

  await until(() => d.store.findCall(mainAddr, 'test.peer_approval_op', 'peer-wait-req-1')?.state === 'waiting' && idle0(d.store, mainAddr)(), '进入等待审批并收尾本轮');
  const waitCall = d.store.findCall(mainAddr, 'test.peer_approval_op', 'peer-wait-req-1')!;
  assert.equal(waitCall.state, 'waiting');
  assert.equal(waitCall.authorization, null);
  assert.equal(waitCall.peer_run_id, delegation_id);
  // peer_run 仍保持 running，不得被 canPeerFallback 误标 completed
  assert.equal(d.store.peerRuns.get(delegation_id)?.state, 'running');
  // 委派入站消息仍保持 claimed（未被误结单）
  const inbound = d.store.claimed(mainAddr).find(m => m.peer_run_id === delegation_id);
  assert.ok(inbound, '委派入站消息应保持 claimed');
  // 远端 /node/v1/status 仍能看到 waiting_approval 与该待审批项
  const remoteStatus = await fetch(new URL('/node/v1/status', d.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'p1', delegation_id }),
  });
  assert.equal(remoteStatus.status, 200);
  const view = await remoteStatus.json() as { state: string; approvals?: Array<{ id: number }> };
  assert.equal(view.state, 'waiting_approval');
  assert.ok(view.approvals?.some(a => a.id === waitCall.id));
});

test('Must-fix 1b：普通频道与事件计划轮次触发解绑待审批并输出解释文本时，按 waiting_approval 挂起、保留 claimed 且不提前完结计划', async t => {
  const w = world(t);
  const d = await w.boot();
  d.store.updateProject('p1', { auto_run: false });
  d.daemon.register({ name: 'test.normal_approval_op', description: '普通外部动作', schema: z.strictObject({}), roles: ['main'], risk: 'external', execute: () => ({ ok: true }) });

  // 1) 普通频道消息轮次：命中解绑待审批 + 输出解释正文 -> 不自动落库、不把 claimed 标 done、不紧循环重跑
  w.script('main.ch1', async run => {
    await run.list();
    const res = await run.call('test.normal_approval_op', {}, 'norm-wait-1');
    assert.equal(resultOf(z.object({ state: z.literal('waiting') }), res.body).state, 'waiting');
    run.request.onTextDelta?.('操作等待确认中');
    return COMPLETED;
  });
  const m = z.object({ id: z.number() }).parse(await d.post('执行需要确认的任务'));
  await until(() => d.store.findCall('main.ch1.local', 'test.normal_approval_op', 'norm-wait-1')?.state === 'waiting' && idle0(d.store, 'main.ch1.local')(), '普通频道进入 waiting_approval');
  assert.equal(statusOf(d.store, m.id), 'claimed', '等待审批期间原用户消息应保持 claimed');
  assert.equal(d.store.lastTurn('main.ch1.local')?.outcome, 'unhandled');
  assert.equal(d.store.getAgent('main.ch1.local')?.unhandled_count, 0, 'waiting_approval 不应累计 unhandled_count');
  await pause(60);
  assert.equal(w.startsOf('main.ch1').length, 1, 'waiting_approval 后不应立即重跑');

  // 2) 事件计划轮次（open.message_ids = []）：命中解绑待审批 + 输出解释正文 -> 计划运行保持 running，不提前结单为 done
  const { schedule: { id: scheduleId } } = scheduleIdentity.parse(ok(await d.user('schedule.create', {
    ...scheduled, channel_id: 'ch2', trigger_kind: 'event', event_type: 'worker.*',
  })));
  w.script('main.ch2', async run => {
    await run.list();
    const res = await run.call('test.normal_approval_op', {}, 'sched-wait-1');
    assert.equal(resultOf(z.object({ state: z.literal('waiting') }), res.body).state, 'waiting');
    run.request.onTextDelta?.('计划操作等待用户确认');
    return COMPLETED;
  });
  d.store.transaction(() => d.mailbox.systemEvent('ch2', '停止', { type: 'worker.stopped', object: 'agent:w1', deliver: false }));
  await until(() => d.store.findCall('main.ch2.local', 'test.normal_approval_op', 'sched-wait-1')?.state === 'waiting' && idle0(d.store, 'main.ch2.local')(), '事件计划进入 waiting_approval');
  assert.equal(d.store.lastTurn('main.ch2.local')?.outcome, 'unhandled');
  const runs = d.store.schedules.recent(scheduleId, 5);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'running', '存在解绑待审批时事件计划不得被标为 done');
});

test('Must-fix 2：Peer 协作频道另一 worker 仍在途时，w1 回报且 main 输出中间文本不得触发 canPeerFallback 提前完结委派', async t => {
  const w = world(t);
  const d = await w.boot();
  d.store.nodeTokens.setInboundEnabled(true);
  const grant = d.store.transaction(() => d.store.nodeTokens.issue('协作令牌', { projects: ['p1'], connectors: [], apps: [] }, 'local'));
  const delegation_id = randomUUID();
  const peerChain = randomUUID();
  const peerHost = grant.token.id.replaceAll('_', '-');
  const channel = `p1-collab-${createHash('sha256').update(JSON.stringify([peerHost, 'source-2w'])).digest('hex').slice(0, 24)}`;
  const mainAddr = agentAddress('main', channel);
  const mainName = `main.${channel}`;
  const w2Started = gate();
  const w2Release = gate();

  w.script(mainName,
    // Turn 1: 派生 w1 & w2 并派单后入睡
    async run => {
      await run.list();
      const s1 = resultOf(z.object({ address: z.string() }), (await run.call('worker.spawn', { grants: ['shell'], task: { body: '子任务 1' } })).body);
      const s2 = resultOf(z.object({ address: z.string() }), (await run.call('worker.spawn', { grants: ['shell'], task: { body: '子任务 2' } })).body);
      assert.ok(s1.address && s2.address);
      await run.call('agent.sleep', { minutes: 5 });
      return COMPLETED;
    },
    // Turn 2: w1 先回报，w2 仍在执行；main 只输出中间文本且未调 agent.sleep/peer.complete
    async run => {
      await run.list();
      await w2Started.opened;
      run.request.onTextDelta?.('w1 已回报，仍在等待 w2 完成');
      return COMPLETED;
    },
    // Turn 3+: 收到 w2 回报后调用 peer.complete 正常完结
    async run => {
      await run.list();
      if (d.store.openTurns().some(turn => turn.address.startsWith('w2.'))) {
        await run.call('agent.sleep', { minutes: 5 });
        return COMPLETED;
      }
      assert.equal((await run.call('peer.complete', { result: 'w1 与 w2 全部汇总完成' })).isError, false);
      return COMPLETED;
    },
    async run => {
      await run.list();
      assert.equal((await run.call('peer.complete', { result: 'w1 与 w2 全部汇总完成' })).isError, false);
      return COMPLETED;
    },
  );
  w.script(`w1.${channel}`, async run => {
    await run.list();
    await w2Started.opened;
    assert.equal((await run.call('outbox.send', { to: mainAddr, body: 'w1 完成' })).isError, false);
    return COMPLETED;
  });
  w.script(`w2.${channel}`, async run => {
    await run.list();
    w2Started.open();
    await w2Release.opened;
    assert.equal((await run.call('outbox.send', { to: mainAddr, body: 'w2 完成' })).isError, false);
    return COMPLETED;
  });

  const accepted = await fetch(new URL('/node/v1/delegate', d.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id, project: 'p1', chain_id: peerChain, from: 'main.source-2w.local', request_id: '2w-1', body: '并行跑两个子任务', hops: 1 }),
  });
  assert.equal(accepted.status, 200);

  await until(() => w.startsOf(mainName).length >= 2 && d.store.openTurn(mainAddr) === undefined, 'Turn 2 完成判定');
  assert.equal(d.store.peerRuns.get(delegation_id)?.state, 'running', 'w2 仍在途时不得触发 canPeerFallback 提前完结委派');

  w2Release.open();
  await until(() => d.store.peerRuns.get(delegation_id)?.state === 'completed' && idle0(d.store, mainAddr)(), 'w2 完成后最终完结委派');
  assert.equal(d.store.peerRuns.get(delegation_id)?.result, 'w1 与 w2 全部汇总完成');
});

test('Must-fix 3：Peer 协作频道纯远端委派轮次拒绝 channel.post；混批轮次允许 channel.post 但仅结单本地消息且保留远端兜底资格', async t => {
  const w = world(t);
  const d = await w.boot({ coalesceMs: 120 });
  d.store.nodeTokens.setInboundEnabled(true);
  const grant = d.store.transaction(() => d.store.nodeTokens.issue('协作令牌', { projects: ['p1'], connectors: [], apps: [] }, 'local'));
  const peerHost = grant.token.id.replaceAll('_', '-');

  // 1) 纯远端委派轮次调用 channel.post 必须被 INVALID_ARGUMENTS 拒绝并指引 peer.complete
  const dRemoteOnly = randomUUID();
  const chRemoteOnly = `p1-collab-${createHash('sha256').update(JSON.stringify([peerHost, 'source-ro'])).digest('hex').slice(0, 24)}`;
  const mainRo = agentAddress('main', chRemoteOnly);
  let rejectedCode = '';
  let rejectedMsg = '';
  w.script(`main.${chRemoteOnly}`, async run => {
    await run.list();
    const bad = await run.call('channel.post', { channel: chRemoteOnly, body: '误发到本地频道' });
    assert.equal(bad.isError, true);
    const err = z.object({ error: z.object({ code: z.string(), message: z.string() }) }).parse(bad.body).error;
    rejectedCode = err.code;
    rejectedMsg = err.message;
    assert.equal((await run.call('peer.complete', { result: '改用 peer.complete 回传' })).isError, false);
    return COMPLETED;
  });
  assert.equal((await fetch(new URL('/node/v1/delegate', d.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id: dRemoteOnly, project: 'p1', chain_id: randomUUID(), from: 'main.source-ro.local', request_id: 'ro-1', body: '纯远端任务', hops: 1 }),
  })).status, 200);
  await until(() => d.store.peerRuns.get(dRemoteOnly)?.state === 'completed' && idle0(d.store, mainRo)(), '纯远端委派完成');
  assert.equal(rejectedCode, 'INVALID_ARGUMENTS');
  assert.match(rejectedMsg, /peer\.complete/);

  // 2) 混合批次轮次（远端委派 #5 + 本地消息 #6）：channel.post 仅结单本地 #6，保留 #5 走 canPeerFallback 完成委派
  const dMixed = randomUUID();
  const peerChain = randomUUID();
  const chMixed = `p1-collab-${createHash('sha256').update(JSON.stringify([peerHost, 'source-mix-fb'])).digest('hex').slice(0, 24)}`;
  const mainMixed = agentAddress('main', chMixed);
  let localChain = '';
  let localMsgId = 0;
  let localReplyId = 0;
  w.script(`main.${chMixed}`, async run => {
    await run.list();
    // 先回复本地消息 #6（不得清空 #5 的 unsettledIds，也不得屏蔽后续文本兜底）
    const posted = sent.parse(resultOf(sent, (await run.call('channel.post', { channel: chMixed, body: '本地已回复', chain_id: localChain })).body));
    localReplyId = posted.id;
    // 不显式调 peer.complete，输出面向远端委派的最终正文，应由 canPeerFallback 自动完成 dMixed
    run.request.onTextDelta?.('远端混批兜底结论');
    return COMPLETED;
  });
  assert.equal((await fetch(new URL('/node/v1/delegate', d.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id: dMixed, project: 'p1', chain_id: peerChain, from: 'main.source-mix-fb.local', request_id: 'mix-fb-1', body: '混批远端任务', hops: 1 }),
  })).status, 200);
  const localPosted = sent.parse(ok(await d.user('channel.post', { channel: chMixed, body: '[视图操作] 本地混批消息' })));
  localChain = localPosted.chain_id;
  localMsgId = localPosted.id;

  await until(() => d.store.peerRuns.get(dMixed)?.state === 'completed' && idle0(d.store, mainMixed)(), '混批轮次本地回复后远端兜底完成');
  assert.equal(w.startsOf(`main.${chMixed}`).length, 1, '本地与远端消息应同批进入同一轮');
  assert.equal(statusOf(d.store, localMsgId), 'done');
  assert.equal(d.store.get(localReplyId)?.peer_run_id, null);
  assert.equal(d.store.peerRuns.get(dMixed)?.result, '远端混批兜底结论');
});

test('Must-fix 4：事件触发计划在轮次执行中途被禁用来源应用时，应按 failed（来源应用不可用）收尾而非 done', async t => {
  const w = world(t);
  const d = await w.boot();
  const at = new Date(START).toISOString();
  const event_type = 'hooks.mid_withdraw';
  d.store.addConnector({
    name: 'hooks', protocol: 'http', spec: 'https://example.invalid/openapi.json', description: '', version: '1',
    options_schema: { auth: { mode: 'none' }, events: [event_type] }, created_at: at, updated_at: at, read_at: at,
  });
  d.store.addApp({ name: 'bot', kind: 'connector', connector: 'hooks', credential: null, config: {}, created_at: at, updated_at: at });
  d.store.setProjectApps('p1', ['bot']);
  const { schedule: { id } } = scheduleIdentity.parse(ok(await d.user('schedule.create', {
    ...scheduled, trigger_kind: 'event', event_type, source_app: 'bot',
  })));
  const entered = gate();
  const disabled = gate();
  w.script('main.ch1', async run => {
    await run.list();
    run.request.onTextDelta?.('处理到一半来源应用被禁用了');
    entered.open();
    await disabled.opened;
    return COMPLETED;
  });

  d.mailbox.ingestEvent('bot', { event_type, payload: { ok: true } });
  await entered.opened;
  // 轮次执行中途禁用项目下的来源应用 bot
  d.store.setDisabledApps('p1', ['bot']);
  disabled.open();

  await until(() => d.store.schedules.recent(id, 5).some(r => r.status !== 'running') && idle0(d.store, 'main.ch1.local')(), '计划轮次收尾');
  const [run] = d.store.schedules.recent(id, 5);
  assert.equal(run.status, 'failed');
  assert.equal(run.summary, '来源应用不可用');
});

test('P1-2/P1-3/P1-4：main 提示词委派搜网与生图、普通频道不吞含短新结论的终稿、Peer 频道兜底不受本地 channel.post 去重影响', async t => {
  const w = world(t);
  const d = await w.boot({ coalesceMs: 120 });
  const mainMessages = () => d.store.search({ project: 'p1', channel: 'ch1' }, { kind: 'message' }, { limit: 100, offset: 0, order: 'asc' }).rows
    .filter(r => r.origin === 'main' && r.to === 'channel');

  // 1) P1-2 + P1-3：检查 main 系统提示词明确将联网搜索/生图委派给 worker，且含短新结论的终稿不被 isDuplicateOfPosted 吞掉
  let capturedSystem = '';
  w.script('main.ch1', async run => {
    capturedSystem = run.request.system;
    await run.list();
    await run.call('channel.post', { channel: 'ch1', body: '本次巡检初步核对结果如下：' });
    await run.call('project.get', { summary: true });
    run.request.onTextDelta?.('本次巡检初步核对结果如下：全部节点健康。');
    return COMPLETED;
  });
  const m1 = z.object({ id: z.number() }).parse(await d.post('检查并报结论'));
  await until(() => statusOf(d.store, m1.id) === 'done' && idle0(d.store, 'main.ch1.local')(), 'P1-3 短新结论完成');
  assert.match(capturedSystem, /联网搜索/);
  assert.match(capturedSystem, /生图/);
  assert.match(capturedSystem, /artifact\.save/);
  assert.deepEqual(mainMessages().map(m => m.body), ['本次巡检初步核对结果如下：', '本次巡检初步核对结果如下：全部节点健康。']);

  // 1b) P1-3 对照：channel.post（>=12字）+ 纯客套尾随仍去重
  w.script('main.ch1', async run => {
    await run.list();
    await run.call('channel.post', { channel: 'ch1', body: '本次巡检报告正文已经完整确认。' });
    await run.call('project.get', { summary: true });
    run.request.onTextDelta?.('本次巡检报告正文已经完整确认。已发送。');
    return COMPLETED;
  });
  const m2 = z.object({ id: z.number() }).parse(await d.post('发报告'));
  await until(() => statusOf(d.store, m2.id) === 'done' && idle0(d.store, 'main.ch1.local')(), 'P1-3 纯客套去重完成');
  assert.deepEqual(mainMessages().map(m => m.body), ['本次巡检初步核对结果如下：', '本次巡检初步核对结果如下：全部节点健康。', '本次巡检报告正文已经完整确认。']);

  // 2) P1-4：Peer 协作频道混批轮次中，channel.post 回复本地消息后，面向远端委派输出相同文本的兜底回复不得被本地去重吞掉
  d.store.nodeTokens.setInboundEnabled(true);
  const grant = d.store.transaction(() => d.store.nodeTokens.issue('协作令牌', { projects: ['p1'], connectors: [], apps: [] }, 'local'));
  const peerHost = grant.token.id.replaceAll('_', '-');
  const dSameText = randomUUID();
  const chSame = `p1-collab-${createHash('sha256').update(JSON.stringify([peerHost, 'source-same-fb'])).digest('hex').slice(0, 24)}`;
  const mainSame = agentAddress('main', chSame);
  let localChain = '';
  w.script(`main.${chSame}`, async run => {
    await run.list();
    await run.call('channel.post', { channel: chSame, body: '已同步完成', chain_id: localChain });
    run.request.onTextDelta?.('已同步完成');
    return COMPLETED;
  });
  assert.equal((await fetch(new URL('/node/v1/delegate', d.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ delegation_id: dSameText, project: 'p1', chain_id: randomUUID(), from: 'main.source-same-fb.local', request_id: 'same-fb-1', body: '同文案远端任务', hops: 1 }),
  })).status, 200);
  const localPosted = sent.parse(ok(await d.user('channel.post', { channel: chSame, body: '[视图操作] 本地同文案消息' })));
  localChain = localPosted.chain_id;

  await until(() => d.store.peerRuns.get(dSameText)?.state === 'completed' && idle0(d.store, mainSame)(), 'Peer 同文案兜底完成');
  assert.equal(d.store.peerRuns.get(dSameText)?.result, '已同步完成');
});

test('runner 能力透传：worker 按模型声明携带 capabilities，main 保持锁定不带 capabilities 且提示词引用动态能力字段', async t => {
  const w = world(t);
  const prov = w.providers.repository.get('prov')!;
  w.providers.repository.save({
    ...prov,
    model_capabilities: {
      m1: { web_search: true, image_generation: false },
    },
  });
  const d = await w.boot();
  const w1 = await d.spawnWorker();
  w.script('main.ch1', async run => {
    await run.list();
    await run.call('inbox.ack', { ids: promptIds(run.request.prompt) });
    await run.call('outbox.send', { to: w1, body: '帮我查一下资料' }, 'cap-fwd-1');
    return COMPLETED;
  });
  await d.post('查资料');
  await until(() => w.startsOf('main.ch1').length === 1 && w.startsOf('w1.ch1').length === 1, 'main 与 worker 各跑一轮');
  const mainReq = w.startsOf('main.ch1')[0];
  const workerReq = w.startsOf('w1.ch1')[0];
  assert.equal(mainReq.disableBuiltinTools, true);
  assert.equal('capabilities' in mainReq, false);
  assert.match(mainReq.system, /capabilities/);
  assert.equal(workerReq.disableBuiltinTools, false);
  assert.deepEqual(workerReq.capabilities, { web_search: true, image_generation: false });
  await d.exit();
});
