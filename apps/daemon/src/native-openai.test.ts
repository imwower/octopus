import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { openAgentConfig } from './agent-config.ts';
import { openAgentModels } from './agent-models.ts';
import { openProviders, registerAccountCmds } from './ai-provider.ts';
import { createAuth, openPasswords } from './auth.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { createNativeOpenAiRuntime } from './native-openai.ts';
import { createRunner, createTurns } from './runner.ts';
import { openStore } from './store.ts';
import { callAs, ok } from './testing.ts';
import { enlistAgent, registerWorkerCmds } from './worker.ts';

const key = 'fixture-api-key-never-log';
const chat = 'chat.ch1.local';
const main = 'main.ch1.local';
const req = z.object({
  model: z.string(), stream: z.literal(true), stream_options: z.object({ include_usage: z.literal(true) }).optional(),
  messages: z.array(z.object({ role: z.string(), content: z.string().nullable(), tool_call_id: z.string().optional() })),
  tools: z.array(z.object({ type: z.literal('function'), function: z.object({ name: z.string() }) })).optional(),
});
type Request = z.infer<typeof req>;

function data(value: object) { return `data: ${JSON.stringify(value)}\n\n`; }
function stream(res: ServerResponse) { res.writeHead(200, { 'content-type': 'text/event-stream' }); }
function finish(res: ServerResponse, reason = 'stop') {
  res.end(data({ choices: [{ index: 0, delta: {}, finish_reason: reason }] }) + data({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } }) + 'data: [DONE]\n\n');
}
function text(res: ServerResponse, content = '处理完成') {
  stream(res);
  res.write(data({ choices: [{ index: 0, delta: { content } }] }));
  finish(res);
}
function calls(res: ServerResponse, ...items: Array<{ id: string; name: string; args: unknown }>) {
  stream(res);
  const parts = items.map(({ id, name, args }, index) => {
    const json = typeof args === 'string' ? args : JSON.stringify(args);
    return [
      { index, id: id.slice(0, 2), function: { name: name.slice(0, 3), arguments: json.slice(0, 5) } },
      { index, id: id.slice(2), function: { name: name.slice(3), arguments: json.slice(5) } },
    ];
  });
  res.write(data({ choices: [{ index: 0, delta: { tool_calls: parts.map(part => part[0]).reverse() } }] }));
  res.write(data({ choices: [{ index: 0, delta: { tool_calls: parts.map(part => part[1]) } }] }));
  finish(res, 'tool_calls');
}

async function mock(t: TestContext, respond: (res: ServerResponse, body: Request, index: number) => void | Promise<void>) {
  const requests: Request[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.headers.authorization, `Bearer ${key}`);
      let raw = '';
      for await (const piece of request.setEncoding('utf8')) raw += piece;
      const body = req.parse(JSON.parse(raw));
      requests.push(body);
      await respond(response, body, requests.length - 1);
    } catch (error) {
      errors.push(error);
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    assert.deepEqual(errors, []);
  });
  return { url: `http://127.0.0.1:${address.port}/v1`, requests };
}

