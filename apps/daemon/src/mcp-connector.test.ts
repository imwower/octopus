import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { CmdError, type ExecuteResult } from '@octopus/catalog';
import { createAuth, openPasswords } from './auth.ts';
import { createConnectors, registerConnectors } from './connector.ts';
import { credentialReader, openCredentialSecrets, redactCredentialArgs, registerCredentialCmds } from './credential.ts';
import { createCredentialRefresher } from './credential-refresh.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { createMcpConnector } from './mcp-connector.ts';
import { createTurns } from './runner.ts';
import { createApps } from './apps.ts';
import { openStore } from './store.ts';
import { enlistAgent } from './worker.ts';
import { failed, ok } from './testing.ts';

const USER = 'user:admin';
// grants、targets 都是 *：用全部程序和 main 看得到的全部目标（项目 p1 所选服务的凭证）。
const W1 = 'w1.ch1.local';
const AT = '2026-11-14T10:00:00.000Z';
// 测试用的假令牌：要发到假服务，但不能出现在库、执行记录和返回里。
const TOKEN = 'FAKE-MCP-TOKEN-0013';
// 带 / 的假令牌：对方回显时可以写成 \/ 或 \uXXXX。
const SLASH_TOKEN = 'FAKE/MCP/TOKEN-0013';
const MIB2 = 2 * 1024 * 1024;
const LEAK = 'BODY-SHOULD-NOT-LEAK';


const plain = (name: string) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } });
// 假服务的工具：名字要规范化的（驼峰、带 -）、标了只读提示的、各种出错方式的，和一个 schema 过大的。
const TOOLS = [
  { name: 'listOrders', description: '列出订单', inputSchema: { type: 'object', properties: { status: { type: 'string' } } } },
  { name: 'get-order', title: '查一个订单', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, annotations: { readOnlyHint: true } },
  ...['echo', 'escaped', 'fail', 'reject', 'gateway', 'denied', 'slow', 'drop', 'big'].map(plain),
  { name: 'huge', description: 'schema 过大', inputSchema: { type: 'object', properties: Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`field_${i}`, { type: 'string' }])) } },
];
const PAGE = 2;

type Seen = { method: string; path: string; headers: IncomingHttpHeaders; body: { id?: number; method: string; params?: Record<string, unknown> } | null };
const message = z.object({ id: z.number().optional(), method: z.string(), params: z.record(z.string(), z.unknown()).optional() });

