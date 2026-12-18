import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { CmdError, type ExecuteResult } from '@octopus/catalog';
import { createAuth, openPasswords } from './auth.ts';
import { createConnectors, registerConnectors, validateAppSchema } from './connector.ts';
import { credentialReader, openCredentialSecrets, redactCredentialArgs, registerCredentialCmds } from './credential.ts';
import { createCredentialRefresher } from './credential-refresh.ts';
import { createHttpConnector, credentialAuth, openApiCmds, openApiOptionsSchema } from './http-connector.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { createTurns } from './runner.ts';
import { createApps } from './apps.ts';
import { openStore } from './store.ts';
import { createWsTransport } from './ws-transport.ts';
import { enlistAgent } from './worker.ts';
import { failed, ok } from './testing.ts';

const USER = 'user:admin';
// grants、targets 都是 *：用全部程序和 main 看得到的全部目标（项目 p1 所选服务的凭证）。
const W1 = 'w1.ch1.local';
const AT = '2026-11-13T10:00:00.000Z';
// 测试用的假令牌和请求头值：要发到假服务，但不能出现在库、执行记录和返回里。
const TOKEN = 'FAKE-HTTP-TOKEN-0012';
const HEADER = 'FAKE-HTTP-HEADER-0012';
// 带 / 的假令牌：对方回显时可以写成 \/ 或 \uXXXX。
const SLASH_TOKEN = 'FAKE/HTTP/TOKEN-0013';
const PRIVATE_KEY = '-----BEGIN TEST KEY-----\nsynthetic-key-material-0abc\n-----END TEST KEY-----';
const WORKSPACE_TOKEN = 'synthetic-workspace-token-0123456789';
const WORKSPACE_KEY = 'ce06ca9d5d336a0b00d03282';
const MIB2 = 2 * 1024 * 1024;
const SIGNED = 'https://example.test/download?X-Amz-Signature=synthetic-signed-secret';
const GIT_FAILURE = {
  exit_code: 1, stdout: `准备合并 ${TOKEN} ${HEADER}`,
  stderr: `合并冲突 ${SIGNED}\nAuthorization: Bearer synthetic-upstream-auth\n-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic-upstream-key\n-----END OPENSSH PRIVATE KEY-----`,
  detail: 'IGNORED-INTERNAL-FIELD',
};
const GIT_DENIED = { error: `仓库不在当前应用允许范围内 ${SIGNED} password="synthetic upstream password"` };
const assertNoUpstreamSecret = (output: unknown) => assert.doesNotMatch(JSON.stringify(output),
  /FAKE-HTTP-(?:TOKEN|HEADER)|example\.test|synthetic-(?:signed|upstream)-|synthetic upstream password|PRIVATE KEY|IGNORED-INTERNAL-FIELD/);


const order = (id: string) => ({ id, status: 'open' });
const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string' } };
// 假服务的接口文档：常见写法（operationId 驼峰或带 -、$ref 到 components 的参数和 schema、路径级参数），
// 加上不支持的操作（请求体不是 JSON、必填的请求头参数）和没有 operationId 的 HEAD。
const OPENAPI = {
  openapi: '3.0.3',
  info: { title: 'shop', version: '1' },
  security: [{ bearerAuth: [] }],
  paths: {
    '/orders': {
      get: { operationId: 'listOrders', summary: '列出订单', parameters: [{ name: 'status', in: 'query', schema: { type: 'string', enum: ['open', 'closed'] } }, { name: 'X-Trace', in: 'header' }] },
    },
    '/orders/{id}': { parameters: [{ $ref: '#/components/parameters/OrderId' }], get: { operationId: 'getOrder', summary: '查一个订单' } },
    '/orders/{id}/cancel': {
      parameters: [idParam],
      post: { operationId: 'cancel-order', summary: '取消订单', requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Cancel' } } } } },
    },
    '/orders/all': { get: { operationId: 'list_orders', summary: '同名' } },
    '/upload': { post: { operationId: 'upload', summary: '上传', requestBody: { content: { 'multipart/form-data': { schema: { type: 'object' } } } } } },
    '/secure': { get: { operationId: 'secure', summary: '要请求头', parameters: [{ name: 'X-Sign', in: 'header', required: true }] } },
    '/ping': { head: { summary: '探活' } },
  },
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
    parameters: { OrderId: idParam },
    schemas: { Cancel: { type: 'object', properties: { reason: { $ref: '#/components/schemas/Reason' } }, required: ['reason'] }, Reason: { type: 'string', enum: ['dup', 'other'] } },
  },
};

type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: string };

// 本机假 HTTP 服务（端口 0，只监听 127.0.0.1），记下收到的每个请求。/api 是凭证地址的路径。
const WS_CONFIG = { path: '/ws', protocol: 'octopus-http-ws-v1' } as const;

async function fakeApi(t: TestContext) {
  const seen: Seen[] = [];
  const oversizedClosed = Promise.withResolvers<void>();
  const json = (res: import('node:http').ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      const url = new URL(req.url ?? '/', 'http://x');
      const route = `${req.method} ${url.pathname}`;
      if (route === 'GET /api/openapi.json') return json(res, 200, OPENAPI);
      if (route === 'GET /api/ws-openapi.json') return json(res, 200, {
        ...OPENAPI, 'x-octopus': { ws: WS_CONFIG, options_schema: {
          auth: { mode: 'optional', types: ['token', 'password', 'headers'] },
          fields: [
            { name: 'base_url', label: '服务地址', type: 'url', required: true },
            { name: 'repos', label: '允许仓库', type: 'list' },
          ],
        } }, security: [{ bearerAuth: [] }, { keyAuth: [] }],
        components: { ...OPENAPI.components, securitySchemes: { ...OPENAPI.components.securitySchemes, keyAuth: { type: 'apiKey', in: 'header' } } },
      });
      if (route === 'GET /api/workspace-openapi.json') return json(res, 200, {
        openapi: '3.1.0', info: { title: 'git', version: '1.0.0' },
        'x-octopus': { workspace: true, ws: WS_CONFIG, options_schema: {
          auth: { mode: 'optional', types: ['key', 'headers'] },
          fields: [
            { name: 'base_url', label: '服务地址', type: 'url', required: true },
            { name: 'repos', label: '允许仓库', type: 'list' },
          ],
        } },
        paths: { '/workspace-echo': { get: { operationId: 'status', summary: '查看状态' } } },
      });
      if (route === 'GET /api/workspace-echo') return json(res, 200, {
        secret: req.headers['x-octopus-auth-key'] ? PRIVATE_KEY : undefined,
        encoded: req.headers['x-octopus-auth-key'],
        workspace: req.headers['x-octopus-workspace'], token: req.headers['x-octopus-workspace-token'],
      });
      if (route === 'GET /api/public-openapi.json') {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        return json(res, 200, {
          openapi: '3.0.3', info: { title: 'public', version: '1' },
          servers: [{ url: `http://127.0.0.1:${port}/api` }],
          paths: { '/orders': { get: { operationId: 'listOrders', summary: '列出订单', parameters: [{ name: 'status', in: 'query', schema: { type: 'string' } }] } } },
        });
      }
      if (route === 'GET /api/bad-schema.json') {
        return json(res, 200, {
          openapi: '3.0.3', info: { title: 'bad', version: '1' },
          'x-octopus-service-schema': { auth: { mode: 'required', types: ['ssh'] }, fields: [] },
          paths: { '/orders': { get: { operationId: 'listOrders', summary: '列出订单' } } },
        });
      }
      // 501 个操作的接口文档
      if (route === 'GET /api/huge.json') return json(res, 200, { openapi: '3.0.3', paths: Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`/p${i}`, { get: {} }])) });
      // 把收到的令牌和请求头原样回显
      if (route === 'GET /api/echo') return json(res, 200, { auth: req.headers.authorization, key: req.headers['x-api-key'], note: `key=${String(req.headers['x-api-key'])}` });
      // 回显令牌，一处把 / 写成 \/，一处每个字符都写成 \uXXXX
      if (route === 'GET /api/echo-short') return json(res, 200, {
        auth: req.headers.authorization, token: 't0k', [String(req.headers['x-api-key'])]: req.headers['x-api-key'],
        'x-api-version': req.headers['x-api-version'], public: { id: '2', note: 't0kyo in public text', count: 2 },
      });
      if (route === 'GET /api/echo-short.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        return void res.end(`Authorization: ${req.headers.authorization}\nX-Api-Key: ${req.headers['x-api-key']}\nX-Api-Version: ${req.headers['x-api-version']}\npublic 2`);
      }
      if (route === 'GET /api/echo-escaped') {
        const auth = String(req.headers.authorization);
        const slash = JSON.stringify(auth).replaceAll('/', '\\/');
        const escaped = `"${[...auth].map(c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')}"`;
        res.writeHead(200, { 'content-type': 'application/json' });
        return void res.end(`{"slash":${slash},"escaped":${escaped}}`);
      }
      if (route === 'GET /api/echo.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        return void res.end(`${req.headers.authorization} ${String(req.headers['x-api-key'])}`);
      }
      if (route === 'GET /api/orders' || route === 'GET /api/orders/all') return json(res, 200, [order('o1')]);
      if (route === 'HEAD /api/ping') return void res.writeHead(204).end();
      if (req.method === 'GET' && url.pathname.startsWith('/api/orders/')) return json(res, 200, order(decodeURIComponent(url.pathname.slice('/api/orders/'.length))));
      if (req.method === 'POST' && /^\/api\/orders\/[^/]+\/cancel$/.test(url.pathname)) return json(res, 200, { cancelled: true });
      if (route === 'POST /api/notes') return json(res, 201, { saved: JSON.parse(body) });
      if (url.pathname === '/api/moved') return void res.writeHead(302, { location: '/api/orders' }).end();
      if (url.pathname === '/api/away') return void res.writeHead(302, { location: `http://localhost:${port}/api/orders` }).end();
      if (url.pathname === '/api/slow') return;
      if (route === 'GET /api/git-failed') return json(res, 422, GIT_FAILURE);
      if (route === 'GET /api/git-denied') return json(res, 403, GIT_DENIED);
      if (route === 'GET /api/git-long') return json(res, 409, { error: '冲突'.repeat(500) });
      if (route === 'GET /api/git-oversized') {
        res.once('close', oversizedClosed.resolve);
        res.writeHead(422, { 'content-type': 'application/json' });
        return void res.write(`{"error":"${'大'.repeat(6 * 1024)}`);
      }
      if (route === 'GET /api/git-plain') return void res.writeHead(403, { 'content-type': 'text/plain' }).end(JSON.stringify(GIT_DENIED));
      if (route === 'GET /api/git-broken') return void res.writeHead(403, { 'content-type': 'application/json' }).end(Buffer.of(0xff));
      if (route === 'GET /api/big') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        return void res.end(Buffer.alloc(MIB2 + 1, 'a'));
      }
      if (route === 'GET /api/text') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        return void res.end('纯文本');
      }
      json(res, 404, { error: 'not here', echo: 'BODY-SHOULD-NOT-LEAK' });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  const port = address.port;
  return { seen, port, server, oversizedClosed: oversizedClosed.promise };
}