async function world(t: TestContext, url: string, { start = false, now = () => new Date() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-native-openai-'));
  const db = join(dir, 'octopus.sqlite');
  const store = openStore(db);
  store.addChannel({ id: 'ch1', project: 'p1', name: '测试', created_at: new Date().toISOString() });
  const { session_id } = enlistAgent(store, chat);
  enlistAgent(store, main);
  const turns = createTurns(store);
  const mailbox = createMailbox({ store, turns });
  const audits: string[] = [];
  const logs: string[] = [];
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox, turns, onMcpCall: entry => audits.push(JSON.stringify(entry)) });
  const providers = openProviders(dir);
  registerAccountCmds(daemon.register, providers, async () => assert.fail('不能使用 Claude CLI 检查'));
  const user = callAs(daemon.catalog, 'user:admin');
  const saved = ok(await user('account.create', { id: 'openai-fixture', name: 'OpenAI 兼容测试', api: 'openai', base_url: url, api_key: key, models: ['model'] }));
  assert.ok(!JSON.stringify(saved).includes(key));
  assert.equal(providers.repository.get('openai-fixture')?.runtime, 'openai');
  const models = openAgentModels(dir, providers);
  models.set('chat', 'openai-fixture/model');
  models.set('main', 'openai-fixture/model');
  models.setWorkers(['openai-fixture/model']);
  const config = openAgentConfig(dir, models, { listChannels: project => store.listChannels(project) });
  const runtime = createNativeOpenAiRuntime({ providers, agentTools: daemon.agentTools, history: store.nativeOpenAiHistory,
    abandonCalls: address => store.abandonCalls(new Date().toISOString(), mailbox.readOnly, address), log: { write: (level, source, message) => { logs.push(`${level} ${source} ${message}`); } } });
  // No Claude runtime or local daemon HTTP server exists in this fixture.
  const runner = createRunner({ store, mailbox, turns, daemon, models, config, providers: providers.repository, runtimes: { openai: runtime },
    shell: { async sweep() {}, async killRunning() { return true; } }, url: () => '', now, coalesceMs: 0, scanMs: 10, turnTimeoutMs: 1 });
  runner.register(daemon.register);
  registerWorkerCmds(daemon.register, { store, mailbox, models, providers: providers.repository, config, daemon, turns: runner, now,
    desktops: { async list() { return []; }, async remove() { return true; }, async removeWorkspace() {} },
    shell: { async end() {} }, browser: { async closeFor() {} } });
  const pushes: string[] = [];
  daemon.sockets.push = payload => { pushes.push(payload); };
  t.after(async () => {
    await runner.stop();
    await runtime.stop?.();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  if (start) await runner.start();
  const request = (address = chat) => ({ agent: { name: address.split('.')[0], channel: 'ch1' }, provider_id: 'openai-fixture', session_id: store.getAgent(address)?.session_id ?? session_id,
    model: 'model', system: '系统提示', prompt: '用户消息', url: '', token: daemon.agents.issue(address) });
  return { db, store, daemon, user, runner, runtime, request, audits, logs, pushes, turns };
}

async function until(predicate: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await wait(10);
  }
  assert.fail('未达到预期轮次状态');
}

const execute = (id: string, name: string, args: object = {}, request_id?: string) => ({ id, name: 'execute', args: { name, arguments: args, request_id } });

test('SSE 跨 UTF-8、CRLF 和多行 data 分片，文本立即送到回调，历史跨数据库连接续接', async t => {
  const svc = await mock(t, async (res, request, index) => {
    if (index === 1) {
      assert.deepEqual(request.messages.slice(1, 3).map(m => m.content), ['用户消息', '你好世界']);
      return text(res);
    }
    assert.deepEqual(request.stream_options, { include_usage: true });
    assert.deepEqual(request.tools?.map(tool => tool.function.name), ['discover', 'describe', 'execute', 'execute_batch']);
    stream(res);
    const payload = Buffer.from(': hello\r\ndata: {"choices": [\r\ndata: {"delta":{"content":"你好"}}]}\r\n\r\n');
    const split = payload.indexOf(Buffer.from('你')) + 1;
    res.write(payload.subarray(0, split));
    await wait(5);
    res.write(payload.subarray(split, -1));
    await wait(5);
    res.write(payload.subarray(-1));
    res.write(data({ choices: [{ delta: { content: '世界' } }] }));
    finish(res);
  });
  const w = await world(t, svc.url);
  const deltas: string[] = [];
  const result = await w.runtime.start({ ...w.request(), onTextDelta: message => deltas.push(message) });
  assert.deepEqual(deltas, ['你好', '世界']);
  assert.deepEqual(JSON.parse(result.stdout).usage, { input_tokens: 7, output_tokens: 2 });
  const reader = openStore(w.db);
  try { assert.match(reader.nativeOpenAiHistory.get(chat, 'openai-fixture', w.request().session_id) ?? '', /你好世界/); }
  finally { reader.close(); }
  assert.equal((await w.runtime.start(w.request())).code, 0);
});