// 本机假 MCP 服务（端口 0，只监听 127.0.0.1），按路径选回答方式：/mcp 回 JSON，/sse 回 SSE；
// /locked 一律 401，/old 回不认识的协议版本，/many 有 501 个工具，/loop 一直给同一个游标，/fat 每页一个约 1 MiB 说明的工具、一直有下一页，
// /hang 不回 DELETE。会话 ID 在 initialize 时发，之后要带着会话 ID 和协议版本。
async function fakeMcp(t: TestContext) {
  const seen: Seen[] = [];
  const open = new Set<string>();
  let sessions = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? message.parse(JSON.parse(raw)) : null;
      const path = req.url ?? '';
      seen.push({ method: req.method ?? '', path, headers: req.headers, body });
      if (path === '/locked') return void res.writeHead(401, { 'content-type': 'text/plain' }).end(LEAK);
      const sid = String(req.headers['mcp-session-id']);
      if (req.method === 'DELETE') {
        if (path === '/hang') return;
        open.delete(sid);
        return void res.writeHead(200).end();
      }
      if (!body || (body.method !== 'initialize' && (!open.has(sid) || req.headers['mcp-protocol-version'] !== '2025-11-25'))) return void res.writeHead(400).end();
      if (body.id === undefined) return void res.writeHead(202).end();
      const id = body.id;
      const reply = (payload: Record<string, unknown>, edit?: (text: string) => string) => send(res, path === '/sse', id, payload, edit);
      const params = body.params ?? {};
      if (body.method === 'initialize') {
        const session = `sess-${sessions += 1}`;
        open.add(session);
        res.setHeader('mcp-session-id', session);
        const result: Record<string, unknown> = {
          protocolVersion: path === '/old' ? '2099-01-01' : params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'fake', version: '1' },
        };
        if (path === '/meta-schema') {
          result._meta = {
            'x-octopus-service-schema': {
              auth: { mode: 'optional' },
              fields: [{ name: 'namespace', label: '命名空间', type: 'text', default: 'default' }],
            },
          };
        } else if (path === '/info-schema') {
          result.serverInfo = {
            name: 'fake', version: '1',
            options_schema: {
              auth: { mode: 'none' },
              fields: [{ name: 'base_url', label: '服务地址', type: 'url', required: true }],
            },
          };
        } else if (path === '/bad-schema') {
          result._meta = {
            'x-octopus-service-schema': { auth: { mode: 'required', types: ['ssh'] }, fields: [] },
          };
        } else if (path === '/redos-schema') {
          result._meta = {
            'x-octopus-service-schema': { auth: { mode: 'required' }, fields: [{ name: 'tag', label: '标签', type: 'url', pattern: '(a+)+$' }] },
          };
        } else if (path === '/null-schema') {
          result._meta = { 'x-octopus-service-schema': null };
        } else if (path === '/none-no-url-schema') {
          result._meta = { 'x-octopus-service-schema': { auth: { mode: 'none' }, fields: [] } };
        }
        return reply({ result });
      }
      if (body.method === 'tools/list') {
        if (path === '/many') return reply({ result: { tools: Array.from({ length: 501 }, (_, i) => plain(`t${i}`)) } });
        if (path === '/loop') return reply({ result: { tools: [plain('t')], nextCursor: 'same' } });
        if (path === '/fat') return reply({ result: { tools: [{ ...plain(`t${String(params.cursor)}`), description: 'd'.repeat(1024 * 1024) }], nextCursor: `c${String(params.cursor)}` } });
        return reply({ result: params.cursor === 'page-2' ? { tools: TOOLS.slice(PAGE) } : { tools: TOOLS.slice(0, PAGE), nextCursor: 'page-2' } });
      }
      const tool = String(params.name);
      if (tool === 'slow') return;
      if (tool === 'drop') {
        if (path !== '/sse') return void req.socket.destroy();
        // 先给出预备事件，再在响应前关掉流
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        return void res.end('id: e0\ndata:\n\n');
      }
      if (tool === 'fail') return reply({ result: { content: [{ type: 'text', text: LEAK }], isError: true } });
      if (tool === 'reject') return reply({ error: { code: -32602, message: LEAK } });
      if (tool === 'gateway') return void res.writeHead(502, { 'content-type': 'text/plain' }).end(LEAK);
      if (tool === 'denied') return void res.writeHead(403, { 'content-type': 'text/plain' }).end(LEAK);
      // 回显令牌，一处把 / 写成 \/，一处每个字符都写成 \uXXXX
      if (tool === 'escaped') {
        const auth = String(req.headers.authorization);
        const slash = JSON.stringify(auth).replaceAll('/', '\\/');
        const escaped = `"${[...auth].map(c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')}"`;
        return reply({ result: { content: [{ type: 'text', text: 'SLASH' }, { type: 'text', text: 'ESCAPED' }] } }, text => text.replace('"SLASH"', slash).replace('"ESCAPED"', escaped));
      }
      if (tool === 'big') return reply({ result: { content: [{ type: 'text', text: 'a'.repeat(MIB2 + 1) }] } });
      if (tool === 'echo') return reply({ result: { content: [{ type: 'text', text: `auth=${String(req.headers.authorization)}` }] } });
      reply({ result: { content: [{ type: 'text', text: '好' }], structuredContent: { tool, arguments: params.arguments } } });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return { seen, open, port: address.port };
}

