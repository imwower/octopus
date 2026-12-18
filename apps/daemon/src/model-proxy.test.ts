import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProviders } from './ai-provider.ts';
import { createAuth, openPasswords } from './auth.ts';
import { createDaemon } from './index.ts';
import { createModelProxy, type ProxyFailure } from './model-proxy.ts';

const MAIN = 'main.ch1.local';

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

// 假的提供商：记下收到的请求，先回第一段，等 release 后再回第二段，看出响应是边收边转的。
async function upstream(t: TestContext) {
  const seen: { url?: string; headers?: IncomingHttpHeaders; body?: string; closed?: boolean } = {};
  let release = () => {};
  const released = new Promise<void>(resolve => { release = resolve; });
  const server = createServer(async (request, response) => {
    let body = '';
    // 代理中止转发时这里读到一半会出错，不能和被测代码的错误混在一起。
    try { for await (const chunk of request) body += chunk; } catch { return; }
    Object.assign(seen, { url: request.url, headers: request.headers, body });
    response.once('close', () => { seen.closed = !response.writableFinished; });
    if (request.url?.endsWith('/count_tokens')) {
      response.writeHead(400, { 'content-type': 'application/json' });
      return void response.end('{"error":"invalid request"}');
    }
    if (request.url?.includes('limit')) {
      response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3' });
      return void response.end('{"error":"slow down"}');
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: one\n\n');
    await released;
    response.end('data: two\n\n');
  });
  return { base: await listen(t, server), seen, release };
}

async function setup(t: TestContext, failureFor?: Parameters<typeof createModelProxy>[0]['failureFor']) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-proxy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const up = await upstream(t);
  const providers = openProviders(dir);
  const common = { models: ['m1'], default_model: 'm1', status: 'unchecked' as const, checked_at: null, error: null };
  providers.repository.save({ id: 'prov', name: '中转', runtime: 'claude', api: 'anthropic', auth: 'api_key', base_url: `${up.base}/anthropic/`, ...common });
  providers.repository.save({ id: 'other', name: '别的', runtime: 'claude', api: 'anthropic', auth: 'api_key', base_url: `${up.base}/other`, ...common });
  providers.repository.save({ id: 'acct', name: '账号登录', runtime: 'claude', api: 'anthropic', auth: 'oauth', ...common });
  providers.keys.write('prov', 'real-key');
  providers.keys.write('other', 'other-key');
  const inTurn = new Map<string, string>([[MAIN, 'prov']]);
  const passwords = openPasswords(dir);
  await passwords.set('test-password');
  const daemon = createDaemon({
    auth: createAuth({ passwords }),
    modelProxy: createModelProxy({ repository: providers.repository, keys: providers.keys, providerOf: caller => inTurn.get(caller), failureFor }),
  });
  const base = await listen(t, daemon.server);
  const login = await fetch(`${base}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: 'admin', password: 'test-password' }) });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  return { base, daemon, up, inTurn, cookie, dir, providers, token: daemon.agents.issue(MAIN) };
}

const message = JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: '你好' }], stream: true });

test('本轮令牌换成真实 key 转发到提供商地址，请求体和其他头原样，响应边收边转', async t => {
  const { base, up, token } = await setup(t);
  const response = await fetch(`${base}/ai/prov/v1/messages?beta=true`, {
    method: 'POST', body: message,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': token },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  // 第二段要等 release，这里先收到第一段：没有等整个响应结束才转。
  let text = '';
  while (!text.includes('one')) {
    const { value, done } = await reader.read();
    assert.ok(!done);
    text += decoder.decode(value, { stream: true });
  }
  up.release();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  assert.equal(text, 'data: one\n\ndata: two\n\n');
  assert.equal(up.seen.url, '/anthropic/v1/messages?beta=true');
  assert.equal(up.seen.headers?.authorization, 'Bearer real-key');
  assert.equal(up.seen.headers?.['x-api-key'], 'real-key');
  assert.equal(up.seen.headers?.['anthropic-version'], '2023-06-01');
  assert.equal(up.seen.body, message);
  assert.ok(!JSON.stringify(up.seen).includes(token));
});

test('base_url 以 /v1 结尾时转发 /v1/messages 不重复拼接 /v1', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-proxy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const up = await upstream(t);
  const providers = openProviders(dir);
  providers.repository.save({
    id: 'prov-v1', name: 'V1', runtime: 'claude', api: 'anthropic', auth: 'api_key',
    base_url: `${up.base}/anthropic/v1`, models: ['m1'], default_model: 'm1', status: 'unchecked', checked_at: null, error: null,
  });
  providers.keys.write('prov-v1', 'v1-key');
  const passwords = openPasswords(dir);
  await passwords.set('test-password');
  const daemon = createDaemon({
    auth: createAuth({ passwords }),
    modelProxy: createModelProxy({ repository: providers.repository, keys: providers.keys, providerOf: () => 'prov-v1' }),
  });
  const base = await listen(t, daemon.server);
  up.release();
  const response = await fetch(`${base}/ai/prov-v1/v1/messages?beta=true`, {
    method: 'POST', body: message, headers: { authorization: `Bearer ${daemon.agents.issue(MAIN)}` },
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(up.seen.url, '/anthropic/v1/messages?beta=true');
  assert.equal(up.seen.headers?.authorization, 'Bearer v1-key');
  assert.equal(up.seen.headers?.['x-api-key'], 'v1-key');
});

test('提供商的错误原样回给 CLI', async t => {
  const { base, token } = await setup(t);
  const response = await fetch(`${base}/ai/prov/limit`, { method: 'POST', body: '{}', headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '3');
  assert.equal(await response.text(), '{"error":"slow down"}');
});

test('只认本轮的 Agent 令牌，只能用这一轮的提供商', async t => {
  const { base, daemon, up, inTurn, cookie, token } = await setup(t);
  const post = (path: string, headers: Record<string, string>) => fetch(`${base}${path}`, { method: 'POST', body: message, headers });
  assert.equal((await post('/ai/prov/v1/messages', {})).status, 401);
  assert.equal((await post('/ai/prov/v1/messages', { cookie })).status, 401);
  assert.equal((await post('/ai/prov/v1/messages', { authorization: 'Bearer not-a-token' })).status, 401);
  // 别的提供商、不存在的提供商、不在轮内
  assert.equal((await post('/ai/other/v1/messages', { authorization: `Bearer ${token}` })).status, 403);
  assert.equal((await post('/ai/none/v1/messages', { authorization: `Bearer ${token}` })).status, 403);
  inTurn.delete(MAIN);
  assert.equal((await post('/ai/prov/v1/messages', { authorization: `Bearer ${token}` })).status, 403);
  // 账号登录的提供商不经代理，即使是这一轮的提供商
  inTurn.set(MAIN, 'acct');
  assert.equal((await post('/ai/acct/v1/messages', { authorization: `Bearer ${token}` })).status, 403);
  inTurn.set(MAIN, 'prov');
  daemon.agents.revoke(MAIN);
  assert.equal((await post('/ai/prov/v1/messages', { authorization: `Bearer ${token}` })).status, 401);
  assert.equal(up.seen.url, undefined);
});

test('令牌作废时断开正在转发的请求', async t => {
  const { base, daemon, up, token } = await setup(t);
  const response = await fetch(`${base}/ai/prov/v1/messages`, { method: 'POST', body: message, headers: { authorization: `Bearer ${token}` } });
  assert.ok(response.body);
  const reader = response.body.getReader();
  await reader.read();
  daemon.agents.revoke(MAIN);
  await assert.rejects(async () => { for (;;) if ((await reader.read()).done) break; });
  for (let i = 0; i < 50 && up.seen.closed === undefined; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(up.seen.closed, true);
  up.release();
});

test('连不上提供商时回 502，不带地址', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-proxy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const providers = openProviders(dir);
  providers.repository.save({ id: 'prov', name: '中转', runtime: 'claude', api: 'anthropic', auth: 'api_key', base_url: 'http://127.0.0.1:1', models: ['m1'], default_model: 'm1', status: 'unchecked', checked_at: null, error: null });
  providers.keys.write('prov', 'real-key');
  const passwords = openPasswords(dir);
  await passwords.set('test-password');
  const daemon = createDaemon({ auth: createAuth({ passwords }), modelProxy: createModelProxy({ repository: providers.repository, keys: providers.keys, providerOf: () => 'prov' }) });
  const base = await listen(t, daemon.server);
  const response = await fetch(`${base}/ai/prov/v1/messages`, { method: 'POST', body: message, headers: { authorization: `Bearer ${daemon.agents.issue(MAIN)}` } });
  assert.equal(response.status, 502);
  const text = await response.text();
  assert.ok(!text.includes('127.0.0.1'));
});

test('请求体没传完就断开或令牌作废，daemon 不受影响', async t => {
  const { base, daemon, up, token } = await setup(t);
  for (const end of ['disconnect', 'revoke']) {
    const request = httpRequest(`${base}/ai/prov/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-length': '1000' } });
    request.on('error', () => {});
    request.write('partial');
    await new Promise(resolve => setTimeout(resolve, 100));
    if (end === 'revoke') daemon.agents.revoke(MAIN);
    request.destroy();
    // 未处理的 Promise 拒绝会让这个测试失败。
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  up.release();
});