test('真实 Runner 无 Claude 仍执行并行 discover/describe、多步 execute、审计和 chat 流式落库', async t => {
  const svc = await mock(t, async (res, request, index) => {
    if (index === 0) {
      await wait(25); // 原生轮不受 fixture 里 1ms 的 CLI 时间片影响。
      return calls(res, { id: 'call_d', name: 'discover', args: { query: 'inbox' } }, { id: 'call_s', name: 'describe', args: { name: 'inbox.read' } });
    }
    const tools = request.messages.filter(m => m.role === 'tool');
    if (index === 1) {
      assert.deepEqual(tools.map(m => m.tool_call_id), ['call_d', 'call_s']);
      assert.ok(tools.every(m => m.content?.includes('inbox.read')));
      return calls(res, execute('call_r', 'inbox.read'));
    }
    assert.match(tools.at(-1)?.content ?? '', /问候/);
    text(res, '你好，收到问候。');
  });
  const w = await world(t, svc.url, { start: true });
  ok(await w.user('channel.post', { channel: 'ch1', body: '问候' }));
  await until(() => w.store.lastTurn(chat)?.outcome === 'completed');
  assert.deepEqual(JSON.parse(w.store.lastTurn(chat)?.usage ?? '{}'), { num_turns: 3, usage: { input_tokens: 21, output_tokens: 6 } });
  assert.equal(svc.requests.length, 3);
  assert.match(w.pushes.join('\n'), /stream.delta.*你好，收到问候/);
  assert.ok(w.store.search({ project: 'p1' }, {}, { limit: 50, offset: 0, order: 'asc' }).rows.some(row => row.from === chat && row.body === '你好，收到问候。'));
  assert.deepEqual(w.audits.map(entry => JSON.parse(entry).tool).sort(), ['describe', 'discover', 'execute']);
});

test('真实审批待确认时结束模型循环，批准事件唤醒后用同一 request_id 续跑且仅执行一次', async t => {
  const approval = execute('call_w', 'fixture.confirm', { label: '同一参数' }, 'approve-once');
  const svc = await mock(t, (res, request, index) => {
    if (index === 0) return calls(res, approval);
    if (index === 1) {
      assert.match(request.messages.at(-1)?.content ?? '', /approval.resolved/);
      assert.match(request.messages.find(m => m.role === 'tool')?.content ?? '', /"state":"waiting".*approve-once/);
      return calls(res, { ...approval, id: 'call_retry' });
    }
    if (index === 2) {
      assert.match(request.messages.at(-1)?.content ?? '', /"count":1/);
      return text(res);
    }
    if (index === 3) return calls(res, execute('call_read', 'inbox.read'));
    if (index === 4) {
      const inbox = /"id":(\d+)/.exec(request.messages.at(-1)?.content ?? '');
      assert.ok(inbox);
      return calls(res, execute('call_ack', 'inbox.ack', { ids: [Number(inbox[1])] }));
    }
    text(res);
  });
  const w = await world(t, svc.url, { start: true });
  let count = 0;
  w.daemon.register({ name: 'fixture.confirm', description: '本地测试审批', roles: ['main'], risk: 'interrupt', schema: z.object({ label: z.string() }), execute: () => ({ count: ++count }) });
  ok(await callAs(w.daemon.catalog, chat)('outbox.send', { to: main, body: '需要确认' }));
  await until(() => w.store.lastTurn(main)?.outcome === 'unhandled');
  const [pending] = w.store.waitingCalls();
  assert.equal(pending.request_id, 'approve-once');
  assert.equal(w.store.getAgent(main)?.paused_report, null);
  await wait(35);
  assert.equal(svc.requests.length, 1);
  assert.equal(count, 0);
  ok(await w.user('approval.decide', { id: pending.id, decision: 'once' }));
  await until(() => w.store.lastTurn(main)?.outcome === 'completed' && w.store.claimed(main, 10).length === 0);
  assert.equal(count, 1);
  assert.equal(w.store.waitingCalls().length, 0);
});