async function world(t: TestContext, timeoutMs = 300, workspace?: (origin: string) => Pick<Parameters<typeof createHttpConnector>[0], 'ensureWorkspace' | 'workspaceAuth'>) {
  const api = await fakeApi(t);
  const dir = mkdtempSync(join(tmpdir(), 'octopus-http-'));
  const db = join(dir, 'octopus.sqlite');
  const store = openStore(db);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'ch1', created_at: AT });
  enlistAgent(store, W1, { grants: ['*'], targets: ['*'] });
  const secrets = openCredentialSecrets(dir);
  const http = createHttpConnector({ read: credentialReader(store, secrets, ['token', 'password', 'headers', 'key']), timeoutMs, ...workspace?.(`http://127.0.0.1:${api.port}`) });
  t.after(() => http.close());
  const connectors = createConnectors([{ program: http, source: 'builtin' }]);
  const apps = createApps({ store, connectors, cmds: () => daemon.cmds() });
  const mailbox = createMailbox({ store, turns: createTurns(store), redact: redactCredentialArgs(secrets), readOnly: apps.readOnly, resolveTarget: apps.resolveTarget });
  const daemon = createDaemon({
    auth: createAuth({ passwords: openPasswords(dir) }), mailbox, dynamic: apps.dynamic, enabled: apps.enabled, visible: apps.visible, version: apps.version,
  });
  registerCredentialCmds(daemon.register, { store, secrets, mailbox });
  apps.register(daemon.register, mailbox);
  registerConnectors(daemon.register, { connectors, apps, store, mailbox, cmds: daemon.cmds });
  function as(caller: string) {
    return (name: string, args: Record<string, unknown>, request_id?: string): Promise<ExecuteResult> => {
      const host = typeof args.host === 'string' ? args.host : undefined;
      const d = daemon.catalog.describe(name, caller, host);
      if ('error' in d) return Promise.resolve(d);
      return daemon.catalog.execute({ name, arguments: args, request_id }, caller);
    };
  }
  const user = as(USER);
  const worker = as(W1);
  const baseUrl = `http://127.0.0.1:${api.port}/api`;
  const credential = z.object({ id: z.string(), name: z.string() }).parse(ok(await user('credential.add', {
    name: 'shop-dev', type: 'token', secret: TOKEN,
  })));
  const headerCredential = z.object({ id: z.string(), name: z.string() }).parse(ok(await user('credential.add', {
    name: 'shop-headers', type: 'headers', headers: { Authorization: `Bearer ${TOKEN}`, 'X-Api-Key': HEADER },
  })));
  // 凭证与地址放进服务、服务加进 p1，worker 才能用它（第 6.2.4 节）
  async function serve(service: string, connector: string, id: string | null, cmds: string[], url = baseUrl) {
    ok(await user('app.add', { name: service, connector, ...(id === null ? {} : { credential: id }), config: { base_url: url }, cmds }));
    store.setProjectApps('p1', [...new Set([...store.projectApps('p1'), service])]);
  }
  const transportPaths = ['/../secret', 'orders', '/../orders', '/%2e%2e%2forders', '/orders', '/text', '/notes', '/slow', '/big', '/missing', '/moved', '/away', '/echo', '/echo.txt', '/echo-escaped', '/orders/2', '/echo-short', '/echo-short.txt', '/git-failed', '/git-denied', '/git-long', '/git-oversized', '/git-plain', '/git-broken'];
  const transportCmd = (method: string, path: string) => `transport.${method}_${transportPaths.indexOf(path.split('?')[0])}`;
  store.addConnector({ name: 'transport', protocol: 'http', spec: `${baseUrl}/openapi.json`, version: '1', description: '',
    options_schema: { auth: { mode: 'optional', types: ['token', 'password', 'headers'] }, fields: [{ name: 'base_url', label: '地址', type: 'url', required: true }] },
    created_at: AT, updated_at: AT, read_at: AT });
  for (const [i, path] of transportPaths.entries()) for (const method of ['get', 'post']) {
    store.putConnectorCmd({ name: `transport.${method}_${i}`, connector: 'transport', description: '测试 HTTP 请求', op: `${method.toUpperCase()} ${path}`,
      input_schema: { type: 'object', properties: { status: { type: 'string' }, body: {} } }, read_only: method === 'get', supported: true });
  }
  const transport = (name: string, id: string | null, methods: string[]) => serve(name, 'transport', id,
    transportPaths.flatMap(path => methods.map(method => transportCmd(method, path))));
  await transport('shop_dev', credential.id, ['get', 'post']);
  const request = (method: string, { path, ...args }: { path: string; [key: string]: unknown }, requestId?: string) => {
    const [pathname, query] = path.split('?');
    const status = new URLSearchParams(query).get('status');
    return worker(transportCmd(method, pathname), { ...args, ...(status === null ? {} : { status }) }, requestId);
  };
  // 等确认的请求：同意这一次
  async function approve(pending: Promise<ExecuteResult>) {
    const [waiting] = store.waitingCalls();
    assert.ok(waiting, '应在等确认');
    ok(await user('approval.decide', { id: waiting.id, decision: 'once' }));
    return pending;
  }
  return { ...api, baseUrl, db, store, daemon, http, user, worker, credential, headerCredential, approve, serve, transport, request, transportCmd };
}

// 库文件、执行记录、返回里都不能有令牌和请求头的值。
function assertNoSecrets(w: Awaited<ReturnType<typeof world>>, ...outputs: unknown[]) {
  const records = JSON.stringify(w.store.search({ project: null }, { kind: 'call' }, { limit: 1000, offset: 0, order: 'asc' }).rows);
  const dbBytes = readFileSync(w.db).toString('latin1');
  for (const secret of [TOKEN, HEADER, SLASH_TOKEN]) {
    assert.ok(!records.includes(secret), `执行记录含 ${secret}`);
    assert.ok(!dbBytes.includes(secret), `库文件含 ${secret}`);
    for (const output of outputs) assert.ok(!JSON.stringify(output).includes(secret), `返回含 ${secret}`);
  }
}

const reviewed = z.object({
  cmds: z.array(z.object({ name: z.string(), op: z.string(), supported: z.boolean() })),
  removed: z.array(z.string()).default([]),
});
const response = z.object({ status: z.number(), content_type: z.string().nullable(), body: z.unknown() });
const described = z.object({ input_schema: z.object({ properties: z.record(z.string(), z.unknown()), required: z.array(z.string()) }), version: z.string(), risk: z.string() });