test('请求路径出不了提供商地址的前缀', async t => {
  const { base, up, token } = await setup(t);
  const { port } = new URL(base);
  for (const path of ['/../admin', '/%2e%2e/admin', '/\\..\\..\\admin', '/..%2fadmin', '/%252e%252e/admin', '/v1/./x', '//admin']) {
    // fetch 会先规范化路径，所以用 http.request 原样发。
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port, path: `/ai/prov${path}`, method: 'GET', headers: { authorization: `Bearer ${token}` } }, response => { response.resume(); resolve(response.statusCode); });
      request.on('error', reject);
      request.setTimeout(2000, () => request.destroy(new Error(`没有拒绝 ${path}`)));
      request.end();
    });
    assert.equal(status, 403, path);
  }
  assert.equal(up.seen.url, undefined);
});


test('同轮消息请求成功后清除先前的辅助请求失败', async t => {
  const failures: (ProxyFailure | undefined)[] = [];
  const { base, up, token } = await setup(t, () => failure => failures.push(failure));
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const count = await fetch(`${base}/ai/prov/v1/messages/count_tokens`, { method: 'POST', body: message, headers });
  assert.equal(count.status, 400);
  await count.text();
  assert.equal(failures.at(-1)?.status, 400);
  up.release();
  const success = await fetch(`${base}/ai/prov/v1/messages`, { method: 'POST', body: message, headers });
  assert.equal(success.status, 200);
  await success.text();
  assert.equal(failures.length, 2);
  assert.equal(failures.at(-1), undefined);
});