for (const [name, args] of [
  ['agent.sleep', { minutes: 5 }],
  ['worker.spawn', { grants: [], sleep_minutes: 5 }],
] as const) {
  test(`${name} 休眠时收齐同批工具结果，保留历史与用量，不再请求模型`, async t => {
    const svc = await mock(t, (res, _request, index) => {
      assert.equal(index, 0);
      calls(res, execute('call_read', 'fixture.read'), execute('call_sleep', name, args));
    });
    const w = await world(t, svc.url, { start: true });
    w.daemon.register({ name: 'fixture.read', description: '本地延迟工具', roles: ['main'], risk: 'internal', schema: z.object({}),
      execute: async () => { await wait(25); return { read: true }; } });
    ok(await callAs(w.daemon.catalog, chat)('outbox.send', { to: main, body: '处理后休眠' }));
    await until(() => w.store.lastTurn(main)?.outcome === 'completed');
    assert.ok(w.store.sleepOf(main));
    assert.deepEqual(JSON.parse(w.store.lastTurn(main)?.usage ?? '{}'), { num_turns: 1, usage: { input_tokens: 7, output_tokens: 2 } });
    const raw = w.store.nativeOpenAiHistory.get(main, 'openai-fixture', w.request(main).session_id);
    const [messages] = z.array(req.shape.messages).parse(JSON.parse(raw ?? '[]'));
    assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'tool', 'tool']);
    assert.deepEqual(messages.slice(2).map(m => m.tool_call_id), ['call_read', 'call_sleep']);
    assert.match(messages[2].content ?? '', /"read":true/);
    assert.match(messages[3].content ?? '', /"(?:sleep_)?until":/);
    assert.equal(svc.requests.length, 1);
  });
}

test('到期休眠唤醒遇到审批时消费唤醒记录，不会再次请求模型', async t => {
  let now = Date.now();
  const svc = await mock(t, (res, request, index) => {
    if (index === 0) return calls(res, execute('call_sleep', 'agent.sleep', { minutes: 5 }));
    assert.equal(index, 1);
    assert.match(request.messages.at(-1)?.content ?? '', /sleep 已到期/);
    calls(res, execute('call_w', 'fixture.confirm', {}, 'approve-on-wake'));
  });
  const w = await world(t, svc.url, { start: true, now: () => new Date(now) });
  w.daemon.register({ name: 'fixture.confirm', description: '本地测试审批', roles: ['main'], risk: 'interrupt', schema: z.object({}),
    execute: () => assert.fail('不应在批准前执行') });
  ok(await callAs(w.daemon.catalog, chat)('outbox.send', { to: main, body: '按时唤醒' }));
  await until(() => w.store.lastTurn(main)?.outcome === 'completed' && w.store.sleepOf(main) !== undefined);
  now += 5 * 60_000;
  await until(() => w.store.lastTurn(main)?.outcome === 'unhandled');
  assert.equal(w.store.sleepOf(main), undefined);
  assert.equal(w.store.waitingCalls()[0]?.request_id, 'approve-on-wake');
  await wait(35);
  assert.equal(svc.requests.length, 2);
});

test('审批挂起结单同轮已确认的信件，未处理的信件仍保留', async t => {
  let settled: number;
  const svc = await mock(t, (res, _request, index) => {
    if (index === 0) return calls(res, execute('call_ack', 'inbox.ack', { ids: [settled] }));
    assert.equal(index, 1);
    calls(res, execute('call_w', 'fixture.confirm', {}, 'approve-after-ack'));
  });
  const w = await world(t, svc.url);
  w.daemon.register({ name: 'fixture.confirm', description: '本地测试审批', roles: ['main'], risk: 'interrupt', schema: z.object({}),
    execute: () => assert.fail('不应在批准前执行') });
  const send = async (body: string) => z.object({ id: z.number() }).parse(ok(await callAs(w.daemon.catalog, chat)('outbox.send', { to: main, body }))).id;
  settled = await send('已经处理');
  const pending = await send('等待审批再处理');
  await w.runner.start();
  await until(() => w.store.lastTurn(main)?.outcome === 'unhandled');
  assert.equal(w.store.get(settled)?.status, 'done');
  assert.equal(w.store.get(pending)?.status, 'claimed');
  assert.equal(w.store.waitingCalls()[0]?.request_id, 'approve-after-ack');
  assert.equal(svc.requests.length, 2);
});

test('人工 AbortSignal 中止尚未完成的 SSE，既不请求下一轮也不提交对话历史', async t => {
  let closed = false;
  const svc = await mock(t, res => {
    res.once('close', () => { closed = true; });
    stream(res);
    res.write(data({ choices: [{ delta: { content: '部分输出' } }] }));
  });
  const w = await world(t, svc.url);
  const abort = new AbortController();
  const turn = w.request();
  const result = await w.runtime.start({ ...turn, signal: abort.signal, onTextDelta: () => abort.abort() });
  assert.match(result.stdout, /interrupted/);
  await until(() => closed);
  assert.equal(w.store.nativeOpenAiHistory.get(chat, turn.provider_id, turn.session_id), undefined);
  assert.equal(svc.requests.length, 1);
});

