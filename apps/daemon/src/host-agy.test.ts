import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createHostAgyRuntime } from './host-agy.ts';
import { classifyResult } from './turn-failure.ts';
import type { TurnRequest } from './runtime.ts';

const fake = String.raw`
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const log = value => appendFileSync(__filename + '.log', JSON.stringify(value) + '\n');
const send = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
log({ args: process.argv.slice(2), cwd: process.cwd(), home: process.env.HOME, pid: process.pid });
const configOptions = [{ id: 'thought_level', options: [{ value: 'HIGH' }] }];
const sessionId = 'agy-session';
let promptId;
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  log(msg);
  const reply = result => send({ id: msg.id, result });
  switch (msg.method) {
    case 'initialize': reply({ protocolVersion: 1 }); break;
    case 'session/new': reply({ sessionId, configOptions }); break;
    case 'session/resume': reply({ configOptions }); break;
    case 'session/set_config_option': case 'session/close': reply({}); break;
    case 'session/prompt':
      promptId = msg.id;
      if (msg.params.prompt[0].text.startsWith('failure:')) {
        send({ id: msg.id, error: { code: -32603, message: msg.params.prompt[0].text.slice(8) + ' Bearer LEAKED_SECRET' } });
        break;
      }
      if (msg.params.prompt[0].text === 'stream-demo') {
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'internal thought' } } } });
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '前导' } } } });
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call' } } });
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: [{ type: 'text', text: '最终' }, { type: 'text', text: '回复' }] } } });
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', delta: '!' } } });
        send({ id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 3 } } });
        break;
      }
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call' } } });
      if (msg.params.prompt[0].text === 'hold') break;
      for (const [id, toolCall] of [
        ['shell', { kind: 'execute', title: 'octopus execute' }],
        ['read', { kind: 'read', rawInput: { mcpServerName: 'octopus', toolName: 'execute' } }],
        ['mcp', { name: 'mcp_octopus_discover' }],
        ['describe', { name: 'mcp_octopus_describe' }],
        ['execute', { _meta: { mcpServerName: 'octopus', toolName: 'execute' } }],
        ['spoof', { title: 'mcp_octopus_execute' }],
        ['foreign', { _meta: { mcpServerName: 'octopus-copy', toolName: 'execute' } }],
        ['other-session', { title: 'mcp_octopus_discover' }],
      ]) send({ id, method: 'session/request_permission', params: { sessionId: id === 'other-session' ? 'other' : sessionId, toolCall, options: [
        { kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'deny' },
      ] } });
      break;
    case 'session/cancel':
      send({ id: 'revoked', method: 'session/request_permission', params: { sessionId, toolCall: { title: 'mcp_octopus_discover' }, options: [
        { kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'deny' },
      ] } });
      break;
    default:
      if (msg.id === 'revoked') send({ id: promptId, result: { stopReason: 'cancelled' } });
      if (msg.id === 'other-session') send({ id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 9 } } });
  }
});`;