// SSE 的回答：预备事件（空 data）、一条通知、一条与本请求同 id 的对方请求，最后才是响应。响应分两行 data、用 \r\n 换行，
// 两行之间的 \r 和 \n 分在两次写里：把块末尾的 \r 当成换行时，\n 会被当成空行，只拿前一行 data 结束事件，解析失败。
function send(res: ServerResponse, sse: boolean, id: number, payload: Record<string, unknown>, edit = (text: string) => text) {
  const text = edit(JSON.stringify({ jsonrpc: '2.0', id, ...payload }));
  if (!sse) return void res.writeHead(200, { 'content-type': 'application/json' }).end(text);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write('id: e1\ndata:\n\n');
  res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: '处理中' } })}\n\n`);
  res.write(`: 注释\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' })}\n\n`);
  const cut = text.indexOf(',');
  res.write(`data: ${text.slice(0, cut)}\r`);
  setTimeout(() => res.end(`\ndata:${text.slice(cut)}\r\n\r\n`), 10);
}

async function world(t: TestContext, timeoutMs = 300) {
  const mcp = await fakeMcp(t);
  const dir = mkdtempSync(join(tmpdir(), 'octopus-mcp-'));
  const db = join(dir, 'octopus.sqlite');
  const store = openStore(db);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'ch1', created_at: AT });
  enlistAgent(store, W1, { grants: ['*'], targets: ['*'] });
  const secrets = openCredentialSecrets(dir);
  const connectors = createConnectors([{ program: createMcpConnector({ read: credentialReader(store, secrets, ['token', 'headers']), timeoutMs }), source: 'builtin' }]);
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
  const urlOf = (path: string) => `http://127.0.0.1:${mcp.port}${path}`;
  const credential = async (name: string, path: string, secret = TOKEN) => {
    const added = z.object({ id: z.string(), name: z.string() }).parse(ok(await user('credential.add', {
      name, type: 'token', secret,
    })));
    return { ...added, url: urlOf(path) };
  };
  // 在 mcp 上建扩展程序 docs（读取用 spec 完整地址 + 可选纯认证凭证），再建服务配置 base_url 并勾上全部能用的命令、加进 p1（第 6.2.4 节）。
  async function extend(found: { id: string; name: string; url: string }) {
    const added = z.object({ cmds: z.array(z.object({ name: z.string(), supported: z.boolean() })) })
      .parse(ok(await user('connector.install', { name: 'docs', spec: found.url, credential: found.name })));
    ok(await user('app.add', { name: 'docs_svc', connector: 'docs', credential: found.id, config: { base_url: found.url }, cmds: added.cmds.filter(c => c.supported).map(c => c.name) }));
    store.setProjectApps('p1', ['docs_svc']);
  }
  // 影响外部的 cmd 按规则放行，不等确认
  const allow = (cmd: string, target_id = 'app:docs_svc') => store.addRule({ scope: 'all', project: null, cmd, target_id, created_from: null, created_at: AT });
  const calls = () => mcp.seen.filter(r => r.body?.method === 'tools/call');
  return { ...mcp, urlOf, db, store, daemon, user, worker, credential, extend, allow, calls };
}

// 库文件、执行记录、返回里都不能有令牌和对方的出错内容。
function assertNoSecrets(w: Awaited<ReturnType<typeof world>>, ...outputs: unknown[]) {
  const records = JSON.stringify(w.store.search({ project: null }, { kind: 'call' }, { limit: 1000, offset: 0, order: 'asc' }).rows);
  const dbBytes = readFileSync(w.db).toString('latin1');
  for (const secret of [TOKEN, SLASH_TOKEN, LEAK]) {
    assert.ok(!records.includes(secret), `执行记录含 ${secret}`);
    assert.ok(!dbBytes.includes(secret), `库文件含 ${secret}`);
    for (const output of outputs) assert.ok(!JSON.stringify(output).includes(secret), `返回含 ${secret}`);
  }
}

const reviewed = z.object({ cmds: z.array(z.object({ name: z.string(), op: z.string(), supported: z.boolean() })) });
const toolResult = z.object({ content: z.array(z.object({ type: z.string(), text: z.string() })), structuredContent: z.unknown().optional() });

