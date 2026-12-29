import { markQuotaExhausted, openProviders, registerAccountCmds } from './ai-provider.ts';
import { openStore } from './store.ts';
import { createMailbox } from './mailbox.ts';
import { registerArtifactCmds, getMaxUploadBytes } from './artifact.ts';
import { registerSystemCmds } from './system-cmds.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { createAuth, openPasswords } from './auth.ts';
import { createDaemon, streamUploadToTemp, type Daemon, type McpCall, type VncAttach } from './index.ts';
import { PassThrough, Writable, type Duplex } from 'node:stream';

const errorBody = z.object({ error: z.object({ code: z.string() }) });
const descriptionBody = z.object({ version: z.string(), enabled: z.boolean() });
const resultBody = z.object({ result: z.object({ calls: z.number() }) });

async function newDaemon(t: TestContext, options: Omit<Parameters<typeof createDaemon>[0], 'auth'> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const passwords = openPasswords(dir);
  await passwords.set('test-password');
  return createDaemon({ auth: createAuth({ passwords }), ...options });
}

async function listen(t: TestContext, daemon: Daemon) {
  daemon.server.listen(0, '127.0.0.1');
  await once(daemon.server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    daemon.server.close(error => error ? reject(error) : resolve());
    daemon.server.closeAllConnections();
  }));
  const address = daemon.server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const login = await fetch(`${base}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: 'admin', password: 'test-password' }) });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  return { base, cookie };
}

async function fixture(t: TestContext, onMcpCall?: (call: McpCall) => void) {
  const daemon = await newDaemon(t, { onMcpCall });
  let calls = 0;
  daemon.register({
    name: 'test.echo',
    description: '返回文字和可信调用者',
    schema: z.object({ text: z.string() }),
    roles: ['user', 'main'], risk: 'internal',
    async execute(args, context) {
      await new Promise(resolve => setImmediate(resolve));
      calls++;
      return { text: args.text, caller: context.caller, calls };
    },
  });
  daemon.register({ name: 'test.fail', description: '执行失败', schema: z.object({}), roles: ['user'], risk: 'internal', execute() { throw new Error('执行出错'); } });
  const { base, cookie } = await listen(t, daemon);
  async function post(path: string, body: unknown, auth: Record<string, string> = { cookie }) {
    const response = await fetch(`${base}/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-caller': 'forged.local', ...auth }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  const description = await post('describe', { name: 'test.echo' });
  assert.equal(description.status, 200);
  assert.deepEqual(descriptionBody.parse(description.body), { version: '1.0.0', enabled: true });
  assert.ok(!('revision' in z.record(z.string(), z.unknown()).parse(description.body)));
  const execute = { name: 'test.echo', arguments: { text: '你好' } };
  return { base, cookie, daemon, post, execute };
}

test('HTTP discover/describe/execute 及服务端绑定身份', async t => {
  const { daemon, post, execute } = await fixture(t);
  const discovery = await post('discover', { query: 'echo', limit: 1, offset: 0 });
  assert.equal(discovery.status, 200);
  assert.deepEqual(discovery.body, { cmds: [{ name: 'test.echo', summary: '返回文字和可信调用者', version: '1.0.0', enabled: true }], total: 1, next_offset: null });
  const description = await post('describe', { name: 'test.echo' });
  assert.equal(z.object({ input_schema: z.object({ properties: z.object({ text: z.object({ type: z.string() }) }) }) }).parse(description.body).input_schema.properties.text.type, 'string');
  const result = await post('execute', { ...execute, caller: 'forged.local', identity: 'forged.local', arguments: { text: '你好', caller: 'forged.local' } });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { result: { text: '你好', caller: 'user:admin', calls: 1 } });
  // Agent 凭令牌调用，身份是令牌对应的地址；请求里自报的身份一律不算
  const bearer = { authorization: `Bearer ${daemon.agents.issue('main.ch1.local')}` };
  const asAgent = await post('execute', { ...execute, caller: 'user:admin', arguments: { text: '你好', caller: 'user:admin' } }, bearer);
  assert.deepEqual(asAgent.body, { result: { text: '你好', caller: 'main.ch1.local', calls: 2 } });
});

test('HTTP 边界拒绝非法 JSON 和字段', async t => {
  const { base, cookie, post, execute } = await fixture(t);
  for (const raw of ['{', '', 'null', '[]', '42']) {
    const response = await fetch(`${base}/discover`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: raw });
    assert.equal(response.status, 400);
    assert.equal(errorBody.parse(await response.json()).error.code, 'INVALID_ARGUMENTS');
  }
  for (const [path, body] of [
    ['discover', { query: 1 }], ['discover', { limit: 0 }], ['discover', { limit: 1.5 }],
    ['discover', { offset: -1 }], ['discover', { offset: '0' }],
    ['describe', {}], ['describe', { name: [] }], ['describe', { name: ' ' }],
    ['execute', {}], ['execute', { ...execute, name: null }],
    ['execute', { name: execute.name }],
    ['execute', { ...execute, request_id: '' }], ['execute', { ...execute, request_id: 1 }],
    ['execute', { ...execute, arguments: { text: 1 } }],
  ] as const) {
    const response = await post(path, body);
    assert.equal(response.status, 400, JSON.stringify({ path, body }));
    assert.equal(errorBody.parse(response.body).error.code, 'INVALID_ARGUMENTS');
  }
});

test('HTTP 映射并发幂等冲突、未知 cmd 与执行错误；请求里多带的 revision 不看', async t => {
  const { post, execute } = await fixture(t);
  const stale = await post('execute', { ...execute, revision: 'old' });
  assert.equal(stale.status, 200);
  const retry = { ...execute, request_id: 'same-request' };
  const [first, second] = await Promise.all([post('execute', retry), post('execute', retry)]);
  assert.equal(first.status, 200);
  assert.deepEqual(first, second);
  assert.equal(resultBody.parse(first.body).result.calls, 2);
  const conflict = await post('execute', { ...retry, arguments: { text: '不同参数' } });
  assert.equal(conflict.status, 409);
  assert.equal(errorBody.parse(conflict.body).error.code, 'IDEMPOTENCY_CONFLICT');
  for (const path of ['describe', 'execute']) {
    const missing = await post(path, { ...execute, name: 'test.missing' });
    assert.equal(missing.status, 404);
    assert.equal(errorBody.parse(missing.body).error.code, 'NOT_FOUND');
  }
  const failed = await post('execute', { name: 'test.fail', arguments: {} });
  assert.equal(failed.status, 500);
  assert.equal(errorBody.parse(failed.body).error.code, 'EXECUTION_FAILED');
});

test('HTTP 方法、路径、媒体类型及空目录', async t => {
  const { base, cookie, post } = await fixture(t);
  assert.equal((await post('missing', {})).status, 404);
  const get = await fetch(`${base}/discover`);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');
  assert.equal((await fetch(`${base}/discover`, { method: 'POST', headers: { cookie }, body: '{}' })).status, 415);
  const empty = await listen(t, await newDaemon(t));
  const response = await fetch(`${empty.base}/discover`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: empty.cookie }, body: '{}' });
  assert.deepEqual(await response.json(), { cmds: [], total: 0, next_offset: null });
});

test('/healthz：未登录 200，响应只有 status；其他方法和 cmd 入口的登录要求不变', async t => {
  const { base } = await fixture(t);
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  assert.equal((await fetch(`${base}/healthz`, { method: 'POST' })).status, 404);
  const discover = await fetch(`${base}/discover`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(discover.status, 401);
});

const rpc = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number()]) });
const toolText = rpc.extend({ result: z.object({ content: z.array(z.object({ type: z.literal('text'), text: z.string() })), isError: z.boolean() }) });

