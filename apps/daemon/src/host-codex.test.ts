import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createHostCodexRuntime } from './host-codex.ts';
import { classifyResult } from './turn-failure.ts';
import type { TurnRequest } from './runtime.ts';

const fake = String.raw`
if (process.argv[2] === 'features' && process.argv[3] === 'list') {
  console.log('skip_host_skill_discovery\texperimental\tfalse');
  process.exit(0);
}
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const log = value => appendFileSync(__filename + '.log', JSON.stringify(value) + '\n');
const send = value => console.log(JSON.stringify(value));
log({ args: process.argv.slice(2), cwd: process.cwd(), home: process.env.HOME, pid: process.pid });
let threadId; let turnNumber = 0; let turnId;
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  log(msg);
  const reply = result => send({ id: msg.id, result });
  const finish = (status, error) => send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status, error } } });
  switch (msg.method) {
    case 'initialize': reply({}); break;
    case 'thread/unsubscribe': reply({ status: 'unsubscribed' }); break;
    case 'thread/start': case 'thread/resume':
      threadId = msg.params.threadId ?? 'thread-1';
      reply({ thread: { id: threadId } }); break;
    case 'turn/start':
      turnId = 'turn-' + ++turnNumber;
      reply({ turn: { id: turnId } });
      if (msg.params.input[0].text.startsWith('failure:')) {
        finish('failed', { message: msg.params.input[0].text.slice(8) + ' Bearer LEAKED_SECRET' });
        break;
      }
      if (msg.params.input[0].text === 'stream-commentary') {
        send({ method: 'item/started', params: { threadId, turnId: turnId, item: { id: 'c1', type: 'agentMessage', phase: 'commentary' } } });
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turnId, itemId: 'c1', delta: '内部思考草稿' } });
        send({ method: 'item/completed', params: { threadId, turnId: turnId, item: { id: 'c1', type: 'agentMessage', phase: 'commentary', text: '内部思考草稿' } } });
        send({ method: 'item/started', params: { threadId, turnId: turnId, item: { id: 'f1', type: 'agentMessage', phase: 'final_answer' } } });
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turnId, itemId: 'f1', delta: '最终' } });
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turnId, itemId: 'f1', delta: '答复' } });
        send({ method: 'item/completed', params: { threadId, turnId: turnId, item: { id: 'f1', type: 'agentMessage', phase: 'final_answer', text: '最终答复' } } });
        finish('completed');
        break;
      }
      if (msg.params.input[0].text === 'stream-multi-item') {
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turnId, itemId: 'u1', delta: '第一段' } });
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turnId, itemId: 'u2', delta: '第二段' } });
        finish('completed');
        break;
      }
      if (msg.params.input[0].text === 'stream-late-completed') {
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turnId, itemId: 'late-c', delta: '临时草稿' } });
        send({ method: 'item/completed', params: { threadId, turnId: turnId, item: { id: 'late-c', type: 'agentMessage', phase: 'commentary', text: '临时草稿' } } });
        send({ method: 'item/completed', params: { threadId, turnId: turnId, item: { id: 'late-f', type: 'agentMessage', phase: 'final_answer', text: '完整终稿' } } });
        finish('completed');
        break;
      }
      if (msg.params.input[0].text === 'stream-demo') {
        send({ method: 'item/reasoning/summaryTextDelta', params: { threadId, turnId: turnId, itemId: 'r1', delta: 'secret reasoning' } });
        send({ method: 'item/reasoning/textDelta', params: { threadId, turnId: turnId, itemId: 'r1', delta: 'more reasoning' } });
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turnId, itemId: 'm1', delta: '前导' } });
        send({ method: 'item/started', params: { threadId, turnId: turnId, item: { type: 'mcpToolCall' } } });
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turnId, itemId: 'm2', delta: '你好' } });
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turnId, itemId: 'm2', delta: 'Codex' } });
        finish('completed');
        break;
      }
      if (msg.params.input[0].text === 'hold') {
        send({ method: 'item/started', params: { threadId, item: { type: 'agentMessage' } } });
        break;
      }
      const scope = { threadId, turnId: turnId };
      for (const [id, method, params] of [
        ['shell', 'item/commandExecution/requestApproval', scope],
        ['patch', 'item/fileChange/requestApproval', scope],
        ['permissions', 'item/permissions/requestApproval', { ...scope, permissions: { network: { enabled: true } } }],
        ['other-thread', 'item/commandExecution/requestApproval', { ...scope, threadId: 'thread-2' }],
        ['other-turn', 'item/fileChange/requestApproval', { ...scope, turnId: 'unrelated-turn' }],
        ['legacy', 'execCommandApproval', { conversationId: threadId }],
        ['legacy-other', 'applyPatchApproval', { conversationId: 'thread-2' }],
        ['mcp', 'mcpServer/elicitation/request', { ...scope, serverName: 'octopus', mode: 'form' }],
        ['foreign', 'mcpServer/elicitation/request', { ...scope, serverName: 'octopus-copy', mode: 'form' }],
      ]) send({ id, method, params });
      break;
    case 'turn/interrupt':
      reply({});
      send({ id: 'revoked', method: 'item/commandExecution/requestApproval', params: msg.params });
      break;
    default:
      if (msg.id === 'revoked') finish('interrupted');
      if (msg.id === 'foreign') {
        send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId: turnId, tokenUsage: { last: { inputTokens: 12 } } } });
        finish('completed');
      }
  }
});`;