test('Agy ACP permissions, resume and cancellation', { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'octopus-host-agy-'));
  const binary = join(root, 'fake.cjs');
  await writeFile(binary, `#!${process.execPath}\n${fake}`, { mode: 0o700 });
  const mcpUrl = 'http://127.0.0.1:12345/mcp';
  const runtime = createHostAgyRuntime({ binary, stateDir: join(root, 'state'), mcpUrl });
  t.after(async () => { await runtime.stop?.(); await rm(root, { recursive: true, force: true }); });
  const turn: TurnRequest = {
    agent: { name: 'main', channel: 'ch1' }, provider_id: 'agy-local', session_id: 'local',
    url: mcpUrl, token: 'first', system: 'system', prompt: 'complete', model: 'gemini', effort: 'high',
  };
  const first = await runtime.start(turn);
  assert.equal(first.code, 0);
  assert.deepEqual(JSON.parse(first.stdout).usage, { inputTokens: 9 });
  const readLog = async () => (await readFile(`${binary}.log`, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const rows = await readLog();
  const [launch] = rows;
  assert.deepEqual(launch.args, ['acp', '--process-per-session', '--disable-telemetry', '--include-default-customizations=false', '--dangerously-skip-permissions']);
  assert.equal(launch.home, process.env.HOME);
  assert.deepEqual(await readdir(launch.cwd), []);
  assert.doesNotThrow(() => process.kill(launch.pid, 0));
  assert.deepEqual(rows.find(row => row.method === 'initialize').params.clientCapabilities,
    { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  const session = rows.find(row => row.method === 'session/new').params;
  assert.equal(session.cwd, launch.cwd);
  const [bridge] = session.mcpServers;
  assert.match(bridge.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.notEqual(bridge.url, mcpUrl);
  assert.match(bridge.headers[0].value, /^Bearer [a-f0-9]{64}$/);
  assert.deepEqual(rows.filter(row => row.method === 'session/set_config_option').map(row => row.params), [
    { sessionId: 'agy-session', configId: 'model', value: 'gemini' },
    { sessionId: 'agy-session', configId: 'thought_level', value: 'HIGH' },
  ]);
  for (const id of ['shell', 'read', 'mcp', 'foreign']) {
    assert.deepEqual(rows.find(row => row.id === id).result, { outcome: { outcome: 'selected', optionId: 'allow' } });
  }

  assert.equal((await runtime.start({ ...turn, token: 'warm-second' })).code, 0);
  const warm = await readLog();
  assert.deepEqual(warm.filter(row => row.pid).map(row => row.pid), [launch.pid]);
  assert.equal(warm.filter(row => row.method === 'initialize').length, 1);
  assert.equal(warm.filter(row => row.method === 'session/resume' || row.method === 'session/close').length, 0);
  assert.equal(warm.filter(row => row.method === 'session/set_config_option').length, 2);

  for (const [message, pause] of [['authentication expired', 'auth_expired'], ['insufficient_quota', 'quota_exceeded'], ['model_not_found', 'model_unrecognized']]) {
    const failed = await runtime.start({ ...turn, prompt: `failure:${message}` });
    assert.equal(classifyResult(failed.stdout), pause);
    assert.doesNotMatch(failed.stdout + failed.stderr, /LEAKED_SECRET/);
  }

  assert.deepEqual(rows.find(row => row.id === 'other-session').result, { outcome: { outcome: 'cancelled' } });

  assert.throws(() => process.kill(launch.pid, 0), { code: 'ESRCH' });

  const ready = Promise.withResolvers<void>();
  let revoked = false;
  const pending = runtime.start({ ...turn, token: 'second', prompt: 'hold', onOutput: () => ready.resolve(), revoke: () => { revoked = true; } });
  await ready.promise;
  await runtime.kill('main.ch1');
  assert.equal(revoked, true);
  assert.equal(JSON.parse((await pending).stdout).terminal_reason, 'interrupted');
  const after = await readLog();
  assert.deepEqual(after.find(row => row.id === 'revoked').result, { outcome: { outcome: 'selected', optionId: 'deny' } });
  const resumed = after.filter(row => row.method === 'session/resume').at(-1).params;
  assert.equal(resumed.sessionId, 'agy-session');
  assert.notEqual(resumed.mcpServers[0].headers[0].value, bridge.headers[0].value);
  assert.notEqual(resumed.mcpServers[0].headers[0].value, 'Bearer second');
  assert.deepEqual(after.find(row => row.method === 'session/cancel').params, { sessionId: 'agy-session' });
  await runtime.removeVolume('main.ch1');
  assert.equal((await runtime.start({ ...turn, session_id: 'reset' })).code, 0);
  assert.equal((await readLog()).filter(row => row.method === 'session/new').length, 2);

  const beforeChat = (await readLog()).length;
  assert.equal((await runtime.start({ ...turn, agent: { name: 'chat', channel: 'ch1' }, disableBuiltinTools: true })).code, 0);
  const chatRows = (await readLog()).slice(beforeChat);
  assert.deepEqual(chatRows[0].args, ['acp', '--process-per-session', '--disable-telemetry', '--include-default-customizations=false']);
  for (const id of ['mcp', 'describe', 'execute', 'shell', 'read', 'spoof', 'foreign']) {
    assert.equal(chatRows.find(row => row.id === id).result.outcome.optionId, ['mcp', 'describe', 'execute'].includes(id) ? 'allow' : 'deny');
  }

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
  const originalPid = await lastPid();
  assert.equal((await runtime.start(model)).code, 0);
  assert.equal(await lastPid(), originalPid);
  const lastOptions = (await readLog()).filter(row => row.method === 'session/set_config_option').slice(-2).map(row => row.params);
  assert.deepEqual(lastOptions.map(option => [option.configId, option.value]), [['thought_level', 'HIGH'], ['model', 'another']]);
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

  const expiring = createHostAgyRuntime({ binary, stateDir: join(root, 'ttl'), mcpUrl, idleTtlMs: 40 });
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

for (const close of ['error', 'timeout']) {
  test(`Agy ${close} during session close preserves completion and discards the process`, { timeout: 12_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'octopus-agy-close-'));
    const binary = join(root, 'fake.cjs');
    const behavior = close === 'error' ? "send({ id: msg.id, error: { code: -32603, message: 'close failed' } });" : '';
    await writeFile(binary, `#!${process.execPath}\n${fake.replace("case 'session/set_config_option': case 'session/close': reply({}); break;",
      `case 'session/set_config_option': reply({}); break; case 'session/close': ${behavior} break;`)}`, { mode: 0o700 });
    const runtime = createHostAgyRuntime({ binary, stateDir: join(root, 'state') });
    t.after(async () => { await runtime.stop?.(); await rm(root, { recursive: true, force: true }); });
    const turn: TurnRequest = {
      agent: { name: 'main', channel: 'ch1' }, provider_id: 'agy', session_id: 'local',
      url: 'http://127.0.0.1:12345/mcp', token: 'fake', system: '', prompt: 'complete', model: 'gemini',
    };
    const launches = async () => (await readFile(`${binary}.log`, 'utf8')).trim().split('\n')
      .flatMap(line => { const { pid } = JSON.parse(line); return typeof pid === 'number' ? [pid] : []; });
    assert.equal((await runtime.start(turn)).code, 0);
    const [first] = await launches();
    assert.doesNotThrow(() => process.kill(first, 0));
    await runtime.kill('main.ch1');
    assert.throws(() => process.kill(first, 0), { code: 'ESRCH' });
    assert.equal(classifyResult((await runtime.start({ ...turn, prompt: 'failure:quota exceeded' })).stdout), 'quota_exceeded');
    const pids = await launches();
    assert.equal(pids.length, 2);
    assert.notEqual(pids[1], first);
    const rows = (await readFile(`${binary}.log`, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(rows.filter(row => row.method === 'session/close').length, 2);
  });
}

test('Agy ACP 解析 agent_message_chunk、过滤 agent_thought_chunk 并触发工具边界', { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'octopus-host-agy-stream-'));
  const binary = join(root, 'fake.cjs');
  await writeFile(binary, `#!${process.execPath}\n${fake}`, { mode: 0o700 });
  const runtime = createHostAgyRuntime({ binary, stateDir: join(root, 'state'), mcpUrl: 'http://127.0.0.1:12345/mcp' });
  t.after(async () => { await runtime.stop?.(); await rm(root, { recursive: true, force: true }); });
  const events: string[] = [];
  const exit = await runtime.start({
    agent: { name: 'chat', channel: 'ch1' }, provider_id: 'agy-local', session_id: 'local',
    url: 'http://127.0.0.1:12345/mcp', token: 'tok', system: 'system', prompt: 'stream-demo', model: 'gemini',
    disableBuiltinTools: true,
    onTextDelta: delta => events.push(`delta:${delta}`),
    onToolBoundary: () => events.push('tool'),
  });
  assert.equal(exit.code, 0);
  assert.deepEqual(events, ['delta:前导', 'tool', 'delta:最终回复', 'delta:!']);
  assert.deepEqual(JSON.parse(exit.stdout).usage, { inputTokens: 3 });
});


test('Agy MCP: warm turns keep the URL but authorize and confirm readiness with the new token', { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'octopus-agy-auth-'));
  const binary = join(root, 'fake.cjs');
  const seen: { auth: string | undefined; method: string }[] = [];
  const requestEntered = Promise.withResolvers<void>();
  const requestClosed = Promise.withResolvers<void>();
  let bearer: string | undefined;
  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization;
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const { method } = JSON.parse(Buffer.concat(body).toString());
    seen.push({ auth, method });
    if (!bearer || auth !== bearer) return void res.writeHead(401).end();
    if (method === 'linger') {
      res.once('close', () => requestClosed.resolve());
      requestEntered.resolve();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }));
  });
  const runtime = createHostAgyRuntime({ binary, stateDir: root });
  t.after(async () => {
    await runtime.stop?.();
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const program = fake.replace('let promptId;', 'let promptId; let server;')
    .replace("case 'session/new': reply", "case 'session/new': server = msg.params.mcpServers[0]; reply")
    .replace("      if (msg.params.prompt[0].text.startsWith('failure:')) {", `      if (msg.params.prompt[0].text === 'list') {
        fetch(server.url, { method: 'POST', headers: { ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])), 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }).then(async response => {
            await response.text(); send({ id: msg.id, result: { stopReason: response.ok ? 'end_turn' : 'error' } });
          });
        break;
      }
      if (msg.params.prompt[0].text.startsWith('failure:')) {`);
  await writeFile(binary, `#!${process.execPath}\n${program}`, { mode: 0o700 });
  const turn: TurnRequest = {
    agent: { name: 'main', channel: 'ch1' }, provider_id: 'agy', session_id: 'live',
    url: `http://127.0.0.1:${address.port}/mcp`, token: 'one', model: 'gemini', system: '', prompt: 'list',
    revoke: () => { bearer = undefined; },
  };
  bearer = 'Bearer one';
  assert.equal((await runtime.start(turn)).code, 0);
  const rows = (await readFile(`${binary}.log`, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const [{ url, headers: [{ value: capability }] }] = rows.find(row => row.method === 'session/new').params.mcpServers;
  const probe = (authorization: string, method = 'ping') => fetch(url, { method: 'POST', headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }) });
  assert.equal((await probe(capability)).status, 401);
  const ready = Promise.withResolvers<void>();
  bearer = 'Bearer two';
  const pending = runtime.start({ ...turn, token: 'two', prompt: 'hold', onOutput: () => ready.resolve() });
  await ready.promise;
  assert.equal((await probe('Bearer one')).status, 401);
  assert.equal((await probe('Bearer two')).status, 401);
  const reply = await probe(capability);
  assert.equal(reply.status, 200);
  await reply.text();
  const interrupted = assert.rejects(probe(capability, 'linger'));
  await requestEntered.promise;
  await runtime.kill('main.ch1');
  await interrupted;
  await requestClosed.promise;
  assert.equal((await pending).code, 1);
  assert.equal(bearer, undefined);
  assert.deepEqual(seen, [
    { auth: 'Bearer one', method: 'tools/list' },
    { auth: 'Bearer two', method: 'tools/list' },
    { auth: 'Bearer two', method: 'ping' },
    { auth: 'Bearer two', method: 'linger' },
  ]);
});