test('中断实际命令执行传播 AbortSignal，非只读调用审计为 uncertain', async t => {
  const svc = await mock(t, res => calls(res, execute('call_side', 'fixture.side_effect', {}, 'interrupted-write')));
  const w = await world(t, svc.url);
  w.store.updateProject('p1', { auto_run: true });
  const abort = new AbortController();
  let sawAbort = false;
  w.daemon.register({ name: 'fixture.side_effect', description: '测试中断写入', roles: ['main'], risk: 'external', schema: z.object({}),
    async execute(_args, { signal }) {
      assert.ok(signal);
      const stopped = once(signal, 'abort');
      abort.abort();
      await stopped;
      sawAbort = true;
      return { late: true };
    },
  });
  const turn = w.request(main);
  w.turns.begin(main, 1, [], turn.provider_id);
  const result = await w.runtime.start({ ...turn, signal: abort.signal });
  assert.match(result.stdout, /interrupted/);
  await until(() => sawAbort);
  assert.equal(w.store.findCall(main, 'fixture.side_effect', 'interrupted-write')?.outcome, 'uncertain');
  assert.equal(svc.requests.length, 1);
});

test('人工暂停真实 Runner 不等待无法即时撤销的工具，晚到结果不覆盖 uncertain', async t => {
  const svc = await mock(t, res => calls(res, execute('call_slow', 'fixture.slow_write', {}, 'manual-stop')));
  const w = await world(t, svc.url, { start: true });
  w.store.updateProject('p1', { auto_run: true });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  w.daemon.register({ name: 'fixture.slow_write', description: '模拟不能立即结束的外部调用', roles: ['main'], risk: 'external', schema: z.object({}),
    async execute() { started.resolve(); await release.promise; ended.resolve(); return { late: true }; },
  });
  try {
    ok(await callAs(w.daemon.catalog, chat)('outbox.send', { to: main, body: '执行长任务' }));
    await started.promise;
    ok(await w.user('agent.interrupt', { channel: 'ch1', mode: 'chat' }));
    await until(() => w.store.lastTurn(main)?.outcome === 'stopped');
    assert.equal(w.store.getAgent(main)?.pause_code, 'manual');
    assert.equal(w.store.findCall(main, 'fixture.slow_write', 'manual-stop')?.outcome, 'uncertain');
    release.resolve();
    await ended.promise;
    assert.equal(await w.daemon.settled(main, 500), true);
    assert.equal(w.store.findCall(main, 'fixture.slow_write', 'manual-stop')?.outcome, 'uncertain');
    assert.equal(svc.requests.length, 1);
  } finally { release.resolve(); }
});

for (const [status, code] of [[401, 'auth_required'], [403, 'auth_required'], [429, 'rate_limited'], [500, 'proxy_unreachable']] as const) {
  test(`HTTP ${status} 只报告脱敏类别和状态码`, async t => {
    const svc = await mock(t, res => void res.writeHead(status).end(JSON.stringify({ error: { message: key } })));
    const w = await world(t, svc.url);
    const result = await w.runtime.start(w.request());
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stdout).error, code);
    assert.match(result.stderr, new RegExp(String(status)));
    assert.match(w.logs.join('\n'), /^error native-openai/);
    assert.ok(!JSON.stringify({ result, logs: w.logs, audits: w.audits }).includes(key));
  });
}

for (const [status, type, expected] of [[404, 'model_not_found', 'model_unrecognized'], [429, 'insufficient_quota', 'quota_exceeded']] as const) {
  test(`HTTP ${status} 带数值型 code 时以具体错误类型归类`, async t => {
    const svc = await mock(t, res => void res.writeHead(status).end(JSON.stringify({ error: { code: status, type, message: key } })));
    const w = await world(t, svc.url);
    const result = await w.runtime.start(w.request());
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stdout).error, expected);
    assert.ok(!JSON.stringify({ result, logs: w.logs }).includes(key));
  });
}