test('整条链路：加 token 凭证 → 在 mcp 上建扩展程序读工具列表（分页）→ 服务配置 base_url 并勾选 → worker 确认后按原工具名调用；握手、会话头、协议版本头都带上，会话用完结束；令牌不在记录里', async t => {
  const w = await world(t);
  const docs = await w.credential('docs-dev', '/mcp');
  const read = reviewed.parse(ok(await w.user('connector.read', { spec: docs.url, credential: docs.name })));
  // 名字规范化，op 记原名；schema 过大的不支持
  assert.deepEqual(read.cmds.map(c => [`docs.${c.name.split('.').at(-1)}`, c.op, c.supported]).sort(), [
    ['docs.big', 'big', true],
    ['docs.denied', 'denied', true],
    ['docs.drop', 'drop', true],
    ['docs.echo', 'echo', true],
    ['docs.escaped', 'escaped', true],
    ['docs.fail', 'fail', true],
    ['docs.gateway', 'gateway', true],
    ['docs.get_order', 'get-order', true],
    ['docs.huge', 'huge', false],
    ['docs.list_orders', 'listOrders', true],
    ['docs.reject', 'reject', true],
    ['docs.slow', 'slow', true],
  ]);
  // 一次读取：initialize、initialized 通知、两页 tools/list（第二页带游标）、DELETE 结束会话
  assert.deepEqual(w.seen.map(r => [r.method, r.body?.method ?? null, r.body?.params?.cursor ?? null]), [
    ['POST', 'initialize', null], ['POST', 'notifications/initialized', null], ['POST', 'tools/list', null], ['POST', 'tools/list', 'page-2'], ['DELETE', null, null],
  ]);
  assert.deepEqual(w.seen[0].body?.params?.protocolVersion, '2025-11-25');
  for (const r of w.seen) {
    assert.equal(r.headers.authorization, `Bearer ${TOKEN}`);
    if (r.body?.method !== 'initialize') assert.deepEqual([r.headers['mcp-session-id'], r.headers['mcp-protocol-version']], ['sess-1', '2025-11-25']);
  }
  assert.match(String(w.seen[0].headers.accept), /application\/json.*text\/event-stream/);
  assert.equal(w.open.size, 0);

  // mcp 能读工具列表，没有固定 cmd；用的是建在它上面的扩展程序 docs。对方的只读提示（get-order）不采信，一律影响外部
  await w.extend(docs);
  const connectors = z.object({ connectors: z.array(z.object({ name: z.string(), protocol: z.string(), used_by: z.array(z.string()) })) });
  assert.deepEqual(connectors.parse(ok(await w.user('connector.list', {}))).connectors, [{ name: 'docs', protocol: 'mcp', used_by: ['docs_svc'] }]);
  assert.equal(z.object({ risk: z.string() }).parse(w.daemon.catalog.describe('docs.get_order', W1)).risk, 'read');
  const apps = z.object({ apps: z.array(z.object({ name: z.string(), builtin: z.boolean() })) }).parse(ok(await w.user('app.list', {}))).apps;
  assert.deepEqual(apps.filter(s => !s.builtin), [{ name: 'docs_svc', builtin: false }]);

  // 影响外部，等确认，同意后才发出；按原工具名调用，参数去掉 host
  const host = 'docs_svc';
  const before = w.calls().length;
  const pending = w.worker('docs.list_orders', { host, status: 'open' }, 'c1');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(w.calls().length, before);
  const [waiting] = w.store.waitingCalls();
  assert.ok(waiting, '应在等确认');
  ok(await w.user('approval.decide', { id: waiting.id, decision: 'once' }));
  const result = toolResult.parse(ok(await pending));
  assert.deepEqual(result.structuredContent, { tool: 'listOrders', arguments: { status: 'open' } });
  assert.deepEqual(w.calls().at(-1)?.body?.params, { name: 'listOrders', arguments: { status: 'open' } });
  const record = w.store.findCall(W1, 'docs.list_orders', 'c1');
  assert.deepEqual([record?.outcome, record?.target, record?.credential_id, record?.authorization], ['succeeded', 'docs_svc', 'app:docs_svc', 'once']);
  assert.equal(w.open.size, 0);
  assertNoSecrets(w, read, apps, result);
});