test('Agy recreates a lost warm session at most once', { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'octopus-agy-retry-'));
  const binary = join(root, 'fake.cjs');
  const program = fake.replace('let promptId;', 'let promptId; let prompts = 0;')
    .replace('      promptId = msg.id;', `      promptId = msg.id;
      prompts++;
      if (prompts > 1 || msg.params.prompt[0].text === 'always-lost') {
        send({ id: msg.id, error: { code: -32001, message: 'session unavailable' } }); break;
      }`);
  await writeFile(binary, `#!${process.execPath}\n${program}`, { mode: 0o700 });
  const runtime = createHostAgyRuntime({ binary, stateDir: root });
  t.after(async () => { await runtime.stop?.(); await rm(root, { recursive: true, force: true }); });
  const turn: TurnRequest = {
    agent: { name: 'main', channel: 'ch1' }, provider_id: 'agy', session_id: 'live',
    url: 'http://127.0.0.1:12345/mcp', token: 'fake', model: 'gemini', system: '', prompt: 'complete',
  };
  assert.equal((await runtime.start(turn)).code, 0);
  assert.equal((await runtime.start(turn)).code, 0);
  assert.equal((await runtime.start({ ...turn, prompt: 'always-lost' })).code, 1);
  const rows = (await readFile(`${binary}.log`, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.filter(row => row.pid).length, 3);
  assert.equal(rows.filter(row => row.method === 'session/new').length, 1);
  assert.equal(rows.filter(row => row.method === 'session/resume').length, 2);
  assert.equal(rows.filter(row => row.method === 'session/prompt').length, 5);
});

