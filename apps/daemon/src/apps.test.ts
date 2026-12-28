import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { CmdError, type ExecuteResult } from '@octopus/catalog';
import { createAuth, openPasswords } from './auth.ts';
import { createDaemon } from './index.ts';
import { registerEventCmds } from './events.ts';
import { registerFetchApp } from './fetch-app.ts';
import { registerArtifactCmds } from './artifact.ts';
import { openConductorAuth } from './conductor-auth.ts';
import { registerGrantTokenCmds } from './conductor-cmds.ts';
import { createMailbox } from './mailbox.ts';
import { ensureOctopusProject, registerManageCmds } from './manage.ts';
import { createConnectors, matchCredentialAuth, registerConnectors, validateAppSchema, type CmdSnapshot, type Connector, type ConnectorCall, type Manifest, type AppSchema } from './connector.ts';
import { openCredentialSecrets } from './credential.ts';
import { createCredentialRefresher } from './credential-refresh.ts';
import { createTurns } from './runner.ts';
import { createApps } from './apps.ts';
import { openStore, type Credential } from './store.ts';
import { enlistAgent } from './worker.ts';

const USER = 'user:admin';
const MAIN = 'main.ch1.local';
const CHAT = 'chat.ch1.local';
// W1 的 grants、targets 都是 *；W2 只授予了 http 和 DEV；W3 没授予程序；WX 在另一个项目 p2，全部授予。
const W1 = 'w1.ch1.local';
const W2 = 'w2.ch1.local';
const W3 = 'w3.ch1.local';
const WX = 'w1.cx.local';
const AT = '2026-11-20T10:00:00.000Z';

function ok(r: ExecuteResult | object) {
  assert.ok(!('error' in r), JSON.stringify(r));
  return 'result' in r ? r.result : r;
}
function failed(r: ExecuteResult | object) {
  assert.ok('error' in r, JSON.stringify(r));
  return z.object({ code: z.string(), message: z.string(), disabled_reason: z.string().optional() }).parse(r.error);
}

const credential = (id: string, name: string, type: Credential['type'] = 'token'): Credential => ({
  id, name, type, fields: type === 'password' ? { username: 'ops' } : type === 'key' ? { username: 'deploy' } : {},
  version: 1, has_secret: type !== 'headers', header_names: type === 'headers' ? ['X-Api-Key'] : [], status: 'unchecked', created_at: AT, updated_at: AT, last_used_at: null,
  refresh_status: null, refresh_error: null, token_expires_at: null, refreshed_at: null,
});
const DEV = credential('crd_dev', 'shop-dev', 'token');
const PROD = credential('crd_prod', 'shop-prod', 'password');
const WEB = credential('crd_web', 'web1', 'key');
const DEV_URL = 'https://shop-dev.acme.test';
const PROD_URL = 'https://shop-prod.acme.test';
const SHOP_SPEC = 'https://shop-dev.acme.test/openapi.json';

const orders = (extra: Record<string, unknown> = {}) => ({ type: 'object', properties: { status: { type: 'string' }, ...extra }, required: ['status'], additionalProperties: false });
// 接口文档里读到的命令：list_orders 只读，cancel_order 影响外部，odd 的 schema 转换不了。
const READ: CmdSnapshot[] = [
  { name: 'listOrders', description: '列出订单', input_schema: orders(), op: 'GET /orders' },
  { name: 'cancel_order', description: '取消订单', input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, op: 'POST /orders/{id}/cancel' },
  { name: 'odd', description: '奇怪的', input_schema: { type: 'object', if: { type: 'object' }, then: {} }, op: 'GET /odd' },
];

// 只在测试里用的假基础程序：一条固定 cmd，能读命令；读到什么按凭证记录 ID（不选凭证时按 spec）放在 reads 里，没放的读取失败。
function fakeConnector(name = 'http') {
  const calls: ConnectorCall[] = [];
  const reads = new Map<string, CmdSnapshot[]>();
  const schemas = new Map<string, AppSchema | null>();
  const readCalls: { id: string | null; spec?: string }[] = [];
  let healthy = true;
  const manifest: Manifest = {
    name, version: '0.1.0', credential_types: ['token', 'password', 'headers'], reads_target: true,
    config: [{ name: 'timeout_ms', label: '超时', required: false }],
    cmds: [{ name: `${name}.get`, description: '读一个地址', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }, risk: 'read', targeted: true }],
  };
  const program: Connector = {
    manifest: () => manifest,
    async health() {
      if (!healthy) throw new Error('连不上');
      return { status: 'running' };
    },
    async read_target(ref, spec) {
      readCalls.push({ id: ref?.id ?? null, spec });
      const key = ref?.id ?? `spec:${spec}`;
      const found = reads.get(key);
      if (!found) throw new CmdError('EXECUTION_FAILED', '拒绝连接');
      return { suggested_name: 'Shop', version: '1.0.0', cmds: found, options_schema: schemas.has(key) ? schemas.get(key) : null };
    },
    async execute(call) {
      calls.push(call);
      return { ok: calls.length };
    },
    close: async () => {},
  };
  return { program, calls, reads, schemas, readCalls, fail: () => { healthy = false; } };
}

function world(t: TestContext, browser: Pick<Parameters<typeof createApps>[0], 'browserEngineStatus'> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-apps-'));
  const path = join(dir, 'octopus.sqlite');
  const store = openStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const [id, project] of [['ch1', 'p1'], ['cx', 'p2']]) store.addChannel({ id, project, name: id, created_at: AT });
  for (const c of [DEV, PROD, WEB]) store.addCredential(c);
  enlistAgent(store, W1, { grants: ['*'], targets: ['*'] });
  enlistAgent(store, W2, { grants: ['http'], targets: ['app:shop_dev'] });
  enlistAgent(store, W3, { grants: [], targets: ['*'] });
  enlistAgent(store, WX, { grants: ['*'], targets: ['*'] });
  const fake = fakeConnector();
  fake.reads.set(DEV.id, READ);
  fake.reads.set(`spec:${SHOP_SPEC}`, READ);

  const connectors = createConnectors([{ program: fake.program, source: 'custom' }]);
  const apps = createApps({ store, connectors, cmds: () => daemon.cmds(), browserEngineStatus: engine => engine === 'container:chrome' ? 'ready' : 'unavailable', ...browser });
  const mailbox = createMailbox({ store, turns: createTurns(store), readOnly: apps.readOnly, resolveTarget: apps.resolveTarget });
  const daemon = createDaemon({
    auth: createAuth({ passwords: openPasswords(dir) }), mailbox, dynamic: apps.dynamic, enabled: apps.enabled, disabledReason: apps.disabledReason, visible: apps.visible, version: apps.version,
  });
  registerEventCmds(daemon.register, store, { onEvent: event => mailbox.schedules.receive(event) });
  registerManageCmds(daemon.register, store, { list: async () => [] }, { model: () => undefined, createProjectRoles: () => () => {} }, daemon.sockets, { apps, mailbox });
  apps.register(daemon.register, mailbox);
  registerConnectors(daemon.register, { connectors, apps, store, mailbox, cmds: daemon.cmds });
  const describe = (caller: string, name: string, host?: string) => daemon.catalog.describe(name, caller, host);
  const exec = (caller: string, name: string, args: unknown, request_id?: string) => daemon.catalog.execute({ name, arguments: args, request_id }, caller);
  const user = (name: string, args: unknown) => exec(USER, name, args);
  const listed = (caller: string) => z.object({ cmds: z.array(z.object({ name: z.string(), version: z.string().nullable(), enabled: z.boolean(), disabled_reason: z.string().optional() })) })
    .parse(daemon.catalog.discover({ limit: 200 }, caller)).cmds;
  const names = (caller: string, prefix: string) => listed(caller).filter(c => c.name.startsWith(prefix)).map(c => [c.name, c.enabled]);
  // 扩展程序 shop：读完整地址接口文档，用 DEV 提供认证。
  const addShop = async () => ok(await user('connector.install', { name: 'shop', spec: SHOP_SPEC, credential: DEV.name }));
  const select = (project: string, list: string[]) => user('project.update', { id: project, apps: list });
  // 等确认中的一次调用：返回它的执行记录 id 和结果
  async function waiting(caller: string, name: string, args: unknown, request_id: string) {
    const result = exec(caller, name, args, request_id);
    await new Promise(resolve => setImmediate(resolve));
    const row = store.waitingCalls().find(r => r.from === caller && r.request_id === request_id);
    assert.ok(row, `应在等确认：${JSON.stringify(await Promise.race([result, Promise.resolve('pending')]))}`);
    return { id: row.id, result };
  }
  return { dir, path, store, fake, connectors, apps, mailbox, daemon, describe, exec, user, listed, names, addShop, select, waiting };
}

const extensionView = z.object({
  name: z.string(), protocol: z.string(), version: z.string(), spec: z.string().nullable(), options_schema: z.unknown(),
  read_at: z.string().nullable(), used_by: z.array(z.string()),
  cmds: z.array(z.object({ name: z.string(), op: z.string(), supported: z.boolean() })),
});
const diff = z.object({
  cmds: z.array(z.object({ name: z.string(), op: z.string(), supported: z.boolean(), change: z.string().nullable().default(null), op_changed: z.boolean().default(false) })),
  removed: z.array(z.string()).default([]),
});

test('扩展程序：读取只供审阅不保存；保存后版本 1.0.0，命令名规范化并加程序名前缀，识别不了的指令标为不支持；读取用的凭证不存在程序上', async t => {
  const w = world(t);
  for (const name of ['http', 'mcp', 'browser', 'shell', 'service', 'project']) {
    assert.equal(failed(await w.user('connector.install', { name, spec: SHOP_SPEC, credential: DEV.name })).code, 'INVALID_ARGUMENTS');
  }
  assert.equal(failed(await w.user('connector.read', { spec: SHOP_SPEC, credential: WEB.name })).code, 'EXECUTION_FAILED');
  const read = diff.parse(ok(await w.user('connector.read', { spec: SHOP_SPEC, credential: DEV.name })));
  assert.deepEqual(read.cmds.map(c => [c.name, c.op, c.supported, c.change]), [
    ['shop.list_orders', 'GET /orders', true, null],
    ['shop.cancel_order', 'POST /orders/{id}/cancel', true, null],
    ['shop.odd', 'GET /odd', false, null],
  ]);
  assert.equal(w.store.getConnector('shop'), undefined);
  assert.deepEqual(w.fake.readCalls.at(-1), { id: DEV.id, spec: SHOP_SPEC });

  const saved = extensionView.parse(await w.addShop());
  assert.deepEqual([saved.version, saved.protocol, saved.spec, saved.read_at !== null, saved.used_by], ['1.0.0', 'http', SHOP_SPEC, true, []]);
  assert.ok(!('credential' in saved));
  assert.deepEqual(saved.cmds.map(c => [c.name, c.supported]), [['shop.cancel_order', true], ['shop.list_orders', true], ['shop.odd', false]]);
  assert.equal(failed(await w.user('connector.install', { name: 'shop', spec: SHOP_SPEC })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.user('connector.update', { name: 'shop', cmds: [] })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.user('connector.read', { spec: '/openapi.json' })).code, 'INVALID_ARGUMENTS');
  // 不选凭证读完整地址
  w.fake.reads.set('spec:https://docs.acme.test/openapi.json', [READ[0]]);
  const open = extensionView.parse(ok(await w.user('connector.install', { name: 'docs', spec: 'https://docs.acme.test/openapi.json' })));
  assert.deepEqual([open.cmds.map(c => c.name), w.fake.readCalls.at(-1)], [['docs.list_orders'], { id: null, spec: 'https://docs.acme.test/openapi.json' }]);
  // 设置类，只给 user
  for (const name of ['connector.read', 'connector.install', 'connector.update', 'connector.uninstall']) for (const caller of [MAIN, W1]) assert.equal(failed(w.describe(caller, name)).code, 'NOT_FOUND', name);
});