async function mcpFixture(t: TestContext, onMcpCall?: (call: McpCall) => void) {
  const f = await fixture(t, onMcpCall);
  f.daemon.register({ name: 'test.big', description: '返回指定长度的文字', schema: z.object({ size: z.int() }), roles: ['main'], risk: 'internal', execute: ({ size }) => ({ text: 'x'.repeat(size) }) });
  const token = f.daemon.agents.issue('main.ch1.local');
  let next = 1;
  async function call(method: string, params?: unknown, headers: Record<string, string> = { authorization: `Bearer ${token}` }) {
    const response = await fetch(`${f.base}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: next++, method, ...(params === undefined ? {} : { params }) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  }
  const tool = async (name: string, args: unknown) => {
    const { result } = toolText.parse((await call('tools/call', { name, arguments: args })).body);
    assert.equal(result.content.length, 1);
    return { isError: result.isError, text: result.content[0].text };
  };
  return { ...f, token, call, tool };
}

test('/mcp：initialize 回客户端的协议版本，ping 回空结果，tools/list 恰好四个工具', async t => {
  const { call } = await mcpFixture(t);
  const init = await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.306' } });
  assert.equal(init.status, 200);
  assert.deepEqual(rpc.extend({ result: z.unknown() }).parse(init.body).result, { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'octopus', version: '1' } });
  assert.deepEqual((await call('ping')).body, { jsonrpc: '2.0', id: 2, result: {} });
  const list = rpc.extend({ result: z.object({ tools: z.array(z.object({ name: z.string(), inputSchema: z.object({ type: z.literal('object') }) })) }) }).parse((await call('tools/list')).body);
  assert.deepEqual(list.result.tools.map(tool => tool.name), ['discover', 'describe', 'execute', 'execute_batch']);
});

test('/mcp：三个工具和 /discover、/describe、/execute 的结果一致，出错时 isError', async t => {
  const { post, execute, tool, token } = await mcpFixture(t);
  const bearer = { authorization: `Bearer ${token}` };
  for (const [name, args] of [
    ['discover', { query: 'echo' }], ['discover', {}], ['discover', { limit: 0 }],
    ['describe', { name: 'test.echo' }], ['describe', { name: 'test.missing' }], ['describe', { name: 'test.fail' }],
    ['execute', { ...execute, request_id: 'same' }], ['execute', { ...execute, request_id: 'same', arguments: { text: '别的' } }],
    ['execute', { ...execute, name: 'test.missing' }], ['execute', { name: execute.name }],
  ] as const) {
    const http = await post(name, args, bearer);
    const viaMcp = await tool(name, args);
    assert.deepEqual(JSON.parse(viaMcp.text), http.body, name);
    assert.equal(viaMcp.isError, http.status !== 200, `${name} ${JSON.stringify(args)}`);
  }
  // 调用者是令牌对应的 Agent
  const called = JSON.parse((await tool('execute', { ...execute, arguments: { text: '你好', caller: 'user:admin' } })).text);
  assert.equal(z.object({ result: z.object({ caller: z.string() }) }).parse(called).result.caller, 'main.ch1.local');
});

test('/mcp：只认 Agent 令牌，没有令牌、令牌无效或只带 cookie 时 401；GET 405；通知 202；未知方法 -32601', async t => {
  const { base, cookie, call, daemon, token } = await mcpFixture(t);
  const attempts: Record<string, string>[] = [{}, { cookie }, { authorization: 'Bearer nope' }, { authorization: `Basic ${token}` }];
  for (const headers of attempts) {
    const denied = await call('tools/list', undefined, headers);
    assert.equal(denied.status, 401, JSON.stringify(headers));
    assert.equal(errorBody.parse(denied.body).error.code, 'UNAUTHENTICATED');
  }
  daemon.agents.revoke('main.ch1.local');
  assert.equal((await call('ping')).status, 401);
  const fresh = { authorization: `Bearer ${daemon.agents.issue('main.ch1.local')}` };
  const get = await fetch(`${base}/mcp`, { headers: fresh });
  assert.deepEqual([get.status, get.headers.get('allow')], [405, 'POST']);
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: fresh, body: '{}' })).status, 415);
  for (const notice of [{ jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }]) {
    const response = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...fresh }, body: JSON.stringify(notice) });
    assert.deepEqual([response.status, await response.text()], [202, '']);
  }
  const unknown = await call('server/discover', {}, fresh);
  assert.deepEqual([unknown.status, z.object({ error: z.object({ code: z.number() }) }).parse(unknown.body).error.code], [200, -32601]);
  const badTool = await call('tools/call', { name: 'shell.exec', arguments: {} }, fresh);
  assert.equal(z.object({ error: z.object({ code: z.number() }) }).parse(badTool.body).error.code, -32602);
});

test('令牌在请求体读完之前作废：/execute 和 /mcp 都 401，cmd 没有执行', async t => {
  const { base, cookie, daemon, post, execute } = await mcpFixture(t);
  // 先发请求头和一部分请求体，令牌作废后再发完
  async function halfSent(path: string, token: string, payload: unknown) {
    const body = JSON.stringify(payload);
    const request = httpRequest(`${base}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: `Bearer ${token}` } });
    const response = once(request, 'response');
    request.write(body.slice(0, 10));
    await new Promise(resolve => setTimeout(resolve, 50));
    return async () => {
      request.end(body.slice(10));
      const [res] = await response;
      let text = '';
      for await (const chunk of res) text += chunk;
      return { status: res.statusCode, body: JSON.parse(text) };
    };
  }
  const args = { ...execute, arguments: { text: 'hi' } };
  const pending = [
    await halfSent('execute', daemon.agents.issue('main.ch1.local'), args),
    await halfSent('mcp', daemon.agents.issue('main.ch1.local'), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'execute', arguments: args } }),
  ];
  // 第二个令牌顶掉了第一个，这里再作废第二个
  daemon.agents.revoke('main.ch1.local');
  for (const finish of pending) {
    const { status, body } = await finish();
    assert.equal(status, 401);
    assert.equal(errorBody.parse(body).error.code, 'UNAUTHENTICATED');
  }
  assert.equal(resultBody.parse((await post('execute', args, { cookie })).body).result.calls, 1);
});

test('/mcp：结果超过 48,000 字符时截断并在末尾说明，没超过的完整送达', async t => {
  const { post, tool, token } = await mcpFixture(t);
  const whole = await tool('execute', { name: 'test.big', arguments: { size: 47_000 } });
  assert.equal(z.object({ result: z.object({ text: z.string() }) }).parse(JSON.parse(whole.text)).result.text.length, 47_000);
  const clipped = await tool('execute', { name: 'test.big', arguments: { size: 60_000 } });
  assert.equal(clipped.isError, false);
  assert.ok(clipped.text.startsWith('{"result":{"text":"xxx'));
  assert.match(clipped.text, /\n\[结果共 \d+ 字符，超过 48000 的部分已截断\]$/);
  assert.equal(clipped.text.length, 48_000);
});

const shortHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 8);