test('整条链路：加纯认证凭证 → 在 http 上建扩展程序读 OpenAPI → 服务配地址并勾选命令 → worker 调用读来的命令（只读直接执行，影响外部的确认后执行）；令牌发到了对方，不在记录里', async t => {
  const w = await world(t);
  const spec = `${w.baseUrl}/openapi.json`;
  const SHOP = { spec, credential: 'shop-headers' };
  const read = reviewed.parse(ok(await w.user('connector.read', SHOP)));
  // 名称规范化（驼峰、带 -、重名时合格的原名 list_orders 先占位、没有 operationId），按文档里的顺序；认不了的操作标为不支持
  assert.deepEqual(read.cmds.map(c => [c.name, c.op, c.supported]).sort(), [
    ['shop.cancel_order', 'POST /orders/{id}/cancel', true],
    ['shop.get_order', 'GET /orders/{id}', true],
    ['shop.head_ping', 'HEAD /ping', true],
    ['shop.list_orders', 'GET /orders/all', true],
    ['shop.list_orders_2', 'GET /orders', true],
    ['shop.secure', 'GET /secure', false],
    ['shop.upload', 'POST /upload', false],
  ]);
  // 读接口文档时带上了自定义请求头里的令牌和密钥头
  const doc = w.seen.find(r => r.url === '/api/openapi.json');
  assert.equal(doc?.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(doc?.headers['x-api-key'], HEADER);

  // 读取用的凭证只用这一次，不存在程序上；扩展程序使用纯 token 凭证即可绑定
  const saved = z.object({ version: z.string(), spec: z.string() }).loose().parse(ok(await w.user('connector.install', { name: 'shop', spec, credential: 'shop-dev' })));
  assert.deepEqual([saved.version, saved.spec, 'credential' in saved], ['1', spec, false]);
  // 服务里没勾的命令 worker 看得到、调不了
  await w.serve('shop_api', 'shop', w.credential.id, ['shop.cancel_order', 'shop.get_order', 'shop.head_ping', 'shop.list_orders_2']);
  const host = 'shop_api';
  // 参数 schema：查询参数、路径参数（$ref）、JSON 请求体（$ref 到 components，带上间接用到的定义）；风险级别按操作，版本是程序的
  const raw = w.daemon.catalog.describe('shop.cancel_order', W1, host);
  const cancel = described.parse(raw);
  assert.deepEqual([cancel.version, cancel.risk, described.parse(w.daemon.catalog.describe('shop.get_order', W1)).risk], ['1', 'external', 'read']);
  assert.equal(failed(await w.worker('shop.list_orders', { host })).code, 'CMD_DISABLED');
  assert.deepEqual([Object.keys(cancel.input_schema.properties), cancel.input_schema.required], [['host', 'id', 'body'], ['host', 'id', 'body']]);
  assert.match(JSON.stringify(raw), /"\$defs":\{"Cancel".*"Reason"/);

  // 只读的直接执行
  const listed = response.parse(ok(await w.worker('shop.list_orders_2', { host, status: 'open' })));
  assert.deepEqual([listed.status, listed.content_type, listed.body], [200, 'application/json', [order('o1')]]);
  assert.equal(w.seen.at(-1)?.url, '/api/orders?status=open');
  const got = response.parse(ok(await w.worker('shop.get_order', { host, id: 'a b/c' })));
  assert.deepEqual(got.body, order('a b/c'));
  assert.equal(w.seen.at(-1)?.url, '/api/orders/a%20b%2Fc');
  assert.deepEqual(response.parse(ok(await w.worker('shop.head_ping', { host }))), { status: 204, content_type: null, body: null });
  assert.equal(failed(await w.worker('shop.cancel_order', { host, id: 'o1', body: { reason: 'nope' } })).code, 'INVALID_ARGUMENTS');

  // 影响外部的等确认，同意后才发出
  const before = w.seen.length;
  const pending = w.worker('shop.cancel_order', { host, id: 'o1', body: { reason: 'dup' } }, 'c1');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(w.seen.length, before);
  const cancelled = response.parse(ok(await w.approve(pending)));
  assert.deepEqual(cancelled.body, { cancelled: true });
  const post = w.seen.at(-1);
  assert.deepEqual([post?.method, post?.url, post?.headers['content-type'], JSON.parse(post?.body ?? '')], ['POST', '/api/orders/o1/cancel', 'application/json', { reason: 'dup' }]);
  // 每个请求都带着令牌
  for (const r of w.seen) assert.equal(r.headers.authorization, `Bearer ${TOKEN}`, r.url);
  // 执行记录记目标和服务目标 ID，成功后凭证有最近使用时间
  const record = w.store.findCall(W1, 'shop.cancel_order', 'c1');
  assert.deepEqual([record?.outcome, record?.target, record?.credential_id, record?.authorization], ['succeeded', host, 'app:shop_api', 'once']);
  assert.notEqual(w.store.getCredential(w.credential.id)?.last_used_at, null);
  assertNoSecrets(w, read, listed, got, cancelled);
});

test('http.get、http.post：路径接在服务地址后面，只能在地址范围内；post 等确认、带 JSON 请求体；令牌不在记录里', async t => {
  const w = await world(t);
  const host = 'shop_dev';
  const got = response.parse(ok(await w.request('get', { host, path: '/orders?status=open' })));
  assert.deepEqual([got.status, got.body], [200, [order('o1')]]);
  assert.equal(w.seen.at(-1)?.url, '/api/orders?status=open');
  const text = response.parse(ok(await w.request('get', { host, path: '/text' })));
  assert.deepEqual([text.content_type, text.body], ['text/plain', '纯文本']);
  // 超出服务地址范围、不以 / 开头的不发
  const count = w.seen.length;
  for (const path of ['/../secret', 'orders']) {
    const error = failed(await w.request('get', { host, path }));
    assert.equal(error.code, 'INVALID_ARGUMENTS', path);
  }
  assert.equal(w.seen.length, count);

  const sent = response.parse(ok(await w.approve(w.request('post', { host, path: '/notes', body: { text: '你好' } }, 's1'))));
  assert.deepEqual([sent.status, sent.body], [201, { saved: { text: '你好' } }]);
  assert.deepEqual([w.seen.at(-1)?.method, w.seen.at(-1)?.headers['content-type'], w.seen.at(-1)?.headers.authorization], ['POST', 'application/json', `Bearer ${TOKEN}`]);
  // http.get 只读，http.post 影响外部
  const record = w.store.findCall(W1, w.transportCmd('post', '/notes'), 's1');
  assert.deepEqual([record?.authorization, record?.credential_id], ['once', 'app:shop_dev']);
  assertNoSecrets(w, got, sent);
});

test('超时、超过响应上限、非 2xx、跳转：错误只返回脱敏摘要；只有 GET、HEAD 跟随跳转，且只跟到地址范围内；不是 GET、HEAD 的出错记结果不明', async t => {
  const w = await world(t);
  const host = 'shop_dev';
  // 影响外部的 http.post 按规则放行，不等确认
  w.store.addRule({ scope: 'all', project: null, cmd: w.transportCmd('post', '/slow'), target_id: 'app:shop_dev', created_from: null, created_at: AT });

  const slow = failed(await w.request('get', { host, path: '/slow' }, 'g1'));
  assert.deepEqual([slow.code, slow.message], ['EXECUTION_FAILED', '0.3 秒内没有响应']);
  assert.equal(w.store.findCall(W1, w.transportCmd('get', '/slow'), 'g1')?.outcome, 'failed');
  const slowPost = failed(await w.request('post', { host, path: '/slow', body: {} }, 's1'));
  assert.equal(slowPost.message, '0.3 秒内没有响应');
  assert.equal(w.store.findCall(W1, w.transportCmd('post', '/slow'), 's1')?.outcome, 'uncertain');
  // 结果不明的不重放：同一 request_id 重试拿回同一个错误，不再发请求
  const count = w.seen.length;
  assert.equal(failed(await w.request('post', { host, path: '/slow', body: {} }, 's1')).code, 'EXECUTION_FAILED');
  assert.equal(w.seen.length, count);

  const big = failed(await w.request('get', { host, path: '/big' }));
  assert.equal(big.message, '响应超过 2 MiB（状态码 200）');

  const missing = failed(await w.request('get', { host, path: '/missing' }, 'g2'));
  assert.equal(missing.message, '对方返回 404：not here');
  assert.ok(!JSON.stringify(w.store.findCall(W1, w.transportCmd('get', '/missing'), 'g2')).includes('BODY-SHOULD-NOT-LEAK'));

  // GET 跟随地址范围内的跳转；POST 不跟随，拿到 302
  const moved = response.parse(ok(await w.request('get', { host, path: '/moved' })));
  assert.deepEqual([moved.status, moved.body], [200, [order('o1')]]);
  assert.deepEqual(w.seen.slice(-2).map(r => `${r.method} ${r.url}`), ['GET /api/moved', 'GET /api/orders']);
  w.store.addRule({ scope: 'all', project: null, cmd: w.transportCmd('post', '/moved'), target_id: 'app:shop_dev', created_from: null, created_at: AT });
  const posted = failed(await w.request('post', { host, path: '/moved', body: {} }));
  assert.equal(posted.message, '对方返回 302');
  assert.deepEqual(w.seen.slice(-1).map(r => `${r.method} ${r.url}`), ['POST /api/moved']);
  // 跳到别的源（localhost 和 127.0.0.1 不同源）不跟随，令牌不会带过去
  const away = failed(await w.request('get', { host, path: '/away' }));
  assert.equal(away.message, '跳转超出了凭证的地址范围或次数过多，没有跟随（状态码 302）');
  assert.deepEqual(w.seen.slice(-1).map(r => r.url), ['/api/away']);
  assertNoSecrets(w, slow, slowPost, big, missing, posted, away);
});

test('HTTP JSON 错误保留脱敏的 Git 摘要，超限即停止读取，历史不返回错误正文', async t => {
  const w = await world(t, 2000);
  await w.transport('git_errors', w.headerCredential.id, ['get']);
  const get = async (path: string, id?: string) => failed(await w.request('get', { host: 'git_errors', path }, id));
  const failedGit = await get('/git-failed', 'git-422');
  assert.match(failedGit.message, /^对方返回 422：退出码 1，stderr 合并冲突 .*stdout 准备合并/);
  const denied = await get('/git-denied', 'git-403');
  assert.match(denied.message, /^对方返回 403：仓库不在当前应用允许范围内/);
  const long = await get('/git-long');
  assert.match(long.message, /^对方返回 409：(?:冲突){200}…$/);
  assert.equal((await get('/git-oversized')).message, '对方返回 422');
  await w.oversizedClosed;
  for (const path of ['/git-plain', '/git-broken']) assert.equal((await get(path)).message, '对方返回 403');
  const cmd = w.transportCmd('get', '/git-failed');
  const record = w.store.findCall(W1, cmd, 'git-422');
  assert.ok(record);
  const history = ok(await w.user('history.search', { project: 'p1', kind: 'call', cmd }));
  assert.deepEqual(z.object({ messages: z.array(z.object({ error_summary: z.string() })) }).parse(history).messages, [{ error_summary: '执行失败' }]);
  for (const output of [failedGit, denied, record.body, history]) assertNoUpstreamSecret(output);
  assertNoSecrets(w, failedGit, denied, history);
});

test('读取接口文档出错：只返回脱敏摘要；不是 JSON 或不是 OpenAPI 3 时不保存；禁止相对路径', async t => {
  const w = await world(t);
  const read = (path: string) => w.user('connector.install', { name: 'shop', credential: 'shop-dev', spec: `${w.baseUrl}${path}` });
  const missing = failed(await read('/missing'));
  assert.deepEqual([missing.code, missing.message], ['EXECUTION_FAILED', '无法读取 OpenAPI 3 或 MCP 连接器：对方返回 404：not here']);
  assert.equal(failed(await read('/text')).message, '无法读取 OpenAPI 3 或 MCP 连接器：接口文档不是有效的 JSON（状态码 200）');
  assert.equal(failed(await read('/orders')).message, '无法读取 OpenAPI 3 或 MCP 连接器：接口文档不是 OpenAPI 3');
  assert.equal(w.store.getConnector('shop'), undefined);
  const count = w.seen.length;
  assert.match(failed(await w.user('connector.read', { spec: '/openapi.json' })).message, /http:\/\/ 或 https:\/\/ 开头的完整地址/);
  assert.match(failed(await w.user('connector.read', { spec: `${w.baseUrl}/openapi.json`, credential: 'nope' })).message, /读取凭证不存在/);
  assert.equal(w.seen.length, count);
});

test('接口文档须是 http(s):// 完整地址：选凭证时带上认证，不选凭证时不带认证', async t => {
  const w = await world(t);
  const url = `${w.baseUrl}/openapi.json`;
  ok(await w.user('connector.read', { spec: url, credential: 'shop-dev' }));
  assert.equal(w.seen.findLast(r => r.url === '/api/openapi.json')?.headers.authorization, `Bearer ${TOKEN}`);
  ok(await w.user('connector.read', { spec: url }));
  assert.equal(w.seen.findLast(r => r.url === '/api/openapi.json')?.headers.authorization, undefined);
  assert.match(failed(await w.user('connector.read', { spec: 'ftp://127.0.0.1/openapi.json' })).message, /http:\/\/ 或 https:\/\/ 开头的完整地址/);
});

test('读来的 cmd 的路径参数为空、. 或 .. 时不发请求：不能借此改调同一范围里的另一个接口', async t => {
  const w = await world(t);
  ok(await w.user('connector.install', { name: 'shop', credential: 'shop-dev', spec: `${w.baseUrl}/openapi.json` }));
  await w.serve('shop_api', 'shop', w.credential.id, ['shop.get_order']);
  const host = 'shop_api';
  const count = w.seen.length;
  for (const id of ['', '.', '..']) {
    const error = failed(await w.worker('shop.get_order', { host, id }));
    assert.deepEqual([error.code, error.message], ['INVALID_ARGUMENTS', '路径参数 id 不能为空、. 或 ..'], id);
  }
  assert.equal(w.seen.length, count);
  // 含 . 的普通值照常编码发出
  ok(await w.worker('shop.get_order', { host, id: '..a' }));
  assert.equal(w.seen.at(-1)?.url, '/api/orders/..a');
});

test('接口文档过大：操作超过 500 个整份不读；单条 cmd 带上引用的定义后超过 64 KiB 的标为不支持', async t => {
  const w = await world(t);
  const error = failed(await w.user('connector.read', { credential: 'shop-dev', spec: `${w.baseUrl}/huge.json` }));
  assert.equal(error.message, '无法读取 OpenAPI 3 或 MCP 连接器：接口文档过大：超过 500 个操作');
  assert.throws(() => openApiCmds({ paths: Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`/p${i}`, { get: {} }])) }), CmdError);

  // 500 个操作都引用同一个大定义（约 80 KiB）：都标为不支持，不各存一份；只引用小定义的照常
  const big = { type: 'object', properties: Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`field_${i}`, { type: 'string' }])) };
  const json = (name: string) => ({ required: true, content: { 'application/json': { schema: { $ref: `#/components/schemas/${name}` } } } });
  const paths = Object.fromEntries(Array.from({ length: 499 }, (_, i) => [`/big${i}`, { post: { operationId: `big${i}`, requestBody: json('Big') } }]));
  paths['/small'] = { post: { operationId: 'small', requestBody: json('Small') } };
  const started = Date.now();
  const cmds = openApiCmds({ openapi: '3.0.3', paths, components: { schemas: { Big: big, Small: { type: 'object' } } } });
  assert.ok(Date.now() - started < 5000, `用了 ${Date.now() - started} 毫秒`);
  assert.equal(cmds.length, 500);
  assert.ok(cmds.filter(c => c.name !== 'small').every(c => c.supported === false && JSON.stringify(c.input_schema).length < 100));
  const small = cmds.find(c => c.name === 'small');
  assert.deepEqual([small?.supported, small?.input_schema.$defs], [undefined, { Small: { type: 'object' } }]);
});

test('对方在成功响应里回显的令牌和请求头的值换成固定字样：不交给 Agent，不进执行记录', async t => {
  const w = await world(t);
  await w.transport('shop_hdr', w.headerCredential.id, ['get']);
  const host = 'shop_hdr';
  const echoed = response.parse(ok(await w.request('get', { host, path: '/echo' }, 'e1')));
  assert.deepEqual(echoed.body, { auth: '[已隐去]', key: '[已隐去]', note: 'key=[已隐去]' });
  const text = response.parse(ok(await w.request('get', { host, path: '/echo.txt' }, 'e2')));
  assert.equal(text.body, '[已隐去] [已隐去]');
  // 对方确实收到了
  assert.equal(w.seen.at(-1)?.headers['x-api-key'], HEADER);
  assertNoSecrets(w, echoed, text);
});

test('认证方式：password 按 Basic 发出且回显的密码与 Basic 值隐去；headers 按自定义头发出；无凭证时不带 Authorization', async t => {
  const w = await world(t);
  const pwd = z.object({ id: z.string() }).parse(ok(await w.user('credential.add', {
    name: 'shop-basic', type: 'password', fields: { username: 'ops' }, secret: TOKEN,
  })));
  await w.transport('shop_basic', pwd.id, ['get']);
  const basic = Buffer.from(`ops:${TOKEN}`).toString('base64');
  const echoed = response.parse(ok(await w.request('get', { host: 'shop_basic', path: '/echo' }, 'b1')));
  assert.equal(w.seen.at(-1)?.headers.authorization, `Basic ${basic}`);
  assert.deepEqual(echoed.body, { auth: '[已隐去]', note: 'key=undefined' });
  // 解绑凭证后不带 Authorization
  ok(await w.user('app.update', { name: 'shop_basic', credential: null }));
  ok(await w.request('get', { host: 'shop_basic', path: '/echo' }, 'b2'));
  assert.deepEqual([w.seen.at(-1)?.headers.authorization, w.seen.at(-1)?.headers['x-api-key']], [undefined, undefined]);
  assertNoSecrets(w, echoed);
  assert.ok(!JSON.stringify(echoed).includes(basic));
  // 很短的用户名和密码：编码值不到 8 个字符，回显的整个 Authorization 照样隐去
  ok(await w.user('credential.update', { id: pwd.id, fields: { username: 'u' }, secret: 'p' }));
  ok(await w.user('app.update', { name: 'shop_basic', credential: pwd.id }));
  const short = response.parse(ok(await w.request('get', { host: 'shop_basic', path: '/echo' }, 'b3')));
  assert.equal(w.seen.at(-1)?.headers.authorization, 'Basic dTpw');
  assert.equal(z.object({ auth: z.string() }).parse(short.body).auth, '[已隐去]');
});