test('重新读取：列出新增、已移除、说明有变化和操作变了，保存才生效；仍在的保留启用状态；移除的从程序和服务里去掉、规则删除；操作变了的规则删除、等待中的请求失效；版本第三位加一', async t => {
  const w = world(t);
  await w.addShop();
  ok(await w.user('app.add', { name: 'shop_dev', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.cancel_order', 'shop.list_orders'] }));
  ok(await w.select('p1', ['shop_dev']));
  const cancel = await w.waiting(W1, 'shop.cancel_order', { host: 'shop_dev', id: 'o1' }, 'c1');
  const ruleCancel = w.store.addRule({ scope: 'all', project: null, cmd: 'shop.cancel_order', target_id: 'app:shop_dev', created_from: null, created_at: AT });
  const ruleList = w.store.addRule({ scope: 'all', project: null, cmd: 'shop.list_orders', target_id: 'app:shop_dev', created_from: null, created_at: AT });

  // 对方的文档变了：list_orders 说明变了，cancel_order 换了路径，odd 没了，多了 refund
  w.fake.reads.set(DEV.id, [
    { ...READ[0], description: '列出全部订单' },
    { ...READ[1], op: 'POST /orders/{id}/void' },
    { name: 'refund', description: '退款', input_schema: { type: 'object', properties: {} }, op: 'POST /refund' },
  ]);
  const reviewed = ok(await w.user('connector.read', { existing_name: 'shop', spec: SHOP_SPEC, credential: DEV.name }));
  const read = diff.parse(reviewed);
  assert.deepEqual(read.cmds.map(c => [c.name, c.change, c.op_changed]), [
    ['shop.list_orders', 'changed', false], ['shop.cancel_order', 'changed', true], ['shop.refund', 'added', false],
  ]);
  assert.deepEqual(read.removed, ['shop.odd']);
  // 审阅时带完整说明和输入 schema
  const full = z.object({ cmds: z.array(z.looseObject({ name: z.string(), description: z.string(), input_schema: z.record(z.string(), z.unknown()) })) }).parse(reviewed);
  assert.deepEqual(full.cmds.map(c => [c.name, c.description, c.input_schema]), [
    ['shop.list_orders', '列出全部订单', READ[0].input_schema], ['shop.cancel_order', '取消订单', READ[1].input_schema],
    ['shop.refund', '退款', { type: 'object', properties: {} }],
  ]);
  // 只读取不生效
  assert.equal(w.store.getConnectorCmd('shop.cancel_order')?.op, 'POST /orders/{id}/cancel');
  assert.equal(w.store.waitingCalls().length, 1);
  const outdated = failed(await w.user('connector.update', { name: 'shop', credential: DEV.name, cmds: [{ name: 'shop.odd', enabled: true }] }));
  assert.equal(outdated.code, 'INVALID_ARGUMENTS');

  const saved = z.object({ rules_removed: z.number() }).and(extensionView).parse(ok(await w.user('connector.update', { name: 'shop', credential: DEV.name })));
  assert.deepEqual([saved.version, saved.rules_removed], ['1.0.0', 1]);
  assert.deepEqual(saved.cmds.map(c => [c.name, c.op]), [
    ['shop.cancel_order', 'POST /orders/{id}/void'], ['shop.list_orders', 'GET /orders'], ['shop.refund', 'POST /refund'],
  ]);
  // 操作变了：规则删除、等待中的请求失效
  assert.match(failed(await cancel.result).message, /操作或授权要求已变更/);
  assert.deepEqual(w.store.listRules().map(r => r.id), [ruleList.id]);
  assert.ok(!w.store.listRules().some(r => r.id === ruleCancel.id));
  // 服务里：仍在的保留开关，新增的停用、标“新增”，移除的去掉
  assert.deepEqual(w.store.listAppCmds('shop_dev'), [{ cmd: 'shop.cancel_order', enabled: true }, { cmd: 'shop.list_orders', enabled: true }]);
  const service = z.object({ apps: z.array(z.looseObject({ name: z.string(), cmds: z.array(z.looseObject({ name: z.string(), enabled: z.boolean().optional(), new: z.boolean().optional() })).optional() })) })
    .parse(ok(await w.user('app.list', {}))).apps.find(s => s.name === 'shop_dev');
  assert.deepEqual(service?.cmds?.map(c => [c.name, c.enabled, c.new]), [['shop.cancel_order', true, false], ['shop.list_orders', true, false], ['shop.refund', false, true]]);
  ok(await w.user('connector.update', { name: 'shop', credential: DEV.name }));
  assert.equal(w.store.getConnector('shop')?.version, '1.0.0');
  // 对方去掉了全部命令：都从服务里去掉
  w.fake.reads.set(DEV.id, []);
  ok(await w.user('connector.update', { name: 'shop', credential: DEV.name }));
  assert.deepEqual([w.store.listConnectorCmds('shop'), w.store.listAppCmds('shop_dev'), w.store.listRules()], [[], [], []]);
});

test('connector.uninstall 拒绝删除被服务引用的扩展程序并列出引用', async t => {
  const w = world(t);
  await w.addShop();
  for (const name of ['shop_dev', 'shop_prod']) {
    ok(await w.user('app.add', { name, credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.cancel_order'] }));
  }
  const { connectors: [shop] } = z.object({ connectors: z.array(extensionView) }).parse(ok(await w.user('connector.list', {})));
  assert.deepEqual(shop.used_by, ['shop_dev', 'shop_prod']);
  const blocked = await w.user('connector.uninstall', { name: 'shop' });
  assert.ok('error' in blocked);
  assert.match(blocked.error.message, /正被应用使用：shop_dev、shop_prod/);
  assert.deepEqual(blocked.error.used_by, shop.used_by);
  for (const name of shop.used_by) {
    ok(await w.user('app.remove', { name }));
    assert.deepEqual(w.store.listAppCmds(name), []);
  }
  ok(await w.user('connector.uninstall', { name: 'shop' }));
  assert.equal(w.store.getConnector('shop'), undefined);
  assert.deepEqual(w.store.listConnectorCmds('shop'), []);
  assert.ok(w.store.getCredential(DEV.id));
});

test('内置 fetch 功能遵循项目和频道的启用状态', async t => {
  const w = world(t);
  registerFetchApp(w.daemon.register, w.store);
  const enabled = () => z.object({ enabled: z.boolean() }).parse(w.describe(W1, 'fetch.get')).enabled;
  const execute = () => w.exec(W1, 'fetch.get', { url: 'https://example.test' });
  assert.equal(enabled(), true);
  ok(await w.user('channel.update', { id: 'ch1', apps: { fetch: false } }));
  assert.equal(enabled(), false);
  assert.equal(failed(await execute()).code, 'CMD_DISABLED');
  ok(await w.select('p1', []));
  assert.equal(enabled(), false);
  ok(await w.user('channel.update', { id: 'ch1', apps: {} }));
  assert.equal(enabled(), true);
  ok(await w.user('project.update', { id: 'p1', disabled_apps: ['fetch'] }));
  assert.equal(enabled(), false);
  assert.equal(failed(await execute()).code, 'CMD_DISABLED');
  ok(await w.user('channel.update', { id: 'ch1', apps: { fetch: true } }));
  assert.equal(enabled(), true);
});

test('app.remove 拒绝删除所有内置应用并保留 fetch 配置', async t => {
  const w = world(t);
  const config = { allow_domains: ['example.com'] };
  const saved = z.object({ config: z.record(z.string(), z.unknown()) }).parse(ok(await w.user('app.update', { name: 'fetch', config }))).config;
  assert.deepEqual(saved.allow_domains, config.allow_domains);
  for (const name of ['daemon', 'artifact', 'ui', 'browser', 'fetch']) {
    assert.deepEqual(failed(await w.user('app.remove', { name })), { code: 'INVALID_ARGUMENTS', message: '不能删除内置应用' }, name);
  }
  assert.deepEqual(w.store.getApp('fetch')?.config, saved);
});

test('app.add：一条凭证加勾选的命令，单一程序、匹配凭证与指令；命令开关默认按勾选，不加入任何项目', async t => {
  const w = world(t);
  await w.addShop();
  const add = (args: Record<string, unknown>) => w.user('app.add', { name: 'shop_dev', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.list_orders'], ...args });
  for (const [args, message] of [
    [{ name: 'Shop' }, /小写字母/], [{ name: 'daemon' }, /内置应用/], [{ credential: 'crd_none' }, /凭证不存在：crd_none/],
    [{ cmds: ['shop.list_orders', 'shop.list_orders'] }, /不能重复/],
    [{ credential: WEB.id }, /凭证不符合程序要求/], [{ cmds: ['fetch.get'] }, /不能启用指令/],
    [{ cmds: ['shop.nope'] }, /不能启用指令/], [{ cmds: ['shop.odd'] }, /不能启用指令/],
  ] as const) assert.match(failed(await add(args)).message, message, JSON.stringify(args));
  assert.deepEqual(w.store.listApps(), []);
  const view = z.looseObject({
    name: z.string(), credential: z.looseObject({ id: z.string(), name: z.string(), type: z.string(), status: z.string() }).nullable(),
    status: z.string().nullable(), config: z.record(z.string(), z.unknown()), projects: z.array(z.string()),
    connector: z.string(), cmds: z.array(z.looseObject({ name: z.string(), enabled: z.boolean() })),
  });
  const saved = view.parse(ok(await add({})));
  assert.deepEqual([saved.credential?.id, saved.status, saved.config, saved.projects, saved.connector], [DEV.id, null, { base_url: DEV_URL }, [], 'shop']);
  assert.deepEqual(saved.cmds.map(c => [c.name, c.enabled]), [['shop.cancel_order', false], ['shop.list_orders', true], ['shop.odd', false]]);
  assert.match(failed(await add({})).message, /服务已存在/);
  // 同一条凭证加同一个程序可以重复建服务
  ok(await w.user('app.add', { name: 'shop_dev2', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.cancel_order'] }));
  // 内置服务包括 daemon、artifact、ui 和浏览器，都不用凭证；要凭证的程序命令不在内置服务里
  const all = z.object({ apps: z.array(z.looseObject({ name: z.string(), builtin: z.boolean(), cmds: z.array(z.object({ name: z.string() })).optional() })) }).parse(ok(await w.user('app.list', {}))).apps;
  assert.deepEqual(all.map(s => [s.name, s.builtin]), [['daemon', true], ['artifact', true], ['ui', true], ['canvas', true], ['schedules', true], ['fs', true], ['shell', true], ['browser', true], ['fetch', true], ['shop_dev', false], ['shop_dev2', false]]);
  const daemonCmds = all[0].cmds?.map(c => c.name) ?? [];
  assert.ok(daemonCmds.includes('app.list') && daemonCmds.includes('connector.list'));
  for (const name of ['shop.list_orders', 'inbox.read', 'outbox.send', 'history.search', 'channel.post']) assert.ok(!daemonCmds.includes(name), name);
  for (const name of ['app.list', 'app.add', 'app.update', 'app.remove']) for (const caller of [MAIN, W1]) assert.equal(failed(w.describe(caller, name)).code, 'NOT_FOUND', name);
});

test('外部连接器可安装为 conductor，token 接入授权保留独立命名空间', async t => {
  const w = world(t);
  registerGrantTokenCmds(w.daemon.register, openConductorAuth(w.dir));
  const installed = extensionView.parse(ok(await w.user('connector.install', { name: 'conductor', spec: SHOP_SPEC, credential: DEV.name })));
  assert.equal(installed.name, 'conductor');
  assert.ok(installed.cmds.some(cmd => cmd.name === 'conductor.list_orders'));
  assert.deepEqual(ok(await w.user('token.grant_list', {})), { grants: [] });
});

test('内置应用按项目和频道控制 Agent 工具，保留用户管理、核心消息和宿主权限', async t => {
  const w = world(t);
  assert.equal(ensureOctopusProject(w.store, w.path), undefined);
  const host = `main.${w.store.listChannels('octopus')[0].id}.local`;
  registerArtifactCmds(w.daemon.register, w.store, join(w.dir, 'artifacts'), { readFile: async () => Buffer.from('产物') });
  registerGrantTokenCmds(w.daemon.register, openConductorAuth(w.dir));
  const schema = z.strictObject({});
  // 生产尚未注册 ui.* 或宿主专属命令，测试走真实目录和角色校验。
  w.daemon.register({ name: 'ui.show', description: '测试界面命令', schema, roles: ['main'], risk: 'read', execute: () => ({}) });
  w.daemon.register({ name: 'hosttest.ping', description: '测试宿主权限', schema, roles: ['main'], risk: 'internal', hostOnly: true, execute: () => ({}) });
  w.daemon.register({ name: 'desktop.restart', description: '测试需要确认的 daemon 命令', schema, roles: ['main'], risk: 'interrupt', execute: () => assert.fail('禁用的请求不得执行') });
  const calls = [
    ['artifact', MAIN, 'artifact.list', {}], ['artifact', W1, 'artifact.save', { name: 'test.txt', path: 'test.txt' }],
    ['ui', MAIN, 'ui.show', {}], ['daemon', MAIN, 'desktop.list', {}], ['daemon', W1, 'target.list', {}],
  ] as const;
  async function check(on: boolean) {
    for (const [, caller, name, args] of calls) {
      assert.equal(w.listed(caller).find(cmd => cmd.name === name)?.enabled, on, name);
      assert.equal(z.object({ enabled: z.boolean() }).parse(w.describe(caller, name)).enabled, on, name);
      const result = await w.exec(caller, name, args);
      if (on) ok(result);
      else assert.equal(failed(result).code, 'CMD_DISABLED', name);
    }
  }
  await check(true);
  for (const [app, caller, command] of [['artifact', MAIN, 'artifact.list'], ['ui', MAIN, 'ui.show'], ['daemon', MAIN, 'desktop.list']] as const) {
    ok(await w.user('project.update', { id: 'p1', disabled_apps: [app] }));
    for (const [owner, actor, name] of calls) {
      assert.equal(w.listed(actor).find(cmd => cmd.name === name)?.enabled, owner !== app, `${app}: ${name}`);
    }
    assert.equal(failed(await w.exec(caller, command, {})).code, 'CMD_DISABLED');
  }
  ok(await w.user('project.update', { id: 'p1', disabled_apps: [] }));
  const pending = await w.waiting(MAIN, 'desktop.restart', {}, 'waiting-restart');
  const off = ['artifact', 'ui', 'daemon'];
  ok(await w.user('project.update', { id: 'p1', disabled_apps: off }));
  assert.equal(failed(await pending.result).code, 'FORBIDDEN');
  await check(false);
  for (const name of ['app.list', 'connector.list', 'token.grant_list', 'project.list']) ok(await w.user(name, {}));
  ok(await w.user('artifact.list', { project: 'p1' }));
  const sent = z.object({ id: z.number() }).parse(ok(await w.exec(MAIN, 'outbox.send', { to: W1, body: '收到' })));
  ok(await w.exec(W1, 'inbox.claim', {}));
  const inbox = z.object({ messages: z.array(z.object({ id: z.number() })) }).parse(ok(await w.exec(W1, 'inbox.read', {})));
  assert.ok(inbox.messages.some(message => message.id === sent.id));
  ok(await w.exec(W1, 'inbox.ack', { ids: [sent.id] }));
  ok(await w.exec(MAIN, 'channel.post', { channel: 'ch1', body: '继续对话' }));
  ok(await w.exec(MAIN, 'history.search', {}));
  ok(await w.user('channel.update', { id: 'ch1', apps: { artifact: true, ui: true, daemon: true } }));
  await check(true);
  ok(await w.user('project.update', { id: 'p1', disabled_apps: [] }));
  ok(await w.user('channel.update', { id: 'ch1', apps: { artifact: false, ui: false, daemon: false } }));
  await check(false);
  ok(await w.user('channel.update', { id: 'ch1', apps: {} }));
  await check(true);
  assert.equal(failed(w.describe(MAIN, 'hosttest.ping')).code, 'NOT_FOUND');
  assert.equal(failed(await w.exec(MAIN, 'hosttest.ping', {})).code, 'NOT_FOUND');
  ok(await w.exec(host, 'hosttest.ping', {}));
  ok(await w.user('project.update', { id: 'octopus', disabled_apps: ['daemon'] }));
  assert.equal(failed(await w.exec(host, 'hosttest.ping', {})).code, 'CMD_DISABLED');
});

test('项目只看得到、调得动所选服务：discover/describe 只列所选服务里程序的命令，服务层停用的带 enabled: false、execute 403；target.list 只列所选服务', async t => {
  const w = world(t);
  await w.addShop();
  ok(await w.user('app.add', { name: 'shop_dev', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.list_orders'] }));
  ok(await w.user('app.add', { name: 'shop_prod', credential: PROD.id, connector: 'shop', config: { base_url: PROD_URL }, cmds: ['shop.list_orders'] }));
  // 没选服务：要凭证的命令一条都看不到，target.list 没有服务目标
  assert.deepEqual([w.names(W1, 'shop.'), w.names(W1, 'http.')], [[], []]);
  assert.equal(failed(await w.exec(W1, 'shop.list_orders', { host: 'shop_dev', status: 'open' })).code, 'NOT_FOUND');
  const targets = async (caller: string) => z.object({ targets: z.array(z.looseObject({ name: z.string() })) }).parse(ok(await w.exec(caller, 'target.list', {}))).targets.map(x => x.name);
  assert.deepEqual(await targets(MAIN), ['local', 'chrome']);

  ok(await w.select('p1', ['shop_dev']));
  // 服务层没勾的照常列出、enabled 为 false；版本是所属程序的
  assert.deepEqual(w.names(W1, 'shop.'), [['shop.cancel_order', false], ['shop.list_orders', true]]);
  assert.deepEqual(w.listed(W1).filter(c => c.name === 'shop.list_orders' || c.name === 'shop.list_orders' || c.name === 'target.list').map(c => [c.name, c.version]),
    [['target.list', '1.0.0'], ['shop.list_orders', '1.0.0']]);
  assert.deepEqual(await targets(MAIN), ['local', 'shop_dev', 'chrome']);
  assert.equal(z.object({ enabled: z.boolean() }).parse(w.describe(W1, 'shop.cancel_order', 'shop_dev')).enabled, false);
  assert.deepEqual(failed(await w.exec(W1, 'shop.cancel_order', { host: 'shop_dev', id: 'o1' }, 'c1')), { code: 'CMD_DISABLED', message: 'shop.cancel_order 已停用（该命令开关已关闭）', disabled_reason: 'cmd_disabled' });
  assert.equal(w.store.findCall(W1, 'shop.cancel_order', 'c1'), undefined);
  // 服务里启用的：交给基础程序的是读到的操作、凭证记录、目标地址和去掉 host 的参数
  assert.deepEqual(ok(await w.exec(W1, 'shop.list_orders', { host: 'shop_dev', status: 'open' })), { ok: 1 });
  assert.deepEqual(w.fake.calls.map(c => [c.cmd, c.op, c.credential_ref, c.endpoint?.href, c.arguments]), [
    ['shop.list_orders', 'GET /orders', { id: DEV.id, version: 1 }, `${DEV_URL}/`, { status: 'open' }],
  ]);
  // 不在所选服务里的目标：和不存在一样
  assert.equal(failed(await w.exec(W1, 'shop.list_orders', { host: 'shop_prod' })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.exec(W1, 'shop.list_orders', { host: 'nowhere', status: 'open' })).code, 'INVALID_ARGUMENTS');
  // 别的项目没选：看不到；授予了程序但没授予这个目标的 worker 用不了；没授予程序的看不到
  assert.deepEqual(w.names(WX, 'shop.'), []);
  enlistAgent(w.store, 'w5.ch1.local', { grants: ['shop'], targets: [] });
  assert.equal(failed(await w.exec('w5.ch1.local', 'shop.list_orders', { host: 'shop_dev', status: 'open' })).code, 'INVALID_ARGUMENTS');
  assert.deepEqual(w.names(W2, 'shop.'), []);
  assert.deepEqual(w.names(W3, 'http.'), []);
  // main、chat 不执行
  for (const caller of [MAIN, CHAT]) assert.equal(failed(await w.exec(caller, 'shop.list_orders', { host: 'shop_dev', status: 'open' })).code, 'NOT_FOUND', caller);
  ok(await w.user('app.update', { name: 'shop_dev', cmds: [] }));
  assert.deepEqual(w.names(W1, 'shop.list'), [['shop.list_orders', false]]);
  assert.equal(failed(await w.exec(W1, 'shop.list_orders', { host: 'shop_dev', status: 'open' })).code, 'CMD_DISABLED');
});

test('同一凭证加同一程序的两个服务都被项目选中：各自作为独立目标按服务名调用与开关', async t => {
  const w = world(t);
  await w.addShop();
  ok(await w.user('app.add', { name: 'a', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.list_orders'] }));
  ok(await w.user('app.add', { name: 'b', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: [] }));
  ok(await w.select('p1', ['a', 'b']));
  assert.equal(z.object({ enabled: z.boolean() }).parse(w.describe(W1, 'shop.list_orders', 'a')).enabled, true);
  assert.equal(z.object({ enabled: z.boolean() }).parse(w.describe(W1, 'shop.list_orders', 'b')).enabled, false);
  ok(await w.exec(W1, 'shop.list_orders', { host: 'a', status: 'open' }));
  assert.equal(failed(await w.exec(W1, 'shop.list_orders', { host: 'b', status: 'open' })).code, 'CMD_DISABLED');
  const listedTargets = z.object({ targets: z.array(z.looseObject({ name: z.string(), apps: z.array(z.object({ name: z.string() })).optional() })) })
    .parse(ok(await w.exec(MAIN, 'target.list', {}))).targets;
  assert.deepEqual(listedTargets.find(x => x.name === 'a')?.apps?.map(s => s.name), ['a']);
  assert.deepEqual(listedTargets.find(x => x.name === 'b')?.apps?.map(s => s.name), ['b']);
  ok(await w.select('p1', ['b']));
  assert.equal(z.object({ enabled: z.boolean() }).parse(w.describe(W1, 'shop.list_orders')).enabled, false);
  assert.equal(z.object({ enabled: z.boolean() }).parse(w.describe(W1, 'shop.list_orders', 'b')).enabled, false);
  assert.equal(failed(await w.exec(W1, 'shop.list_orders', { host: 'b', status: 'open' })).code, 'CMD_DISABLED');
});

test('禁用服务：Agent 照样看得到、用不了；频道只能启用或禁用项目的服务，没设的沿用项目；禁用时等待中的请求失效', async t => {
  const w = world(t);
  await w.addShop();
  ok(await w.user('app.add', { name: 'shop_dev', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.cancel_order'] }));
  ok(await w.select('p1', ['shop_dev']));
  const enabled = (caller: string) => z.object({ enabled: z.boolean() }).parse(w.describe(caller, 'shop.cancel_order', 'shop_dev')).enabled;
  const apps = async () => z.object({ targets: z.array(z.looseObject({ name: z.string(), apps: z.array(z.object({ name: z.string(), enabled: z.boolean() })).optional() })) })
    .parse(ok(await w.exec(MAIN, 'target.list', {}))).targets.find(x => x.name === 'shop_dev')?.apps;
  const project = z.looseObject({ disabled_apps: z.array(z.string()), expired_requests: z.array(z.number()).optional() });
  const channel = z.looseObject({ apps: z.record(z.string(), z.boolean()), expired_requests: z.array(z.number()).optional() });

  // 项目禁用：照样列出，带 enabled: false，执行报停用；等待中的请求失效
  const first = await w.waiting(W1, 'shop.cancel_order', { host: 'shop_dev', id: 'o1' }, 'k1');
  const off = project.parse(ok(await w.user('project.update', { id: 'p1', disabled_apps: ['shop_dev'] })));
  assert.deepEqual([off.disabled_apps, off.expired_requests], [['shop_dev'], [first.id]]);
  assert.match(failed(await first.result).message, /服务 shop_dev 在项目 p1 中禁用了/);
  assert.equal(enabled(W1), false);
  assert.deepEqual(await apps(), [{ name: 'shop_dev', enabled: false }]);
  assert.equal(failed(await w.exec(W1, 'shop.cancel_order', { host: 'shop_dev', id: 'o1' })).code, 'CMD_DISABLED');
  // 只传 apps 时留下的保持禁用
  assert.deepEqual(project.parse(ok(await w.select('p1', ['shop_dev']))).disabled_apps, ['shop_dev']);

  // 频道单独启用：本频道能用，别的频道沿用项目
  assert.deepEqual(channel.parse(ok(await w.user('channel.update', { id: 'ch1', apps: { shop_dev: true } }))).apps, { shop_dev: true });
  assert.equal(enabled(W1), true);
  w.store.addChannel({ id: 'ch9', project: 'p1', name: 'ch9', created_at: AT });
  assert.deepEqual([...w.store.appStates('p1', 'ch9')], [['artifact', true], ['browser', true], ['canvas', true], ['daemon', true], ['fetch', true], ['fs', true], ['schedules', true], ['shell', true], ['shop_dev', false], ['ui', true]]);

  // 项目启用、频道禁用：本频道的请求失效
  ok(await w.user('project.update', { id: 'p1', disabled_apps: [] }));
  const second = await w.waiting(W1, 'shop.cancel_order', { host: 'shop_dev', id: 'o2' }, 'k2');
  assert.deepEqual(channel.parse(ok(await w.user('channel.update', { id: 'ch1', apps: { shop_dev: false } }))).expired_requests, [second.id]);
  assert.match(failed(await second.result).message, /服务 shop_dev 在频道 #ch1 中禁用了/);
  assert.equal(enabled(W1), false);
  assert.deepEqual([...w.store.appStates('p1', 'ch9')], [['artifact', true], ['browser', true], ['canvas', true], ['daemon', true], ['fetch', true], ['fs', true], ['schedules', true], ['shell', true], ['shop_dev', true], ['ui', true]]);

  // 频道不能加项目没有的服务；项目去掉服务时频道的设置一并去掉
  assert.match(failed(await w.user('channel.update', { id: 'ch1', apps: { nope: true } })).message, /项目里没有这个服务：nope/);
  assert.match(failed(await w.user('project.update', { id: 'p1', disabled_apps: ['nope'] })).message, /项目里没有这个服务：nope/);
  ok(await w.select('p1', []));
  assert.deepEqual(w.store.channelApps('ch1'), {});
});

test('等待中的请求：项目去掉服务、服务停用命令、换凭证、删除服务时失效并写明原因；同项目其他服务的请求不受影响；规则按服务目标删除', async t => {
  const w = world(t);
  await w.addShop();
  const rule = (cmd: string, target_id: string) => w.store.addRule({ scope: 'all', project: null, cmd, target_id, created_from: null, created_at: AT }).id;
  ok(await w.user('app.add', { name: 'shop_dev', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.cancel_order'] }));
  ok(await w.user('app.add', { name: 'backup', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.cancel_order'] }));
  ok(await w.select('p1', ['shop_dev', 'backup']));
  ok(await w.select('p2', ['shop_dev']));

  // 项目去掉 shop_dev：shop_dev 的请求失效，backup 的请求不受影响
  const dropped = await w.waiting(W1, 'shop.cancel_order', { host: 'shop_dev', id: 'o1' }, 'k1');
  const kept = await w.waiting(W1, 'shop.cancel_order', { host: 'backup', id: 'o1' }, 'k1b');
  const expired = z.object({ expired_requests: z.array(z.number()) });
  assert.deepEqual(expired.parse(ok(await w.select('p1', ['backup']))).expired_requests, [dropped.id]);
  assert.match(failed(await dropped.result).message, /服务 shop_dev 已从项目 p1 中去掉，这次调用失效/);
  // 去掉 backup：失效
  assert.deepEqual(expired.parse(ok(await w.select('p1', []))).expired_requests, [kept.id]);
  assert.match(failed(await kept.result).message, /服务 backup 已从项目 p1 中去掉，这次调用失效/);

  // 服务里停用一条命令：这个目标上它的规则删除，选了它的项目里的请求失效
  const inP2 = await w.waiting(WX, 'shop.cancel_order', { host: 'shop_dev', id: 'o2' }, 'x1');
  const onDev = rule('shop.cancel_order', 'app:shop_dev');
  const onOther = rule('shop.cancel_order', 'app:backup');
  const updated = z.object({ rules_removed: z.number(), expired_requests: z.array(z.number()) });
  assert.deepEqual(updated.parse(ok(await w.user('app.update', { name: 'shop_dev', cmds: ['shop.list_orders'] }))), { ...updated.parse({ rules_removed: 1, expired_requests: [inP2.id] }) });
  assert.match(failed(await inP2.result).message, /服务 shop_dev 的指令已变更/);
  assert.deepEqual(w.store.listRules().map(r => r.id), [onOther]);
  assert.ok(!w.store.listRules().some(r => r.id === onDev));

  // 换凭证：原来目标上的规则删除、请求失效
  ok(await w.user('app.update', { name: 'shop_dev', cmds: ['shop.list_orders', 'shop.cancel_order'] }));
  const before = await w.waiting(WX, 'shop.cancel_order', { host: 'shop_dev', id: 'o3' }, 'x2');
  rule('shop.list_orders', 'app:shop_dev');
  const swapped = updated.parse(ok(await w.user('app.update', { name: 'shop_dev', credential: PROD.id })));
  assert.deepEqual(swapped, { ...swapped, rules_removed: 1, expired_requests: [before.id] });
  assert.match(failed(await before.result).message, /服务 shop_dev 的配置或凭证已变更/);
  assert.equal(w.store.getApp('shop_dev')?.credential, PROD.id);

  // 删除服务：从项目移除，规则删除，请求失效，凭证保留
  w.store.deleteRule(onOther);
  rule('shop.list_orders', 'app:shop_dev');
  const last = await w.waiting(WX, 'shop.cancel_order', { host: 'shop_dev', id: 'o4' }, 'x3');
  const deleted = z.object({ deleted: z.string(), rules_removed: z.number(), expired_requests: z.array(z.number()) }).parse(ok(await w.user('app.remove', { name: 'shop_dev' })));
  assert.deepEqual(deleted, { deleted: 'shop_dev', rules_removed: 1, expired_requests: [last.id] });
  assert.match(failed(await last.result).message, /服务 shop_dev 已删除/);
  assert.deepEqual([w.store.getApp('shop_dev'), w.store.projectApps('p2'), w.store.listAppCmds('shop_dev'), w.store.listRules()], [undefined, ['browser', 'fetch', 'artifact', 'ui', 'daemon', 'shell', 'fs', 'schedules', 'canvas'], [], []]);
  assert.ok(w.store.getCredential(PROD.id));
  assert.match(failed(await w.user('app.remove', { name: 'shop_dev' })).message, /服务不存在/);
});

test('对方给的 cmd 名不合格式时规范化，撞名的依次加后缀（本来合格的原名先占位），不让整批读取失败', async t => {
  const w = world(t);
  const schema = { type: 'object', properties: {} };
  w.fake.reads.set(DEV.id, ['listOrders', 'list-orders', 'list_orders', '2fa', 'ÄÖ'].map(name => ({ name, description: name, input_schema: schema, op: `GET /${name}` })));
  await w.addShop();
  assert.deepEqual(w.store.listConnectorCmds('shop').map(c => [c.name, c.op]).sort(), [
    ['shop.cmd_', 'GET /ÄÖ'], ['shop.cmd_2fa', 'GET /2fa'], ['shop.list_orders', 'GET /list_orders'], ['shop.list_orders_2', 'GET /listOrders'], ['shop.list_orders_3', 'GET /list-orders'],
  ]);
});


// 旧模型的库：apps、app_cmds、target_cmds 是旧结构，写入由 fill 给出。
function legacyDb(t: TestContext, fill: (old: DatabaseSync) => void, seed: (store: ReturnType<typeof openStore>) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-apps-old-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'octopus.sqlite');
  const first = openStore(path);
  for (const c of [DEV, PROD, WEB]) first.addCredential(c);
  first.addChannel({ id: 'ch1', project: 'p1', name: 'ch1', created_at: AT });
  seed(first);
  first.close();
  const old = new DatabaseSync(path);
  old.exec(`DROP TABLE apps; DROP TABLE app_cmds;
    CREATE TABLE apps (name TEXT PRIMARY KEY, builtin INTEGER NOT NULL, connectors TEXT NOT NULL, credentials TEXT NOT NULL, spec TEXT, tags TEXT NOT NULL, created_at TEXT NOT NULL, read_at TEXT);
    CREATE TABLE app_cmds (name TEXT PRIMARY KEY, service TEXT NOT NULL, enabled INTEGER NOT NULL, risk TEXT NOT NULL, reviewed_hash TEXT);
    CREATE TABLE target_cmds (target_id TEXT NOT NULL, cmd TEXT NOT NULL, description TEXT NOT NULL, input_schema TEXT NOT NULL, op TEXT, revision TEXT NOT NULL,
      supported INTEGER NOT NULL, read_at TEXT NOT NULL, PRIMARY KEY (target_id, cmd));`);
  fill(old);
  old.close();
  return path;
}

test('目标不对的调用不进确认：host 不在本项目所选服务里或不存在时直接失败，不留等待中的请求；确认前和执行时是同一个判断', async t => {
  const w = world(t);
  await w.addShop();
  ok(await w.user('app.add', { name: 'shop_dev', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.cancel_order'] }));
  ok(await w.user('app.add', { name: 'shop_prod', credential: PROD.id, connector: 'shop', config: { base_url: PROD_URL }, cmds: ['shop.cancel_order'] }));
  ok(await w.select('p1', ['shop_dev']));
  for (const [host, request_id] of [['shop_prod', 'r1'], ['nowhere', 'r2']]) {
    const error = failed(await w.exec(W1, 'shop.cancel_order', { host, id: 'o1' }, request_id));
    assert.equal(error.code, 'INVALID_ARGUMENTS', host);
    assert.match(error.message, /目标不存在或这个目标上没有 shop\.cancel_order/);
    assert.deepEqual([w.store.findCall(W1, 'shop.cancel_order', request_id)?.outcome, w.store.findCall(W1, 'shop.cancel_order', request_id)?.authorization], ['failed', 'direct']);
  }
  assert.deepEqual(w.store.waitingCalls(), []);
  assert.equal(w.fake.calls.length, 0);
  // 目标对的照常等确认，记下服务目标 ID
  const pending = await w.waiting(W1, 'shop.cancel_order', { host: 'shop_dev', id: 'o1' }, 'r3');
  assert.equal(w.store.get(pending.id)?.credential_id, 'app:shop_dev');
});

test('同一次 project.update 去掉服务又打开自动执行：先让被撤服务的请求失效，再放行剩下的；每条请求只有一个结果', async t => {
  const w = world(t);
  await w.addShop();
  ok(await w.user('app.add', { name: 'dev', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.cancel_order'] }));
  ok(await w.user('app.add', { name: 'prod', credential: PROD.id, connector: 'shop', config: { base_url: PROD_URL }, cmds: ['shop.cancel_order'] }));
  ok(await w.select('p1', ['dev', 'prod']));
  const changes: { id: number; state: string }[] = [];
  w.mailbox.onApproval(c => changes.push({ id: c.id, state: c.state }));
  const gone = await w.waiting(W1, 'shop.cancel_order', { host: 'dev', id: 'o1' }, 'g1');
  const kept = await w.waiting(W1, 'shop.cancel_order', { host: 'prod', id: 'o2' }, 'k1');
  changes.length = 0;
  const updated = z.object({ expired_requests: z.array(z.number()), released_requests: z.array(z.number()) })
    .parse(ok(await w.user('project.update', { id: 'p1', apps: ['prod'], auto_run: true })));
  assert.deepEqual([updated.expired_requests, updated.released_requests], [[gone.id], [kept.id]]);
  assert.match(failed(await gone.result).message, /服务 dev 已从项目 p1 中去掉，这次调用失效/);
  ok(await kept.result);
  assert.deepEqual(changes, [{ id: gone.id, state: 'expired' }, { id: kept.id, state: 'executing' }]);
  assert.equal(w.store.get(kept.id)?.authorization, 'auto');
  const events = w.store.events.query('p1', undefined, 0, 30).filter(event => event.type === 'approval.resolved');
  assert.deepEqual(events.map(event => [event.payload.call_id, event.payload.decision]), [[gone.id, 'expired'], [kept.id, 'approved']]);
});

test('app.update 可停用所有命令且保留程序，拒绝不匹配的凭证；必需凭证程序禁止解绑凭证', async t => {
  const w = world(t);
  w.fake.schemas.set(DEV.id, { auth: { mode: 'required', types: ['token', 'password'] }, fields: [{ name: 'base_url', label: '服务地址', type: 'url', required: true }] });
  await w.addShop();
  ok(await w.user('app.add', { name: 'api', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.list_orders'] }));
  ok(await w.user('app.update', { name: 'api', cmds: [] }));
  assert.deepEqual([w.store.getApp('api')?.connector, w.store.listAppCmds('api')], [
    'shop',
    [{ cmd: 'shop.cancel_order', enabled: false }, { cmd: 'shop.list_orders', enabled: false }, { cmd: 'shop.odd', enabled: false }],
  ]);
  assert.equal(failed(await w.user('app.update', { name: 'api', connector: 'http' })).code, 'INVALID_ARGUMENTS');
  assert.match(failed(await w.user('app.update', { name: 'api', credential: WEB.id })).message, /凭证不符合程序要求/);
  assert.equal(failed(await w.user('app.update', { name: 'api', credential: null })).code, 'INVALID_ARGUMENTS');
  assert.equal(w.store.getApp('api')?.credential, DEV.id);
});

test('连接器真实变更会写状态事件，订阅读得到且 main 不收信或唤醒', async t => {
  const w = world(t);
  await w.addShop();
  ok(await w.user('app.add', { name: 'shop_dev', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.list_orders'] }));
  ok(await w.select('p1', ['shop_dev']));
  w.store.addChannel({ id: 'ch2', project: 'p1', name: 'ch2', created_at: AT });
  enlistAgent(w.store, MAIN);
  enlistAgent(w.store, 'main.cx.local');
  const notices = (address: string) => w.store.inbox(address).filter(r => r.event_type === 'connector.updated');
  const subscription = z.object({ id: z.uuid(), cursor: z.number() });
  const opened = z.object({ subscription, snapshot: z.array(z.object({ name: z.string(), version: z.string() })) })
    .parse(ok(await w.user('event.subscribe', { type: 'connector.updated' })));
  assert.deepEqual(opened.snapshot, [{ name: 'shop', version: '1.0.0' }]);
  const { id, cursor } = opened.subscription;
  const channelScope = { project_id: 'p1', channel_id: 'ch1', event_type: 'connector.updated' };
  const scoped = z.object({ subscription }).parse(ok(await w.user('event.subscribe', { ...channelScope, target_role: 'stream' }))).subscription;
  ok(await w.user('event.subscribe', { ...channelScope, target_role: 'main' }));
  const eventPage = z.object({ cursor: z.number(), events: z.array(z.object({
    id: z.uuid(), cursor: z.number(), caller: z.string(), request_id: z.string(), payload: z.object({ name: z.string(), version: z.string() }),
  })) });
  const read = async () => eventPage.parse(ok(await w.user('event.read', { id })));
  // 只改 spec 不重新读取，版本不变，不投
  ok(await w.user('connector.update', { name: 'shop', spec: SHOP_SPEC }));
  assert.deepEqual(notices(MAIN), []);
  assert.deepEqual(await read(), { cursor, events: [] });
  w.fake.reads.set(DEV.id, [READ[0]]);
  ok(await w.exec(USER, 'connector.update', { name: 'shop', credential: DEV.name }, 'program-change'));
  const first = await read();
  const event = first.events[0];
  assert.equal(first.events.length, 1);
  assert.deepEqual([event?.caller, event?.request_id, event?.payload], [
    USER, 'program-change', { name: 'shop', version: '1.0.0' },
  ]);
  assert.ok(event);
  assert.equal(eventPage.parse(ok(await w.user('event.read', { id: scoped.id }))).events[0].id, event.id);
  const timeline = z.object({ messages: z.array(z.object({ kind: z.string(), body: z.string().optional() })) });
  assert.ok(timeline.parse(ok(await w.user('channel.read', { channel: 'ch1' }))).messages.some(row => row.kind === 'report' && row.body === '连接器 shop 已更新'));
  assert.deepEqual(notices(MAIN), []);
  assert.deepEqual(w.store.events.pendingRecipients(), []);
  assert.deepEqual([notices('main.cx.local'), notices('main.ch2.local')], [[], []]);
  assert.equal(eventPage.shape.events.parse(z.object({ events: z.unknown() }).parse(ok(await w.user('event.list', {}))).events)[0].id, event.id);
});


test('本地事件读写游标重启后保留，订阅隔离，不能确认跳过事件', async t => {
  const w = world(t);
  const args = { type: 'connector.updated' };
  const types = z.object({ types: z.array(z.object({ type: z.string(), schema: z.object({ type: z.string() }) })) });
  assert.ok(types.parse(ok(await w.user('event.types', {}))).types.some(item => item.type === args.type && item.schema.type === 'object'));
  const readSubscription = z.object({ subscription: z.object({ id: z.uuid(), cursor: z.number() }) });
  assert.equal(failed(await w.exec(MAIN, 'event.subscribe', args)).code, 'NOT_FOUND');
  assert.equal(failed(await w.user('event.publish', args)).code, 'NOT_FOUND');
  const { id, cursor } = readSubscription.parse(ok(await w.user('event.subscribe', args))).subscription;
  const other = readSubscription.parse(ok(await w.user('event.subscribe', args))).subscription.id;

  await w.addShop();
  w.fake.reads.set(DEV.id, [READ[0]]);
  ok(await w.user('connector.update', { name: 'shop', credential: DEV.name }));
  w.fake.reads.set(DEV.id, READ);

  ok(await w.user('connector.update', { name: 'shop', credential: DEV.name }));
  const page = z.object({ cursor: z.number(), events: z.array(z.object({ cursor: z.number(), id: z.uuid() })) });
  const delivered = page.parse(ok(await w.user('event.read', { id })));
  const [first, second] = delivered.events;
  assert.ok(first && second);
  assert.equal(failed(await w.user('event.ack', { id, cursor: second.cursor })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.exec('user:other', 'event.read', { id })).code, 'NOT_FOUND');
  assert.equal(readSubscription.parse(ok(await w.user('event.ack', { id, cursor: first.cursor }))).subscription.cursor, first.cursor);
  assert.equal(readSubscription.parse(ok(await w.user('event.ack', { id, cursor: first.cursor }))).subscription.cursor, first.cursor);
  assert.equal(page.parse(ok(await w.user('event.read', { id: other }))).cursor, cursor);

  const restarted = openStore(w.path);
  t.after(() => restarted.close());
  assert.deepEqual(page.parse(restarted.events.read(USER, id, 25)).events, [second]);
  assert.deepEqual(page.parse(restarted.events.read(USER, other, 25)), delivered);
  ok(await w.user('event.unsubscribe', { id: other }));
  assert.equal(failed(await w.user('event.read', { id: other })).code, 'NOT_FOUND');
  assert.equal(readSubscription.parse(ok(await w.user('event.ack', { id, cursor: second.cursor }))).subscription.cursor, second.cursor);
});


test('凭证模式需要基础程序支持，按纯凭证类型匹配', () => {
  for (const mode of ['required', 'optional']) {
    assert.throws(() => validateAppSchema({ auth: { mode } }, []), /凭证类型不受基础程序支持/);
  }
  const auth = { mode: 'required', types: ['token', 'password'] } as const;
  const schema = validateAppSchema({ auth }, ['token', 'password', 'headers']);
  assert.equal(matchCredentialAuth(schema.auth, { type: 'token' }), true);
  assert.equal(matchCredentialAuth(schema.auth, { type: 'password' }), true);
  assert.equal(matchCredentialAuth(schema.auth, { type: 'headers' }), false);
  assert.equal(matchCredentialAuth(schema.auth, { type: 'key' }), false);
  assert.equal(matchCredentialAuth({ mode: 'none' }, { type: 'token' }), false);
});

test('options_schema 仅由读取自动提取并校验配置字段、纯凭证类型，手工传入被拒绝，重新读取可刷新或恢复继承', async t => {
  const w = world(t);
  await w.addShop();
  const auth = { mode: 'required', types: ['token'] } as const;
  const fields: AppSchema['fields'] = [
    { name: 'base_url', label: '服务地址', type: 'url', required: true },
    { name: 'region', label: '区域', type: 'text', required: true, pattern: '^[a-z]{2}$' },
    { name: 'limit', label: '上限', type: 'number', min: 1, max: 5, default: 3 },
    { name: 'active', label: '启用', type: 'boolean', default: false },
    { name: 'format', label: '格式', type: 'select', options: ['json', 'text'], default: 'json' },
  ];
  // connector.install 和 connector.update 均不再接受手工传入 options_schema
  assert.equal(failed(await w.user('connector.install', { name: 'manual', options_schema: { auth, fields } })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.user('connector.update', { name: 'shop', options_schema: { auth, fields } })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.user('connector.update', { name: 'shop', options_schema: null })).code, 'INVALID_ARGUMENTS');

  const reread = () => w.user('connector.update', { name: 'shop', credential: DEV.name });
  for (const bad of [
    { auth, fields: [fields[1], fields[1]] },
    ...['[', '^(a+)+$', '(a*)*', '([a-z]+)+', '(a|aa)+', '(a)\\1', '\\k<name>', '(?=x)', '(?!x)', '(?<=x)', '(?<!x)', 'a*a*a*', 'a'.repeat(201)]
      .map(pattern => ({ auth, fields: [{ ...fields[1], pattern }] })),
    { auth, fields: [{ ...fields[2], pattern: '^1$' }] },
    ...['__proto__', 'constructor', 'prototype'].map(name => ({ auth, fields: [{ ...fields[1], name }] })),
    ...[{ mode: 'required', types: ['key'] }, { mode: 'required', types: ['http'] }, { mode: 'optional', types: [] }, { mode: 'none', types: [] }, { mode: 'required', rules: { auth: ['token'] } }]
      .map(badAuth => ({ auth: badAuth, fields })),
    { auth, fields: [{ ...fields[2], default: 6 }] },
    { auth, fields: [{ ...fields[4], options: [] }] },
    { auth, fields, extra: true },
  ]) {
    w.fake.schemas.set(DEV.id, bad as unknown as AppSchema);
    assert.equal(failed(await w.user('connector.read', { existing_name: 'shop', spec: SHOP_SPEC, credential: DEV.name })).code, 'INVALID_ARGUMENTS');
    assert.equal(failed(await reread()).code, 'INVALID_ARGUMENTS');
    assert.equal(failed(await w.user('connector.install', { name: 'bad', spec: SHOP_SPEC, credential: DEV.name })).code, 'INVALID_ARGUMENTS');
  }
  assert.equal(w.store.getConnector('shop')?.options_schema.auth.mode, 'optional');
  for (const [pattern, value] of [['^https?://.+', 'https://fixture.invalid'], ['^[a-z0-9_-]+$', 'en_us-1'], ['^\\d{1,5}$', '123']]) {
    w.fake.schemas.set(DEV.id, { auth: { mode: 'optional' }, fields: [{ ...fields[1], pattern, default: value }] } as AppSchema);
    ok(await reread());
    assert.deepEqual(w.store.getConnector('shop')?.options_schema?.auth.types, ['token', 'password', 'headers']);
  }
  w.fake.schemas.set(DEV.id, { auth: { mode: 'required', types: ['token'] }, fields: fields.map(f => ({ ...f })) });
  ok(await reread());
  const args = { name: 'api', connector: 'shop', cmds: [], config: { base_url: DEV_URL, region: 'cn' } };
  const add = (patch: Record<string, unknown>) => w.user('app.add', { ...args, credential: DEV.id, ...patch });
  for (const credential of [undefined, PROD.id, WEB.id]) {
    assert.match(failed(await add({ credential })).message, /凭证不符合程序要求/);
  }
  assert.equal(failed(await add({ kind: 'node', connector: undefined, credential: PROD.id, config: { base_url: DEV_URL } })).code, 'INVALID_ARGUMENTS');
  for (const config of [{}, { base_url: DEV_URL }, { base_url: DEV_URL, region: 'CN' }, { base_url: DEV_URL, region: 'a'.repeat(2001) }, { base_url: DEV_URL, region: 2 }, { base_url: DEV_URL, region: 'cn', limit: 0 }, { base_url: DEV_URL, region: 'cn', limit: 6 },
    { base_url: DEV_URL, region: 'cn', active: 'true' }, { base_url: DEV_URL, region: 'cn', format: 'xml' }, { base_url: DEV_URL, region: 'cn', extra: true }]) {
    assert.equal(failed(await add({ config })).code, 'INVALID_ARGUMENTS', JSON.stringify(config));
  }
  ok(await add({}));
  assert.deepEqual(w.store.getApp('api')?.config, { base_url: DEV_URL, region: 'cn', limit: 3, active: false, format: 'json' });
  const config = { base_url: PROD_URL, region: 'us', limit: 5, active: true, format: 'text' };
  ok(await w.user('app.update', { name: 'api', config }));
  assert.deepEqual(w.store.getApp('api')?.config, config);
  w.fake.schemas.set(DEV.id, null);
  ok(await reread());
  assert.equal(w.store.getConnector('shop')?.options_schema.auth.mode, 'optional');
  ok(await add({ name: 'inherited', credential: PROD.id, config: { base_url: PROD_URL } }));
  assert.match(failed(await add({ name: 'custom', config })).message, /未知配置字段/);
});

for (const mode of ['none', 'optional'] as const) {
  test(`无凭证服务（${mode}）的执行受项目和服务指令开关约束`, async t => {
    const w = world(t);
    const spec = 'https://public.invalid/openapi.json';
    w.fake.reads.set(`spec:${spec}`, [READ[0]]);
    w.fake.schemas.set(`spec:${spec}`, {
      auth: { mode }, fields: [{ name: 'base_url', label: '地址', type: 'text' }],
    });
    ok(await w.user('connector.install', { name: 'public_api', spec }));
    const cmd = 'public_api.list_orders';
    const args = { name: 'anonymous', connector: 'public_api', cmds: [cmd], config: { base_url: 'https://public.invalid/api' } };
    if (mode === 'none') assert.match(failed(await w.user('app.add', { ...args, credential: DEV.id })).message, /凭证不符合程序要求/);
    ok(await w.user('app.add', args));
    const call = () => w.exec(W1, cmd, { host: args.name, status: 'open' });
    assert.equal(failed(await call()).code, 'NOT_FOUND');
    ok(await w.select('p1', [args.name]));
    assert.deepEqual(ok(await call()), { ok: 1 });
    assert.equal(w.fake.calls.at(-1)?.credential_ref, null);
    assert.equal(w.fake.calls.at(-1)?.endpoint?.href, args.config.base_url);
    ok(await w.user('project.update', { id: 'p1', disabled_apps: [args.name] }));
    assert.equal(failed(await call()).code, 'CMD_DISABLED');
    ok(await w.user('project.update', { id: 'p1', disabled_apps: [] }));
    ok(await w.user('app.update', { name: args.name, cmds: [] }));
    assert.equal(failed(await call()).code, 'CMD_DISABLED');
    ok(await w.user('app.update', { name: args.name, cmds: [cmd] }));
    assert.deepEqual(ok(await call()), { ok: 2 });
  });
}

for (const change of ['address', 'credential', 'remove'] as const) {
  test(`无凭证服务目标变更（${change}）撤销规则、待确认请求与显式授予`, async t => {
    const w = world(t);
    const spec = 'https://public.invalid/openapi.json';
    w.fake.reads.set(`spec:${spec}`, READ);
    w.fake.schemas.set(`spec:${spec}`, {
      auth: { mode: 'optional' }, fields: [{ name: 'base_url', label: '地址', type: 'text' }],
    });
    ok(await w.user('connector.install', { name: 'public_api', spec }));
    const cmd = 'public_api.cancel_order';
    const name = 'anonymous';
    const target = `app:${name}`;
    const args = { name, connector: 'public_api', cmds: [cmd], config: { base_url: 'https://public.invalid/api' } };
    ok(await w.user('app.add', args));
    ok(await w.select('p1', [name]));
    const worker = 'w9.ch1.local';
    enlistAgent(w.store, worker, { grants: ['public_api'], targets: [target, 'app:other'] });
    assert.equal(w.apps.resolveTarget(worker, cmd, name)?.target_id, target);
    const waiting = await w.waiting(worker, cmd, { host: name, id: 'o1' }, 'old-target');
    w.store.addRule({ scope: 'all', project: null, cmd: 'public_api.list_orders', target_id: target, created_from: waiting.id, created_at: AT });
    const changed = change === 'remove' ? await w.user('app.remove', { name }) : await w.user('app.update', {
      name, ...(change === 'address' ? { config: { base_url: 'https://other.invalid/api' } } : { credential: DEV.id }),
    });
    assert.deepEqual(z.object({ rules_removed: z.number(), expired_requests: z.array(z.number()) }).parse(ok(changed)), { rules_removed: 1, expired_requests: [waiting.id] });
    assert.equal(failed(await waiting.result).code, 'FORBIDDEN');
    assert.deepEqual(w.store.listRules(), []);
    assert.deepEqual(w.store.getAgent(worker)?.targets, ['app:other']);
    if (change === 'remove') {
      ok(await w.user('app.add', args));
      ok(await w.select('p1', [name]));
      assert.throws(() => w.apps.resolveTarget(worker, cmd, name), /目标不存在或这个目标上没有/);
    }
  });
}

test('P1-3：先绑凭证 → 程序重读变为 none → 失效旧授权并允许编辑保存解绑旧凭证', async t => {
  const w = world(t);
  await w.addShop();
  const cmd = 'shop.cancel_order';
  const target = 'app:shop_dev';
  ok(await w.user('app.add', { name: 'shop_dev', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: [cmd, 'shop.list_orders'] }));
  ok(await w.select('p1', ['shop_dev']));
  const worker = 'w9.ch1.local';
  enlistAgent(w.store, worker, { grants: ['shop'], targets: [target] });
  const waiting = await w.waiting(worker, cmd, { host: 'shop_dev', id: 'o1' }, 'bound-before-none');
  w.store.addRule({ scope: 'all', project: null, cmd: 'shop.list_orders', target_id: target, created_from: waiting.id, created_at: AT });

  // 程序重读变为无凭证模式并带 base_url
  w.fake.schemas.set(DEV.id, {
    auth: { mode: 'none' },
    fields: [{ name: 'base_url', label: '服务地址', type: 'url', required: true }],
  });
  const refreshed = z.object({ rules_removed: z.number() }).loose().parse(ok(await w.user('connector.update', { name: 'shop', credential: DEV.name })));
  assert.equal(refreshed.rules_removed, 1);
  assert.equal(failed(await waiting.result).code, 'FORBIDDEN');
  assert.deepEqual(w.store.listRules(), []);
  assert.deepEqual(w.store.getAgent(worker)?.targets, []);
  // 旧凭证尚未解绑前无法再按旧目标执行
  assert.equal(failed(await w.exec(W1, 'shop.list_orders', { host: 'shop_dev', status: 'open' })).code, 'CMD_DISABLED');

  // 缺少有效匿名地址时拒绝解绑保存
  assert.equal(failed(await w.user('app.update', { name: 'shop_dev', credential: null, config: {} })).code, 'INVALID_ARGUMENTS');
  // 补齐有效 base_url 并传入 credential: null 成功解绑旧凭证并启用匿名访问
  const saved = z.object({ credential: z.unknown().nullable(), config: z.record(z.string(), z.unknown()) }).loose().parse(ok(await w.user('app.update', {
    name: 'shop_dev', credential: null, config: { base_url: 'https://public.invalid/api' },
  })));
  assert.equal(saved.credential, null);
  assert.deepEqual(saved.config, { base_url: 'https://public.invalid/api' });
  // 已经无凭证的 none 服务不再允许显式传 credential: null
  assert.match(failed(await w.user('app.update', { name: 'shop_dev', credential: null })).message, /不允许解绑凭证/);
  // 解绑后可按无凭证目标正常执行
  assert.deepEqual(ok(await w.exec(W1, 'shop.list_orders', { host: 'shop_dev', status: 'open' })), { ok: 1 });
  assert.equal(w.fake.calls.at(-1)?.credential_ref, null);
  assert.equal(w.fake.calls.at(-1)?.endpoint?.href, 'https://public.invalid/api');
});

test('P1-4：无凭证服务存 base_url → 程序重读移除 base_url → 阻止向旧地址发请求、失效授权且 app.update 可恢复/改开关', async t => {
  const w = world(t);
  const spec = 'https://public.invalid/openapi.json';
  w.fake.reads.set(`spec:${spec}`, READ);
  w.fake.schemas.set(`spec:${spec}`, {
    auth: { mode: 'none' }, fields: [{ name: 'base_url', label: '地址', type: 'text' }],
  });
  ok(await w.user('connector.install', { name: 'public_api', spec }));
  const cmd = 'public_api.list_orders';
  const cancel = 'public_api.cancel_order';
  const target = 'app:anonymous';
  ok(await w.user('app.add', { name: 'anonymous', connector: 'public_api', cmds: [cmd, cancel], config: { base_url: 'https://old-custom.invalid/api' } }));
  ok(await w.select('p1', ['anonymous']));
  const worker = 'w9.ch1.local';
  enlistAgent(w.store, worker, { grants: ['public_api'], targets: [target] });
  const waiting = await w.waiting(worker, cancel, { host: 'anonymous', id: 'o1' }, 'before-remove-base-url');
  w.store.addRule({ scope: 'all', project: null, cmd, target_id: target, created_from: waiting.id, created_at: AT });

  // 程序重读移除 base_url 字段
  w.fake.schemas.set(`spec:${spec}`, { auth: { mode: 'none' }, fields: [] });
  const refreshed = z.object({ rules_removed: z.number() }).loose().parse(ok(await w.user('connector.update', { name: 'public_api' })));
  assert.equal(refreshed.rules_removed, 1);
  assert.equal(failed(await waiting.result).code, 'FORBIDDEN');
  assert.deepEqual(w.store.listRules(), []);
  assert.deepEqual(w.store.getAgent(worker)?.targets, []);

  // 运行时拒绝继续向旧 base_url 发请求
  const beforeCalls = w.fake.calls.length;
  assert.equal(failed(await w.exec(W1, cmd, { host: 'anonymous', status: 'open' })).code, 'CMD_DISABLED');
  assert.equal(w.fake.calls.length, beforeCalls);

  // app.update 改指令开关（不传 config）自动清理陈旧未知字段 base_url 并恢复服务
  ok(await w.user('app.update', { name: 'anonymous', cmds: [cmd] }));
  assert.deepEqual(w.store.getApp('anonymous')?.config, {});
  assert.deepEqual(ok(await w.exec(W1, cmd, { host: 'anonymous', status: 'open' })), { ok: 1 });
  assert.equal(w.fake.calls.at(-1)?.endpoint?.href, 'https://public.invalid/');
});

test('P1-5：扩展程序禁止相对 spec，服务保存时强制校验有效服务地址', async t => {
  const w = world(t);
  // 相对路径 spec 在 connector.install 即被拒绝
  assert.match(failed(await w.user('connector.install', { name: 'rel_none', spec: '/openapi.json', credential: DEV.name })).message, /http:\/\/ 或 https:\/\/ 开头的完整地址/);
  // 无 spec 的空扩展程序建服务时不传 base_url 被拒绝
  assert.equal(failed(await w.user('connector.install', { name: 'empty_http' })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.user('app.add', { name: 'empty_svc', connector: 'empty_http', cmds: [] })).code, 'INVALID_ARGUMENTS');
  // 显式声明 base_url 为可选且无值时，服务保存强制校验有效地址
  const spec = 'https://empty.invalid/openapi.json';
  w.fake.reads.set(`spec:${spec}`, [READ[0]]);
  w.fake.schemas.set(`spec:${spec}`, { auth: { mode: 'none' }, fields: [{ name: 'base_url', label: '服务地址', type: 'text', required: false }] });
  ok(await w.user('connector.install', { name: 'opt_url', spec }));
  assert.match(failed(await w.user('app.add', { name: 'opt_url_svc', connector: 'opt_url', cmds: ['opt_url.list_orders'] })).message, /服务需要 HTTP 或 HTTPS 地址（base_url）/);
});


test('程序重读把仍存在但不再支持的命令停用、撤规则、失效待审批，恢复支持后保留应用原有开关', async t => {
  const w = world(t);
  await w.addShop();
  for (const name of ['shop_a', 'shop_b']) {
    ok(await w.user('app.add', { name, credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.cancel_order', 'shop.list_orders'] }));
  }
  ok(await w.select('p1', ['shop_a', 'shop_b']));
  const pending = await w.waiting(W1, 'shop.cancel_order', { host: 'shop_a', id: 'x' }, 'unsupported');
  for (const name of ['shop_a', 'shop_b']) {
    w.store.addRule({ scope: 'all', project: null, cmd: 'shop.cancel_order', target_id: `app:${name}`, created_from: null, created_at: AT });
  }
  w.fake.reads.set(DEV.id, [READ[0], { ...READ[1], supported: false }, READ[2]]);
  const saved = z.object({ rules_removed: z.number(), version: z.string() }).parse(ok(await w.user('connector.update', { name: 'shop', credential: DEV.id })));
  assert.deepEqual(saved, { rules_removed: 2, version: '1.0.0' });
  assert.match(failed(await pending.result).message, /操作或授权要求已变更/);
  assert.equal(w.store.get(pending.id)?.outcome, 'expired');
  assert.equal(failed(await w.user('approval.decide', { id: pending.id, decision: 'once' })).code, 'INVALID_ARGUMENTS');
  assert.deepEqual(w.store.listRules(), []);
  assert.deepEqual(w.fake.calls, []);
  w.fake.reads.set(DEV.id, READ);

  ok(await w.user('connector.update', { name: 'shop', credential: DEV.id }));
  const restored = await w.waiting(W1, 'shop.cancel_order', { host: 'shop_a', id: 'x' }, 'restored');
  ok(await w.user('approval.decide', { id: restored.id, decision: 'reject' }));
  assert.equal(failed(await restored.result).code, 'FORBIDDEN');
  for (const name of ['shop_a', 'shop_b']) assert.deepEqual(w.store.listAppCmds(name).slice(0, 2), [
    { cmd: 'shop.cancel_order', enabled: true }, { cmd: 'shop.list_orders', enabled: true },
  ]);
});


test('连接器更新保留应用配置与开关，需要新增认证或必填字段时阻止调用', async t => {
  const w = world(t);
  await w.addShop();
  const name = 'shop_dev';
  const config = { base_url: DEV_URL };
  const cmds = ['shop.list_orders'];
  ok(await w.user('app.add', { name, connector: 'shop', config, cmds }));
  ok(await w.select('p1', [name]));
  const previous = w.store.listAppCmds(name);
  w.fake.schemas.set(DEV.id, { auth: { mode: 'required', types: ['token'] }, fields: [
    { name: 'base_url', label: '地址', type: 'url', required: true },
    { name: 'region', label: '地区', type: 'text', required: true },
  ] });
  ok(await w.user('connector.update', { name: 'shop', credential: DEV.name }));
  const views = z.object({ apps: z.array(z.object({ name: z.string(), needs_config: z.boolean() })) });
  const needsConfig = async () => views.parse(ok(await w.user('app.list', {}))).apps.find(app => app.name === name)?.needs_config;
  assert.equal(await needsConfig(), true);
  assert.deepEqual(w.store.getApp(name)?.config, config);
  assert.deepEqual(w.store.listAppCmds(name), previous);
  const described = z.looseObject({ enabled: z.boolean(), disabled_reason: z.string().optional() }).parse(w.daemon.catalog.describe(cmds[0], W1, name));
  assert.deepEqual([described.enabled, described.disabled_reason], [false, 'app_disabled']);
  const missingConfigErr = failed(await w.exec(W1, cmds[0], { host: name, status: 'open' }));
  assert.equal(missingConfigErr.code, 'CMD_DISABLED');
  assert.equal((missingConfigErr as { disabled_reason?: string }).disabled_reason, 'app_disabled');
  assert.equal(w.fake.calls.length, 0);
  ok(await w.user('app.update', { name, credential: DEV.id, config: { ...config, region: 'cn' } }));
  assert.equal(await needsConfig(), false);
  ok(await w.exec(W1, cmds[0], { host: name, status: 'open' }));
});

test('浏览器域名配置和应用全局开关可独立更新', async t => {
  const w = world(t);
  const config = { allow_domains: ['docs.example.com'], deny_domains: ['private.example.com'] };
  ok(await w.user('app.update', { name: 'browser', enabled: false, config }));
  assert.equal(w.store.getApp('browser')?.enabled, false);
  assert.deepEqual(w.store.getApp('browser')?.config, config);

  const next = { ...config, allow_domains: ['help.example.com'] };
  ok(await w.user('app.update', { name: 'browser', config: next }));
  assert.equal(w.store.getApp('browser')?.enabled, false);
  ok(await w.user('app.update', { name: 'browser', enabled: true }));
  const view = z.looseObject({ enabled: z.boolean(), config: z.unknown() }).parse(ok(await w.user('app.get', { name: 'browser' })));
  assert.equal(view.enabled, true);
  assert.deepEqual(view.config, next);
});

test('应用级全局启用/禁用开关：覆盖外部应用与 7 个内置能力应用、核心调度不可禁用、3 层禁用原因与恢复', async t => {
  const w = world(t);
  await w.addShop();
  // 注册内置能力应用命令以验证三层暴露与强拦截
  const emptySchema = z.strictObject({});
  const hostSchema = z.strictObject({ host: z.string() });
  w.daemon.register({ name: 'browser.new_page', description: '打开浏览器页面', schema: hostSchema, roles: ['worker'], grantable: true, risk: 'external', execute: () => ({ ok: true }) });
  w.daemon.register({ name: 'fetch.get', description: '抓取网页', schema: emptySchema, roles: ['worker', 'main'], grantable: true, risk: 'read', execute: () => ({ ok: true }) });
  w.daemon.register({ name: 'shell.exec', description: '执行命令', schema: emptySchema, roles: ['worker'], grantable: true, risk: 'external', execute: () => ({ ok: true }) });
  w.daemon.register({ name: 'fs.read', description: '读取文件', schema: emptySchema, roles: ['worker'], grantable: true, risk: 'read', execute: () => ({ ok: true }) });
  w.daemon.register({ name: 'schedule.list', description: '列出计划', schema: emptySchema, roles: ['main'], risk: 'read', execute: () => ({ ok: true }) });
  w.daemon.register({ name: 'canvas.list', description: '列出画布', schema: emptySchema, roles: ['main', 'worker'], risk: 'read', execute: () => ({ ok: true }) });
  w.daemon.register({ name: 'ui.show', description: '展示页面', schema: emptySchema, roles: ['main'], risk: 'read', execute: () => ({ ok: true }) });

  ok(await w.user('app.add', { name: 'shop_dev', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.list_orders'] }));
  ok(await w.select('p1', ['shop_dev']));

  // 1. 核心调度原语不可禁用，试图禁用返回 FORBIDDEN (403)
  for (const coreName of ['daemon', 'artifact', 'inbox', 'outbox', 'worker', 'project', 'channel', 'agent']) {
    const res = failed(await w.user('app.update', { name: coreName, enabled: false }));
    assert.equal(res.code, 'FORBIDDEN', coreName);
    assert.match(res.message, /不可禁用/, coreName);
  }

  // 2. 7 个内置能力应用全局禁用/启用切换、持久化、discover/describe 保留禁用项且带 disabled_reason、execute 强拦截 403 CMD_DISABLED
  const builtinCases: readonly [string, string, string, Record<string, unknown>][] = [
    ['browser', W1, 'browser.new_page', { host: 'chrome' }],
    ['fetch', W1, 'fetch.get', {}],
    ['shell', W1, 'shell.exec', {}],
    ['fs', W1, 'fs.read', {}],
    ['schedules', MAIN, 'schedule.list', {}],
    ['canvas', MAIN, 'canvas.list', {}],
    ['ui', MAIN, 'ui.show', {}],
  ];
  const appView = z.looseObject({ name: z.string(), enabled: z.boolean(), toggleable: z.boolean() });
  for (const [appName, caller, cmdName, args] of builtinCases) {
    const offView = appView.parse(ok(await w.user('app.update', { name: appName, enabled: false })));
    assert.deepEqual([offView.enabled, offView.toggleable], [false, true], appName);
    assert.equal(w.store.getApp(appName)?.enabled, false, appName);

    const listed = w.listed(caller).find(c => c.name === cmdName);
    assert.ok(listed, `${appName} (${cmdName}) 应在 discover 中保留`);
    assert.equal(listed.enabled, false, appName);
    assert.equal(listed.disabled_reason, 'app_disabled', appName);

    const described = z.looseObject({ enabled: z.boolean(), disabled_reason: z.string().optional() }).parse(w.describe(caller, cmdName));
    assert.equal(described.enabled, false, appName);
    assert.equal(described.disabled_reason, 'app_disabled', appName);

    const denied = failed(await w.exec(caller, cmdName, args));
    assert.equal(denied.code, 'CMD_DISABLED', appName);
    assert.equal((denied as { disabled_reason?: string }).disabled_reason, 'app_disabled', appName);
    assert.match(denied.message, /全局禁用/, appName);

    // 重新启用立即恢复可用
    const onView = appView.parse(ok(await w.user('app.update', { name: appName, enabled: true })));
    assert.equal(onView.enabled, true, appName);
    assert.equal(w.store.getApp(appName)?.enabled, true, appName);
    assert.equal(w.listed(caller).find(c => c.name === cmdName)?.enabled, true, appName);
    assert.equal(w.listed(caller).find(c => c.name === cmdName)?.disabled_reason, undefined, appName);
  }

  // 3. 外部应用 3 种 disabled_reason 精准区分（app_disabled / project_disabled / cmd_disabled）+ 审批失效 + 恢复可用
  // 3a. cmd_disabled（shop.cancel_order 未开启）
  assert.equal(w.listed(W1).find(c => c.name === 'shop.cancel_order')?.disabled_reason, 'cmd_disabled');
  const cmdDenied = failed(await w.exec(W1, 'shop.cancel_order', { host: 'shop_dev', id: 'o1' }));
  assert.equal(cmdDenied.code, 'CMD_DISABLED');
  assert.equal((cmdDenied as { disabled_reason?: string }).disabled_reason, 'cmd_disabled');

  // 3b. project_disabled（项目级禁用 shop_dev）
  ok(await w.user('project.update', { id: 'p1', disabled_apps: ['shop_dev'] }));
  assert.equal(w.listed(W1).find(c => c.name === 'shop.list_orders')?.disabled_reason, 'project_disabled');
  const projDenied = failed(await w.exec(W1, 'shop.list_orders', { host: 'shop_dev', status: 'open' }));
  assert.equal(projDenied.code, 'CMD_DISABLED');
  assert.equal((projDenied as { disabled_reason?: string }).disabled_reason, 'project_disabled');
  ok(await w.user('project.update', { id: 'p1', disabled_apps: [] }));

  // 3c. app_disabled（全局禁用 shop_dev，不误报待补充配置，使等待中审批失效，重新启用立即恢复）
  ok(await w.user('app.update', { name: 'shop_dev', cmds: ['shop.list_orders', 'shop.cancel_order'] }));
  const pending = await w.waiting(W1, 'shop.cancel_order', { host: 'shop_dev', id: 'o9' }, 'global-off');
  const shopOff = z.looseObject({ enabled: z.boolean(), needs_config: z.boolean(), expired_requests: z.array(z.number()) }).parse(
    ok(await w.user('app.update', { name: 'shop_dev', enabled: false })),
  );
  assert.deepEqual([shopOff.enabled, shopOff.needs_config, shopOff.expired_requests], [false, false, [pending.id]]);
  assert.match(failed(await pending.result).message, /全局禁用/);
  assert.equal(w.listed(W1).find(c => c.name === 'shop.list_orders')?.disabled_reason, 'app_disabled');
  const appDenied = failed(await w.exec(W1, 'shop.list_orders', { host: 'shop_dev', status: 'open' }));
  assert.equal(appDenied.code, 'CMD_DISABLED');
  assert.equal((appDenied as { disabled_reason?: string }).disabled_reason, 'app_disabled');

  // 重新启用后立即恢复可用，且无需重填 base_url
  const shopOn = appView.parse(ok(await w.user('app.update', { name: 'shop_dev', enabled: true })));
  assert.equal(shopOn.enabled, true);
  ok(await w.exec(W1, 'shop.list_orders', { host: 'shop_dev', status: 'open' }));
});

test('历史库中旧 kind: node 记录不可新建、不可启用或编辑，但保留只读列举与删除能力', async t => {
  const w = world(t);
  w.store.addApp({
    name: 'legacy_node',
    kind: 'node',
    connector: null,
    credential: DEV.id,
    config: { base_url: DEV_URL },
    created_at: AT,
    updated_at: AT,
  });

  // 不可新建 kind: 'node'
  assert.equal(failed(await w.user('app.add', { name: 'new_node', kind: 'node', credential: DEV.id, config: { base_url: DEV_URL }, cmds: [] })).code, 'INVALID_ARGUMENTS');

  // 历史记录保留只读列举与查看
  const listed = z.object({ apps: z.array(z.looseObject({ name: z.string(), kind: z.string(), needs_config: z.boolean() })) }).parse(ok(await w.user('app.list', {})));
  const legacyInList = listed.apps.find(a => a.name === 'legacy_node');
  assert.equal(legacyInList?.kind, 'node');
  assert.equal(legacyInList?.needs_config, true);
  const fetched = z.looseObject({ name: z.string(), kind: z.string(), needs_config: z.boolean() }).parse(ok(await w.user('app.get', { name: 'legacy_node' })));
  assert.equal(fetched.kind, 'node');
  assert.equal(fetched.needs_config, true);

  // 不可启用/禁用或编辑配置
  assert.equal(failed(await w.user('app.update', { name: 'legacy_node', enabled: true })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.user('app.update', { name: 'legacy_node', enabled: false })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.user('app.update', { name: 'legacy_node', config: { base_url: PROD_URL } })).code, 'INVALID_ARGUMENTS');

  // 可以删除
  assert.equal(z.looseObject({ deleted: z.string() }).parse(ok(await w.user('app.remove', { name: 'legacy_node' }))).deleted, 'legacy_node');
  assert.equal(w.store.getApp('legacy_node'), undefined);
});

test('apps 内存快照与 Schema 缓存：连接器、应用、凭证、项目与频道开关修改后立即失效', async t => {
  const w = world(t);
  await w.addShop();
  ok(await w.user('app.add', { name: 'shop_prod', connector: 'shop', credential: DEV.id, config: { base_url: DEV_URL }, cmds: ['shop.list_orders'] }));
  ok(await w.user('project.update', { id: 'p1', apps: ['shop_prod'] }));

  // 预热快照与编译后的 targetSchema
  assert.ok(w.apps.dynamic.list().some(c => c.name === 'shop.list_orders'));
  const entry1 = w.apps.dynamic.get('shop.list_orders');
  assert.ok(entry1);
  assert.equal(w.apps.discoverScope(W1).enabled('shop.list_orders'), true);

  // 1. 修改连接器命令 schema：立即失效并反映新 schema
  const existingCmd = w.store.getConnectorCmd('shop.list_orders')!;
  w.store.putConnectorCmd({
    ...existingCmd,
    description: 'Updated description',
    input_schema: { type: 'object', properties: { page: { type: 'number' } }, required: ['page'] },
  });
  const entry2 = w.apps.dynamic.get('shop.list_orders');
  assert.equal(entry2?.description, 'Updated description');
  assert.equal((entry2?.input_schema as { required?: string[] }).required?.includes('page'), true);

  // 2. 应用级命令开关关闭：立即生效
  ok(await w.user('app.update', { name: 'shop_prod', cmds: [] }));
  assert.equal(w.apps.discoverScope(W1).disabledReason('shop.list_orders'), 'cmd_disabled');
  ok(await w.user('app.update', { name: 'shop_prod', cmds: ['shop.list_orders'] }));
  assert.equal(w.apps.discoverScope(W1).enabled('shop.list_orders'), true);

  // 3. 频道覆盖关闭：立即生效
  w.store.setChannelApps('ch1', { shop_prod: false });
  assert.equal(w.apps.discoverScope(W1).disabledReason('shop.list_orders'), 'project_disabled');
  w.store.setChannelApps('ch1', {});
  assert.equal(w.apps.discoverScope(W1).enabled('shop.list_orders'), true);

  // 4. 项目级禁用：立即生效
  w.store.setDisabledApps('p1', ['shop_prod']);
  assert.equal(w.apps.discoverScope(W1).disabledReason('shop.list_orders'), 'project_disabled');
  w.store.setDisabledApps('p1', []);
  assert.equal(w.apps.discoverScope(W1).enabled('shop.list_orders'), true);

  // 5. 应用全局禁用：立即生效
  ok(await w.user('app.update', { name: 'shop_prod', enabled: false }));
  assert.equal(w.apps.discoverScope(W1).disabledReason('shop.list_orders'), 'app_disabled');
  ok(await w.user('app.update', { name: 'shop_prod', enabled: true }));
  assert.equal(w.apps.discoverScope(W1).enabled('shop.list_orders'), true);

  // 6. 凭证版本变更：立即失效
  w.store.updateCredential(DEV.id, { status: 'ok', version: DEV.version + 1 });
  assert.equal(w.apps.resolveCall(W1, 'shop_prod', 'shop.list_orders').credential_ref?.version, DEV.version + 1);
});

test('非认证错误（504/5xx/422/本地超时）不误标凭证 down，仅 401/403 标 down 且后续成功恢复 ok，并透传 timeout_ms', async t => {
  const w = world(t);
  let nextError: Error | null = null;
  const origExecute = w.fake.program.execute.bind(w.fake.program);
  w.fake.program.execute = async call => {
    if (nextError) {
      const err = nextError;
      nextError = null;
      throw err;
    }
    return origExecute(call);
  };
  w.fake.reads.set(DEV.id, [
    { ...READ[0], timeout_ms: 195_000 },
    READ[1],
  ]);
  await w.addShop();
  ok(await w.user('app.add', { name: 'shop_dev', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.list_orders'] }));
  ok(await w.select('p1', ['shop_dev']));

  // 首次成功：凭证置 ok 且 timeout_ms 透传到 ConnectorCall
  ok(await w.exec(W1, 'shop.list_orders', { host: 'shop_dev', status: 'open' }));
  assert.equal(w.store.getCredential(DEV.id)?.status, 'ok');
  assert.equal(w.fake.calls.at(-1)?.timeout_ms, 195_000);

  // 504/500/502/503/422、本地超时（无 upstreamStatus）及非 CmdError 均不误标 down
  for (const err of [
    new CmdError('EXECUTION_FAILED', '对方返回 504', { upstreamStatus: 504 }),
    new CmdError('EXECUTION_FAILED', '对方返回 500', { upstreamStatus: 500 }),
    new CmdError('EXECUTION_FAILED', '对方返回 502', { upstreamStatus: 502 }),
    new CmdError('EXECUTION_FAILED', '对方返回 503', { upstreamStatus: 503 }),
    new CmdError('EXECUTION_FAILED', '对方返回 422', { upstreamStatus: 422 }),
    new CmdError('EXECUTION_FAILED', '30 秒内没有响应'),
    new Error('socket hang up'),
  ]) {
    nextError = err;
    assert.equal(failed(await w.exec(W1, 'shop.list_orders', { host: 'shop_dev', status: 'open' })).code, 'EXECUTION_FAILED');
    assert.equal(w.store.getCredential(DEV.id)?.status, 'ok', err.message);
  }

  // 401 标 down，成功后恢复 ok
  nextError = new CmdError('EXECUTION_FAILED', '对方返回 401', { upstreamStatus: 401 });
  assert.equal(failed(await w.exec(W1, 'shop.list_orders', { host: 'shop_dev', status: 'open' })).code, 'EXECUTION_FAILED');
  assert.equal(w.store.getCredential(DEV.id)?.status, 'down');

  ok(await w.exec(W1, 'shop.list_orders', { host: 'shop_dev', status: 'open' }));
  assert.equal(w.store.getCredential(DEV.id)?.status, 'ok');

  // 403 标 down
  nextError = new CmdError('EXECUTION_FAILED', '对方返回 403', { upstreamStatus: 403 });
  assert.equal(failed(await w.exec(W1, 'shop.list_orders', { host: 'shop_dev', status: 'open' })).code, 'EXECUTION_FAILED');
  assert.equal(w.store.getCredential(DEV.id)?.status, 'down');
});

test('自动刷新 prepare()：瞬时刷新失败保持凭证 ok，认证/永久刷新失败与已熔断失败将凭证标 down', async t => {
  const w = world(t);
  const secretsDir = mkdtempSync(join(tmpdir(), 'octopus-apps-refresh-'));
  t.after(() => rmSync(secretsDir, { recursive: true, force: true }));
  const secrets = openCredentialSecrets(secretsDir);
  const nowMs = Date.parse('2026-12-15T00:00:00.000Z');
  const expiredAt = new Date(nowMs - 60_000).toISOString();

  let refreshMode: '503' | 'invalid_grant' = '503';
  const mockFetch: typeof fetch = async () => {
    if (refreshMode === '503') {
      return new Response(JSON.stringify({ error: 'temporarily_unavailable' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: 'invalid_grant' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  };
  const refresher = createCredentialRefresher({ store: w.store, secrets, fetchImpl: mockFetch, now: () => nowMs });

  const origExecute = w.fake.program.execute.bind(w.fake.program);
  w.fake.program.execute = async call => {
    if (call.credential_ref) await refresher.prepare(call.credential_ref, call.signal);
    return origExecute(call);
  };

  w.store.addCredential({
    id: 'crd_auto', name: 'auto-shop', type: 'token',
    fields: { refresh: { mode: 'oauth2', url: 'https://auth.acme.test/token', client_id: 'cli-1' } },
    version: 1, has_secret: true, header_names: [], status: 'ok',
    created_at: AT, updated_at: AT, last_used_at: null,
    refresh_status: 'ok', refresh_error: null, token_expires_at: expiredAt, refreshed_at: AT,
  });
  secrets.write('crd_auto', 1, { refresh_secrets: { refresh_token: 'rt-1' } });
  secrets.writeRuntime('crd_auto', 1, { access_token: 'expired-tok', expires_at: expiredAt, refreshed_at: AT });

  await w.addShop();
  ok(await w.user('app.add', { name: 'shop_auto', credential: 'crd_auto', connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.list_orders'] }));
  ok(await w.select('p1', ['shop_auto']));

  // 1. 瞬时 503 刷新失败：命令失败，但凭证 status 保持 ok、refresh_status 保持 ok
  assert.equal(failed(await w.exec(W1, 'shop.list_orders', { host: 'shop_auto', status: 'open' })).code, 'EXECUTION_FAILED');
  assert.equal(w.store.getCredential('crd_auto')?.status, 'ok');
  assert.equal(w.store.getCredential('crd_auto')?.refresh_status, 'ok');

  // 2. 认证拒绝 invalid_grant：凭证 refresh_status 置 failed 且 status 置 down
  refreshMode = 'invalid_grant';
  assert.equal(failed(await w.exec(W1, 'shop.list_orders', { host: 'shop_auto', status: 'open' })).code, 'EXECUTION_FAILED');
  assert.equal(w.store.getCredential('crd_auto')?.refresh_status, 'failed');
  assert.equal(w.store.getCredential('crd_auto')?.status, 'down');

  // 3. 若凭证 status 被重置为 ok 但 refresh_status 仍为 failed 且令牌已过期，再次调用仍会标 down
  w.store.updateCredentialStatusIfVersion('crd_auto', 1, { status: 'ok' });
  assert.equal(failed(await w.exec(W1, 'shop.list_orders', { host: 'shop_auto', status: 'open' })).code, 'EXECUTION_FAILED');
  assert.equal(w.store.getCredential('crd_auto')?.status, 'down');
});

test('app.list 为内置应用与连接器命令暴露精确的 read_only 与 user_only 元数据', async t => {
  const w = world(t);
  await w.addShop();
  const emptySchema = z.strictObject({});
  w.daemon.register({ name: 'fs.read', description: '读取文件', schema: emptySchema, roles: ['worker'], grantable: true, risk: 'read', execute: () => ({ ok: true }) });
  w.daemon.register({ name: 'fs.write', description: '写入文件', schema: emptySchema, roles: ['worker'], grantable: true, risk: 'recoverable', execute: () => ({ ok: true }) });
  w.daemon.register({ name: 'shell.exec', description: '执行命令', schema: emptySchema, roles: ['worker'], grantable: true, risk: 'external', execute: () => ({ ok: true }) });
  w.daemon.register({ name: 'conn.list', description: '列出运行连接', schema: emptySchema, roles: ['user'], risk: 'read', execute: () => ({ ok: true }) });
  w.daemon.register({ name: 'fetch.get', description: '抓取网页', schema: emptySchema, roles: ['worker'], grantable: true, risk: 'read', execute: () => ({ ok: true }) });
  ok(await w.user('app.add', { name: 'shop_dev', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL }, cmds: ['shop.list_orders', 'shop.cancel_order'] }));

  const listed = z.object({
    apps: z.array(z.looseObject({
      name: z.string(),
      cmds: z.array(z.looseObject({ name: z.string(), read_only: z.boolean().optional(), user_only: z.boolean().optional() })).optional(),
    })),
  }).parse(ok(await w.user('app.list', {}))).apps;

  const byName = (name: string) => listed.find(a => a.name === name)?.cmds ?? [];
  assert.deepEqual(byName('fs').map(c => [c.name, c.read_only, Boolean(c.user_only)]), [
    ['fs.read', true, false],
    ['fs.write', false, false],
  ]);
  assert.deepEqual(byName('shell').map(c => [c.name, c.read_only, Boolean(c.user_only)]), [
    ['shell.exec', false, false],
    ['conn.list', true, true],
  ]);
  assert.deepEqual(byName('fetch').map(c => [c.name, c.read_only, Boolean(c.user_only)]), [
    ['fetch.get', true, false],
  ]);
  const shopCmds = byName('shop_dev').filter(c => c.name === 'shop.list_orders' || c.name === 'shop.cancel_order');
  assert.deepEqual(shopCmds.map(c => [c.name, c.read_only]), [
    ['shop.cancel_order', false],
    ['shop.list_orders', true],
  ]);
});

test('自定义应用说明支持新建、编辑、清空、500 字上限、拒绝内置应用且仅改说明不撤销规则与审批', async t => {
  const notified: Array<readonly string[] | 'all'> = [];
  const dir = mkdtempSync(join(tmpdir(), 'octopus-apps-desc-'));
  const store = openStore(join(dir, 'octopus.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'ch1', created_at: AT });
  store.addCredential(DEV);
  enlistAgent(store, W1, { grants: ['*'], targets: ['*'] });
  const fake = fakeConnector();
  fake.reads.set(DEV.id, READ);
  fake.reads.set(`spec:${SHOP_SPEC}`, READ);
  const connectors = createConnectors([{ program: fake.program, source: 'custom' }]);
  const apps = createApps({
    store,
    connectors,
    cmds: () => daemon.cmds(),
  });
  const mailbox = createMailbox({ store, turns: createTurns(store), readOnly: apps.readOnly, resolveTarget: apps.resolveTarget });
  const daemon = createDaemon({
    auth: createAuth({ passwords: openPasswords(dir) }), mailbox, dynamic: apps.dynamic, enabled: apps.enabled, disabledReason: apps.disabledReason, visible: apps.visible, version: apps.version,
  });
  registerManageCmds(daemon.register, store, { list: async () => [] }, { model: () => undefined, createProjectRoles: () => () => {} }, daemon.sockets, { apps, mailbox });
  apps.register(daemon.register, mailbox, undefined, projects => { notified.push(projects); });
  registerConnectors(daemon.register, { connectors, apps, store, mailbox, cmds: daemon.cmds });
  const user = (name: string, args: unknown) => daemon.catalog.execute({ name, arguments: args }, USER);
  const exec = (caller: string, name: string, args: unknown, request_id?: string) => daemon.catalog.execute({ name, arguments: args, request_id }, caller);

  ok(await user('connector.install', { name: 'shop', spec: SHOP_SPEC, credential: DEV.name }));

  // 1) app.add 写入并裁剪首尾空白，超 500 字与非字符串报错
  assert.equal(failed(await user('app.add', {
    name: 'shop_too_long', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL },
    description: 'a'.repeat(501),
  })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user('app.add', {
    name: 'shop_bad_type', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL },
    description: 123,
  })).code, 'INVALID_ARGUMENTS');

  const added = z.looseObject({ name: z.string(), description: z.string() }).parse(ok(await user('app.add', {
    name: 'shop_desc', credential: DEV.id, connector: 'shop', config: { base_url: DEV_URL },
    cmds: ['shop.list_orders', 'shop.cancel_order'],
    description: '  电商后台订单接口  ',
  })));
  assert.equal(added.description, '电商后台订单接口');
  ok(await user('project.update', { id: 'p1', apps: ['shop_desc'] }));

  // app.get 与 app.list 均返回已保存说明
  const got = z.looseObject({ description: z.string() }).parse(ok(await user('app.get', { name: 'shop_desc' })));
  assert.equal(got.description, '电商后台订单接口');
  const listed = z.object({ apps: z.array(z.looseObject({ name: z.string(), description: z.string().optional() })) })
    .parse(ok(await user('app.list', {}))).apps;
  assert.equal(listed.find(a => a.name === 'shop_desc')?.description, '电商后台订单接口');

  // 2) 建立一条已授予规则与一条等待审批，验证仅改 description（含编辑弹窗带原 config/credential 提交）不撤销规则/审批且触发状态通知
  store.addRule({ scope: 'all', project: null, cmd: 'shop.list_orders', target_id: 'app:shop_desc', created_from: null, created_at: AT });
  const pendingCall = exec(W1, 'shop.cancel_order', { host: 'shop_desc', id: 'ord-1' }, 'req-desc-keep');
  await new Promise(resolve => setImmediate(resolve));
  const waitingRow = store.waitingCalls().find(r => r.request_id === 'req-desc-keep');
  assert.ok(waitingRow);

  notified.length = 0;
  const updated = z.looseObject({ description: z.string() }).parse(ok(await user('app.update', {
    name: 'shop_desc',
    description: '  主站订单管理（生产只读）  ',
  })));
  assert.equal(updated.description, '主站订单管理（生产只读）');
  assert.deepEqual(notified, [['p1']]);
  assert.equal(store.listRules().some(r => r.cmd === 'shop.list_orders' && r.target_id === 'app:shop_desc'), true, '仅改说明不得撤销规则');
  assert.equal(store.waitingCalls().some(r => r.id === waitingRow.id), true, '仅改说明不得取消等待审批');

  // 模拟编辑弹窗提交未变更的 credential/config 与新说明，同样不撤销规则与审批
  notified.length = 0;
  const updatedWithSameBinding = z.looseObject({ description: z.string(), rules_removed: z.number() }).parse(ok(await user('app.update', {
    name: 'shop_desc',
    credential: DEV.id,
    config: { base_url: DEV_URL },
    description: '主站订单管理（编辑弹窗保存）',
  })));
  assert.equal(updatedWithSameBinding.description, '主站订单管理（编辑弹窗保存）');
  assert.equal(updatedWithSameBinding.rules_removed, 0);
  assert.deepEqual(notified, [['p1']]);
  assert.equal(store.listRules().some(r => r.cmd === 'shop.list_orders' && r.target_id === 'app:shop_desc'), true);
  assert.equal(store.waitingCalls().some(r => r.id === waitingRow.id), true);

  // 放行等待审批，避免悬空 promise
  ok(await user('approval.decide', { id: waitingRow.id, decision: 'once' }));
  ok(await pendingCall);

  // 3) 空字符串清空说明，恢复回退态；500 字边界通过、501 字拒绝
  const exact500 = '字'.repeat(500);
  const upd500 = z.looseObject({ description: z.string() }).parse(ok(await user('app.update', { name: 'shop_desc', description: exact500 })));
  assert.equal(upd500.description, exact500);
  assert.equal(failed(await user('app.update', { name: 'shop_desc', description: '字'.repeat(501) })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user('app.update', { name: 'shop_desc', description: 999 })).code, 'INVALID_ARGUMENTS');

  const cleared = z.looseObject({ description: z.string() }).parse(ok(await user('app.update', { name: 'shop_desc', description: '   ' })));
  assert.equal(cleared.description, '');
  assert.equal(store.getApp('shop_desc')?.description, '');

  // 4) 内置应用一律禁止修改 description
  for (const builtinName of ['fetch', 'browser', 'fs', 'daemon']) {
    const err = failed(await user('app.update', { name: builtinName, description: '不允许' }));
    assert.ok(['INVALID_ARGUMENTS', 'FORBIDDEN'].includes(err.code), `${builtinName} 应拒绝修改说明，实际 ${err.code}`);
  }
});