test('/mcp 调用记录：成功和失败的字段；同样 arguments、不同 request_id 哈希相同；只有元数据', async t => {
  const seen: McpCall[] = [];
  const { daemon, execute, post, call, tool, token } = await mcpFixture(t, record => seen.push(record));
  daemon.register({ name: 'test.denied', description: '拒绝', schema: z.object({}), roles: ['main'], risk: 'internal', execute() { throw new CmdError('FORBIDDEN', '不允许'); } });
  const bearer = { authorization: `Bearer ${token}` };
  const secret = { text: 'argument-value-secret' };
  const echoed = await tool('execute', { ...execute, arguments: secret, request_id: 'request-id-a' });
  assert.match(echoed.text, /argument-value-secret/);
  await tool('execute', { ...execute, arguments: secret, request_id: 'request-id-b' });
  await tool('discover', { query: 'discover-query-secret' });
  await tool('describe', { name: 'test.echo' });
  await tool('execute', { ...execute, arguments: { text: 1 } });
  await tool('execute', { name: 'test.denied', arguments: {} });
  // 缺 arguments 和 name 不是字符串：dispatch 校验不过，也要记下
  await tool('execute', { name: execute.name });
  await tool('describe', { name: 1 });

  const caller = 'main.ch1.local';
  const { name: cmd } = execute;
  assert.ok(seen.every(c => Number.isInteger(c.ms) && c.ms >= 0));
  assert.deepEqual(seen.map(({ ms: _, ...rest }) => rest), [
    { caller, tool: 'execute', cmd, args: shortHash(secret), ok: true, code: undefined },
    { caller, tool: 'execute', cmd, args: shortHash(secret), ok: true, code: undefined },
    { caller, tool: 'discover', cmd: undefined, args: shortHash({ query: 'discover-query-secret' }), ok: true, code: undefined },
    { caller, tool: 'describe', cmd, args: shortHash({ name: cmd }), ok: true, code: undefined },
    { caller, tool: 'execute', cmd, args: shortHash({ text: 1 }), ok: false, code: 'INVALID_ARGUMENTS' },
    { caller, tool: 'execute', cmd: 'test.denied', args: shortHash({}), ok: false, code: 'FORBIDDEN' },
    { caller, tool: 'execute', cmd, args: shortHash(null), ok: false, code: 'INVALID_ARGUMENTS' },
    { caller, tool: 'describe', cmd: undefined, args: shortHash({ name: 1 }), ok: false, code: 'INVALID_ARGUMENTS' },
  ]);
  const printed = JSON.stringify(seen);
  for (const leak of ['argument-value-secret', 'discover-query-secret', 'request-id', token, 'result', '不允许']) assert.ok(!printed.includes(leak), leak);

  // 只记 /mcp 的 tools/call：别的方法、HTTP 入口都不记
  const before = seen.length;
  await call('tools/list');
  await call('ping');
  await post('discover', {}, bearer);
  await post('execute', execute, bearer);
  assert.equal(seen.length, before);
});

test('/mcp：不传 onMcpCall 时工具调用照常', async t => {
  const { tool, execute } = await mcpFixture(t);
  assert.equal((await tool('execute', execute)).isError, false);
  assert.equal((await tool('execute', { ...execute, name: 'test.missing' })).isError, true);
});

test('/mcp 调用记录：未注册的 cmd 名不记，不合规的 tools/call 也记且不含原始文字', async t => {
  const seen: McpCall[] = [];
  const { execute, call, tool } = await mcpFixture(t, record => seen.push(record));
  const leak = 'shell.exec echo SYNTHETIC_PARAMETER_SECRET request_id=SYNTHETIC_REQUEST_ID token=SYNTHETIC_TOKEN';
  const long = `test.${'x'.repeat(5_000)}`;
  await tool('describe', { name: leak });
  await tool('describe', { name: long });
  await tool('execute', { ...execute, name: leak });
  // 已注册但调用者看不到的 cmd 照记名称
  await tool('describe', { name: 'test.fail' });
  const badName = await call('tools/call', { name: 'shell.exec SYNTHETIC_TOOL_SECRET', arguments: { command: 'SYNTHETIC_ARG_SECRET' } });
  const badArgs = await call('tools/call', { name: 'execute', arguments: ['SYNTHETIC_ARRAY_SECRET'] });
  for (const r of [badName, badArgs]) assert.equal(z.object({ error: z.object({ code: z.number() }) }).parse(r.body).error.code, -32602);

  const caller = 'main.ch1.local';
  assert.deepEqual(seen.map(({ ms: _, args: __, ...rest }) => rest), [
    { caller, tool: 'describe', cmd: undefined, ok: false, code: 'NOT_FOUND' },
    { caller, tool: 'describe', cmd: undefined, ok: false, code: 'NOT_FOUND' },
    { caller, tool: 'execute', cmd: undefined, ok: false, code: 'NOT_FOUND' },
    { caller, tool: 'describe', cmd: 'test.fail', ok: false, code: 'NOT_FOUND' },
    { caller, tool: 'invalid', ok: false, code: 'INVALID_ARGUMENTS' },
    { caller, tool: 'execute', ok: false, code: 'INVALID_ARGUMENTS' },
  ]);
  assert.ok(seen.every(c => /^[0-9a-f]{8}$/.test(c.args) && Number.isInteger(c.ms)));
  const printed = JSON.stringify(seen);
  for (const text of ['SYNTHETIC', 'shell.exec', 'echo', 'xxxx']) assert.ok(!printed.includes(text), text);
});

type WsFrame = { opcode: number; payload: Buffer };

function maskedFrame(opcode: number, payload: Buffer) {
  const mask = Buffer.from([9, 8, 7, 6]);
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | payload.length]), mask, Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]))]);
}