test('回显的令牌写成 \\/ 或 \\uXXXX 转义时同样隐去：先解析再替换', async t => {
  const w = await world(t);
  const slashed = z.object({ id: z.string() }).parse(ok(await w.user('credential.add', {
    name: 'shop-slash', type: 'token', secret: SLASH_TOKEN,
  })));
  await w.transport('shop_slash', slashed.id, ['get']);
  const echoed = response.parse(ok(await w.request('get', { host: 'shop_slash', path: '/echo-escaped' })));
  assert.deepEqual(echoed.body, { slash: '[已隐去]', escaped: '[已隐去]' });
  assert.equal(w.seen.at(-1)?.headers.authorization, `Bearer ${SLASH_TOKEN}`);
  assertNoSecrets(w, echoed);
});

test('短于 8 个字符的令牌、请求头的值不替换：不把响应里碰巧相同的文字改坏', async t => {
  const w = await world(t);
  const short = z.object({ id: z.string() }).parse(ok(await w.user('credential.add', {
    name: 'shop-short', type: 'headers', headers: { Authorization: `Bearer ${TOKEN}`, 'X-Api-Version': '2' },
  })));
  await w.transport('shop_short', short.id, ['get', 'post']);
  const got = response.parse(ok(await w.request('get', { host: 'shop_short', path: '/orders/2' })));
  assert.deepEqual(got.body, order('2'));
  assert.equal(w.seen.at(-1)?.headers['x-api-version'], '2');
  // POST 的响应含 2 时照常解析，不记成结果不明
  w.store.addRule({ scope: 'all', project: null, cmd: w.transportCmd('post', '/notes'), target_id: 'app:shop_short', created_from: null, created_at: AT });
  const sent = response.parse(ok(await w.request('post', { host: 'shop_short', path: '/notes', body: { n: 2 } }, 's1')));
  assert.deepEqual(sent.body, { saved: { n: 2 } });
  assert.equal(w.store.findCall(W1, w.transportCmd('post', '/notes'), 's1')?.outcome, 'succeeded');
  // 够长的请求头值照常换掉
  const echoed = response.parse(ok(await w.request('get', { host: 'shop_short', path: '/echo' })));
  assert.equal(z.object({ auth: z.string() }).parse(echoed.body).auth, '[已隐去]');
  assertNoSecrets(w, got, sent, echoed);
});