test('模型代理下一次请求即读取更新的地址和密钥，密钥删除后不再转发', async t => {
  const { base, up, dir, providers, token } = await setup(t);
  up.release();
  const call = async () => {
    const reply = await fetch(`${base}/ai/prov/v1/messages`, {
      method: 'POST', body: message, headers: { authorization: `Bearer ${token}` },
    });
    await reply.text();
    return reply.status;
  };
  assert.equal(await call(), 200);
  const provider = providers.repository.get('prov');
  assert.ok(provider?.auth === 'api_key');
  providers.repository.save({ ...provider, base_url: `${up.base}/changed` });
  writeFileSync(join(dir, 'ai-provider-keys', 'prov'), 'second-key');
  assert.equal(await call(), 200);
  assert.equal(up.seen.url, '/changed/v1/messages');
  assert.equal(up.seen.headers?.authorization, 'Bearer second-key');
  providers.keys.write('prov', 'third-key');
  assert.equal(await call(), 200);
  assert.equal(up.seen.headers?.authorization, 'Bearer third-key');
  rmSync(join(dir, 'ai-provider-keys', 'prov'));
  assert.equal(await call(), 502);
});

test('上游建连或首响应头超时按 proxy_unreachable 快速失败，已收到响应头的慢速流不被截断', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-proxy-timeout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = createServer((req, res) => {
    if (req.url?.includes('/hang-headers')) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: start\n\n');
    setTimeout(() => { res.end('data: end\n\n'); }, 150).unref();
  });
  const baseUp = await listen(t, server);
  const providers = openProviders(dir);
  providers.repository.save({
    id: 'prov', name: '中转', runtime: 'claude', api: 'anthropic', auth: 'api_key',
    base_url: baseUp, models: ['m1'], default_model: 'm1', status: 'unchecked', checked_at: null, error: null,
  });
  providers.keys.write('prov', 'real-key');
  const recorded: Array<ProxyFailure | undefined> = [];
  const passwords = openPasswords(dir);
  await passwords.set('test-password');
  const daemon = createDaemon({
    auth: createAuth({ passwords }),
    modelProxy: createModelProxy({
      repository: providers.repository, keys: providers.keys,
      providerOf: caller => (caller === MAIN ? 'prov' : undefined),
      failureFor: () => failure => recorded.push(failure),
      connectTimeoutMs: 60,
    }),
  });
  const base = await listen(t, daemon.server);
  const token = daemon.agents.issue(MAIN);

  const started = Date.now();
  const hung = await fetch(`${base}/ai/prov/hang-headers`, {
    method: 'POST', body: message, headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(hung.status, 502);
  assert.ok(Date.now() - started < 2_000, '应在上游响应头超时内快速失败');
  assert.equal(recorded.at(-1)?.code, 'proxy_unreachable');

  const slowStream = await fetch(`${base}/ai/prov/slow-stream`, {
    method: 'POST', body: message, headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(slowStream.status, 200);
  assert.equal(await slowStream.text(), 'data: start\n\ndata: end\n\n');
});