// 握手成功返回连接和逐帧读取（只读小帧）；被拒绝时返回 HTTP 状态码。
function upgrade(base: string, path: string, headers: Record<string, string>) {
  return new Promise<{ status: number } | { socket: Duplex; protocol: unknown; next(): Promise<WsFrame>; closed: Promise<void> }>((resolve, reject) => {
    // 用 path 选项原样发送，URL 字符串会先把 .. 合并掉。
    const req = httpRequest({
      host: '127.0.0.1', port: new URL(base).port, path,
      headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': Buffer.alloc(16, 3).toString('base64'), ...headers },
    });
    req.on('response', response => { response.resume(); resolve({ status: response.statusCode ?? 0 }); });
    req.on('upgrade', (response, socket: Duplex, head: Buffer) => {
      let buffer = head;
      const frames: WsFrame[] = [];
      const waiting: ((frame: WsFrame) => void)[] = [];
      const drain = () => {
        while (buffer.length >= 2) {
          const lengthCode = buffer[1] & 0x7f;
          const headerSize = lengthCode < 126 ? 2 : lengthCode === 126 ? 4 : 10;
          if (buffer.length < headerSize) return;
          const length = headerSize === 2 ? lengthCode : headerSize === 4 ? buffer.readUInt16BE(2) : Number(buffer.readBigUInt64BE(2));
          if (buffer.length < headerSize + length) return;
          const frame = { opcode: buffer[0] & 0x0f, payload: Buffer.from(buffer.subarray(headerSize, headerSize + length)) };
          buffer = buffer.subarray(headerSize + length);
          const waiter = waiting.shift();
          if (waiter) waiter(frame);
          else frames.push(frame);
        }
      };
      socket.on('data', (chunk: Buffer) => { buffer = Buffer.concat([buffer, chunk]); drain(); });
      socket.on('error', () => {});
      drain();
      resolve({
        socket, protocol: response.headers['sec-websocket-protocol'],
        closed: new Promise<void>(r => socket.once('close', () => r())),
        next: () => new Promise<WsFrame>(r => { const frame = frames.shift(); if (frame) r(frame); else waiting.push(r); }),
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const statusOf = async (result: Awaited<ReturnType<typeof upgrade>>) => 'status' in result ? result.status : (result.socket.destroy(), 101);

// sess-1 是存在的会话：回送收到的字节并加前缀；boom 查找时抛错；其余不存在。
async function vncFixture(t: TestContext, vnc?: (id: string) => Promise<VncAttach | null> | VncAttach | null) {
  const asked: string[] = [];
  const closed: string[] = [];
  const daemon = await newDaemon(t, {
    vnc: vnc ?? (async id => {
      asked.push(id);
      if (id === 'boom') throw new Error('upstream secret detail');
      return id === 'sess-1' ? ws => {
        ws.onData(data => ws.sendBinary(Buffer.concat([Buffer.from('echo:'), data])));
        ws.onClose(() => closed.push(id));
      } : null;
    }),
  });
  // 升级后的连接不归 http server 管，先于 listen 的收尾断开。
  t.after(() => daemon.sockets.closeAll());
  const { base, cookie } = await listen(t, daemon);
  const origin = base;
  const open = async (path = '/browser/vnc/sess-1', headers: Record<string, string> = { cookie, origin }) => {
    const result = await upgrade(base, path, headers);
    assert.ok('socket' in result, JSON.stringify(result));
    return result;
  };
  return { daemon, base, cookie, origin, asked, closed, open };
}

test('/browser/vnc/<id>：同源的用户会话才能升级，路径、id 不合格或会话不存在时拒绝', async t => {
  const { daemon, base, cookie, origin, asked } = await vncFixture(t);
  const agent = daemon.agents.issue('main.ch1.local');
  for (const [path, headers, status] of [
    ['/browser/vnc/sess-1', { origin }, 401],
    ['/browser/vnc/sess-1', { cookie: 'octopus_session=forged', origin }, 401],
    ['/browser/vnc/sess-1', { authorization: `Bearer ${agent}`, origin }, 401],
    ['/browser/vnc/sess-1', { cookie, authorization: `Bearer ${agent}`, origin }, 401],
    ['/browser/vnc/sess-1', { cookie, origin: 'http://evil.example' }, 403],
    ['/browser/vnc/sess-1', { cookie, origin: 'null' }, 403],
    ['/browser/vnc/..', { cookie, origin }, 400],
    ['/browser/vnc/%2e%2e', { cookie, origin }, 400],
    ['/browser/vnc/a%2Fb', { cookie, origin }, 400],
    ['/browser/vnc/a%00b', { cookie, origin }, 400],
    ['/browser/vnc/%E0%A4%A', { cookie, origin }, 400],
    ['/browser/vnc/a/b', { cookie, origin }, 404],
    ['/browser/vnc/', { cookie, origin }, 404],
    ['/browser/vnc', { cookie, origin }, 404],
    ['/browser/vnc/unknown', { cookie, origin }, 404],
    ['/browser/vnc/boom', { cookie, origin }, 502],
    ['/browser/vnc/sess-1', { cookie, origin, 'sec-websocket-version': '8' }, 426],
  ] as const) {
    assert.equal(await statusOf(await upgrade(base, path, headers)), status, `${path} ${JSON.stringify(headers)}`);
  }
  // 认证、Origin、id 不合格的请求都没去查会话
  assert.deepEqual(asked, ['unknown', 'boom', 'sess-1']);
  // 不带 Origin（非浏览器客户端）照 /ws 的口径放行
  assert.equal(await statusOf(await upgrade(base, '/browser/vnc/sess-1', { cookie })), 101);
});

test('/browser/vnc/<id>：没配 vnc 时 404；/ws 不受影响', async t => {
  const daemon = await newDaemon(t);
  t.after(() => daemon.sockets.closeAll());
  const { base, cookie } = await listen(t, daemon);
  assert.equal(await statusOf(await upgrade(base, '/browser/vnc/sess-1', { cookie, origin: base })), 404);
  assert.equal(await statusOf(await upgrade(base, '/ws', { cookie, origin: base })), 101);
});

test('/browser/vnc/<id>：升级后双向转发二进制字节，没要子协议时不回', async t => {
  const { open } = await vncFixture(t);
  const plain = await open();
  assert.equal(plain.protocol, undefined);
  const bytes = Buffer.from([0, 1, 2, 0xff, 0x80]);
  plain.socket.write(maskedFrame(2, bytes));
  const frame = await plain.next();
  assert.equal(frame.opcode, 2);
  assert.ok(frame.payload.equals(Buffer.concat([Buffer.from('echo:'), bytes])));
  plain.socket.destroy();
});

test('/browser/vnc/<id>：noVNC 要 binary 子协议时握手回 binary', async t => {
  const f = await vncFixture(t);
  const ws = await f.open('/browser/vnc/sess-1', { cookie: f.cookie, origin: f.origin, 'sec-websocket-protocol': 'binary' });
  assert.equal(ws.protocol, 'binary');
  ws.socket.destroy();
});

test('/browser/vnc/<id>：登出立即以 4401 关闭，daemon 关闭时以 1001 关闭', async t => {
  const { base, cookie, origin, daemon, closed, open } = await vncFixture(t);
  const ws = await open();
  // 另一个会话的连接不受这次登出影响
  const login = await fetch(`${base}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: 'admin', password: 'test-password' }) });
  const other = (login.headers.get('set-cookie') ?? '').split(';')[0];
  const stays = await open('/browser/vnc/sess-1', { cookie: other, origin });
  assert.equal((await fetch(`${base}/logout`, { method: 'POST', headers: { cookie } })).status, 200);
  const frame = await ws.next();
  assert.deepEqual([frame.opcode, frame.payload.readUInt16BE(0)], [8, 4401]);
  await ws.closed;
  assert.equal(await statusOf(await upgrade(base, '/browser/vnc/sess-1', { cookie, origin })), 401);
  stays.socket.write(maskedFrame(2, Buffer.from('ok')));
  assert.equal((await stays.next()).payload.toString(), 'echo:ok');
  daemon.sockets.closeAll();
  const shutdown = await stays.next();
  assert.deepEqual([shutdown.opcode, shutdown.payload.readUInt16BE(0)], [8, 1001]);
  await stays.closed;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(closed, ['sess-1', 'sess-1']);
});

test('/browser/vnc/<id>：查会话期间登出、客户端断开或握手失败，不升级且释放预占租期', { timeout: 5000 }, async t => {
  const gates: ((attach: VncAttach | null) => void)[] = [];
  let attached = 0;
  let canceled = 0;
  const f = await vncFixture(t, () => new Promise(resolve => gates.push(resolve)));
  const attach: VncAttach = Object.assign(() => { attached++; }, { cancel() { canceled++; } });
  // 期间登出：回 401 并调用 cancel
  const pending = upgrade(f.base, '/browser/vnc/sess-1', { cookie: f.cookie, origin: f.origin });
  while (gates.length < 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal((await fetch(`${f.base}/logout`, { method: 'POST', headers: { cookie: f.cookie } })).status, 200);
  gates[0](attach);
  assert.equal(await statusOf(await pending), 401);
  assert.equal(canceled, 1);
  // 期间客户端断开：不升级，不调用 attach，调用 cancel
  const login = await fetch(`${f.base}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: 'admin', password: 'test-password' }) });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  const req = httpRequest(`${f.base}/browser/vnc/sess-1`, {
    headers: { cookie, origin: f.origin, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': Buffer.alloc(16, 3).toString('base64') },
  });
  req.on('error', () => {});
  req.end();
  while (gates.length < 2) await new Promise(resolve => setImmediate(resolve));
  req.destroy();
  await new Promise(resolve => setTimeout(resolve, 50));
  gates[1](attach);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(attached, 0);
  assert.equal(canceled, 2);
  // 握手失败（426 Upgrade Required）：不调用 attach，调用 cancel
  const badHandshake = upgrade(f.base, '/browser/vnc/sess-1', { cookie, origin: f.origin, 'sec-websocket-version': '8' });
  while (gates.length < 3) await new Promise(resolve => setImmediate(resolve));
  gates[2](attach);
  assert.equal(await statusOf(await badHandshake), 426);
  assert.equal(attached, 0);
  assert.equal(canceled, 3);
});


test('附件 HTTP：Cookie、原始上传、大小限制、频道及安全下载', { timeout: 10000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'octopus-http-assets-'));
  const store = openStore(':memory:');
  const created_at = '2026-12-02T00:00:00.000Z';
  store.addProject({ id: 'p', name: 'p', kind: 'user', auto_run: false, created_at });
  store.addChannel({ id: 'ch1', name: 'c', project: 'p', created_at });
  store.addChannel({ id: 'ch2', name: 'd', project: 'p', created_at });
  const daemon = await newDaemon(t, { assets: { root, store }, mailbox: createMailbox({ store }) });
  registerArtifactCmds(daemon.register, store, root, { readFile: async () => Buffer.alloc(0) });
  t.after(() => daemon.sockets.closeAll());
  const { base, cookie } = await listen(t, daemon);
  const ws = await upgrade(base, '/ws', { cookie, origin: base });
  assert.ok('socket' in ws);
  t.after(() => { ws.socket.destroy(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const upload = (name: string, body: string | Uint8Array<ArrayBuffer>, type: string, auth = { cookie }, channel = 'ch1') => fetch(`${base}/assets?${new URLSearchParams({ channel, name })}`, { method: 'POST', headers: { 'content-type': type, ...auth }, body });
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal((await upload('x.png', png, 'image/png', { cookie: '' })).status, 401);
  assert.equal((await upload('x.png', png, 'image/png', { cookie }, 'missing')).status, 400);
  // 只送超限长度声明，避免服务端提前回应 413 时客户端仍在写 100 MiB 请求体。
  const oversized = await new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest(`${base}/assets?channel=ch1&name=x.png`, { method: 'POST', headers: { cookie, 'content-length': 100 * 1024 * 1024 + 1 } }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(oversized, 413);
  assert.equal(readdirSync(root).filter(f => f.startsWith('.upload-')).length, 0);
  const response = await upload('目录/拼图.png', png, 'image/png');
  assert.equal(response.status, 201);
  const metadata = z.object({ ref: z.string(), name: z.string(), mime: z.string(), kind: z.string(), size: z.number(), source: z.string(), saved_at: z.iso.datetime() });
  const a = metadata.parse(await response.json());
  assert.deepEqual([a.name, a.mime, a.kind, a.size, a.source], ['目录拼图.png', 'image/png', 'image', png.length, 'user']);
  const expectedSha = createHash('sha256').update(png).digest('hex');
  assert.equal(store.getArtifact(a.ref)?.file, expectedSha);
  assert.equal(statSync(join(root, expectedSha)).mode & 0o777, 0o600);
  assert.equal(readdirSync(root).filter(f => f.startsWith('.upload-')).length, 0);
  assert.deepEqual(JSON.parse((await ws.next()).payload.toString()), { type: 'asset', channel: 'ch1' });
  const posted = await fetch(`${base}/execute`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'channel.post', arguments: { channel: 'ch1', attachments: [a.ref] } }) });
  assert.equal(posted.status, 200);
  assert.deepEqual(JSON.parse((await ws.next()).payload.toString()), { type: 'message', message: z.object({ result: z.unknown() }).parse(await posted.json()).result });
  assert.deepEqual(JSON.parse((await ws.next()).payload.toString()), { type: 'record', channel: 'ch1', project: 'p' });
  const url = `${base}/assets/${encodeURIComponent(a.ref)}`;
  assert.equal((await fetch(url)).status, 401);
  const get = await fetch(url, { headers: { cookie } });
  assert.equal(get.status, 200);
  assert.match(get.headers.get('content-disposition') ?? '', /^inline; filename\*=UTF-8''/);
  assert.equal(get.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(get.headers.get('cache-control'), 'private, max-age=3600');
  assert.deepEqual(new Uint8Array(await get.arrayBuffer()), png);
  assert.match((await fetch(`${url}?download=1`, { headers: { cookie } })).headers.get('content-disposition') ?? '', /^attachment;/);
  assert.equal((await fetch(`${base}/assets/missing`, { headers: { cookie } })).status, 404);
  const stored = join(root, store.getArtifact(a.ref)!.file);
  const outside = `${root}-outside`;
  t.after(() => rmSync(outside, { force: true }));
  writeFileSync(outside, 'outside');
  unlinkSync(stored);
  symlinkSync(outside, stored);
  assert.equal((await fetch(url, { headers: { cookie } })).status, 404);
  for (const [name, type] of [['page.html', 'text/html'], ['icon.svg', 'image/svg+xml'], ['/', 'text/plain'], ['fake.png', 'text/html']]) {
    const uploaded = metadata.parse(await (await upload(name, '<script>ignored</script>', type)).json());
    assert.equal(uploaded.name, name === '/' ? 'file' : name);
    assert.equal(uploaded.kind, 'file');
    const download = await fetch(`${base}/assets/${encodeURIComponent(uploaded.ref)}`, { headers: { cookie } });
    assert.equal(download.headers.get('content-type'), 'application/octet-stream');
    assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
    assert.match(download.headers.get('content-disposition') ?? '', /^attachment;/);
    assert.equal(await download.text(), '<script>ignored</script>');
  }
});


test('account.clear_quota 仅 Web 用户可用，严格校验并返回清除后的视图', async t => {
  const { daemon, post } = await fixture(t);
  const dir = mkdtempSync(join(tmpdir(), 'octopus-http-quota-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const providers = openProviders(dir);
  providers.repository.save({ id: 'fixture', name: 'Fixture', runtime: 'codex', api: 'responses', auth: 'chatgpt',
    models: ['m'], default_model: 'm', status: 'available', checked_at: null, error: null });
  registerAccountCmds(daemon.register, providers, async () => {});
  markQuotaExhausted(providers.repository, 'fixture', '额度已用完');
  const name = 'account.clear_quota';
  const args = { id: 'fixture' };
  const execute = { name, arguments: args };
  const bearer = { authorization: `Bearer ${daemon.agents.issue('main.ch1.local')}` };
  assert.equal((await post('execute', execute, bearer)).status, 404);
  assert.equal((await post('execute', { name, arguments: { ...args, extra: true } })).status, 400);
  assert.equal((await post('execute', { name, arguments: { id: 'missing' } })).status, 400);
  assert.ok(providers.repository.get('fixture')?.quota_reset_at);
  for (let i = 0; i < 2; i++) {
    const response = await post('execute', execute);
    assert.equal(response.status, 200);
    const { result } = z.object({ result: z.looseObject({ id: z.string() }) }).parse(response.body);
    assert.equal(result.id, 'fixture');
    assert.ok(!Object.keys(result).some(key => key.startsWith('quota_')));
  }
  assert.equal(openProviders(dir).repository.get('fixture')?.quota_reset_at, undefined);
});

test('describe 支持 names 批量查询：按顺序返回、隐藏无权命令、校验上下限并保持单查兼容', async t => {
  const { tool } = await mcpFixture(t);
  const single = await tool('describe', { name: 'test.echo' });
  assert.equal(single.isError, false);
  assert.equal(z.looseObject({ name: z.string() }).parse(JSON.parse(single.text)).name, 'test.echo');

  const batch = await tool('describe', { names: ['test.echo', 'test.fail', 'test.missing'] });
  assert.equal(batch.isError, false);
  const parsed = z.object({
    items: z.array(z.union([
      z.object({ name: z.string(), ok: z.literal(true), command: z.looseObject({ name: z.string(), input_schema: z.record(z.string(), z.unknown()) }) }),
      z.object({ name: z.string(), ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
    ])),
  }).parse(JSON.parse(batch.text));
  assert.equal(parsed.items.length, 3);
  assert.equal(parsed.items[0].ok, true);
  assert.equal(parsed.items[0].name, 'test.echo');
  assert.equal(parsed.items[1].ok, false);
  assert.equal(parsed.items[1].name, 'test.fail');
  assert.equal(parsed.items[1].error.code, 'NOT_FOUND');
  assert.ok(!('command' in parsed.items[1]));
  assert.equal(parsed.items[2].ok, false);
  assert.equal(parsed.items[2].name, 'test.missing');
  assert.equal(parsed.items[2].error.code, 'NOT_FOUND');

  for (const invalid of [
    {},
    { name: 'test.echo', names: ['test.echo'] },
    { names: [] },
    { names: [' '] },
    { names: Array.from({ length: 11 }, (_, i) => `test.c${i}`) },
  ]) {
    const res = await tool('describe', invalid);
    assert.equal(res.isError, true, JSON.stringify(invalid));
    assert.equal(errorBody.parse(JSON.parse(res.text)).error.code, 'INVALID_ARGUMENTS');
  }
});

test('execute_batch parallel 模式：并发执行、混合成败、独立 request_id、审计落库与体积截断', async t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const at = new Date().toISOString();
  store.addProject({ id: 'p1', name: '项目', kind: 'user', auto_run: false, created_at: at });
  store.addChannel({ id: 'ch1', project: 'p1', name: '默认', created_at: at });
  const mailbox = createMailbox({ store });
  const disabled = new Set(['test.disabled']);
  const daemon = await newDaemon(t, { mailbox, enabled: name => !disabled.has(name) });
  let echoCount = 0;
  daemon.register({
    name: 'test.echo', description: '回显', schema: z.object({ text: z.string() }), roles: ['main'], risk: 'internal',
    async execute({ text }) {
      await new Promise(resolve => setImmediate(resolve));
      echoCount++;
      return { text, n: echoCount };
    },
  });
  daemon.register({
    name: 'test.disabled', description: '已停用', schema: z.object({}), roles: ['main'], risk: 'internal',
    execute: () => ({ ok: true }),
  });
  daemon.register({
    name: 'test.admin_only', description: '仅管理员', schema: z.object({}), roles: ['user'], risk: 'internal',
    execute: () => ({ secret: true }),
  });
  daemon.register({
    name: 'test.huge', description: '大输出', schema: z.object({ kb: z.number() }), roles: ['main'], risk: 'internal',
    execute: ({ kb }) => ({ blob: 'x'.repeat(kb * 1024) }),
  });
  const { base } = await listen(t, daemon);
  const caller = 'main.ch1.local';
  const token = daemon.agents.issue(caller);
  const callTool = async (name: string, args: unknown) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const parsed = z.object({ result: z.object({ content: z.array(z.object({ text: z.string() })), isError: z.boolean() }) }).parse(await res.json());
    return { isError: parsed.result.isError, body: JSON.parse(parsed.result.content[0].text) as Record<string, unknown> };
  };

  // 参数与嵌套拦截
  for (const bad of [
    { calls: [] },
    { calls: Array.from({ length: 11 }, () => ({ name: 'test.echo', arguments: { text: 'a' } })) },
    { calls: [{ name: 'execute_batch', arguments: {} }] },
    { calls: [{ name: 'test.echo', arguments: { text: 'a' } }], mode: 'invalid' },
  ]) {
    const res = await callTool('execute_batch', bad);
    assert.equal(res.isError, true, JSON.stringify(bad));
    assert.equal(errorBody.parse(res.body).error.code, 'INVALID_ARGUMENTS');
  }

  // parallel 混合成功、停用、无权与独立 request_id + 审计落库
  const first = await callTool('execute_batch', {
    batch_id: 'b-par-1',
    calls: [
      { name: 'test.echo', arguments: { text: 'one' } },
      { name: 'test.echo', arguments: { text: 'two' }, request_id: 'custom-req-2' },
      { name: 'test.disabled', arguments: {} },
      { name: 'test.admin_only', arguments: {} },
    ],
  });
  assert.equal(first.isError, false);
  const batchRes = z.object({
    mode: z.literal('parallel'),
    batch_id: z.literal('b-par-1'),
    results: z.array(z.looseObject({ index: z.number(), name: z.string(), ok: z.boolean() })),
  }).parse(first.body);
  assert.equal(batchRes.results.length, 4);
  assert.deepEqual(batchRes.results.map(r => [r.index, r.name, r.ok]), [
    [0, 'test.echo', true],
    [1, 'test.echo', true],
    [2, 'test.disabled', false],
    [3, 'test.admin_only', false],
  ]);
  assert.equal(z.object({ code: z.string() }).parse(batchRes.results[2].error).code, 'CMD_DISABLED');
  assert.equal(z.object({ code: z.string() }).parse(batchRes.results[3].error).code, 'NOT_FOUND');
  assert.ok(store.findCall(caller, 'test.echo', 'b-par-1:0'));
  assert.ok(store.findCall(caller, 'test.echo', 'custom-req-2'));

  // 相同 batch_id 重试命中幂等，不重复执行
  const countBefore = echoCount;
  const replay = await callTool('execute_batch', {
    batch_id: 'b-par-1',
    calls: [
      { name: 'test.echo', arguments: { text: 'one' } },
      { name: 'test.echo', arguments: { text: 'two' }, request_id: 'custom-req-2' },
    ],
  });
  assert.equal(replay.isError, false);
  assert.equal(echoCount, countBefore);

  // HTTP /execute_batch 超过 256 KiB 时按尾项优雅截断并保持合法 JSON
  const hugeHttp = await fetch(`${base}/execute_batch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      calls: [
        { name: 'test.echo', arguments: { text: 'keep-me' } },
        { name: 'test.huge', arguments: { kb: 160 } },
        { name: 'test.huge', arguments: { kb: 160 } },
      ],
    }),
  });
  assert.equal(hugeHttp.status, 200);
  const hugeBody = z.object({
    truncated: z.literal(true),
    results: z.array(z.looseObject({ index: z.number(), ok: z.boolean(), truncated: z.boolean().optional() })),
  }).parse(await hugeHttp.json());
  assert.equal(hugeBody.results[0].truncated, undefined);
  assert.equal(hugeBody.results[2].truncated, true);
  assert.ok(!('data' in hugeBody.results[2]));
});

test('execute_batch sequential 模式：遇失败、waiting 审批或 uncertain 立即停止并跳过剩余项', async t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const at = new Date().toISOString();
  store.addProject({ id: 'p1', name: '项目', kind: 'user', auto_run: false, created_at: at });
  store.addChannel({ id: 'ch1', project: 'p1', name: '默认', created_at: at });
  const mailbox = createMailbox({ store });
  const daemon = await newDaemon(t, { mailbox });
  const ran: string[] = [];
  daemon.register({
    name: 'test.step', description: '步骤', schema: z.object({ label: z.string() }), roles: ['main'], risk: 'internal',
    execute({ label }) { ran.push(label); return { label }; },
  });
  daemon.register({
    name: 'test.boom', description: '失败', schema: z.object({}), roles: ['main'], risk: 'internal',
    execute() { ran.push('boom'); throw new CmdError('EXECUTION_FAILED', '模拟失败'); },
  });
  daemon.register({
    name: 'test.uncertain', description: '结果不明', schema: z.object({}), roles: ['main'], risk: 'internal',
    execute() { ran.push('uncertain'); throw new CmdError('EXECUTION_FAILED', '超时不明', { uncertain: true }); },
  });
  daemon.register({
    name: 'test.risky', description: '需审批外部操作', schema: z.object({ action: z.string() }), roles: ['main'], risk: 'external',
    execute({ action }) { ran.push(`risky:${action}`); return { action }; },
  });
  const { base } = await listen(t, daemon);
  const caller = 'main.ch1.local';
  const token = daemon.agents.issue(caller);
  const execBatch = async (body: unknown) => {
    const res = await fetch(`${base}/execute_batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    return z.object({
      mode: z.literal('sequential'),
      batch_id: z.string(),
      results: z.array(z.looseObject({ index: z.number(), name: z.string(), ok: z.boolean() })),
    }).parse(await res.json());
  };

  // 1) 遇失败立即停止，后续项不执行
  const onFail = await execBatch({
    mode: 'sequential',
    calls: [
      { name: 'test.step', arguments: { label: 's1' } },
      { name: 'test.boom', arguments: {} },
      { name: 'test.step', arguments: { label: 'never-after-fail' } },
    ],
  });
  assert.deepEqual(ran, ['s1', 'boom']);
  assert.equal(onFail.results[0].ok, true);
  assert.equal(onFail.results[1].ok, false);
  assert.deepEqual(onFail.results[2], { index: 2, name: 'test.step', ok: false, skipped: true, reason: 'stopped_after_previous' });

  // 2) 遇 uncertain 立即停止，后续项不执行
  ran.length = 0;
  const onUncertain = await execBatch({
    mode: 'sequential',
    calls: [
      { name: 'test.uncertain', arguments: {} },
      { name: 'test.step', arguments: { label: 'never-after-uncertain' } },
    ],
  });
  assert.deepEqual(ran, ['uncertain']);
  assert.equal(onUncertain.results[0].ok, false);
  assert.equal(onUncertain.results[0].state, 'uncertain');
  assert.equal(onUncertain.results[0].uncertain, true);
  assert.deepEqual(onUncertain.results[1], { index: 1, name: 'test.step', ok: false, skipped: true, reason: 'stopped_after_previous' });

  // 3) 遇需用户审批（waiting）立即停止，后续项不执行且不产生审计记录
  ran.length = 0;
  const onWaiting = await execBatch({
    mode: 'sequential',
    batch_id: 'b-seq-wait',
    calls: [
      { name: 'test.step', arguments: { label: 'before-wait' } },
      { name: 'test.risky', arguments: { action: 'deploy' } },
      { name: 'test.step', arguments: { label: 'never-after-wait' } },
    ],
  });
  assert.deepEqual(ran, ['before-wait']);
  assert.equal(onWaiting.results[0].ok, true);
  assert.equal(onWaiting.results[1].ok, false);
  assert.equal(onWaiting.results[1].state, 'waiting');
  assert.equal(store.findCall(caller, 'test.risky', 'b-seq-wait:1')?.state, 'waiting');
  assert.equal(store.findCall(caller, 'test.step', 'b-seq-wait:2'), undefined);
  assert.deepEqual(onWaiting.results[2], { index: 2, name: 'test.step', ok: false, skipped: true, reason: 'stopped_after_previous' });

  // 清理等待中的审批以免悬挂
  daemon.agents.revoke(caller);
});

test('execute_batch 回归：P1-1 审批跨轮存活并可批准认领、P1-2/P1-3 MCP/HTTP 严格预算与一次性凭证禁批量、P1-4 普通查询返回 status waiting 不误触发批次等待', async t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const at = new Date().toISOString();
  store.addProject({ id: 'p1', name: '项目', kind: 'user', auto_run: false, created_at: at });
  store.addChannel({ id: 'ch1', project: 'p1', name: '默认', created_at: at });
  const mailbox = createMailbox({ store });
  const daemon = await newDaemon(t, { mailbox });
  const ran: string[] = [];
  daemon.register({
    name: 'test.step', description: '步骤', schema: z.object({ label: z.string() }), roles: ['main'], risk: 'internal',
    execute({ label }) { ran.push(label); return { label }; },
  });
  daemon.register({
    name: 'test.risky', description: '需审批外部操作', schema: z.object({ action: z.string() }), roles: ['main'], risk: 'external',
    execute({ action }) { ran.push(`risky:${action}`); return { action }; },
  });
  daemon.register({
    name: 'test.huge', description: '大输出', schema: z.object({ kb: z.number() }), roles: ['main'], risk: 'internal',
    execute: ({ kb }) => ({ blob: 'a'.repeat(kb * 1024) }),
  });
  daemon.register({
    name: 'test.huge_err', description: '超大错误', schema: z.object({ kb: z.number() }), roles: ['main'], risk: 'internal',
    execute({ kb }) { throw new CmdError('EXECUTION_FAILED', 'E'.repeat(kb * 1024)); },
  });
  daemon.register({
    name: 'test.status_query', description: '查询状态返回 waiting', schema: z.object({}), roles: ['main'], risk: 'internal',
    execute: () => ({ id: 9, status: 'waiting' }),
  });
  const { base, cookie } = await listen(t, daemon);
  const caller = 'main.ch1.local';
  const postHttp = async (path: string, body: unknown, headers: Record<string, string>) => {
    const res = await fetch(`${base}/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const callMcp = async (token: string, name: string, args: unknown) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const parsed = z.object({ result: z.object({ content: z.array(z.object({ text: z.string() })), isError: z.boolean() }) }).parse(await res.json());
    return { isError: parsed.result.isError, raw: parsed.result.content[0].text };
  };

  // P1-1: 批量触发 waiting 后撤销当前轮令牌，待审批记录仍存活，用户批准后新轮用原 request_id 认领执行一次；显式 drop 仍可作废
  const token1 = daemon.agents.issue(caller);
  const waitRes = await postHttp('execute_batch', {
    mode: 'sequential',
    batch_id: 'b-p1-1',
    calls: [
      { name: 'test.step', arguments: { label: 'before' } },
      { name: 'test.risky', arguments: { action: 'deploy' } },
      { name: 'test.step', arguments: { label: 'skipped-after-wait' } },
    ],
  }, { authorization: `Bearer ${token1}` });
  assert.equal(waitRes.status, 200);
  const waitParsed = z.object({
    results: z.array(z.looseObject({ index: z.number(), name: z.string(), ok: z.boolean(), state: z.string().optional(), request_id: z.string().optional() })),
  }).parse(waitRes.body);
  assert.equal(waitParsed.results[1].state, 'waiting');
  assert.equal(waitParsed.results[1].request_id, 'b-p1-1:1');
  const approvalId = z.object({ id: z.number(), request_id: z.literal('b-p1-1:1') }).parse(waitParsed.results[1].data).id;

  // 模拟发起轮正常结束并撤销令牌
  daemon.agents.revoke(caller);
  assert.equal(store.get(approvalId)?.state, 'waiting');
  assert.equal(store.get(approvalId)?.authorization, null);
  const listed = await postHttp('execute', { name: 'approval.list', arguments: {} }, { cookie });
  assert.equal(listed.status, 200);
  assert.ok(z.object({ result: z.object({ approvals: z.array(z.object({ id: z.number() })) }) }).parse(listed.body).result.approvals.some(a => a.id === approvalId));

  // 用户在 UI 批准后，新轮用同一 request_id 认领并执行一次
  const decided = await postHttp('execute', { name: 'approval.decide', arguments: { id: approvalId, decision: 'once' } }, { cookie });
  assert.equal(decided.status, 200);
  assert.equal(store.get(approvalId)?.authorization, 'once');
  const token2 = daemon.agents.issue(caller);
  const claimed = await postHttp('execute', { name: 'test.risky', arguments: { action: 'deploy' }, request_id: 'b-p1-1:1' }, { authorization: `Bearer ${token2}` });
  assert.equal(claimed.status, 200);
  assert.deepEqual(claimed.body, { result: { action: 'deploy' } });
  assert.deepEqual(ran, ['before', 'risky:deploy']);

  // 显式停止/中断（dropApprovals）仍能作废已解绑的待审批项
  const wait2 = await postHttp('execute_batch', {
    batch_id: 'b-p1-drop',
    calls: [{ name: 'test.risky', arguments: { action: 'drop-me' } }],
  }, { authorization: `Bearer ${token2}` });
  const dropId = z.object({ results: z.array(z.object({ data: z.object({ id: z.number() }) })) }).parse(wait2.body).results[0].data.id;
  daemon.agents.revoke(caller);
  assert.equal(store.get(dropId)?.state, 'waiting');
  store.transaction(() => mailbox.dropApprovals({ from: caller }))();
  assert.equal(store.get(dropId)?.outcome, 'expired');

  // P1-2: MCP 批量包含 >64 KiB 单项数据时结构化裁剪，不超 48,000 字符且可正常 JSON.parse
  const token3 = daemon.agents.issue(caller);
  const mcpBig = await callMcp(token3, 'execute_batch', {
    batch_id: 'b-mcp-big',
    calls: [
      { name: 'test.step', arguments: { label: 'small' } },
      { name: 'test.huge', arguments: { kb: 70 } },
    ],
  });
  assert.equal(mcpBig.isError, false);
  assert.ok(mcpBig.raw.length <= 48_000, `length=${mcpBig.raw.length}`);
  const mcpBigJson = z.object({
    batch_id: z.literal('b-mcp-big'),
    truncated: z.literal(true),
    results: z.array(z.looseObject({ index: z.number(), name: z.string(), request_id: z.string(), ok: z.boolean(), truncated: z.boolean().optional() })),
  }).parse(JSON.parse(mcpBig.raw));
  assert.equal(mcpBigJson.results[0].truncated, undefined);
  assert.equal(mcpBigJson.results[1].truncated, true);
  assert.ok(!('data' in mcpBigJson.results[1]));

  // P1-3: 超长 batch_id/request_id 被拒、超大 error 消息被结构化限长、一次性签发命令禁止批量执行
  for (const bad of [
    { batch_id: 'x'.repeat(129), calls: [{ name: 'test.step', arguments: { label: 'a' } }] },
    { calls: [{ name: 'test.step', arguments: { label: 'a' }, request_id: 'r'.repeat(201) }] },
    { calls: [{ name: 'test.step', arguments: { label: 'no-run' } }, { name: 'account.token_issue', arguments: {} }] },
    { calls: [{ name: 'event.ingest_key_issue', arguments: {} }] },
    { calls: [{ name: 'token.grant_issue', arguments: {} }] },
  ]) {
    const res = await callMcp(token3, 'execute_batch', bad);
    assert.equal(res.isError, true, JSON.stringify(bad));
    assert.equal(errorBody.parse(JSON.parse(res.raw)).error.code, 'INVALID_ARGUMENTS');
  }
  assert.ok(!ran.includes('no-run'));

  const mcpHugeErr = await callMcp(token3, 'execute_batch', {
    batch_id: 'b-huge-err',
    calls: [{ name: 'test.huge_err', arguments: { kb: 60 } }],
  });
  assert.equal(mcpHugeErr.isError, false);
  assert.ok(mcpHugeErr.raw.length <= 48_000, `length=${mcpHugeErr.raw.length}`);
  const hugeErrJson = z.object({
    truncated: z.literal(true),
    results: z.array(z.object({ ok: z.literal(false), truncated: z.literal(true), error: z.object({ code: z.string(), message: z.string() }) })),
  }).parse(JSON.parse(mcpHugeErr.raw));
  assert.ok(hugeErrJson.results[0].error.message.length <= 200);

  // P1-4: 普通查询返回 status: 'waiting' 保持 ok: true 且继续 sequential
  ran.length = 0;
  const querySeq = await postHttp('execute_batch', {
    mode: 'sequential',
    calls: [
      { name: 'test.status_query', arguments: {} },
      { name: 'test.step', arguments: { label: 'after-query-waiting' } },
    ],
  }, { authorization: `Bearer ${token3}` });
  assert.equal(querySeq.status, 200);
  const queryParsed = z.object({
    results: z.array(z.looseObject({ index: z.number(), name: z.string(), ok: z.boolean(), state: z.string().optional() })),
  }).parse(querySeq.body);
  assert.equal(queryParsed.results[0].ok, true);
  assert.equal(queryParsed.results[0].state, undefined);
  assert.equal(queryParsed.results[1].ok, true);
  assert.deepEqual(ran, ['after-query-waiting']);
});

test('POST /assets 流式上传动态上限、413 临时文件清理、断连清理、去重与 0 字节流式下载', { timeout: 10000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'octopus-http-stream-assets-'));
  const store = openStore(':memory:');
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const created_at = '2026-12-18T00:00:00.000Z';
  store.addProject({ id: 'p', name: 'p', kind: 'user', auto_run: false, created_at });
  store.addChannel({ id: 'ch1', name: 'c', project: 'p', created_at });
  const daemon = await newDaemon(t, { assets: { root, store }, maxUploadBytes: () => getMaxUploadBytes(store), mailbox: createMailbox({ store }) });
  registerSystemCmds(daemon.register, { version: null, started_at: created_at }, { store });
  t.after(() => daemon.sockets.closeAll());
  const { base, cookie } = await listen(t, daemon);

  // 通过 system.config_update 实时调整上限为 1 MiB（免重启生效）
  const setRes = await fetch(`${base}/execute`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'system.config_update', arguments: { max_upload_mb: 1 } }),
  });
  assert.equal(setRes.status, 200);

  // 1) Chunked 流式上传超 1 MiB -> 返回 413 且无残留 .upload-* 文件
  const streamed413 = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
    const req = httpRequest(`${base}/assets?channel=ch1&name=over.bin`, { method: 'POST', headers: { cookie, 'transfer-encoding': 'chunked' } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.write(Buffer.alloc(1024 * 1024));
    req.end(Buffer.from([1]));
  });
  assert.equal(streamed413.status, 413);
  assert.match(streamed413.body, /1 MiB/);
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(readdirSync(root).filter(f => f.startsWith('.upload-')), []);

  // 2) 客户端中途断开连接 -> 清理 .upload-* 临时文件
  await new Promise<void>(resolve => {
    const req = httpRequest(`${base}/assets?channel=ch1&name=aborted.bin`, { method: 'POST', headers: { cookie, 'content-length': String(512 * 1024) } });
    req.on('error', () => resolve());
    req.write(Buffer.alloc(64 * 1024, 0xab));
    setTimeout(() => { req.destroy(); resolve(); }, 30);
  });
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(readdirSync(root).filter(f => f.startsWith('.upload-')), []);

  // 3) 合法流式上传 + 重复内容去重 + 流式下载校验（含 0 字节文件）
  const payload = Buffer.alloc(200 * 1024, 0x5a);
  const sha = createHash('sha256').update(payload).digest('hex');
  const up1 = await fetch(`${base}/assets?channel=ch1&name=a.bin`, { method: 'POST', headers: { cookie, 'content-type': 'application/octet-stream' }, body: payload });
  assert.equal(up1.status, 201);
  const a1 = z.object({ ref: z.string(), size: z.number() }).parse(await up1.json());
  const up2 = await fetch(`${base}/assets?channel=ch1&name=b.bin`, { method: 'POST', headers: { cookie, 'content-type': 'application/octet-stream' }, body: payload });
  assert.equal(up2.status, 201);
  const a2 = z.object({ ref: z.string(), size: z.number() }).parse(await up2.json());
  assert.notEqual(a1.ref, a2.ref);
  assert.equal(store.getArtifact(a1.ref)?.file, sha);
  assert.equal(store.getArtifact(a2.ref)?.file, sha);
  assert.deepEqual(readdirSync(root).filter(f => f.startsWith('.upload-')), []);

  const dl = await fetch(`${base}/assets/${encodeURIComponent(a1.ref)}`, { headers: { cookie } });
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-length'), String(payload.length));
  assert.deepEqual(Buffer.from(await dl.arrayBuffer()), payload);

  const upEmpty = await fetch(`${base}/assets?channel=ch1&name=empty.txt`, { method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body: new Uint8Array(0) });
  assert.equal(upEmpty.status, 201);
  const emptyAsset = z.object({ ref: z.string(), size: z.number() }).parse(await upEmpty.json());
  assert.equal(emptyAsset.size, 0);
  const dlEmpty = await fetch(`${base}/assets/${encodeURIComponent(emptyAsset.ref)}`, { headers: { cookie } });
  assert.equal(dlEmpty.status, 200);
  assert.equal(dlEmpty.headers.get('content-length'), '0');
  assert.equal((await dlEmpty.arrayBuffer()).byteLength, 0);
});

test('P1 #2：streamUploadToTemp 在 request end 后写流落盘失败（ENOSPC/EIO）时干净拒绝且不泄漏 .upload-* 临时文件', { timeout: 5000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'octopus-stream-flush-err-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  for (const [label, asyncFail, code] of [
    ['异步落盘失败 ENOSPC', true, 'ENOSPC'],
    ['同步落盘失败 EIO', false, 'EIO'],
  ] as const) {
    const req = Object.assign(new PassThrough(), { headers: {} as Record<string, string>, complete: false });
    let createdTemp = '';
    const upload = streamUploadToTemp(req, root, 1024 * 1024, tempPath => {
      createdTemp = tempPath;
      writeFileSync(tempPath, 'partial');
      return new Writable({
        write(_chunk, _enc, cb) { cb(); },
        final(cb) {
          const err = Object.assign(new Error(`flush failed: ${code}`), { code });
          if (asyncFail) setTimeout(() => cb(err), 15);
          else cb(err);
        },
      });
    });

    req.write(Buffer.from('hello world'));
    req.complete = true;
    req.end();

    await assert.rejects(upload, { code }, label);
    assert.ok(createdTemp.includes('.upload-'), label);
    assert.deepEqual(readdirSync(root).filter(f => f.startsWith('.upload-')), [], `${label} 不应残留临时文件`);
  }
});