test('明确不支持 stream_options 时降级一次，非法工具参数只返回结构化错误而不执行', async t => {
  const svc = await mock(t, (res, request, index) => {
    if (index === 0) {
      assert.ok(request.stream_options);
      return void res.writeHead(400).end(JSON.stringify({ error: { code: 400, param: 'stream_options', message: key } }));
    }
    assert.equal(request.stream_options, undefined);
    if (index === 1) return calls(res, { id: 'call_bad', name: 'execute', args: `{"wrong":"${key}` });
    assert.match(request.messages.at(-1)?.content ?? '', /INVALID_ARGUMENTS/);
    assert.ok(!request.messages.at(-1)?.content?.includes(key));
    text(res);
  });
  const w = await world(t, svc.url);
  assert.equal((await w.runtime.start(w.request())).code, 0);
  assert.equal(w.audits.length, 0);
  assert.equal(svc.requests.length, 3);
});

test('SSE 在工具调用终态前断开，不执行已收到的部分调用', async t => {
  const svc = await mock(t, res => {
    stream(res);
    res.end(data({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_partial', function: { name: 'discover', arguments: '{}' } }] } }] }));
  });
  const w = await world(t, svc.url);
  const result = await w.runtime.start(w.request());
  assert.equal(result.code, 1);
  assert.match(result.stderr, /流式响应提前结束/);
  assert.equal(w.audits.length, 0);
});

test('上下文超限按完整历史轮截断，保留当前用户消息', async t => {
  const svc = await mock(t, (res, request, index) => {
    if (index === 1) {
      assert.equal(request.messages.length, 4);
      return void res.writeHead(400).end(JSON.stringify({ error: { code: 'context_length_exceeded' } }));
    }
    assert.equal(request.messages.length, 2);
    text(res);
  });
  const w = await world(t, svc.url);
  assert.equal((await w.runtime.start(w.request())).code, 0);
  assert.equal((await w.runtime.start(w.request())).code, 0);
  assert.equal(svc.requests.length, 3);
});

test('账户检查直接访问 OpenAI 兼容接口，不调用 Anthropic 检查器', async t => {
  const svc = await mock(t, (res, request) => {
    assert.equal(request.tools, undefined);
    text(res, 'OK');
  });
  const w = await world(t, svc.url);
  const result = ok(await w.user('account.check', { id: 'openai-fixture' }));
  assert.match(JSON.stringify(result), /"status":"available"/);
  assert.equal(svc.requests.length, 1);
});

test('OpenAI 运行器触发 onReady/onUsage，且建连或首响应头超时快速报 proxy_unreachable', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-openai-timeout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const svc = await mock(t, (res, _request, index) => {
    if (index === 0) return; // 挂起响应头触发 connectTimeoutMs
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '慢速首块' } }] })}\n\n`);
    setTimeout(() => {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 17, completion_tokens: 8 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    }, 120).unref();
  });
  const w = await world(t, svc.url);
  const fastRuntime = createNativeOpenAiRuntime({
    providers: openProviders(dir),
    agentTools: w.daemon.agentTools,
    history: w.store.nativeOpenAiHistory,
    abandonCalls: () => {},
    connectTimeoutMs: 60,
  });
  const providers = openProviders(dir);
  providers.repository.save({
    id: 'openai-fixture', name: 'OpenAI 超时测试', runtime: 'openai', api: 'openai', auth: 'api_key',
    base_url: svc.url, models: ['model'], default_model: 'model', status: 'available', checked_at: null, error: null,
  });
  providers.keys.write('openai-fixture', key);
  t.after(() => fastRuntime.stop?.());

  let readyCount = 0;
  const timedOut = await fastRuntime.start({ ...w.request(), onReady: () => { readyCount++; } });
  assert.equal(readyCount, 1);
  assert.equal(timedOut.code, 1);
  assert.equal(JSON.parse(timedOut.stdout).error, 'proxy_unreachable');

  const usages: Record<string, unknown>[] = [];
  const okRes = await fastRuntime.start({ ...w.request(), onReady: () => { readyCount++; }, onUsage: u => usages.push(u) });
  assert.equal(readyCount, 2);
  assert.equal(okRes.code, 0);
  assert.deepEqual(usages.at(-1), { input_tokens: 17, output_tokens: 8 });
});