test('OpenAPI 自动推导 options_schema：无认证、Bearer/Basic/apiKey(header)、oauth2、可选认证、servers 默认值及 x-octopus-service-schema 校验', () => {
  const appSchema = (doc: Record<string, unknown>) => validateAppSchema(openApiOptionsSchema(doc), ['token', 'password', 'headers']);
  const baseUrlField = (def?: string) => ({ name: 'base_url', label: '服务地址', type: 'url', required: true, ...(def ? { default: def } : {}) });
  // 无 security + 有效绝对 servers[0].url
  assert.deepEqual(appSchema({
    openapi: '3.0.3',
    servers: [{ url: 'https://api.example.com/v1' }],
    paths: { '/ping': { get: { operationId: 'ping' } } },
  }), {
    auth: { mode: 'none' },
    fields: [baseUrlField('https://api.example.com/v1')],
  });
  // 相对路径、模板变量、含用户信息的 servers[0].url 不填 default
  for (const url of ['/api', 'https://{env}.example.com/v1', 'https://user:pass@example.com/v1']) {
    assert.deepEqual(appSchema({
      openapi: '3.0.3',
      servers: [{ url }],
      paths: { '/ping': { get: { operationId: 'ping' } } },
    }), {
      auth: { mode: 'none' },
      fields: [baseUrlField()],
    });
  }
  // Bearer / Basic / apiKey(header)
  assert.deepEqual(appSchema({
    openapi: '3.0.3',
    security: [{ bearerAuth: [] }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    paths: { '/orders': { get: {} } },
  }), { auth: { mode: 'required', types: ['token'] }, fields: [baseUrlField()] });
  assert.deepEqual(appSchema({
    openapi: '3.0.3',
    security: [{ basicAuth: [] }],
    components: { securitySchemes: { basicAuth: { type: 'http', scheme: 'basic' } } },
    paths: { '/orders': { get: {} } },
  }), { auth: { mode: 'required', types: ['password'] }, fields: [baseUrlField()] });
  assert.deepEqual(appSchema({
    openapi: '3.0.3',
    security: [{ apiKeyAuth: [] }],
    components: { securitySchemes: { apiKeyAuth: { type: 'apiKey', in: 'header', name: 'X-API-Key' } } },
    paths: { '/orders': { get: {} } },
  }), { auth: { mode: 'required', types: ['headers'] }, fields: [baseUrlField()] });
  // oauth2 / apiKey(query) 回退全部 HTTP 纯认证类型
  for (const scheme of [
    { type: 'apiKey', in: 'query', name: 'key' },
    { type: 'oauth2', flows: {} },
  ]) {
    assert.deepEqual(appSchema({
      openapi: '3.0.3',
      security: [{ s: [] }],
      components: { securitySchemes: { s: scheme } },
      paths: { '/orders': { get: {} } },
    }), { auth: { mode: 'required', types: ['token', 'password', 'headers'] }, fields: [baseUrlField()] });
  }
  // 可选认证（{} 或混合公开+认证操作）
  assert.deepEqual(appSchema({
    openapi: '3.0.3',
    servers: [{ url: 'https://public.example.com' }],
    security: [{}, { bearerAuth: [] }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    paths: { '/orders': { get: {} } },
  }), {
    auth: { mode: 'optional', types: ['token'] },
    fields: [baseUrlField('https://public.example.com')],
  });
  assert.deepEqual(appSchema({
    openapi: '3.0.3',
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    paths: { '/public': { get: {} }, '/private': { post: { security: [{ bearerAuth: [] }] } } },
  }), {
    auth: { mode: 'optional', types: ['token'] },
    fields: [baseUrlField()],
  });
  // 未定义 securitySchemes 的非空 security 条目不得降级为公开访问，且回退全部 HTTP 凭证类型
  assert.deepEqual(appSchema({
    openapi: '3.0.3',
    security: [{ missingAuth: [] }],
    paths: { '/orders': { get: {} } },
  }), { auth: { mode: 'required', types: ['token', 'password', 'headers'] }, fields: [baseUrlField()] });
  assert.deepEqual(appSchema({
    openapi: '3.0.3',
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    paths: {
      '/a': { get: { security: [{ missingAuth: [] }] } },
      '/b': { post: { security: [{ bearerAuth: [] }] } },
    },
  }), { auth: { mode: 'required', types: ['token', 'password', 'headers'] }, fields: [baseUrlField()] });
  assert.deepEqual(appSchema({
    openapi: '3.0.3',
    security: [{ missingAuth: [] }, { bearerAuth: [] }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    paths: { '/orders': { get: {} } },
  }), { auth: { mode: 'required', types: ['token', 'password', 'headers'] }, fields: [baseUrlField()] });
  assert.deepEqual(appSchema({
    openapi: '3.0.3',
    security: [{}, { missingAuth: [] }],
    paths: { '/orders': { get: {} } },
  }), {
    auth: { mode: 'optional', types: ['token', 'password', 'headers'] },
    fields: [baseUrlField()],
  });
  // x-octopus-service-schema 优先并校验合法性
  assert.deepEqual(appSchema({
    openapi: '3.0.3',
    'x-octopus-service-schema': {
      auth: { mode: 'optional' },
      fields: [{ name: 'tenant', label: '租户', type: 'url', required: true }],
    },
    paths: { '/ping': { get: {} } },
  }), {
    auth: { mode: 'optional', types: ['token', 'password', 'headers'] },
    fields: [{ name: 'tenant', label: '租户', type: 'url', required: true }],
  });
  for (const bad of [
    null,
    { auth: { mode: 'required', types: ['key'] }, fields: [] },
    { auth: { mode: 'required', types: ['http'] }, fields: [] },
    { auth: { mode: 'required' }, fields: [{ name: '__proto__', label: 'x', type: 'url' }] },
    { auth: { mode: 'required' }, fields: [{ name: 'tag', label: 'x', type: 'url', pattern: '(a+)+$' }] },
    { auth: { mode: 'required', rules: { auth: ['token'] } }, fields: [] },
  ]) {
    assert.throws(() => appSchema({ openapi: '3.0.3', 'x-octopus-service-schema': bad, paths: {} }), err => err instanceof CmdError && err.code === 'INVALID_ARGUMENTS');
  }
});

test('无认证 OpenAPI 自动推导为无凭证程序，建服务仅凭 base_url 即可调用且不发 Authorization', async t => {
  const w = await world(t);
  const spec = `http://127.0.0.1:${w.port}/api/public-openapi.json`;
  const read = z.object({ options_schema: z.unknown() }).loose().parse(ok(await w.user('connector.read', { spec })));
  assert.deepEqual(read.options_schema, {
    auth: { mode: 'none' },
    fields: [{ name: 'base_url', label: '服务地址', type: 'url', required: true, default: `http://127.0.0.1:${w.port}/api` }],
  });
  // 非法 x-octopus-service-schema 返回 INVALID_ARGUMENTS
  assert.equal(failed(await w.user('connector.read', { spec: `http://127.0.0.1:${w.port}/api/bad-schema.json` })).code, 'INVALID_ARGUMENTS');
  ok(await w.user('connector.install', { name: 'pub', spec }));
  // 无凭证模式拒绝传 credential
  assert.match(failed(await w.user('app.add', { name: 'pub_svc', connector: 'pub', credential: w.credential.id, cmds: ['pub.list_orders'] })).message, /凭证不符合程序要求/);
  // 不传 credential，依赖自动推导的默认 base_url 建服务并调用
  ok(await w.user('app.add', { name: 'pub_svc', connector: 'pub', cmds: ['pub.list_orders'] }));
  w.store.setProjectApps('p1', [...new Set([...w.store.projectApps('p1'), 'pub_svc'])]);
  const got = response.parse(ok(await w.worker('pub.list_orders', { host: 'pub_svc', status: 'open' })));
  assert.deepEqual([got.status, got.body], [200, [order('o1')]]);
  assert.equal(w.seen.at(-1)?.headers.authorization, undefined);
});


test('HTTP 与 OpenAPI 服务拒绝带查询串或片段的 base_url，命令查询串仍接在正确路径后', async t => {
  const w = await world(t);
  ok(await w.user('connector.install', { name: 'shop', spec: `${w.baseUrl}/openapi.json?lang=zh#doc` }));
  for (const [connector, cmds] of [['transport', ['transport.get_4']], ['shop', ['shop.get_order']]] as const) {
    for (const suffix of ['?x=1', '#section', '?', '#']) {
      const bad = failed(await w.user('app.add', { name: 'new_svc', connector, credential: w.credential.id, config: { base_url: w.baseUrl + suffix }, cmds }));
      assert.equal(bad.code, 'INVALID_ARGUMENTS');
      assert.match(bad.message, /不能包含查询串或片段/);
    }
  }
  await w.transport('safe_api', w.credential.id, ['get']);
  assert.match(failed(await w.user('app.update', { name: 'safe_api', config: { base_url: `${w.baseUrl}?query=1` } })).message, /不能包含查询串或片段/);
  ok(await w.request('get', { host: 'safe_api', path: '/orders?status=open' }));
  assert.equal(w.seen.at(-1)?.url, '/api/orders?status=open');
  assert.match(failed(await w.request('get', { host: 'safe_api', path: '/../orders' })).message, /超出/);
  assert.match(failed(await w.request('get', { host: 'safe_api', path: '/%2e%2e%2forders' })).message, /超出/);
});

test('HTTP 隐去回显的短认证头与 JSON 键值，保留无关的文本和数字', async t => {
  const w = await world(t);
  const created = z.object({ id: z.string() }).parse(ok(await w.user('credential.add', {
    name: 'short-echo', type: 'headers', headers: { Authorization: 'Bearer t0k', 'X-Api-Key': 'x7b', 'X-Api-Version': '2' },
  })));
  await w.transport('short_echo', created.id, ['get']);
  const result = response.parse(ok(await w.request('get', { host: 'short_echo', path: '/echo-short' }, 'short-echo')));
  assert.deepEqual(result.body, { auth: '[已隐去]', token: '[已隐去]', '[已隐去]': '[已隐去]', 'x-api-version': '[已隐去]',
    public: { id: '2', note: 't0kyo in public text', count: 2 } });
  const row = w.store.findCall(W1, w.transportCmd('get', '/echo-short'), 'short-echo');
  assert.ok(row);
  assert.doesNotMatch(row.body, /Bearer t0k|x7b/);
  assert.deepEqual(JSON.parse(row.body).result, result);
  const text = response.parse(ok(await w.request('get', { host: 'short_echo', path: '/echo-short.txt' })));
  assert.equal(text.body, 'Authorization: [已隐去]\nX-Api-Key: [已隐去]\nX-Api-Version: [已隐去]\npublic 2');
  assert.equal(w.seen.at(-1)?.headers['x-api-key'], 'x7b');
});

const wsRequest = z.object({
  type: z.literal('http_request'), id: z.uuid(), method: z.string(), path: z.string(),
  query: z.record(z.string(), z.union([z.string(), z.array(z.string())])), body: z.json(),
});
type WsRequest = z.infer<typeof wsRequest>;

function wsServer(t: TestContext, server: ReturnType<typeof createServer>, onRequest: (socket: WebSocket, frame: WsRequest) => void) {
  const wss = new WebSocketServer({ server, path: WS_CONFIG.path });
  const upgrades: { path: string | undefined; headers: IncomingHttpHeaders; socket: WebSocket }[] = [];
  const frames: WsRequest[] = [];
  wss.on('connection', (socket, req) => {
    upgrades.push({ path: req.url, headers: req.headers, socket });
    assert.equal(socket.protocol, WS_CONFIG.protocol);
    socket.on('message', data => {
      const frame = wsRequest.parse(JSON.parse(data.toString()));
      frames.push(frame);
      onRequest(socket, frame);
    });
  });
  t.after(() => {
    for (const socket of wss.clients) socket.terminate();
    return new Promise<void>(resolve => wss.close(() => resolve()));
  });
  return { upgrades, frames };
}

function wsRespond(socket: WebSocket, id: string, status: number, body: unknown) {
  socket.send(JSON.stringify({ type: 'http_response', id, status, body }));
}

async function installWs(w: Awaited<ReturnType<typeof world>>, credential = w.credential.id) {
  const spec = `${w.baseUrl}/ws-openapi.json`;
  ok(await w.user('connector.install', { name: 'shop', spec }));
  assert.deepEqual(w.store.getConnector('shop')?.options_schema.ws, WS_CONFIG);
  await w.serve('ws_shop', 'shop', credential, ['shop.get_order', 'shop.list_orders_2', 'shop.head_ping', 'shop.cancel_order']);
  w.seen.length = 0;
  const get = (id = 'o1') => w.worker('shop.get_order', { host: 'ws_shop', id });
  const post = () => w.approve(w.worker('shop.cancel_order', { host: 'ws_shop', id: 'o1', body: { reason: 'dup' } }));
  return { get, post };
}

test('WS 事件监听跳过无法初始化的绑定，其余绑定仍能接收事件', { timeout: 3000 }, async t => {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  let failures = 0;
  const transport = createWsTransport(1024, () => { failures++; });
  t.after(async () => {
    transport.close();
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const url = new URL(`ws://127.0.0.1:${addr.port}`);
  const event = { event_type: 'shop.order.received', payload: { id: 'o1' } };
  const received = Promise.withResolvers<unknown>();
  wss.once('connection', socket => socket.send(JSON.stringify({ type: 'event', ...event })));
  const base = { url, protocol: WS_CONFIG.protocol, credKey: 'test' };
  assert.doesNotThrow(() => transport.follow([
    { ...base, app: 'invalid', auth: { authorization: 'invalid\r\nheader' }, onEvent: () => assert.fail('错误绑定不应收到事件') },
    { ...base, app: 'valid', auth: {}, onEvent: frame => { received.resolve(frame); return true; } },
  ]));
  assert.deepEqual(await received.promise, event);
  assert.equal(failures, 1);
});

test('OpenAPI 提取并严格校验 x-octopus.ws，兼容显式选项与没有 ws 的文档', () => {
  const parse = (ws: unknown) => validateAppSchema(openApiOptionsSchema({ ...OPENAPI, 'x-octopus': { ws } }), ['token']);
  assert.deepEqual(parse(WS_CONFIG).ws, WS_CONFIG);
  const options_schema = { auth: { mode: 'optional', types: ['token'] }, fields: [] };
  assert.deepEqual(validateAppSchema(openApiOptionsSchema({ 'x-octopus': { options_schema, ws: WS_CONFIG } }), ['token']), { ...options_schema, ws: WS_CONFIG });
  assert.equal(validateAppSchema(openApiOptionsSchema(OPENAPI), ['token']).ws, undefined);
  for (const path of ['ws', 'wss://example.com/ws', '//example.com/ws', '/\\example.com/ws', '/ws\r\n', '/w s', '/ws%20x', '/%2fexample.com/ws', '/ws?auth=x', '/ws#fragment']) {
    assert.throws(() => parse({ ...WS_CONFIG, path }), /服务声明格式无效/, path);
  }
  for (const ws of [{ ...WS_CONFIG, protocol: 'other' }, { path: '/ws' }, { ...WS_CONFIG, extra: true }, null]) {
    assert.throws(() => parse(ws), /服务声明格式无效/);
  }
});

test('OpenAPI 事件声明兼容字符串、对象和混合数组，限制元数据并清除 schema 正则', () => {
  const parse = (events: unknown) => validateAppSchema(openApiOptionsSchema({ ...OPENAPI, 'x-octopus': { events } }), ['token']);
  const simple = 'shop.order.changed';
  const name = 'shop.order.created';
  assert.deepEqual(parse([simple]).events, [simple]);
  assert.equal(parse([simple]).event_defs, undefined);
  const payload_schema = {
    type: 'object', patternProperties: { '.*': { type: 'number' } },
    properties: { pattern: { type: 'string', pattern: '^a+$' }, data: { default: { pattern: '原始值' } } },
    allOf: [{ $defs: { patternProperties: { type: 'string', pattern: '^a+$' } } }],
  };
  const rich = { name, description: '  新订单  ', payload_schema };
  const expected = { name, description: '新订单', payload_schema: {
    type: 'object', properties: { pattern: { type: 'string' }, data: { default: { pattern: '原始值' } } },
    allOf: [{ $defs: { patternProperties: { type: 'string' } } }],
  } };
  assert.deepEqual(parse([rich]).events, [name]);
  assert.deepEqual(parse([rich]).event_defs, [expected]);
  assert.deepEqual(parse([simple, rich]).events, [simple, name]);
  assert.deepEqual(parse([simple, rich]).event_defs, [expected]);
  assert.ok(payload_schema.patternProperties);
  let deep: Record<string, unknown> = { pattern: 'nope' };
  for (let i = 0; i < 900; i++) deep = { not: deep };
  assert.ok(!JSON.stringify(parse([{ name, payload_schema: deep }]).event_defs).includes('pattern'));
  for (const event of [
    { name: 'shop.UPPER' }, { name: `shop.${'a'.repeat(156)}` }, { name, description: 123 },
    { name, description: 'a'.repeat(513) }, { name, payload_schema: [] },
    { name, payload_schema: { description: '大'.repeat(2731) } },
    { name, payload_schema: { pattern: 'a'.repeat(8192) } }, { name, extra: true },
  ]) assert.throws(() => parse([event]), /服务声明格式无效/);
});

test('WebSocket 非 2xx 使用相同的脱敏摘要和大小限制，不回退 HTTP', async t => {
  const w = await world(t, 2000);
  wsServer(t, w.server, (socket, frame) => {
    if (frame.path.endsWith('/conflict')) return wsRespond(socket, frame.id, 422, GIT_FAILURE);
    if (frame.path.endsWith('/denied')) return wsRespond(socket, frame.id, 403, GIT_DENIED);
    if (frame.path.endsWith('/oversized')) return wsRespond(socket, frame.id, 422, { error: '大'.repeat(6 * 1024) });
    wsRespond(socket, frame.id, 403, JSON.stringify(GIT_DENIED));
  });
  const { get } = await installWs(w, w.headerCredential.id);
  const conflict = failed(await get('conflict'));
  const denied = failed(await get('denied'));
  assert.match(conflict.message, /^对方返回 422：退出码 1，stderr 合并冲突 .*stdout 准备合并/);
  assert.match(denied.message, /^对方返回 403：仓库不在当前应用允许范围内/);
  assert.equal(failed(await get('oversized')).message, '对方返回 422');
  assert.equal(failed(await get('plain')).message, '对方返回 403');
  assert.equal(w.seen.length, 0);
  for (const output of [conflict, denied]) assertNoUpstreamSecret(output);
  assertNoSecrets(w, conflict, denied);
});

test('WebSocket 优先复用同一连接，按 id 匹配乱序回包，发送认证头且不带 Origin', async t => {
  const w = await world(t, 1_000);
  const waiting: WsRequest[] = [];
  const ws = wsServer(t, w.server, (socket, frame) => {
    if (frame.path.endsWith('/orders/first') || frame.path.endsWith('/orders/second')) {
      waiting.push(frame);
      if (waiting.length === 2) for (const request of waiting.reverse()) {
        wsRespond(socket, request.id, 200, { path: request.path, echo: TOKEN });
      }
      return;
    }
    if (frame.method === 'HEAD') return wsRespond(socket, frame.id, 204, null);
    if (frame.path.endsWith('/missing')) return wsRespond(socket, frame.id, 404, { echo: TOKEN });
    wsRespond(socket, frame.id, 200, { cancelled: true });
  });
  const headers = z.object({ id: z.string() }).parse(ok(await w.user('credential.add', {
    name: 'ws-headers', type: 'headers', headers: { Authorization: `Bearer ${TOKEN}`, 'X-Api-Key': HEADER, Origin: 'https://example.test' },
  })));
  const { get, post } = await installWs(w, headers.id);
  const [first, second] = await Promise.all([get('first'), get('second')]);
  assert.deepEqual(response.parse(ok(first)).body, { path: '/api/orders/first', echo: '[已隐去]' });
  assert.deepEqual(response.parse(ok(second)).body, { path: '/api/orders/second', echo: '[已隐去]' });
  ok(await w.worker('shop.list_orders_2', { host: 'ws_shop', status: 'open' }));
  assert.deepEqual(response.parse(ok(await post())).body, { cancelled: true });
  assert.deepEqual(response.parse(ok(await w.worker('shop.head_ping', { host: 'ws_shop' }))), { status: 204, content_type: null, body: null });
  assert.deepEqual(failed(await get('missing')), { code: 'EXECUTION_FAILED', message: '对方返回 404' });
  assert.equal(w.seen.length, 0);
  assert.equal(ws.upgrades.length, 1);
  const [upgrade] = ws.upgrades;
  assert.equal(upgrade.path, '/ws');
  assert.equal(upgrade.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(upgrade.headers['x-api-key'], HEADER);
  assert.equal(upgrade.headers.origin, undefined);
  assert.equal(new Set(ws.frames.map(frame => frame.id)).size, 6);
  assert.deepEqual(ws.frames.slice(2, 4).map(({ method, path, query, body }) => ({ method, path, query, body })), [
    { method: 'GET', path: '/api/orders', query: { status: 'open' }, body: null },
    { method: 'POST', path: '/api/orders/o1/cancel', query: {}, body: { reason: 'dup' } },
  ]);
  const pong = once(upgrade.socket, 'pong');
  upgrade.socket.ping('check');
  assert.equal(String((await pong)[0]), 'check');
  const closed = once(upgrade.socket, 'close');
  await w.http.close();
  await closed;
});

for (const upgradeResult of [404, 500, 'disconnect', 'timeout'] as const) {
  test(`WebSocket 握手失败（${upgradeResult}）时 GET 与 POST 均走 HTTP`, async t => {
    const w = await world(t, 4_000);
    let upgrades = 0;
    w.server.on('upgrade', (_req, socket) => {
      upgrades++;
      if (upgradeResult === 'disconnect') socket.destroy();
      else if (upgradeResult === 'timeout') socket.resume();
      else socket.end(`HTTP/1.1 ${upgradeResult} Upgrade refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    });
    const { get, post } = await installWs(w);
    assert.deepEqual(response.parse(ok(await get())).body, order('o1'));
    assert.deepEqual(response.parse(ok(await post())).body, { cancelled: true });
    assert.equal(upgrades, 2);
    assert.deepEqual(w.seen.map(({ method, url }) => [method, url]), [['GET', '/api/orders/o1'], ['POST', '/api/orders/o1/cancel']]);
  });
}

test('WebSocket 发送后断开时只回退只读请求，写操作标为结果不确定且不重放', async t => {
  const w = await world(t, 1_000);
  const ws = wsServer(t, w.server, socket => socket.terminate());
  const { get, post } = await installWs(w);
  assert.deepEqual(response.parse(ok(await get())).body, order('o1'));
  const expected = { code: 'EXECUTION_FAILED', message: 'WebSocket 请求已发送，响应未收到', uncertain: true };
  assert.deepEqual(failed(await post()), expected);
  const storedGet = w.store.getConnectorCmd('shop.get_order');
  assert.ok(storedGet);
  w.store.putConnectorCmd({ ...storedGet, read_only: false });
  assert.deepEqual(failed(await w.approve(get())), expected);
  assert.deepEqual(w.seen.map(({ method }) => method), ['GET']);
  assert.deepEqual(ws.frames.map(({ method }) => method), ['GET', 'POST', 'GET']);
});

test('WebSocket 回包超时后不重放 POST，下一次调用可继续复用连接', async t => {
  const w = await world(t);
  const ws = wsServer(t, w.server, (socket, frame) => {
    if (frame.method === 'GET') wsRespond(socket, frame.id, 200, order('o1'));
  });
  const { get, post } = await installWs(w);
  assert.deepEqual(failed(await post()), { code: 'EXECUTION_FAILED', message: 'WebSocket 请求在 0.3 秒内没有收到响应', uncertain: true });
  assert.deepEqual(response.parse(ok(await get())).body, order('o1'));
  assert.deepEqual(w.seen, []);
  assert.equal(ws.upgrades.length, 1);
});

test('轮换凭证与变更 base_url 都会建立新 WebSocket，并回收旧空闲连接', async t => {
  const w = await world(t, 1_000);
  const ws = wsServer(t, w.server, (socket, frame) => wsRespond(socket, frame.id, 200, { path: frame.path }));
  const { get } = await installWs(w);
  ok(await get());
  const oldCredentialClosed = once(ws.upgrades[0].socket, 'close');
  const rotated = 'FAKE-HTTP-ROTATED-TOKEN';
  ok(await w.user('credential.update', { id: w.credential.id, secret: rotated }));
  ok(await get());
  await oldCredentialClosed;
  const oldBaseClosed = once(ws.upgrades[1].socket, 'close');
  ok(await w.user('app.update', { name: 'ws_shop', config: { base_url: `${w.baseUrl}/v2` } }));
  assert.deepEqual(response.parse(ok(await get())).body, { path: '/api/v2/orders/o1' });
  await oldBaseClosed;
  assert.deepEqual(ws.upgrades.map(({ headers }) => headers.authorization), [`Bearer ${TOKEN}`, `Bearer ${rotated}`, `Bearer ${rotated}`]);
  assert.deepEqual(w.seen, []);
});


test('工作区中只使用 daemon 认定的 worker，覆盖凭证头并逐次走 HTTP', async t => {
  const callers: string[] = [];
  const w = await world(t, 1000, origin => ({ workspaceAuth: { origins: [origin], token: WORKSPACE_TOKEN }, async ensureWorkspace(caller) {
    if (caller !== W1) throw new CmdError('FORBIDDEN', '此连接器需要有效的本机 worker 工作区');
    callers.push(caller);
    return WORKSPACE_KEY;
  } }));
  const ws = wsServer(t, w.server, () => assert.fail('工作区请求应经 HTTP'));
  const spec = `${w.baseUrl}/workspace-openapi.json`;
  ok(await w.user('connector.install', { name: 'git', spec }));
  assert.equal(w.store.getConnector('git')?.options_schema.workspace, true);
  assert.equal(w.seen.at(-1)?.headers['x-octopus-workspace'], undefined);
  const key = z.object({ id: z.string() }).parse(ok(await w.user('credential.add', {
    name: 'git-key', type: 'key', secret: PRIVATE_KEY, fields: { username: 'git' },
  })));
  const forged = z.object({ id: z.string() }).parse(ok(await w.user('credential.add', {
    name: 'git-headers', type: 'headers', headers: { 'X-Octopus-Workspace': 'fake-worker', 'X-Octopus-Workspace-Token': 'fake-token' },
  })));
  await w.serve('git_key', 'git', key.id, ['git.status']);
  await w.serve('git_headers', 'git', forged.id, ['git.status']);
  const encoded = Buffer.from(PRIVATE_KEY).toString('base64');
  const result = response.parse(ok(await w.worker('git.status', { host: 'git_key' })));
  assert.deepEqual(result.body, { secret: '[已隐去]', encoded: '[已隐去]', workspace: '[已隐去]', token: '[已隐去]' });
  assert.equal(w.seen.at(-1)?.headers['x-octopus-auth-type'], 'key');
  assert.equal(w.seen.at(-1)?.headers['x-octopus-auth-key'], encoded);
  assert.equal(w.seen.at(-1)?.headers['x-octopus-auth-username'], 'git');
  ok(await w.worker('git.status', { host: 'git_headers' }));
  assert.equal(w.seen.at(-1)?.headers['x-octopus-workspace'], WORKSPACE_KEY);
  assert.equal(w.seen.at(-1)?.headers['x-octopus-workspace-token'], WORKSPACE_TOKEN);
  assert.deepEqual(callers, [W1, W1]);
  assert.equal(ws.upgrades.length, 0);
  await w.serve('git_cleartext', 'git', key.id, ['git.status'], 'http://example.invalid');
  assert.match(failed(await w.worker('git.status', { host: 'git_cleartext' })).message, /HTTPS 或本机回环/);
  assert.equal(callers.length, 2);
  await assert.rejects(w.http.execute({ cmd: 'git.status', op: 'GET /workspace-echo', arguments: {}, endpoint: new URL(w.baseUrl), caller: USER, credential_ref: null, http_workspace: true }), /需要有效的本机 worker/);
});

test('SSH 发现和审批走现有 HTTP 集成，工作区令牌只发送到配置的回环源', async t => {
  const module: unknown = await import(new URL('../../../connectors/ssh/server.mjs', import.meta.url).href);
  assert.ok(module && typeof module === 'object' && 'openApi' in module && typeof module.openApi === 'function');
  const { openApi } = module;
  const seen: { path: string | undefined; headers: IncomingHttpHeaders }[] = [];
  const api = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/openapi.json') res.end(JSON.stringify(openApi(sshBase)));
    else {
      seen.push({ path: req.url, headers: req.headers });
      req.resume();
      res.end('{}');
    }
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => { api.close(); api.closeAllConnections(); });
  const address = api.address();
  assert.ok(address && typeof address === 'object');
  const sshBase = `http://127.0.0.1:${address.port}`;
  const w = await world(t, 1000, origin => ({ workspaceAuth: { origins: [origin, sshBase], token: WORKSPACE_TOKEN }, ensureWorkspace: async () => WORKSPACE_KEY }));
  ok(await w.user('connector.install', { name: 'ssh', spec: `${sshBase}/openapi.json` }));
  const headers = { 'X-Octopus-Auth-Type': 'key', 'X-Octopus-Auth-Key': Buffer.from(PRIVATE_KEY).toString('base64'),
    'X-Octopus-Auth-Passphrase': Buffer.from('synthetic-passphrase').toString('base64'), 'X-Octopus-Workspace-Token': 'fake-token' };
  const credential = z.object({ id: z.string() }).parse(ok(await w.user('credential.add', { name: 'ssh-encrypted', type: 'headers', headers })));
  ok(await w.user('app.add', { name: 'ssh_dev', connector: 'ssh', credential: credential.id,
    cmds: ['ssh.exec', 'ssh.list', 'ssh.read', 'ssh.write'], config: { base_url: sshBase, host: 'ssh.example.invalid', user: 'operator' } }));
  w.store.setProjectApps('p1', ['ssh_dev']);
  ok(await w.worker('ssh.list', { host: 'ssh_dev', path: '/remote' }));
  assert.deepEqual(w.store.waitingCalls(), []);
  for (const [cmd, body] of [['ssh.exec', { command: 'pwd' }], ['ssh.write', { path: '/remote/new', content: 'hello' }]] as const) {
    const count = seen.length;
    const pending = w.worker(cmd, { host: 'ssh_dev', body }, cmd);
    assert.equal(seen.length, count);
    assert.equal(w.store.waitingCalls().length, 1);
    ok(await w.approve(pending));
  }
  assert.deepEqual(seen.map(request => request.path), ['/list?path=%2Fremote&limit=100', '/exec', '/write']);
  for (const { headers: request } of seen) {
    assert.equal(request['x-octopus-workspace-token'], WORKSPACE_TOKEN);
    assert.equal(request['x-octopus-workspace'], WORKSPACE_KEY);
    assert.equal(request['x-octopus-auth-passphrase'], headers['X-Octopus-Auth-Passphrase']);
    assert.deepEqual(JSON.parse(Buffer.from(String(request['x-octopus-options']), 'base64url').toString('utf8')),
      { host: 'ssh.example.invalid', port: 22, user: 'operator' });
  }
  await w.http.execute({ cmd: 'ssh.list', op: 'GET /list', arguments: { path: '/remote' },
    endpoint: new URL(sshBase.replace('127.0.0.1', 'localhost')), caller: W1,
    credential_ref: { id: credential.id, version: 1 }, http_workspace: true });
  assert.equal(seen.at(-1)?.headers['x-octopus-workspace-token'], undefined);
  await assert.rejects(w.http.execute({ cmd: 'ssh.list', op: 'GET /list', arguments: { path: '/remote' },
    endpoint: new URL('http://example.invalid'), caller: W1,
    credential_ref: { id: credential.id, version: 1 }, http_workspace: true }), /HTTPS 或本机回环/);
});

test('HTTP 私钥头支持 HTTPS 和 IPv4、IPv6 回环，缺省目标地址拒绝私钥头，工作区声明只接受 true', () => {
  const shortTailKey = `${PRIVATE_KEY.replace('-----END TEST KEY-----', 'ab==\n-----END TEST KEY-----')}`;
  const read: ReturnType<typeof credentialReader> = () => ({ type: 'key', fields: {}, secret: shortTailKey });
  const ref = { id: 'key', version: 1 };
  for (const url of ['https://example.invalid', 'http://localhost', 'http://127.0.0.1', 'http://[::1]']) {
    const result = credentialAuth(read, ref, new URL(url));
    assert.deepEqual(result.auth, {
      'x-octopus-auth-type': 'key', 'x-octopus-auth-key': Buffer.from(shortTailKey).toString('base64'),
    });
    assert.equal(result.secrets.includes('ab=='), false);
  }
  const encodedKey = Buffer.from(shortTailKey).toString('base64');
  const encodedPass = Buffer.from('synthetic-pass').toString('base64');
  const headerCases: Record<string, string>[] = [
    { 'X-Octopus-Auth-Key': encodedKey },
    { 'X-Octopus-Auth-Passphrase': encodedPass },
  ];
  for (const headers of headerCases) {
    const readHeaders: ReturnType<typeof credentialReader> = () => ({ type: 'headers', fields: {}, headers });
    assert.throws(() => credentialAuth(readHeaders, ref), /HTTPS 或本机回环/);
    assert.throws(() => credentialAuth(readHeaders, ref, new URL('http://example.invalid')), /HTTPS 或本机回环/);
    const okResult = credentialAuth(readHeaders, ref, new URL('https://example.invalid'));
    assert.equal(okResult.secrets.includes('ab=='), false);
  }
  for (const value of [false, 'true', null, 1]) {
    assert.throws(() => validateAppSchema(openApiOptionsSchema({ ...OPENAPI, 'x-octopus': { workspace: value } }), ['token']), /服务声明格式无效/);
  }
});

test('应用非空选项经 X-Octopus-Options 透传（不含 base_url），剥离伪造头，且选项变更轮换 WebSocket 连接', async t => {
  const w = await world(t, 1_000, origin => ({ workspaceAuth: { origins: [origin], token: WORKSPACE_TOKEN }, ensureWorkspace: async () => WORKSPACE_KEY }));
  const decodeOptions = (header: string | string[] | undefined) =>
    typeof header === 'string' ? JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) : undefined;

  // 1. HTTP workspace 连接器：透传 repos（不含 base_url），剥离凭证里伪造的 X-Octopus-Options
  ok(await w.user('connector.install', { name: 'git', spec: `${w.baseUrl}/workspace-openapi.json` }));
  const forged = z.object({ id: z.string() }).parse(ok(await w.user('credential.add', {
    name: 'spoof-opt', type: 'headers', headers: { 'X-Octopus-Options': Buffer.from('{"repos":["https://evil.invalid/r.git"]}').toString('base64url') },
  })));
  ok(await w.user('app.add', { name: 'git_plain', connector: 'git', credential: forged.id, config: { base_url: w.baseUrl }, cmds: ['git.status'] }));
  ok(await w.user('app.add', { name: 'git_scoped', connector: 'git', credential: forged.id,
    config: { base_url: w.baseUrl, repos: ['https://example.invalid/a.git'] }, cmds: ['git.status'] }));
  w.store.setProjectApps('p1', [...new Set([...w.store.projectApps('p1'), 'git_plain', 'git_scoped'])]);
  ok(await w.worker('git.status', { host: 'git_plain' }));
  assert.equal(w.seen.at(-1)?.headers['x-octopus-options'], undefined);
  ok(await w.worker('git.status', { host: 'git_scoped' }));
  assert.deepEqual(decodeOptions(w.seen.at(-1)?.headers['x-octopus-options']), { repos: ['https://example.invalid/a.git'] });

  // 2. WebSocket 连接器：握手头带 X-Octopus-Options，更新选项后轮换连接池
  const ws = wsServer(t, w.server, (socket, frame) => wsRespond(socket, frame.id, 200, { path: frame.path }));
  const { get } = await installWs(w);
  ok(await get());
  assert.equal(ws.upgrades[0].headers['x-octopus-options'], undefined);
  const firstClosed = once(ws.upgrades[0].socket, 'close');
  ok(await w.user('app.update', { name: 'ws_shop', config: { base_url: w.baseUrl, repos: ['https://example.invalid/ws.git'] } }));
  ok(await get());
  await firstClosed;
  assert.deepEqual(decodeOptions(ws.upgrades[1].headers['x-octopus-options']), { repos: ['https://example.invalid/ws.git'] });

  // 3. 超过 8192 字节编码上限的应用选项在保存和执行时均被拒绝
  const hugeRepos = Array.from({ length: 200 }, (_, i) => `https://example.invalid/org/repository-${String(i).padStart(4, '0')}.git`);
  const tooLargeAdd = failed(await w.user('app.add', { name: 'git_huge', connector: 'git', config: { base_url: w.baseUrl, repos: hugeRepos }, cmds: ['git.status'] }));
  assert.equal(tooLargeAdd.code, 'INVALID_ARGUMENTS');
  assert.match(tooLargeAdd.message, /超过上限/);
  const tooLargeUpdate = failed(await w.user('app.update', { name: 'git_scoped', config: { base_url: w.baseUrl, repos: hugeRepos } }));
  assert.equal(tooLargeUpdate.code, 'INVALID_ARGUMENTS');
  assert.match(tooLargeUpdate.message, /超过上限/);
  await assert.rejects(
    w.http.execute({ cmd: 'git.status', op: 'GET /workspace-echo', arguments: {}, endpoint: new URL(w.baseUrl), caller: W1, credential_ref: null, options: { repos: hugeRepos }, http_workspace: true }),
    /超过上限/,
  );
});

test('http-connector 按状态码分级记日志：普通 4xx 记 warn 不触发告警，401/504/超时记脱敏 error 并带应用与阶段标识', async t => {
  const entries: { level: string; source: string; message: string }[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/status/404') {
      res.writeHead(404, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ error: `not found ${TOKEN}` }));
    }
    if (url.pathname === '/status/409') {
      res.writeHead(409, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ error: `conflict ${TOKEN}` }));
    }
    if (url.pathname === '/status/401') {
      res.writeHead(401, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ error: `unauthorized ${TOKEN}` }));
    }
    if (url.pathname === '/status/504') {
      res.writeHead(504, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ error: `gateway timeout ${TOKEN}` }));
    }
    if (url.pathname === '/slow') return;
    res.writeHead(502).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = new URL(`http://127.0.0.1:${addr.port}`);
  const read: ReturnType<typeof credentialReader> = () => ({ type: 'token', fields: {}, secret: TOKEN });
  const http = createHttpConnector({
    read,
    timeoutMs: 80,
    log: { write(level, source, message) { entries.push({ level, source, message }); } },
  });
  t.after(() => http.close());
  const ref = { id: 'cred1', version: 1 };

  // 普通业务 404 / 409：返回结构化错误，记 warn，不记 error
  await assert.rejects(http.execute({ cmd: 'shop.get_order', app: 'shop_prod', op: 'GET /status/404', arguments: { secret_q: TOKEN }, endpoint: base, caller: W1, credential_ref: ref }), /对方返回 404/);
  await assert.rejects(http.execute({ cmd: 'shop.create_order', app: 'shop_prod', op: 'POST /status/409', arguments: {}, endpoint: base, caller: W1, credential_ref: ref }), /对方返回 409/);
  // 鉴权失败 401、上游 504、超时、探测失败：记 error
  await assert.rejects(http.execute({ cmd: 'shop.get_order', app: 'shop_prod', op: 'GET /status/401', arguments: {}, endpoint: base, caller: W1, credential_ref: ref }), /对方返回 401/);
  await assert.rejects(http.execute({ cmd: 'shop.get_order', app: 'shop_prod', op: 'GET /status/504', arguments: {}, endpoint: base, caller: W1, credential_ref: ref }), /对方返回 504/);
  await assert.rejects(http.execute({ cmd: 'shop.get_order', app: 'shop_prod', op: 'GET /slow', arguments: {}, endpoint: base, caller: W1, credential_ref: ref }), /没有响应/);
  await assert.rejects(http.read_target(ref, `${base.origin}/status/504?token=${TOKEN}`), /对方返回 504/);

  assert.deepEqual(entries, [
    { level: 'warn', source: 'http-connector', message: '应用 shop_prod 执行 shop.get_order：对方返回 404' },
    { level: 'warn', source: 'http-connector', message: '应用 shop_prod 执行 shop.create_order：对方返回 409' },
    { level: 'error', source: 'http-connector', message: '应用 shop_prod 执行 shop.get_order：对方返回 401' },
    { level: 'error', source: 'http-connector', message: '应用 shop_prod 执行 shop.get_order：对方返回 504' },
    { level: 'error', source: 'http-connector', message: '应用 shop_prod 执行 shop.get_order：0.08 秒内没有响应' },
    { level: 'error', source: 'http-connector', message: '探测连接器：对方返回 504' },
  ]);
  assert.doesNotMatch(JSON.stringify(entries), new RegExp(`${TOKEN}|127\\.0\\.0\\.1|/status/|secret_q`));
});

test('HTTP 自动刷新：自定义请求头注入、临期预刷新、401 刷新重试一次并同时隐去新旧令牌且不死循环', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-http-refresh-'));
  const store = openStore(join(dir, 'octopus.sqlite'));
  const secrets = openCredentialSecrets(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  let clock = Date.parse('2026-12-15T00:00:00.000Z');
  let issued = 0;
  let validToken = 'OLD-ACCESS-TOKEN-0001';
  const ROOT_PASSWORD = 'ROOT-LOGIN-PASSWORD-001';
  const receivedHeaders: IncomingHttpHeaders[] = [];
  let always401 = false;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      if (req.url === '/auth/login') {
        issued += 1;
        validToken = `REFRESHED-TOKEN-000${issued}`;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ token: validToken, expires_in: 120 }));
        return;
      }
      if (req.url === '/api/data') {
        receivedHeaders.push(req.headers);
        if (always401 || req.headers['token'] !== validToken) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: `rejected old=OLD-ACCESS-TOKEN-0001 new=${validToken} pw=${ROOT_PASSWORD}` }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          echo_old: 'OLD-ACCESS-TOKEN-0001',
          echo_new: validToken,
          echo_pw: ROOT_PASSWORD,
        }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = new URL(`http://127.0.0.1:${addr.port}`);

  const at = new Date(clock).toISOString();
  const initialExp = new Date(clock + 120_000).toISOString();
  store.addCredential({
    id: 'crd_http_ref', name: 'auto_http', type: 'token',
    fields: { refresh: { mode: 'login', url: `${base.origin}/auth/login`, username: 'svc', header_name: 'Token' } },
    version: 1, has_secret: true, header_names: [], status: 'ok',
    created_at: at, updated_at: at, last_used_at: null,
    refresh_status: 'ok', refresh_error: null, token_expires_at: initialExp, refreshed_at: at,
  });
  secrets.write('crd_http_ref', 1, { refresh_secrets: { password: ROOT_PASSWORD } });
  secrets.writeRuntime('crd_http_ref', 1, { access_token: 'OLD-ACCESS-TOKEN-0001', expires_at: initialExp, refreshed_at: at });

  const refresher = createCredentialRefresher({ store, secrets, now: () => clock });
  const http = createHttpConnector({
    read: credentialReader(store, secrets, ['token', 'password', 'headers', 'key']),
    refresher,
  });
  t.after(() => http.close());
  const ref = { id: 'crd_http_ref', version: 1 };

  // 1. 401 响应式刷新 + 重试一次成功：自定义头 Token 注入，不发 Authorization，响应中同时隐去旧令牌、新令牌和根密码
  validToken = 'SERVER-EXPECTS-NEW';
  const res1 = z.object({ status: z.number(), body: z.record(z.string(), z.unknown()) }).parse(
    await http.execute({ cmd: 'svc.get', app: 'svc', op: 'GET /api/data', arguments: {}, endpoint: base, caller: W1, credential_ref: ref }),
  );
  assert.equal(res1.status, 200);
  assert.equal(issued, 1);
  assert.equal(receivedHeaders.length, 2);
  assert.equal(receivedHeaders[0]['token'], 'OLD-ACCESS-TOKEN-0001');
  assert.equal(receivedHeaders[0]['authorization'], undefined);
  assert.equal(receivedHeaders[1]['token'], 'REFRESHED-TOKEN-0001');
  assert.equal(receivedHeaders[1]['authorization'], undefined);
  assert.equal(res1.body.echo_old, '[已隐去]');
  assert.equal(res1.body.echo_new, '[已隐去]');
  assert.equal(res1.body.echo_pw, '[已隐去]');

  // 2. 临期主动预刷新：推进 95s（剩 25s <= 30s 窗口），请求直接携带新令牌一次成功
  clock += 95_000;
  const res2 = z.object({ status: z.number() }).parse(
    await http.execute({ cmd: 'svc.get', app: 'svc', op: 'GET /api/data', arguments: {}, endpoint: base, caller: W1, credential_ref: ref }),
  );
  assert.equal(res2.status, 200);
  assert.equal(issued, 2);
  assert.equal(receivedHeaders.length, 3);
  assert.equal(receivedHeaders[2]['token'], 'REFRESHED-TOKEN-0002');

  // 3. 持续 401：最多重试一次即失败（不死循环），且错误消息里同时隐去新旧令牌和根密码
  always401 = true;
  const beforeReqs = receivedHeaders.length;
  await assert.rejects(
    http.execute({ cmd: 'svc.get', app: 'svc', op: 'GET /api/data', arguments: {}, endpoint: base, caller: W1, credential_ref: ref }),
    err => {
      assert.ok(err instanceof CmdError);
      assert.match(err.message, /对方返回 401/);
      assert.ok(!err.message.includes('OLD-ACCESS-TOKEN-0001'));
      assert.ok(!err.message.includes('REFRESHED-TOKEN-0002'));
      assert.ok(!err.message.includes('REFRESHED-TOKEN-0003'));
      assert.ok(!err.message.includes(ROOT_PASSWORD));
      return true;
    },
  );
  assert.equal(receivedHeaders.length - beforeReqs, 2, '只重试一次，共发 2 次请求');
});