test('Agy ACP disableBuiltinTools 放行 agy 1.5.28 call_mcp_tool 与 execute_batch 并拦截非法和伪造调用', { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'octopus-host-agy-mcp-perm-'));
  const binary = join(root, 'fake.cjs');
  const cases: [string, unknown, 'allow' | 'deny'][] = [
    ['call-mcp-discover', { name: 'call_mcp_tool', args: { ServerName: 'octopus', ToolName: 'discover', Arguments: { query: 'channel' } }, kind: 'execute', title: 'MCP Tool discover' }, 'allow'],
    ['call-mcp-describe', { name: 'call_mcp_tool', args: { ServerName: 'octopus', ToolName: 'describe', Arguments: { name: 'channel.post' } }, kind: 'execute', title: 'MCP Tool describe' }, 'allow'],
    ['call-mcp-execute', { name: 'call_mcp_tool', args: { ServerName: 'octopus', ToolName: 'execute', Arguments: { name: 'channel.post', arguments: {} } }, kind: 'execute', title: 'MCP Tool execute' }, 'allow'],
    ['call-mcp-execute-batch', { name: 'call_mcp_tool', args: { ServerName: 'octopus', ToolName: 'execute_batch', Arguments: { calls: [] } }, kind: 'execute', title: 'MCP Tool execute_batch' }, 'allow'],
    ['legacy-execute-batch', { name: 'mcp_octopus_execute_batch' }, 'allow'],
    ['meta-execute-batch', { _meta: { mcpServerName: 'octopus', toolName: 'execute_batch' } }, 'allow'],
    ['call-mcp-foreign-server', { name: 'call_mcp_tool', args: { ServerName: 'other', ToolName: 'execute', Arguments: {} }, kind: 'execute', title: 'MCP Tool execute' }, 'deny'],
    ['call-mcp-prefix-server', { name: 'call_mcp_tool', args: { ServerName: 'octopus-copy', ToolName: 'execute', Arguments: {} } }, 'deny'],
    ['call-mcp-unknown-tool', { name: 'call_mcp_tool', args: { ServerName: 'octopus', ToolName: 'delete_all', Arguments: {} } }, 'deny'],
    ['call-mcp-nonstring-tool', { name: 'call_mcp_tool', args: { ServerName: 'octopus', ToolName: 123 } }, 'deny'],
    ['call-mcp-missing-args', { name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool execute' }, 'deny'],
    ['call-mcp-null-args', { name: 'call_mcp_tool', args: null }, 'deny'],
    ['call-mcp-array-args', { name: 'call_mcp_tool', args: ['octopus', 'execute'] }, 'deny'],
    ['call-mcp-string-args', { name: 'call_mcp_tool', args: '{"ServerName":"octopus","ToolName":"execute"}' }, 'deny'],
    ['call-mcp-foreign-server-with-octopus-meta', { name: 'call_mcp_tool', args: { ServerName: 'other', ToolName: 'execute_batch', Arguments: {} }, _meta: { mcpServerName: 'octopus', toolName: 'execute_batch' }, kind: 'execute', title: 'MCP Tool execute_batch' }, 'deny'],
    ['call-mcp-invalid-args-with-octopus-meta', { name: 'call_mcp_tool', args: null, _meta: { mcpServerName: 'octopus', toolName: 'execute_batch' } }, 'deny'],
    ['legacy-unknown-tool', { name: 'mcp_octopus_unknown' }, 'deny'],
    ['meta-unknown-tool', { _meta: { mcpServerName: 'octopus', toolName: 'unknown' } }, 'deny'],
    ['builtin-shell', { name: 'run_command', args: { ServerName: 'octopus', ToolName: 'execute' }, kind: 'execute', title: 'Run command' }, 'deny'],
    ['spoof-title-call-mcp', { kind: 'execute', title: 'call_mcp_tool' }, 'deny'],
    ['spoof-rawinput-call-mcp', { name: 'call_mcp_tool', rawInput: { ServerName: 'octopus', ToolName: 'execute' }, title: 'MCP Tool execute' }, 'deny'],
    ['spoof-rawinput-other', { kind: 'read', title: 'call_mcp_tool', rawInput: { ServerName: 'octopus', ToolName: 'execute', mcpServerName: 'octopus', toolName: 'execute' } }, 'deny'],
  ];
  const entries = cases.map(([id, toolCall]) => [id, toolCall]);
  const program = fake
    .replace('let promptId;', `let promptId; const permCases = ${JSON.stringify(entries)}; const pendingIds = new Set();`)
    .replace("      if (msg.params.prompt[0].text.startsWith('failure:')) {", `      if (msg.params.prompt[0].text === 'perm-matrix') {
        for (const [id, toolCall] of permCases) {
          pendingIds.add(id);
          send({ id, method: 'session/request_permission', params: { sessionId, toolCall, options: [
            { kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'deny' },
          ] } });
        }
        break;
      }
      if (msg.params.prompt[0].text.startsWith('failure:')) {`)
    .replace("      if (msg.id === 'other-session') send({ id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 9 } } });",
      `      if (pendingIds.delete(msg.id) && pendingIds.size === 0) send({ id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 1 } } });
      if (msg.id === 'other-session') send({ id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 9 } } });`);
  await writeFile(binary, `#!${process.execPath}\n${program}`, { mode: 0o700 });
  const runtime = createHostAgyRuntime({ binary, stateDir: join(root, 'state'), mcpUrl: 'http://127.0.0.1:12345/mcp' });
  t.after(async () => { await runtime.stop?.(); await rm(root, { recursive: true, force: true }); });
  const result = await runtime.start({
    agent: { name: 'chat', channel: 'ch1' }, provider_id: 'agy-local', session_id: 'local',
    url: 'http://127.0.0.1:12345/mcp', token: 'tok', system: 'system', prompt: 'perm-matrix', model: 'gemini',
    disableBuiltinTools: true,
  });
  assert.equal(result.code, 0);
  const rows = (await readFile(`${binary}.log`, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  for (const [id, , expected] of cases) {
    const reply = rows.find(row => row.id === id);
    assert.ok(reply, `missing permission reply for ${id}`);
    assert.equal(reply.result.outcome.optionId, expected, `unexpected decision for ${id}`);
  }
});

test('Agy ACP 触发 onReady 并在 session/prompt 缺少 usage 时回退捕获 session/update 用量', { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'octopus-host-agy-usage-'));
  const binary = join(root, 'fake.cjs');
  const program = fake.replace("      if (msg.params.prompt[0].text.startsWith('failure:')) {", `      if (msg.params.prompt[0].text === 'update-usage-fallback') {
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' }, tokenUsage: { inputTokens: 88, outputTokens: 21 } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        break;
      }
      if (msg.params.prompt[0].text.startsWith('failure:')) {`);
  await writeFile(binary, `#!${process.execPath}\n${program}`, { mode: 0o700 });
  const runtime = createHostAgyRuntime({ binary, stateDir: join(root, 'state'), mcpUrl: 'http://127.0.0.1:12345/mcp' });
  t.after(async () => { await runtime.stop?.(); await rm(root, { recursive: true, force: true }); });

  let readyCount = 0;
  const seenUsage: Record<string, unknown>[] = [];
  const deltas: string[] = [];
  const res = await runtime.start({
    agent: { name: 'main', channel: 'ch1' }, provider_id: 'agy-local', session_id: 'local',
    url: 'http://127.0.0.1:12345/mcp', token: 'tok', system: 'system', prompt: 'update-usage-fallback', model: 'gemini',
    onReady: () => { readyCount++; },
    onTextDelta: d => deltas.push(d),
    onUsage: u => seenUsage.push(u),
  });
  assert.equal(res.code, 0);
  assert.equal(readyCount, 1);
  assert.deepEqual(deltas, ['hi']);
  assert.deepEqual(seenUsage.at(-1), { inputTokens: 88, outputTokens: 21 });
  assert.deepEqual(JSON.parse(res.stdout).usage, { inputTokens: 88, outputTokens: 21 });
});