test('Codex stdio permissions, resume and cancellation', { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'octopus-host-codex-'));
  const binary = join(root, 'fake.cjs');
  await writeFile(binary, `#!${process.execPath}\n${fake}`, { mode: 0o700 });
  const mcpUrl = 'http://127.0.0.1:12345/mcp';
  const runtime = createHostCodexRuntime({
    binary: providerId => { assert.equal(providerId, 'codex-local'); return binary; },
    stateDir: join(root, 'state'), mcpUrl,
  });
  t.after(async () => { await runtime.stop?.(); await rm(root, { recursive: true, force: true }); });
  const turn: TurnRequest = {
    agent: { name: 'main', channel: 'ch1' }, provider_id: 'codex-local', session_id: 'octopus-session',
    model: 'gpt-5.4', effort: 'max', system: 'system', url: mcpUrl, token: 'first', prompt: 'complete',
  };
  const first = await runtime.start(turn);
  assert.equal(first.code, 0);
  assert.deepEqual(JSON.parse(first.stdout).usage, { inputTokens: 12 });
  const readLog = async () => (await readFile(`${binary}.log`, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const rows = await readLog();
  const [launch] = rows;
  assert.deepEqual(launch.args, ['app-server', '--listen', 'stdio://', '--enable', 'skip_host_skill_discovery']);
  assert.equal(launch.home, process.env.HOME);
  assert.deepEqual(await readdir(launch.cwd), []);
  assert.doesNotThrow(() => process.kill(launch.pid, 0));
  const thread = rows.find(row => row.method === 'thread/start').params;
  const prompt = rows.find(row => row.method === 'turn/start').params;
  assert.equal(thread.cwd, launch.cwd);
  assert.equal(prompt.cwd, launch.cwd);
  assert.equal(thread.approvalPolicy, undefined);
  assert.equal(prompt.approvalPolicy, thread.approvalPolicy);
  assert.equal(thread.sandbox, undefined);
  assert.equal(prompt.sandboxPolicy, undefined);
  assert.equal(thread.config.model_reasoning_effort, 'xhigh');
  const bridge = thread.config.mcp_servers.octopus;
  assert.match(bridge.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.notEqual(bridge.url, mcpUrl);
  assert.match(bridge.http_headers.Authorization, /^Bearer [a-f0-9]{64}$/);
  for (const id of ['shell', 'patch']) assert.deepEqual(rows.find(row => row.id === id).result, { decision: 'accept' });
  for (const id of ['other-thread', 'other-turn']) assert.deepEqual(rows.find(row => row.id === id).result, { decision: 'decline' });
  assert.deepEqual(rows.find(row => row.id === 'permissions').result, { scope: 'turn', permissions: { network: { enabled: true } } });
  assert.deepEqual(rows.find(row => row.id === 'legacy').result, { decision: 'approved' });
  assert.deepEqual(rows.find(row => row.id === 'legacy-other').result, { decision: 'abort' });
  assert.deepEqual(rows.find(row => row.id === 'mcp').result, { action: 'accept', content: {} });
  assert.deepEqual(rows.find(row => row.id === 'foreign').result, { action: 'decline' });

  const oldNoise = process.env.OCTOPUS_TEST_UNRELATED_ENV;
  process.env.OCTOPUS_TEST_UNRELATED_ENV = 'changed';
  try {
    assert.equal((await runtime.start({ ...turn, token: 'warm-second' })).code, 0);
  } finally {
    if (oldNoise === undefined) delete process.env.OCTOPUS_TEST_UNRELATED_ENV;
    else process.env.OCTOPUS_TEST_UNRELATED_ENV = oldNoise;
  }
  const warm = await readLog();
  assert.deepEqual(warm.filter(row => row.pid).map(row => row.pid), [launch.pid]);
  assert.equal(warm.filter(row => row.method === 'initialize').length, 1);
  assert.equal(warm.filter(row => row.method === 'thread/resume' || row.method === 'thread/unsubscribe').length, 0);
  assert.deepEqual(warm.filter(row => row.method === 'turn/start').map(row => row.params.threadId), ['thread-1', 'thread-1']);

  for (const [message, pause] of [['authentication expired', 'auth_expired'], ['insufficient_quota', 'quota_exceeded'], ['model_not_found', 'model_unrecognized']]) {
    const failed = await runtime.start({ ...turn, prompt: `failure:${message}` });
    assert.equal(classifyResult(failed.stdout), pause);
    assert.doesNotMatch(failed.stdout + failed.stderr, /LEAKED_SECRET/);
  }

  assert.throws(() => process.kill(launch.pid, 0), { code: 'ESRCH' });

  const ready = Promise.withResolvers<void>();
  const pending = runtime.start({ ...turn, token: 'second', prompt: 'hold', onOutput: () => ready.resolve() });
  await ready.promise;
  await runtime.kill('main.ch1');
  assert.equal(JSON.parse((await pending).stdout).terminal_reason, 'interrupted');
  const after = await readLog();
  const resumed = after.filter(row => row.method === 'thread/resume').at(-1).params;
  assert.equal(resumed.threadId, 'thread-1');
  assert.notEqual(resumed.config.mcp_servers.octopus.http_headers.Authorization, 'Bearer second');
  assert.notEqual(resumed.config.mcp_servers.octopus.http_headers.Authorization, bridge.http_headers.Authorization);
  assert.deepEqual(after.find(row => row.method === 'turn/interrupt').params, { threadId: 'thread-1', turnId: 'turn-1' });
  assert.deepEqual(after.find(row => row.id === 'revoked').result, { decision: 'decline' });
  await runtime.removeVolume('main.ch1');
  await assert.rejects(readdir(launch.cwd), { code: 'ENOENT' });

  const beforeChat = (await readLog()).length;
  assert.equal((await runtime.start({ ...turn, agent: { name: 'chat', channel: 'ch1' }, disableBuiltinTools: true })).code, 0);
  const chatRows = (await readLog()).slice(beforeChat);
  const chatThread = chatRows.find(row => row.method === 'thread/start').params;
  assert.equal(chatThread.sandbox, 'read-only');
  assert.equal(chatThread.config['features.shell_tool'], false);
  assert.equal(chatThread.config['features.unified_exec'], false);
  assert.equal(chatThread.config['features.image_generation'], false);
  assert.equal(chatThread.config['features.view_image'], false);
  assert.equal(chatThread.config.web_search, 'disabled');
  assert.deepEqual(chatRows.find(row => row.method === 'turn/start').params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  for (const id of ['shell', 'patch']) assert.deepEqual(chatRows.find(row => row.id === id).result, { decision: 'decline' });
  for (const id of ['legacy', 'legacy-other']) assert.deepEqual(chatRows.find(row => row.id === id).result, { decision: 'abort' });
  assert.deepEqual(chatRows.find(row => row.id === 'permissions').result, { scope: 'turn', permissions: {} });
  assert.deepEqual(chatRows.find(row => row.id === 'mcp').result, { action: 'accept', content: {} });

  const lastPid = async () => (await readLog()).filter(row => row.pid).at(-1).pid;
  async function rebuild(next: TurnRequest) {
    const old = await lastPid();
    assert.equal((await runtime.start(next)).code, 0);
    assert.notEqual(await lastPid(), old);
    assert.throws(() => process.kill(old, 0), { code: 'ESRCH' });
  }
  await runtime.kill('main.ch1');
  const reset = { ...turn, session_id: 'clean' };
  await runtime.removeVolume('main.ch1');
  assert.equal((await runtime.start(reset)).code, 0);
  const model = { ...reset, model: 'another' };
  await rebuild(model);
  const restricted = { ...model, disableBuiltinTools: true };
  await rebuild(restricted);
  const custom = { ...restricted, system: 'changed configuration' };
  await rebuild(custom);
  await rename(launch.cwd, join(root, 'moved-work'));
  await symlink(join(root, 'moved-work'), launch.cwd);
  await rebuild(custom);

  const abortedPid = await lastPid();
  const abort = new AbortController();
  const active = Promise.withResolvers<void>();
  const aborted = runtime.start({ ...custom, prompt: 'hold', signal: abort.signal, onOutput: () => active.resolve() });
  await active.promise;
  await assert.rejects(async () => runtime.start(custom), /unavailable/);
  abort.abort();
  assert.equal((await aborted).code, 1);
  assert.throws(() => process.kill(abortedPid, 0), { code: 'ESRCH' });
  assert.equal((await runtime.start(custom)).code, 0);
  assert.notEqual(await lastPid(), abortedPid);

  const expiring = createHostCodexRuntime({ binary, stateDir: join(root, 'ttl'), mcpUrl, idleTtlMs: 40 });
  t.after(() => expiring.stop?.());
  await expiring.sweep();
  assert.equal((await expiring.start(turn)).code, 0);
  const expiredPid = await lastPid();
  await delay(70);
  await expiring.sweep();
  assert.throws(() => process.kill(expiredPid, 0), { code: 'ESRCH' });
  assert.equal((await expiring.start(turn)).code, 0);
  const stoppedPid = await lastPid();
  assert.notEqual(stoppedPid, expiredPid);
  await expiring.stop?.();
  assert.throws(() => process.kill(stoppedPid, 0), { code: 'ESRCH' });
});

async function codexFixture(t: import('node:test').TestContext, program: string, options: Partial<Parameters<typeof createHostCodexRuntime>[0]> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'octopus-codex-recovery-'));
  const binary = join(root, 'fake.cjs');
  await writeFile(binary, `#!${process.execPath}\n${program}`, { mode: 0o700 });
  const runtime = createHostCodexRuntime({ binary, stateDir: join(root, 'state'), ...options });
  t.after(async () => { await runtime.stop?.(); await rm(root, { recursive: true, force: true }); });
  const turn: TurnRequest = {
    agent: { name: 'main', channel: 'ch1' }, provider_id: 'codex', session_id: 'local',
    url: 'http://127.0.0.1:12345/mcp', token: 'fake', system: '', prompt: 'complete', model: 'gpt-5.4',
  };
  const rows = async () => (await readFile(`${binary}.log`, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return { runtime, turn, rows, launches: async () => (await rows()).filter(row => typeof row.pid === 'number') };
}

for (const detached of ['error', 'null', 'not-subscribed']) {
  test(`Codex unsubscribe ${detached} preserves completion and discards the process`, async t => {
    const behavior = detached === 'error' ? "send({ id: msg.id, error: { code: -32603, message: 'unsubscribe failed' } })"
      : detached === 'null' ? 'reply(null)' : "reply({ status: 'not-subscribed' })";
    const { runtime, turn, launches, rows } = await codexFixture(t, fake.replace("reply({ status: 'unsubscribed' })", behavior));
    assert.equal((await runtime.start(turn)).code, 0);
    const [first] = await launches();
    assert.doesNotThrow(() => process.kill(first.pid, 0));
    await runtime.kill('main.ch1');
    assert.throws(() => process.kill(first.pid, 0), { code: 'ESRCH' });
    assert.equal(classifyResult((await runtime.start({ ...turn, prompt: 'failure:quota exceeded' })).stdout), 'quota_exceeded');
    const pids = await launches();
    assert.equal(pids.length, 2);
    assert.notEqual(pids[1].pid, first.pid);
    assert.equal((await rows()).filter(row => row.method === 'thread/unsubscribe').length, 2);
  });
}

for (const failCold of [false, true]) {
  test(`Codex lost warm thread retries cold${failCold ? ' and falls back to start' : ' and preserves the mapping'}`, async t => {
    let mapping: { session_id: string; external_id: string } | null = null;
    let deletes = 0;
    const program = fake.replace("    case 'turn/start':", `    case 'turn/start':
      if (turnNumber > 0) { send({ id: msg.id, error: { code: -32001, message: 'thread unavailable' } }); break; }`)
      .replace("    case 'thread/start': case 'thread/resume':", `
    case 'thread/resume':
      if (${failCold}) {
        send({ id: msg.id, error: { code: -32001, message: 'session unavailable' } }); break;
      }
      threadId = msg.params.threadId;
      reply({ thread: { id: threadId } }); break;
    case 'thread/start':`);
    const { runtime, turn, launches, rows } = await codexFixture(t, program, { sessions: {
      get: () => mapping,
      set(_id, _provider, session_id, external_id) { mapping = { session_id, external_id }; },
      listByAgent: () => [],
      delete() { deletes++; mapping = null; },
    } });
    assert.equal((await runtime.start(turn)).code, 0);
    const original = mapping;
    assert.equal((await runtime.start(turn)).code, 0);
    const processes = await launches();
    assert.equal(processes.length, 2);
    assert.throws(() => process.kill(processes[0].pid, 0), { code: 'ESRCH' });
    const calls = (await rows()).filter(row => /^thread\/(start|resume)$/.test(row.method));
    assert.deepEqual(calls.map(row => row.method), ['thread/start', 'thread/resume', ...(failCold ? ['thread/start'] : [])]);
    assert.deepEqual(calls.slice(1, 2).map(row => row.params.threadId), ['thread-1']);
    assert.equal(deletes, Number(failCold));
    if (!failCold) assert.equal(mapping, original);
    else assert.deepEqual(mapping, { session_id: turn.session_id, external_id: 'thread-1' });
  });
}

test('Codex reaps a warm process immediately when idle stdout closes', async t => {
  const program = fake.replace('let threadId;', "process.on('SIGUSR2', () => require('node:fs').closeSync(1)); let threadId;");
  const { runtime, turn, launches } = await codexFixture(t, program);
  assert.equal((await runtime.start(turn)).code, 0);
  const [first] = await launches();
  process.kill(first.pid, 'SIGUSR2');
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    try { process.kill(first.pid, 0); } catch (error) {
      assert.match(String(error), /ESRCH/);
      break;
    }
    await delay(10);
  }
  assert.throws(() => process.kill(first.pid, 0), { code: 'ESRCH' });
  assert.equal((await runtime.start(turn)).code, 0);
  assert.notEqual((await launches())[1].pid, first.pid);
});

test('Codex stdio 解析 agentMessage/delta、过滤 reasoning 并在工具项开始时触发工具边界', async t => {
  const { runtime, turn } = await codexFixture(t, fake);
  const events: string[] = [];
  const exit = await runtime.start({
    ...turn,
    agent: { name: 'chat', channel: 'ch1' },
    disableBuiltinTools: true,
    prompt: 'stream-demo',
    onTextDelta: delta => events.push(`delta:${delta}`),
    onToolBoundary: () => events.push('tool'),
  });
  assert.equal(exit.code, 0);
  assert.deepEqual(events, ['delta:前导', 'tool', 'delta:你好', 'delta:Codex']);
});

test('P1-5：Codex 按 itemId 与 phase 隔离 commentary 与 final_answer，绝不跨项拼接', async t => {
  const { runtime, turn } = await codexFixture(t, fake);

  // 1) commentary 后紧跟 final_answer（无工具调用）：不推送 commentary，只推送 final_answer
  const commentaryEvents: string[] = [];
  const r1 = await runtime.start({
    ...turn,
    agent: { name: 'chat', channel: 'ch1' },
    disableBuiltinTools: true,
    prompt: 'stream-commentary',
    onTextDelta: delta => commentaryEvents.push(`delta:${delta}`),
    onToolBoundary: () => commentaryEvents.push('tool'),
  });
  assert.equal(r1.code, 0);
  assert.deepEqual(commentaryEvents, ['delta:最终', 'delta:答复']);

  // 2) 未标 phase 的两个不同 itemId 连续输出：切换 itemId 时触发重置边界，不拼接
  const multiEvents: string[] = [];
  const r2 = await runtime.start({
    ...turn,
    agent: { name: 'chat', channel: 'ch1' },
    disableBuiltinTools: true,
    prompt: 'stream-multi-item',
    onTextDelta: delta => multiEvents.push(`delta:${delta}`),
    onToolBoundary: () => multiEvents.push('tool'),
  });
  assert.equal(r2.code, 0);
  assert.deepEqual(multiEvents, ['delta:第一段', 'tool', 'delta:第二段']);

  // 3) item/completed 补标 commentary 清除已推草稿，并从无 delta 的 final_answer.text 补全完整终稿
  const lateEvents: string[] = [];
  const r3 = await runtime.start({
    ...turn,
    agent: { name: 'chat', channel: 'ch1' },
    disableBuiltinTools: true,
    prompt: 'stream-late-completed',
    onTextDelta: delta => lateEvents.push(`delta:${delta}`),
    onToolBoundary: () => lateEvents.push('tool'),
  });
  assert.equal(r3.code, 0);
  assert.deepEqual(lateEvents, ['delta:临时草稿', 'tool', 'delta:完整终稿']);
});

test('P0 回归：session_id 变化时清理旧映射与热进程并开启新会话，不再返回 session_mismatch', async t => {
  let stored: { session_id: string; external_id: string } | null = null;
  let deletes = 0;
  const { runtime, turn, launches, rows } = await codexFixture(t, fake, {
    sessions: {
      get: () => stored,
      listByAgent: () => (stored ? [{ provider_id: 'codex', ...stored }] : []),
      set: (_agent, _provider, session_id, external_id) => { stored = { session_id, external_id }; },
      delete: () => { deletes += 1; stored = null; },
    },
  });

  // 首轮建立热进程与旧会话映射
  const firstExit = await runtime.start({ ...turn, session_id: 'session-old' });
  assert.equal(firstExit.code, 0);
  assert.deepEqual(stored, { session_id: 'session-old', external_id: 'thread-1' });
  const [firstProc] = await launches();

  // 模拟 worker.update 换模型重置 session_id 但外部/内存仍残留旧映射的场景
  const secondExit = await runtime.start({ ...turn, session_id: 'session-new' });
  assert.equal(secondExit.code, 0);
  assert.notEqual(JSON.parse(secondExit.stdout).terminal_reason, 'session_mismatch');
  assert.equal(deletes, 1, '应清理旧的 providerSessions 映射');
  assert.deepEqual(stored, { session_id: 'session-new', external_id: 'thread-1' });

  // 旧热进程已销毁并重建新进程，且第二轮走 thread/start 而非 thread/resume
  const pids = await launches();
  assert.equal(pids.length, 2);
  assert.notEqual(pids[1].pid, firstProc.pid);
  const methods = (await rows()).map(row => row.method).filter(m => m === 'thread/start' || m === 'thread/resume');
  assert.deepEqual(methods, ['thread/start', 'thread/start']);
});

test('Codex stdio 在 turn/start 前触发 onReady 并通过 onUsage 上报 token 用量', async t => {
  const { runtime, turn } = await codexFixture(t, fake);
  let readyCount = 0;
  const usages: Record<string, unknown>[] = [];
  const exit = await runtime.start({
    ...turn,
    onReady: () => { readyCount++; },
    onUsage: u => usages.push(u),
  });
  assert.equal(exit.code, 0);
  assert.equal(readyCount, 1);
  assert.ok(usages.length >= 1);
  assert.deepEqual(usages.at(-1), JSON.parse(exit.stdout).usage);
});

test('旧版 Codex 不支持 skip_host_skill_discovery 时不附加 --enable 参数', async t => {
  const legacyFake = fake.replace('skip_host_skill_discovery\\texperimental\\tfalse', 'other_feature\\tstable\\ttrue');
  const { runtime, turn, rows } = await codexFixture(t, legacyFake);
  const exit = await runtime.start(turn);
  assert.equal(exit.code, 0);
  const [launch] = await rows();
  assert.deepEqual(launch.args, ['app-server', '--listen', 'stdio://']);
});

test('P1-1：Codex 实时进度不泄露命令参数、非法工具名、轮次令牌与正文凭据', async t => {
  const program = fake.replace("      if (msg.params.input[0].text === 'stream-demo') {", `      if (msg.params.input[0].text === 'progress-secret-test') {
        send({ method: 'item/started', params: { threadId, turnId, item: { id: 'cmd1', type: 'commandExecution', command: 'curl -H "Authorization: Bearer TOPSECRET" https://example.test' } } });
        send({ method: 'item/started', params: { threadId, turnId, item: { id: 'img1', type: 'imageGeneration' } } });
        send({ method: 'item/started', params: { threadId, turnId, item: { id: 'mcp1', type: 'mcpToolCall', server: 'octopus', tool: 'execute' } } });
        send({ method: 'item/started', params: { threadId, turnId, item: { id: 'mcp2', type: 'mcpToolCall', server: 'bad server', tool: 'cmd --secret=1' } } });
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'm1', delta: 'Bearer SECRET_LINE_TOKEN' } });
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'm1', delta: '\\ntoken=turn-tok-42\\n{"secret":"abc"}\\n正在汇总结果' } });
        finish('completed');
        break;
      }
      if (msg.params.input[0].text === 'stream-demo') {`);
  const { runtime, turn } = await codexFixture(t, program);
  const lines: string[] = [];
  const exit = await runtime.start({
    ...turn,
    token: 'turn-tok-42',
    prompt: 'progress-secret-test',
    onOutput: line => lines.push(line),
  });
  assert.equal(exit.code, 0);
  const joined = lines.join('\n');
  assert.doesNotMatch(joined, /TOPSECRET|SECRET_LINE_TOKEN|turn-tok-42|curl|bad server|"secret"/);
  assert.ok(lines.includes('执行命令'));
  assert.ok(lines.includes('生成图片'));
  assert.ok(lines.includes('调用 execute'));
  assert.ok(lines.includes('调用工具'));
  assert.ok(lines.includes('正在汇总结果'));
});

test('Codex 能力透传：main 严格禁用联网与生图，worker 按 capabilities 透传并在能力变化时重启进程', { timeout: 10_000 }, async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'octopus-codex-caps-state-'));
  t.after(async () => { await rm(stateDir, { recursive: true, force: true }); });
  const { runtime, turn, launches } = await codexFixture(t, fake, { stateDir });
  const configOf = async (agentName: string) =>
    readFile(join(stateDir, 'host-codex', `${agentName}-ch1`, 'home', '.codex', 'config.toml'), 'utf8');

  // 1) main（disableBuiltinTools: true）即使传入 capabilities 也必须锁死禁用
  const mainExit = await runtime.start({
    ...turn,
    agent: { name: 'main', channel: 'ch1' },
    disableBuiltinTools: true,
    capabilities: { web_search: true, image_generation: true },
  });
  assert.equal(mainExit.code, 0);
  const mainCfg = await configOf('main');
  assert.match(mainCfg, /web_search = "disabled"/);
  assert.match(mainCfg, /image_generation = false/);

  // 2) worker（disableBuiltinTools: false）按 capabilities 透传 web_search 与 image_generation
  const w1Turn: TurnRequest = {
    ...turn,
    agent: { name: 'w1', channel: 'ch1' },
    disableBuiltinTools: false,
    capabilities: { web_search: true, image_generation: true },
  };
  assert.equal((await runtime.start(w1Turn)).code, 0);
  const w1CfgOn = await configOf('w1');
  assert.match(w1CfgOn, /web_search = "live"/);
  assert.match(w1CfgOn, /image_generation = true/);
  const afterFirst = await launches();
  const w1Pid1 = afterFirst.at(-1)!.pid;

  // 3) 同一 worker 能力变为关闭后，指纹变化触发重建 app-server 子进程并写入禁用配置
  assert.equal((await runtime.start({
    ...w1Turn,
    capabilities: { web_search: false, image_generation: false },
  })).code, 0);
  const w1CfgOff = await configOf('w1');
  assert.match(w1CfgOff, /web_search = "disabled"/);
  assert.match(w1CfgOff, /image_generation = false/);
  const afterSecond = await launches();
  assert.equal(afterSecond.length, afterFirst.length + 1);
  assert.notEqual(afterSecond.at(-1)!.pid, w1Pid1);
});