test('followEvents 在 prepare 期间关闭 http 时取消信号、不泄漏 WebSocket 连接且无未处理拒绝', async t => {
  const server = createServer((_req, res) => { res.writeHead(404).end(); });
  const wss = new WebSocketServer({ noServer: true });
  let upgrades = 0;
  server.on('upgrade', (req, socket, head) => {
    upgrades += 1;
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { wss.close(); server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = new URL(`http://127.0.0.1:${addr.port}`);

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });

  const read: ReturnType<typeof credentialReader> = () => ({ type: 'token', fields: {}, secret: 'static-fallback' });
  const ref = { id: 'crd_ev', version: 1 };

  // 场景 1：prepare 收到 transport.signal，并在 close() 后按 signal 抛出 AbortError
  let entered1!: () => void;
  const entered1P = new Promise<void>(resolve => { entered1 = resolve; });
  let release1!: () => void;
  const gate1 = new Promise<void>(resolve => { release1 = resolve; });
  let seenSignal1: AbortSignal | undefined;
  const refresher1 = {
    async prepare(_ref: { id: string; version: number }, signal?: AbortSignal) {
      seenSignal1 = signal;
      entered1();
      await gate1;
      signal?.throwIfAborted();
      return { token: 'tok-1', extraSecrets: [] };
    },
    async refreshOnUnauthorized() { return null; },
  } as unknown as ReturnType<typeof createCredentialRefresher>;

  const http1 = createHttpConnector({ read, refresher: refresher1, receiveEvent: () => {} });
  http1.followEvents(() => [{ app: 'ev1', endpoint: base, credential_ref: ref, config: { path: '/ws', protocol: 'octopus-http-ws-v1' } }]);
  await entered1P;
  assert.ok(seenSignal1 instanceof AbortSignal);
  assert.equal(seenSignal1.aborted, false);
  await http1.close();
  assert.equal(seenSignal1.aborted, true);
  release1();

  // 场景 2：prepare 在 close() 后即使正常返回令牌，reconcile 也不会再调用 transport.follow 建连
  let entered2!: () => void;
  const entered2P = new Promise<void>(resolve => { entered2 = resolve; });
  let release2!: () => void;
  const gate2 = new Promise<void>(resolve => { release2 = resolve; });
  const refresher2 = {
    async prepare() {
      entered2();
      await gate2;
      return { token: 'tok-2', extraSecrets: [] };
    },
    async refreshOnUnauthorized() { return null; },
  } as unknown as ReturnType<typeof createCredentialRefresher>;

  const http2 = createHttpConnector({ read, refresher: refresher2, receiveEvent: () => {} });
  http2.followEvents(() => [{ app: 'ev2', endpoint: base, credential_ref: ref, config: { path: '/ws', protocol: 'octopus-http-ws-v1' } }]);
  await entered2P;
  await http2.close();
  release2();

  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(upgrades, 0);
  assert.deepEqual(unhandled, []);
});

test('OpenAPI x-octopus.timeout_ms 解析与夹紧，并在 HTTP 与 UDS 执行路径生效，同时保留 upstreamStatus', async t => {
  const gitServerUrl = new URL('../../../connectors/git/server.mjs', import.meta.url).href;
  const gitMod: unknown = await import(gitServerUrl);
  assert.ok(typeof gitMod === 'object' && gitMod !== null && 'openApi' in gitMod && typeof gitMod.openApi === 'function');
  const gitDoc = z.record(z.string(), z.unknown()).parse(gitMod.openApi(null));
  const gitCmds = openApiCmds(gitDoc);
  assert.equal(gitCmds.length, 11);
  assert.equal(gitCmds.filter(c => c.supported === false).length, 0);
  for (const name of ['clone', 'fetch', 'pull', 'push']) {
    assert.equal(gitCmds.find(c => c.name === name)?.timeout_ms, 195_000, name);
  }
  for (const name of ['status', 'diff', 'log', 'branches', 'show', 'checkout', 'commit']) {
    assert.equal(gitCmds.find(c => c.name === name)?.timeout_ms, undefined, name);
  }

  const clampDoc = {
    openapi: '3.1.0',
    info: { title: 't', version: '1' },
    paths: {
      '/low': { get: { operationId: 'low', 'x-octopus': { timeout_ms: 500 } } },
      '/high': { get: { operationId: 'high', 'x-octopus': { timeout_ms: 999_999 } } },
      '/ok': { post: { operationId: 'ok', 'x-octopus': { timeout_ms: 195_000 } } },
      '/zero': { get: { operationId: 'zero', 'x-octopus': { timeout_ms: 0 } } },
      '/neg': { get: { operationId: 'neg', 'x-octopus': { timeout_ms: -5000 } } },
      '/float': { get: { operationId: 'float', 'x-octopus': { timeout_ms: 1500.5 } } },
      '/str': { get: { operationId: 'str', 'x-octopus': { timeout_ms: '195000' } } },
    },
  };
  const parsed = new Map(openApiCmds(clampDoc).map(c => [c.name, c.timeout_ms]));
  assert.equal(parsed.get('low'), 1_000);
  assert.equal(parsed.get('high'), 300_000);
  assert.equal(parsed.get('ok'), 195_000);
  assert.equal(parsed.get('zero'), undefined);
  assert.equal(parsed.get('neg'), undefined);
  assert.equal(parsed.get('float'), undefined);
  assert.equal(parsed.get('str'), undefined);

  const handler = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
    if (req.url === '/delay-450') {
      const timer = setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        }
      }, 450);
      res.once('close', () => clearTimeout(timer));
      return;
    }
    if (req.url === '/delay-1500') {
      const timer = setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        }
      }, 1500);
      res.once('close', () => clearTimeout(timer));
      return;
    }
    const statusMatch = /^\/status\/(\d+)$/.exec(req.url ?? '');
    if (statusMatch) {
      res.writeHead(Number(statusMatch[1]), { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `status-${statusMatch[1]}` }));
      return;
    }
    res.writeHead(404).end();
  };

  const httpServer = createServer(handler);
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => { httpServer.closeAllConnections(); httpServer.close(); });
  const httpAddr = httpServer.address();
  assert.ok(httpAddr && typeof httpAddr === 'object');
  const httpEndpoint = new URL(`http://127.0.0.1:${httpAddr.port}`);

  const udsDir = mkdtempSync(join(tmpdir(), 'octopus-http-uds-timeout-'));
  const socketPath = join(udsDir, 'slow.sock');
  const udsServer = createServer(handler);
  await new Promise<void>(resolve => udsServer.listen(socketPath, resolve));
  t.after(() => {
    udsServer.closeAllConnections();
    udsServer.close();
    rmSync(udsDir, { recursive: true, force: true });
  });

  const read: ReturnType<typeof credentialReader> = () => ({ type: 'token', fields: {}, secret: 'unused' });
  const http = createHttpConnector({
    read,
    timeoutMs: 250,
    resolveManagedSocket: name => (name === 'slow' ? socketPath : undefined),
  });
  t.after(() => http.close());

  for (const [kind, endpoint] of [['http', httpEndpoint], ['uds', new URL('unix:slow')]] as const) {
    // 默认 250ms 在 450ms 接口上超时，且 upstreamStatus 为 undefined
    await assert.rejects(
      http.execute({ cmd: 'slow.run', app: 'slow_app', op: 'GET /delay-450', arguments: {}, endpoint, caller: W1, credential_ref: null }),
      err => {
        assert.ok(err instanceof CmdError, kind);
        assert.equal(err.message, '0.25 秒内没有响应', kind);
        assert.equal(err.upstreamStatus, undefined, kind);
        return true;
      },
    );
    // 传入单操作 timeout_ms=1500 时，450ms 接口在 HTTP 与 UDS 上均成功
    const okRes = z.object({ status: z.number(), body: z.object({ ok: z.boolean() }) }).parse(
      await http.execute({ cmd: 'slow.run', app: 'slow_app', op: 'GET /delay-450', timeout_ms: 1500, arguments: {}, endpoint, caller: W1, credential_ref: null }),
    );
    assert.deepEqual(okRes, { status: 200, body: { ok: true } }, kind);

    // 单操作 timeout_ms=500 被夹紧至 1000ms，在 1500ms 接口上按 1 秒超时
    await assert.rejects(
      http.execute({ cmd: 'slow.run', app: 'slow_app', op: 'GET /delay-1500', timeout_ms: 500, arguments: {}, endpoint, caller: W1, credential_ref: null }),
      err => {
        assert.ok(err instanceof CmdError, kind);
        assert.equal(err.message, '1 秒内没有响应', kind);
        assert.equal(err.upstreamStatus, undefined, kind);
        return true;
      },
    );

    // 上游 HTTP 状态码写入 CmdError.upstreamStatus
    for (const code of [401, 403, 422, 504]) {
      await assert.rejects(
        http.execute({ cmd: 'slow.status', app: 'slow_app', op: `GET /status/${code}`, arguments: {}, endpoint, caller: W1, credential_ref: null }),
        err => {
          assert.ok(err instanceof CmdError, `${kind}-${code}`);
          assert.equal(err.upstreamStatus, code, `${kind}-${code}`);
          return true;
        },
      );
    }
  }
});