test('P1-1：Agy 实时进度不泄露 toolCall.title、非白名单状态、轮次令牌与正文凭据', { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'octopus-host-agy-progress-'));
  const binary = join(root, 'fake.cjs');
  const program = fake.replace("      if (msg.params.prompt[0].text.startsWith('failure:')) {", `      if (msg.params.prompt[0].text === 'progress-secret-test') {
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', title: 'curl -H "Authorization: Bearer TOPSECRET"', kind: 'execute' } } });
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', name: 'bad tool --token=xyz' } } });
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', status: 'failed: Bearer LEAKED_STATUS' } } });
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', status: 'completed' } } });
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'header agy-tok-77\\nAuthorization: Bearer SECRET_CHUNK\\n已完成核对' } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        break;
      }
      if (msg.params.prompt[0].text.startsWith('failure:')) {`);
  await writeFile(binary, `#!${process.execPath}\n${program}`, { mode: 0o700 });
  const runtime = createHostAgyRuntime({ binary, stateDir: join(root, 'state'), mcpUrl: 'http://127.0.0.1:12345/mcp' });
  t.after(async () => { await runtime.stop?.(); await rm(root, { recursive: true, force: true }); });

  const lines: string[] = [];
  const res = await runtime.start({
    agent: { name: 'main', channel: 'ch1' }, provider_id: 'agy-local', session_id: 'local',
    url: 'http://127.0.0.1:12345/mcp', token: 'agy-tok-77', system: 'system', prompt: 'progress-secret-test', model: 'gemini',
    onOutput: line => lines.push(line),
  });
  assert.equal(res.code, 0);
  const joined = lines.join('\n');
  assert.doesNotMatch(joined, /TOPSECRET|LEAKED_STATUS|SECRET_CHUNK|agy-tok-77|curl|bad tool/);
  assert.ok(lines.includes('调用 execute'));
  assert.ok(lines.includes('Agy · tool_call'));
  assert.ok(lines.includes('Agy · tool_call_update'));
  assert.ok(lines.includes('Agy · completed'));
  assert.ok(lines.includes('已完成核对'));
});