test('SSE 响应：跳过预备事件、通知和对方的请求，认出分两行、跨块的响应；回显的令牌换成固定字样', async t => {
  const w = await world(t);
  const docs = await w.credential('docs-sse', '/sse');
  const read = reviewed.parse(ok(await w.user('connector.read', { spec: docs.url, credential: docs.name })));
  assert.equal(read.cmds.length, TOOLS.length);
  await w.extend(docs);
  w.allow('docs.echo');
  w.allow('docs.get_order');
  const echoed = toolResult.parse(ok(await w.worker('docs.echo', { host: 'docs_svc' })));
  assert.equal(echoed.content[0].text, 'auth=[已隐去]');
  const got = toolResult.parse(ok(await w.worker('docs.get_order', { host: 'docs_svc', id: 'o1' })));
  assert.deepEqual(got.structuredContent, { tool: 'get-order', arguments: { id: 'o1' } });
  // 对方确实收到了令牌
  assert.equal(w.calls().at(-1)?.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(w.open.size, 0);
  assertNoSecrets(w, read, echoed, got);
});

test('调用出错：对方标了 isError、回 JSON-RPC 错误或 4xx 的记失败；5xx、超时、断开、超过上限记结果不明且不重放；错误只有固定措辞', async t => {
  for (const path of ['/mcp', '/sse']) {
    await t.test(path, async t => {
      const w = await world(t);
      const docs = await w.credential('docs', path);
      await w.extend(docs);
      for (const tool of ['fail', 'reject', 'gateway', 'denied', 'slow', 'drop', 'big']) w.allow(`docs.${tool}`);
      const host = 'docs_svc';
      const run = async (tool: string) => {
        const error = failed(await w.worker(`docs.${tool}`, { host }, tool));
        return [error.message, w.store.findCall(W1, `docs.${tool}`, tool)?.outcome];
      };
      assert.deepEqual(await run('fail'), ['对方的工具报告出错', 'failed']);
      assert.deepEqual(await run('reject'), ['对方返回错误（代码 -32602）', 'failed']);
      assert.deepEqual(await run('denied'), ['对方返回 403', 'failed']);
      assert.deepEqual(await run('gateway'), ['对方返回 502', 'uncertain']);
      assert.deepEqual(await run('slow'), ['0.3 秒内没有响应', 'uncertain']);
      const [dropped, outcome] = await run('drop');
      assert.match(String(dropped), path === '/sse' ? /^连接断开，没有拿到结果$/ : /^请求没有完成/);
      assert.equal(outcome, 'uncertain');
      assert.deepEqual(await run('big'), ['响应超过 2 MiB（状态码 200）', 'uncertain']);
      // 结果不明的不重放：同一 request_id 重试不再调用
      const count = w.calls().length;
      assert.equal(failed(await w.worker('docs.slow', { host }, 'slow')).code, 'EXECUTION_FAILED');
      assert.equal(w.calls().length, count);
      assertNoSecrets(w);
    });
  }
});

test('读取出错：连不上、协议版本不认识、工具超过 500 个时不保存，错误只有固定措辞和状态码', async t => {
  const w = await world(t);
  const read = async (name: string, path: string) => {
    const credential = await w.credential(name, path);
    return { error: failed(await w.user('connector.install', { name: 'docs', spec: credential.url, credential: credential.name })) };
  };
  const locked = await read('locked', '/locked');
  assert.deepEqual([locked.error.code, locked.error.message], ['EXECUTION_FAILED', '无法读取 OpenAPI 3 或 MCP 连接器：对方返回 401']);
  const old = await read('old', '/old');
  assert.equal(old.error.message, '无法读取 OpenAPI 3 或 MCP 连接器：对方的 MCP 协议版本不支持');
  const many = await read('many', '/many');
  assert.equal(many.error.message, '无法读取 OpenAPI 3 或 MCP 连接器：工具过多：超过 500 个');
  // 游标重复：第二页又给同一个游标就停，不请求到期限
  const listed = () => w.seen.filter(r => r.body?.method === 'tools/list').length;
  let before = listed();
  const loop = await read('loop', '/loop');
  assert.equal(loop.error.message, '无法读取 OpenAPI 3 或 MCP 连接器：工具列表的分页游标重复');
  assert.equal(listed() - before, 2);
  // 各页合计超过 2 MiB：每页一个略大于 1 MiB 的工具，第二页就停
  before = listed();
  const fat = await read('fat', '/fat');
  assert.equal(fat.error.message, '无法读取 OpenAPI 3 或 MCP 连接器：工具列表超过 2 MiB');
  assert.equal(listed() - before, 2);
  // 握手失败的没有会话；其余都结束了会话
  assert.equal(w.open.size, 0);
  assert.equal(w.store.getConnector('docs'), undefined);
  assertNoSecrets(w, locked, old, many, loop, fat);
});

test('回显的令牌写成 \\/ 或 \\uXXXX 转义时同样隐去：先解析再替换', async t => {
  for (const path of ['/mcp', '/sse']) {
    await t.test(path, async t => {
      const w = await world(t);
      const docs = await w.credential('docs', path, SLASH_TOKEN);
      await w.extend(docs);
      w.allow('docs.escaped');
      const echoed = toolResult.parse(ok(await w.worker('docs.escaped', { host: 'docs_svc' })));
      assert.deepEqual(echoed.content.map(c => c.text), ['[已隐去]', '[已隐去]']);
      assert.equal(w.calls().at(-1)?.headers.authorization, `Bearer ${SLASH_TOKEN}`);
      assertNoSecrets(w, echoed);
    });
  }
});

test('对方不回结束会话的 DELETE：已经拿到的结果不等到期限', async t => {
  const w = await world(t, 10_000);
  const docs = await w.credential('docs', '/hang');
  const started = Date.now();
  reviewed.parse(ok(await w.user('connector.read', { spec: docs.url, credential: docs.name })));
  assert.ok(Date.now() - started < 3000, `用了 ${Date.now() - started} 毫秒`);
  assert.equal(w.seen.at(-1)?.method, 'DELETE');
});

test('MCP 自动提取 options_schema：无声明沿用 mcp 默认规则，支持 initialize 元数据并校验非法声明', async t => {
  const w = await world(t);
  const plain = await w.credential('plain-mcp', '/mcp');
  const plainRead = z.object({ options_schema: z.unknown() }).loose().parse(ok(await w.user('connector.read', { spec: plain.url, credential: plain.name })));
  assert.deepEqual(plainRead.options_schema, {
    auth: { mode: 'optional', types: ['token', 'headers'] },
    fields: [{ name: 'base_url', label: '服务地址', type: 'url', required: true }],
  });

  const meta = await w.credential('meta-mcp', '/meta-schema');
  const metaRead = z.object({ options_schema: z.unknown() }).loose().parse(ok(await w.user('connector.read', { spec: meta.url, credential: meta.name })));
  assert.deepEqual(metaRead.options_schema, {
    auth: { mode: 'optional', types: ['token', 'headers'] },
    fields: [{ name: 'namespace', label: '命名空间', type: 'text', default: 'default' }],
  });
  ok(await w.user('connector.install', { name: 'meta_docs', spec: meta.url, credential: meta.name }));
  assert.deepEqual(w.store.getConnector('meta_docs')?.options_schema, metaRead.options_schema);
  // schema 未声明 base_url 时，MCP 扩展服务可回退使用扩展程序的 spec 地址，无需凭证也能保存
  ok(await w.user('app.add', { name: 'meta_anon', connector: 'meta_docs', cmds: ['meta_docs.get_order'] }));

  const noneNoUrl = await w.credential('none-no-url', '/none-no-url-schema');
  ok(await w.user('connector.install', { name: 'none_docs', spec: noneNoUrl.url, credential: noneNoUrl.name }));
  ok(await w.user('app.add', { name: 'none_anon', connector: 'none_docs', cmds: ['none_docs.get_order'] }));

  const info = await w.credential('info-mcp', '/info-schema');
  const infoRead = z.object({ options_schema: z.unknown() }).loose().parse(ok(await w.user('connector.read', { spec: info.url, credential: info.name })));
  assert.deepEqual(infoRead.options_schema, {
    auth: { mode: 'none' },
    fields: [{ name: 'base_url', label: '服务地址', type: 'url', required: true }],
  });
  ok(await w.user('connector.install', { name: 'info_docs', spec: info.url, credential: info.name }));
  // 声明了必填 base_url 时，缺少 base_url 拒绝保存；填上完整地址后成功
  assert.equal(failed(await w.user('app.add', { name: 'info_anon', connector: 'info_docs', cmds: ['info_docs.get_order'] })).code, 'INVALID_ARGUMENTS');
  ok(await w.user('app.add', { name: 'info_anon', connector: 'info_docs', config: { base_url: info.url }, cmds: ['info_docs.get_order'] }));

  for (const [name, path] of [['bad-mcp', '/bad-schema'], ['redos-mcp', '/redos-schema'], ['null-mcp', '/null-schema']] as const) {
    const cred = await w.credential(name, path);
    assert.equal(failed(await w.user('connector.read', { spec: cred.url, credential: cred.name })).code, 'INVALID_ARGUMENTS', path);
    assert.equal(failed(await w.user('connector.install', { name: 'bad_docs', spec: cred.url, credential: cred.name })).code, 'INVALID_ARGUMENTS', path);
  }
  assert.equal(w.store.getConnector('bad_docs'), undefined);
});

test('MCP 自动刷新：401 刷新令牌后重建会话重试一次成功并隐去新旧令牌，持续 401 不死循环', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-mcp-refresh-'));
  const store = openStore(join(dir, 'octopus.sqlite'));
  const secrets = openCredentialSecrets(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  let issued = 0;
  let validToken = 'MCP-SERVER-WANTS-NEW';
  let always401 = false;
  let sessionsCreated = 0;
  const seenAuth: string[] = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/oauth/token') {
        issued += 1;
        validToken = `MCP-FRESH-TOKEN-000${issued}`;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: validToken, expires_in: 3600 }));
        return;
      }
      if (req.url === '/mcp') {
        if (req.method === 'DELETE') {
          res.writeHead(200).end();
          return;
        }
        const authHeader = String(req.headers.authorization ?? '');
        seenAuth.push(authHeader);
        if (always401 || authHeader !== `Bearer ${validToken}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const rpc = JSON.parse(bodyText) as { id?: number; method?: string };
        res.writeHead(200, {
          'content-type': 'application/json',
          ...(rpc.method === 'initialize' ? { 'mcp-session-id': `sid-${++sessionsCreated}` } : {}),
        });
        if (rpc.method === 'initialize') {
          res.end(JSON.stringify({
            jsonrpc: '2.0', id: rpc.id,
            result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'docs-auto' } },
          }));
          return;
        }
        if (rpc.method === 'notifications/initialized') {
          res.end();
          return;
        }
        if (rpc.method === 'tools/call') {
          res.end(JSON.stringify({
            jsonrpc: '2.0', id: rpc.id,
            result: { content: [{ type: 'text', text: `old=MCP-OLD-TOKEN-0001 new=${validToken}` }] },
          }));
          return;
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [] } }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  const at = '2026-12-15T00:00:00.000Z';
  const exp = '2026-12-15T01:00:00.000Z';
  store.addCredential({
    id: 'crd_mcp_ref', name: 'auto_mcp', type: 'token',
    fields: { refresh: { mode: 'oauth2', url: `${base}/oauth/token`, client_id: 'mcp-cli' } },
    version: 1, has_secret: true, header_names: [], status: 'ok',
    created_at: at, updated_at: at, last_used_at: null,
    refresh_status: 'ok', refresh_error: null, token_expires_at: exp, refreshed_at: at,
  });
  secrets.write('crd_mcp_ref', 1, { refresh_secrets: { client_secret: 'mcp-client-secret-1' } });
  secrets.writeRuntime('crd_mcp_ref', 1, { access_token: 'MCP-OLD-TOKEN-0001', expires_at: exp, refreshed_at: at });

  const refresher = createCredentialRefresher({ store, secrets, now: () => Date.parse(at) });
  const mcp = createMcpConnector({ read: credentialReader(store, secrets, ['token', 'headers']), refresher });
  const ref = { id: 'crd_mcp_ref', version: 1 };

  // 1. 首次 initialize 返回 401 -> 刷新令牌并重建完整 MCP 会话重试一次成功，结果同时隐去新旧令牌
  const result = z.object({ content: z.array(z.object({ text: z.string() })) }).parse(
    await mcp.execute({
      cmd: 'docs.echo', op: 'echo', arguments: {},
      endpoint: new URL(`${base}/mcp`), caller: W1, credential_ref: ref,
    }),
  );
  assert.equal(issued, 1);
  assert.equal(sessionsCreated, 1);
  assert.equal(seenAuth[0], 'Bearer MCP-OLD-TOKEN-0001');
  assert.equal(seenAuth[1], 'Bearer MCP-FRESH-TOKEN-0001');
  assert.equal(result.content[0].text, 'old=[已隐去] new=[已隐去]');

  // 2. 持续 401：只重建重试一次，失败报 对方返回 401 且附带 upstreamStatus=401，不死循环
  always401 = true;
  const authBefore = seenAuth.length;
  await assert.rejects(
    mcp.execute({
      cmd: 'docs.echo', op: 'echo', arguments: {},
      endpoint: new URL(`${base}/mcp`), caller: W1, credential_ref: ref,
    }),
    err => err instanceof CmdError && err.code === 'EXECUTION_FAILED' && err.upstreamStatus === 401 && /对方返回 401/.test(err.message),
  );
  assert.equal(seenAuth.length - authBefore, 2, '只重试一次，共两次 initialize POST');
});

test('MCP 非 2xx 错误在 CmdError 上保留 upstreamStatus（401/403/5xx）', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-mcp-status-'));
  const store = openStore(join(dir, 'octopus.sqlite'));
  const secrets = openCredentialSecrets(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      if (req.method === 'DELETE') {
        res.writeHead(200).end();
        return;
      }
      const match = /^\/status\/(\d+)$/.exec(req.url ?? '');
      if (match) {
        const code = Number(match[1]);
        const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method?: string };
        if (rpc.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sid-status' });
          res.end(JSON.stringify({
            jsonrpc: '2.0', id: rpc.id,
            result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'status-test' } },
          }));
          return;
        }
        if (rpc.method === 'notifications/initialized') {
          res.writeHead(200).end();
          return;
        }
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `status-${code}` }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  const mcp = createMcpConnector({ read: credentialReader(store, secrets, ['token', 'headers']) });
  for (const [code, expectedUncertain] of [[401, false], [403, false], [502, true], [504, true]] as const) {
    await assert.rejects(
      mcp.execute({
        cmd: 'docs.call', op: 'call', arguments: {},
        endpoint: new URL(`${base}/status/${code}`), caller: W1, credential_ref: null,
      }),
      err => {
        assert.ok(err instanceof CmdError, String(code));
        assert.equal(err.code, 'EXECUTION_FAILED', String(code));
        assert.equal(err.message, `对方返回 ${code}`, String(code));
        assert.equal(err.upstreamStatus, code, String(code));
        assert.equal(err.uncertain, expectedUncertain, String(code));
        return true;
      },
    );
  }
});
