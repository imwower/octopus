import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { z } from 'zod';
import { openAgentConfig } from './agent-config.ts';
import { openAgentModels } from './agent-models.ts';
import { openProviders } from './ai-provider.ts';
import { createAuth, openPasswords } from './auth.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { createProject, ensureOctopusProject, registerManageCmds } from './manage.ts';
import { openStore } from './store.ts';
import { enlistAgent } from './worker.ts';
import { callAs, failed, ok } from './testing.ts';

const run = promisify(execFile);
const CLI = join(import.meta.dirname, 'admin-cli.ts');
const MAIN = join(import.meta.dirname, 'main.ts');

function tempDb(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-project-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, 'octopus.sqlite') };
}


test('createProject：名称规则、重名、保留名，建出 user 项目和 default 频道，频道 id 由 daemon 生成', t => {
  const store = openStore(tempDb(t).path);
  t.after(() => store.close());
  const at = new Date('2026-11-04T10:00:00.000Z');
  const created_at = at.toISOString();
  assert.deepEqual(createProject(store, '  Acme  Web ', { now: at }), {
    project: { id: 'acme-web', name: 'acme-web', kind: 'user', auto_run: false, created_at },
    channel: { id: 'ch1', project: 'acme-web', name: 'default', created_at, is_default: true, archived_at: null, pinned_at: null },
  });
  assert.equal(createProject(store, '2nd', { now: at }).channel.id, 'ch2');
  for (const [name, message] of [
    ['   ', /不能为空/], ['-x', /只能用/], ['a_b', /只能用/], ['web/1', /只能用/], ['acme.web', /只能用/], ['ACME WEB', /已存在：acme-web/], ['2nd', /已存在/],
    ['octopus', /系统保留/], [' Conductor ', /系统保留/],
  ] as const) assert.throws(() => createProject(store, name, { now: at }), message, name);
  // 跳过别人占用的编号，不复用；直接加频道时项目按 user 补记录
  store.addChannel({ id: 'ch7', project: 'imported', name: 'default', created_at });
  assert.equal(store.getProject('imported')?.kind, 'user');
  assert.throws(() => createProject(store, 'imported', { now: at }), /已存在/);
  assert.equal(createProject(store, 'later', { now: at }).channel.id, 'ch8');
  assert.deepEqual(store.listChannels().map(c => [c.project, c.name]).sort(), [['2nd', 'default'], ['acme-web', 'default'], ['imported', 'default'], ['later', 'default']]);
  assert.deepEqual(store.listProjects().map(p => p.id), ['2nd', 'acme-web', 'imported', 'later']);
  // 频道名在项目内不重名，不同项目可以重名
  assert.throws(() => store.addChannel({ id: 'ch9', project: 'later', name: 'default', created_at }), /UNIQUE/);
});

test('内部项目 octopus：初始化时建一次，自动执行打开、带 default 频道；再调用不重复建', t => {
  const { path } = tempDb(t);
  const store = openStore(path);
  t.after(() => store.close());
  createProject(store, 'acme', { now: new Date('2026-11-04T10:00:00.000Z') });
  const at = new Date('2026-11-05T10:00:00.000Z');
  assert.equal(ensureOctopusProject(store, path, at), undefined);
  assert.equal(ensureOctopusProject(store, path, new Date('2026-11-06T10:00:00.000Z')), undefined);
  assert.deepEqual(store.getProject('octopus'), { id: 'octopus', name: 'octopus', kind: 'internal', auto_run: true, created_at: at.toISOString() });
  assert.deepEqual(store.listChannels('octopus'), [{ id: 'ch2', project: 'octopus', name: 'default', created_at: at.toISOString(), is_default: true, archived_at: null, pinned_at: null }]);
  assert.deepEqual(store.listProjects('internal').map(p => p.id), ['octopus']);
  assert.deepEqual(store.listProjects('user').map(p => p.id), ['acme']);
});

test('pnpm start：旧库已有名为 octopus 的普通项目时拒绝启动，写明怎么处理，不改这个项目', async t => {
  const { dir, path } = tempDb(t);
  const store = openStore(path);
  store.addChannel({ id: 'ch1', project: 'octopus', name: 'default', created_at: '2026-11-01T10:00:00.000Z' });
  store.close();
  const error = await run(process.execPath, [MAIN], {
    env: { ...process.env, OCTOPUS_HOST: '127.0.0.1', PORT: '0', OCTOPUS_STATE_DIR: join(dir, 'state'), OCTOPUS_DB: path }, timeout: 10_000,
  }).then(() => assert.fail('应当拒绝启动'), (e: { code: number; stdout: string; stderr: string }) => e);
  assert.equal(error.code, 1);
  assert.match(error.stderr, /已有名为 octopus 的普通项目[\s\S]*先备份[\s\S]*OCTOPUS_DB/);
  assert.doesNotMatch(error.stdout, /Octopus daemon http/);
  const after = openStore(path);
  t.after(() => after.close());
  assert.equal(after.getProject('octopus')?.kind, 'user');
});

test('pnpm admin project-create：走同一条建项目路径，重名和保留名失败', async t => {
  const { dir, path } = tempDb(t);
  const env = { ...process.env, OCTOPUS_DB: path, OCTOPUS_STATE_DIR: dir };
  const created = await run(process.execPath, [CLI, 'project-create', 'Acme Web'], { env });
  assert.match(created.stdout, /已创建项目：acme-web，频道：default/);
  await assert.rejects(run(process.execPath, [CLI, 'project-create', 'acme-web'], { env }), (e: { code: number; stderr: string }) => e.code === 1 && /项目已存在/.test(e.stderr));
  await assert.rejects(run(process.execPath, [CLI, 'project-create', 'octopus'], { env }), (e: { code: number; stderr: string }) => e.code === 1 && /系统保留/.test(e.stderr));
  await assert.rejects(run(process.execPath, [CLI, 'project-create'], { env }), (e: { stderr: string }) => /用法/.test(e.stderr));
  const store = openStore(path);
  t.after(() => store.close());
  assert.deepEqual(store.listChannels().map(c => [c.id, c.project, c.name]), [['ch1', 'acme-web', 'default']]);
  assert.deepEqual(store.listProjects().map(p => [p.id, p.kind, p.auto_run]), [['acme-web', 'user', false]]);
});

function world(t: TestContext) {
  const { dir, path } = tempDb(t);
  const store = openStore(path);
  t.after(() => store.close());
  store.addChannel({ id: 'ch1', project: 'p1', name: 'default', created_at: '2026-11-02T10:00:00.000Z' });
  assert.equal(ensureOctopusProject(store, path, new Date('2026-11-02T10:00:00.000Z')), undefined);
  const mailbox = createMailbox({ store });
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox });
  // 推给界面的帧：/ws 只接受用户会话，这里只记 user 看得到的。
  // 执行记录有结果时推的 {type: 'record'} 单独记。
  const pushes: unknown[] = [];
  const records: unknown[] = [];
  daemon.sockets.push = (text, visible) => {
    if (!visible('user:admin')) return;
    const frame = z.looseObject({ type: z.string() }).parse(JSON.parse(text));
    (frame.type === 'record' ? records : pushes).push(frame);
  };
  const providers = openProviders(dir);
  providers.repository.save({ id: 'prov', name: '假', api: 'anthropic', base_url: 'http://127.0.0.1:1', models: ['m1', 'm2'], default_model: 'm1', status: 'unchecked', checked_at: null, error: null });
  const config = openAgentConfig(dir, openAgentModels(dir, providers), store);
  registerManageCmds(daemon.register, store, { list: async () => [] }, config, daemon.sockets);
  const as = (caller: string) => callAs(daemon.catalog, caller);
  return { dir, store, daemon, as, config, pushes, records, providers };
}

const projectView = z.object({ id: z.string(), name: z.string(), kind: z.string(), auto_run: z.boolean(), created_at: z.string(), channels: z.array(z.object({ id: z.string(), name: z.string() })) });

test('project.list/get/create/update：只给 user（get 另给 main 看本项目），update 改自动执行，执行记录记到该项目', async t => {
  const { store, daemon, as } = world(t);
  const user = as('user:admin');
  const listed = z.object({ projects: z.array(z.object({ id: z.string(), kind: z.string(), auto_run: z.boolean() })) });
  assert.deepEqual(listed.parse(ok(await user('project.list', {}))).projects.map(p => [p.id, p.kind, p.auto_run]), [['octopus', 'internal', true], ['p1', 'user', false]]);
  assert.deepEqual(listed.parse(ok(await user('project.list', { kind: 'internal' }))).projects.map(p => p.id), ['octopus']);

  const result = ok(await user('project.create', { name: 'Acme Web' }, 'c1'));
  const created = projectView.parse(result);
  assert.deepEqual([created.id, created.kind, created.auto_run, created.channels.map(c => c.name)], ['acme-web', 'user', false, ['default']]);
  assert.deepEqual(z.object({ channels: z.array(z.object({ unread: z.number() })) }).parse(result).channels, [{ unread: 0 }]);
  for (const name of ['octopus', 'conductor', 'acme-web']) assert.equal(failed(await user('project.create', { name })).code, 'INVALID_ARGUMENTS', name);

  const updated = ok(await user('project.update', { id: 'acme-web', auto_run: true }, 'u1'));
  assert.equal(z.object({ auto_run: z.boolean() }).parse(updated).auto_run, true);
  assert.equal(store.getProject('acme-web')?.auto_run, true);
  // 内部项目也能关掉自动执行，分类不能改（没有这个参数）
  ok(await user('project.update', { id: 'octopus', auto_run: false }));
  assert.equal(store.getProject('octopus')?.auto_run, false);
  assert.equal(failed(await user('project.update', { id: 'octopus', kind: 'user', auto_run: true })).code, 'INVALID_ARGUMENTS');
  assert.match(failed(await user('project.update', { id: 'nope', auto_run: true })).message, /项目不存在/);
  const record = store.findCall('user:admin', 'project.update', 'u1');
  assert.deepEqual([record?.project, record?.channel, record?.outcome], ['acme-web', null, 'succeeded']);

  const got = projectView.parse(ok(await user('project.get', { id: 'octopus' })));
  assert.deepEqual([got.kind, got.channels.map(c => c.name)], ['internal', ['default']]);
  // main 只看本项目，别的项目和不存在一样
  const main = as('main.ch1.local');
  assert.equal(projectView.parse(ok(await main('project.get', {}))).id, 'p1');
  assert.match(failed(await main('project.get', { id: 'octopus' })).message, /项目不存在/);
  for (const name of ['project.list', 'project.create', 'project.update']) {
    assert.equal(failed(await main(name, {})).code, 'NOT_FOUND', name);
    assert.ok(!daemon.catalog.discover({ query: name }, 'main.ch1.local').cmds.some(c => c.name === name), name);
  }
});

test('项目选服务：默认启用五个内置应用，只能选已有的服务、不重复；update 整组替换，不传的项不变；get、list 带上所选服务', async t => {
  const { store, as } = world(t);
  const user = as('user:admin');
  const at = '2026-11-20T10:00:00.000Z';
  for (const name of ['shop_dev', 'shop_prod']) store.addApp({ name, credential: null, kind: 'connector', connector: 'http', config: {}, created_at: at, updated_at: at });
  const project = z.object({ id: z.string(), auto_run: z.boolean(), apps: z.array(z.string()) }).loose();
  const plain = project.parse(ok(await user('project.create', { name: 'plain' })));
  const builtins = ['browser', 'fetch', 'artifact', 'ui', 'daemon', 'shell', 'fs', 'schedules', 'canvas'];
  const defaults = Object.fromEntries(builtins.map(name => [name, true]));
  for (const id of ['p1', 'plain', 'octopus']) {
    const found = project.parse(ok(await user('project.get', { id })));
    assert.deepEqual(found.apps, builtins, id);
    assert.deepEqual(Object.fromEntries(store.appStates(id)), defaults, id);
  }
  for (const name of builtins) assert.deepEqual(store.appProjects(name), ['octopus', 'p1', 'plain']);
  const created = project.parse(ok(await user('project.create', { name: 'shop', apps: ['shop_prod', 'shop_dev'] }, 'c1')));
  assert.deepEqual(created.apps, [...builtins, 'shop_dev', 'shop_prod']);
  // 执行记录里有所选服务
  assert.deepEqual(JSON.parse(store.findCall('user:admin', 'project.create', 'c1')?.body ?? '').arguments,
    { name: 'shop', apps: ['shop_prod', 'shop_dev'] });
  for (const [args, message] of [
    [{ name: 'bad', apps: ['nope'] }, /服务不存在：nope/], [{ name: 'bad', apps: ['shop_dev', 'shop_dev'] }, /服务不能重复/],
  ] as const) assert.match(failed(await user('project.create', args)).message, message);
  assert.equal(store.getProject('bad'), undefined);

  const updated = project.parse(ok(await user('project.update', { id: 'shop', apps: ['shop_prod'] })));
  assert.deepEqual([updated.apps, updated.auto_run], [[...builtins, 'shop_prod'], false]);
  assert.deepEqual(project.parse(ok(await user('project.get', { id: 'shop' }))).apps, [...builtins, 'shop_prod']);
  assert.match(failed(await user('project.update', { id: 'shop' })).message, /须提供 auto_run、apps、disabled_apps/);
  assert.match(failed(await user('project.update', { id: 'shop', apps: ['nope'] })).message, /服务不存在：nope/);
  const listed = z.object({ projects: z.array(project) }).parse(ok(await user('project.list', { kind: 'user' }))).projects;
  assert.deepEqual(listed.map(p => [p.id, p.apps]), [['p1', builtins], ['plain', builtins], ['shop', [...builtins, 'shop_prod']]]);
});

test('只在 octopus 项目可见的 cmd：discover、describe、execute 和授予都按调用者所在项目过滤', async t => {
  const { store, daemon, as } = world(t);
  const octopus = store.listChannels('octopus')[0].id;
  let runs = 0;
  daemon.register({
    name: 'hosttest.ping', description: '测试用的宿主权限 cmd', schema: z.strictObject({}), roles: ['user', 'main', 'worker'], risk: 'internal', grantable: true, hostOnly: true,
    execute: () => ({ pong: ++runs }),
  });
  enlistAgent(store, `w1.${octopus}.local`, { grants: ['hosttest'] });
  enlistAgent(store, 'w2.ch1.local', { grants: ['hosttest'] });
  enlistAgent(store, `w3.${octopus}.local`, { grants: [] });
  const sees = (caller: string) => daemon.catalog.discover({ query: 'hosttest' }, caller).cmds.length === 1;
  for (const caller of [`main.${octopus}.local`, `w1.${octopus}.local`]) {
    assert.ok(sees(caller), caller);
    ok(await as(caller)('hosttest.ping', {}));
  }
  // 普通项目的 main、授予了前缀的 worker，以及 user：看不到，和不存在一样
  for (const caller of ['main.ch1.local', 'w2.ch1.local', 'user:admin', `w3.${octopus}.local`]) {
    assert.ok(!sees(caller), caller);
    const described = daemon.catalog.describe('hosttest.ping', caller);
    assert.ok('error' in described && described.error.code === 'NOT_FOUND', caller);
    const executed = await daemon.catalog.execute({ name: 'hosttest.ping', arguments: {} }, caller);
    assert.equal(failed(executed).code, 'NOT_FOUND', caller);
  }
  assert.equal(runs, 2);
});

test('只在 octopus 项目可见的 cmd：名为 octopus 的普通项目（启动会被拒绝的旧库）不放开', async t => {
  const { dir, path } = tempDb(t);
  const store = openStore(path);
  t.after(() => store.close());
  store.addChannel({ id: 'ch1', project: 'octopus', name: 'default', created_at: '2026-11-02T10:00:00.000Z' });
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox: createMailbox({ store }) });
  daemon.register({ name: 'hosttest.ping', description: '测试用的宿主权限 cmd', schema: z.strictObject({}), roles: ['main'], risk: 'internal', hostOnly: true, execute: () => ({}) });
  assert.equal(daemon.catalog.discover({ query: 'hosttest' }, 'main.ch1.local').cmds.length, 0);
});

const channelItem = z.strictObject({
  id: z.string(),
  project: z.string(),
  name: z.string(),
  created_at: z.string(),
  is_default: z.boolean(),
  archived_at: z.number().nullable(),
  pinned_at: z.number().nullable(),
  unread: z.number(),
  apps: z.record(z.string(), z.boolean()),
});

test('channel.create：只给 user；名称规范化，同项目不重名、不同项目可重名，内部项目也能建；返回与 channel.list 的一项相同；request_id 幂等；建好后推送', async t => {
  const { store, daemon, as, pushes, records } = world(t);
  const user = as('user:admin');
  const created = channelItem.parse(ok(await user('channel.create', { project: 'p1', name: '  Ops  Team ' }, 'k1')));
  // 已有 ch1（p1）和 ch2（octopus）
  assert.deepEqual([created.id, created.project, created.name, created.unread], ['ch3', 'p1', 'ops-team', 0]);
  const listed = z.object({ channels: z.array(channelItem) }).parse(ok(await user('channel.list', {}))).channels;
  assert.deepEqual(listed.find(c => c.id === created.id), created);
  // 同一 request_id：拿回同一个频道，不另建；参数不同报冲突
  assert.deepEqual(ok(await user('channel.create', { project: 'p1', name: '  Ops  Team ' }, 'k1')), created);
  assert.equal(failed(await user('channel.create', { project: 'p1', name: 'other' }, 'k1')).code, 'IDEMPOTENCY_CONFLICT');
  assert.deepEqual(store.listChannels('p1').map(c => c.name), ['default', 'ops-team']);
  const record = store.findCall('user:admin', 'channel.create', 'k1');
  assert.deepEqual([record?.project, record?.channel, record?.outcome], ['p1', null, 'succeeded']);

  for (const [args, message] of [
    [{ project: 'p1', name: 'OPS team' }, /频道已存在：ops-team/], [{ project: 'p1', name: 'default' }, /频道已存在：default/],
    [{ project: 'nope', name: 'x' }, /项目不存在：nope/], [{ project: 'p1', name: '   ' }, /./], [{ project: 'p1' }, /./],
    [{ project: 'p1', name: 'a'.repeat(65) }, /最长 64 个字符/], [{ project: 'p1', name: 'a\u0000b' }, /控制字符/],
  ] as const) {
    const error = failed(await user('channel.create', args));
    assert.equal(error.code, 'INVALID_ARGUMENTS', JSON.stringify(args));
    assert.match(error.message, message);
  }
  // 不同项目可以重名，内部项目和其他项目一样
  const internal = channelItem.parse(ok(await user('channel.create', { project: 'octopus', name: 'ops-team' })));
  assert.deepEqual([internal.id, internal.project], ['ch4', 'octopus']);
  assert.deepEqual(pushes, [{ type: 'channel', channel: created }, { type: 'channel', channel: internal }]);
  // 有了结果的执行记录推所属项目：p1 里成功 1 次、执行时被拒 4 次（重名两次、过长、控制字符），octopus 里 1 次；
  // 只读的 channel.list、同一 request_id 拿回原结果、参数没过 schema 的、项目不存在（记录不属于项目）都不推
  const p1 = { type: 'record', project: 'p1', channel: null };
  assert.deepEqual(records, [p1, p1, p1, p1, p1, { type: 'record', project: 'octopus', channel: null }]);

  const main = as('main.ch1.local');
  assert.equal(failed(await main('channel.create', { project: 'p1', name: 'x' })).code, 'NOT_FOUND');
  assert.ok(!daemon.catalog.discover({ query: 'channel.create' }, 'main.ch1.local').cmds.length);
  assert.equal(store.listChannels().length, 4);
});

test('project.create 带 roles：与 role.update 同样校验和写入，和建项目一起成败；不带时不动角色配置；职责正文不进执行记录；建好后推送', async t => {
  const { dir, store, as, config, pushes } = world(t);
  const user = as('user:admin');
  const file = join(dir, 'project-agent-config.json');
  const plain = ok(await user('project.create', { name: 'plain' }));
  assert.ok(!existsSync(file));
  assert.deepEqual(pushes, [{ type: 'project', project: plain }]);

  const roles = [{ role: 'main', model: 'prov/m2', prompt: '只做后端' }, { role: 'worker', prompt: '先写测试' }, { role: 'chat', model: null }];
  const result = ok(await user('project.create', { name: 'Shop', roles }, 'r1'));
  const created = projectView.parse(result);
  assert.deepEqual([created.id, created.channels.map(c => c.name)], ['shop', ['default']]);
  const view = config.view('shop');
  assert.deepEqual([view.roles.main.model.configured, view.roles.main.prompt.configured, view.roles.worker.prompt.configured, view.roles.worker.models.configured],
    ['prov/m2', '只做后端', '先写测试', null]);
  assert.deepEqual([view.roles.chat.model.configured, view.roles.chat.prompt.configured], [null, null]);
  assert.deepEqual(pushes.at(-1), { type: 'project', project: result });
  // 执行记录只有名称和各角色填了哪些字段；同一 request_id 拿回同一结果，参数不同报冲突
  const row = store.findCall('user:admin', 'project.create', 'r1');
  assert.ok(row && !row.body.includes('只做后端') && !row.body.includes('先写测试'));
  assert.deepEqual(JSON.parse(row.body).arguments, { name: 'Shop', roles: [{ role: 'main', fields: ['model', 'prompt'] }, { role: 'worker', fields: ['prompt'] }, { role: 'chat', fields: ['model'] }] });
  assert.deepEqual(JSON.parse(row.body).result, result);
  assert.equal(row.project, null);
  assert.deepEqual(ok(await user('project.create', { name: 'Shop', roles }, 'r1')), result);
  assert.equal(failed(await user('project.create', { name: 'Shop', roles: [{ role: 'main', prompt: '换了' }] }, 'r1')).code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(pushes.length, 2);

  // 有一项不合法就整个不创建：项目、频道、角色配置都不写
  const before = readFileSync(file, 'utf8');
  for (const [roles, message] of [
    [[{ role: 'chat', prompt: '好' }, { role: 'main', model: 'nope/x' }], /模型引用不存在/],
    [[{ role: 'chat', prompt: 'a' }, { role: 'chat', model: 'prov/m1' }], /同一角色只能出现一次/],
    [[{ role: 'chat' }], /须提供 model/],
    [[{ role: 'chat', prompt: '   ' }], /非空白/],
    [[{ role: 'chat', prompt: 'x', project: 'p1' }], /./],
    [[{ role: 'boss', prompt: 'x' }], /./],
  ] as const) {
    const error = failed(await user('project.create', { name: 'bad', roles }));
    assert.equal(error.code, 'INVALID_ARGUMENTS', JSON.stringify(roles));
    assert.match(error.message, message);
  }
  // 重名时不改已有项目的角色配置
  assert.match(failed(await user('project.create', { name: 'shop', roles: [{ role: 'main', prompt: '覆盖' }] })).message, /项目已存在/);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(store.getProject('bad'), undefined);

  // 角色配置写不进去：项目不建
  rmSync(file);
  mkdirSync(file);
  assert.equal(failed(await user('project.create', { name: 'bad', roles: [{ role: 'chat', prompt: 'x' }] }, 'broken')).code, 'EXECUTION_FAILED');
  // 这类报错可能带出角色配置文件的内容，执行记录里只写固定说法
  assert.equal(z.object({ error: z.object({ message: z.string() }) }).parse(JSON.parse(store.findCall('user:admin', 'project.create', 'broken')?.body ?? '')).error.message, '建项目失败');
  assert.match(failed(await user('project.create', { name: 'a'.repeat(65) })).message, /最长 64 个字符/);
  rmSync(file, { recursive: true });
  writeFileSync(file, before);
  assert.equal(store.getProject('bad'), undefined);
  // 角色配置写好后库没能提交：恢复原文件
  const real = store.transaction;
  const commit = t.mock.method(store, 'transaction', <T>(fn: () => T) => real(() => { fn(); throw new Error('提交失败'); }));
  assert.match(failed(await user('project.create', { name: 'bad', roles: [{ role: 'chat', prompt: 'x' }] })).message, /提交失败/);
  commit.mock.restore();
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(store.getProject('bad'), undefined);
  assert.deepEqual(store.listChannels().filter(c => c.project === 'bad'), []);
  assert.equal(pushes.length, 2);
});

test('history.search：项目存在、没有频道时照常查询，不报项目不存在', async t => {
  const { store, as } = world(t);
  store.addProject({ id: 'empty', name: 'empty', kind: 'user', auto_run: false, created_at: '2026-11-02T10:00:00.000Z' });
  assert.deepEqual(ok(await as('user:admin')('history.search', { project: 'empty' })), { messages: [], total: 0, next_offset: null });
  assert.match(failed(await as('user:admin')('history.search', { project: 'nope' })).message, /项目不存在/);
});


test('project.create 拒绝禁用模型且不创建项目', async t => {
  const { as, store, providers } = world(t);
  const provider = providers.repository.get('prov');
  assert.ok(provider);
  providers.repository.save({ ...provider, disabled_models: ['m2'] });
  const result = await as('user:admin')('project.create', { name: 'Blocked', roles: [{ role: 'chat', model: 'prov/m2' }] });
  assert.match(failed(result).message, /已禁用/);
  assert.ok(!store.listProjects().some(project => project.id === 'blocked'));
});

test('Slice A：project.get({ summary: true }) 跳过 desktops.list 外部进程调用并保持返回结构兼容', async t => {
  const { dir, store, daemon, config } = world(t);
  let desktopListCalls = 0;
  const freshDaemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox: createMailbox({ store }) });
  registerManageCmds(freshDaemon.register, store, {
    list: async () => {
      desktopListCalls++;
      return [{ id: 'w1.ch1', name: 'w1.ch1', container_id: 'c1', status: 'running', channel: 'ch1', owner: 'w1.ch1.local', database: 'x' }];
    },
  }, config, freshDaemon.sockets);
  const user = callAs(freshDaemon.catalog, 'user:admin');
  void daemon;

  const summary = z.object({
    id: z.string(),
    workers: z.array(z.unknown()),
    desktops: z.array(z.unknown()),
    targets: z.array(z.unknown()),
  }).parse(ok(await user('project.get', { id: 'p1', summary: true })));
  assert.equal(summary.id, 'p1');
  assert.deepEqual(summary.desktops, []);
  assert.equal(desktopListCalls, 0, 'summary=true 不应调用 desktops.list');

  const listedDesktops = z.object({ desktops: z.array(z.object({ id: z.string() })) }).parse(ok(await user('desktop.list', {})));
  assert.equal(desktopListCalls, 1, 'desktop.list 照常调用 desktops.list');
  assert.equal(listedDesktops.desktops.length, 1);
});

test('channels 表向后兼容迁移：旧库缺少 archived_at/pinned_at/is_default 时自动补齐并回填默认频道标记', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { path } = tempDb(t);
  const raw = new DatabaseSync(path);
  raw.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('schema_version', 'connector_app_v1');
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, auto_run INTEGER NOT NULL, created_at TEXT NOT NULL);
    INSERT INTO projects (id, name, kind, auto_run, created_at) VALUES ('p1', 'p1', 'user', 0, '2026-11-01T00:00:00.000Z');
    CREATE TABLE channels (id TEXT PRIMARY KEY, project TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL);
    INSERT INTO channels (id, project, name, created_at) VALUES ('ch1', 'p1', 'default', '2026-11-01T00:00:00.000Z'), ('ch2', 'p1', 'ops', '2026-11-01T00:00:00.000Z');
  `);
  raw.close();

  const migrated = openStore(path);
  t.after(() => migrated.close());
  const channels = migrated.listChannels('p1');
  assert.deepEqual(channels.map(c => [c.id, c.name, c.is_default, c.archived_at, c.pinned_at]), [
    ['ch1', 'default', true, null, null],
    ['ch2', 'ops', false, null, null],
  ]);
});

test('channel.update 改名与固定、channel.archive 归档与 channel.unarchive 恢复', async t => {
  const { store, as, pushes } = world(t);
  const user = as('user:admin');
  const created = channelItem.parse(ok(await user('channel.create', { project: 'p1', name: 'ops' })));
  pushes.length = 0;

  // 1) 改名：允许对默认频道改名且保持 is_default 与 ID 不变，拒绝同项目重名（大小写规范化后冲突）
  const renamedDefault = z.object({ id: z.string(), name: z.string(), is_default: z.boolean() }).parse(
    ok(await user('channel.update', { id: 'ch1', name: '  General  Chat ' })),
  );
  assert.deepEqual(renamedDefault, { id: 'ch1', name: 'general-chat', is_default: true });
  assert.equal(failed(await user('channel.update', { id: created.id, name: 'GENERAL chat' })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user('channel.update', { id: created.id, name: 'a'.repeat(65) })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user('channel.update', { id: created.id })).code, 'INVALID_ARGUMENTS');

  // 2) 固定与取消固定
  const pinned = z.object({ pinned_at: z.number().nullable() }).parse(ok(await user('channel.update', { id: created.id, pinned: true })));
  assert.equal(typeof pinned.pinned_at, 'number');
  assert.ok(pushes.some(e => typeof e === 'object' && e !== null && 'type' in e && e.type === 'channel.updated'));

  // 3) 默认频道即使改名后仍禁止归档和删除
  assert.equal(failed(await user('channel.archive', { id: 'ch1' })).code, 'FORBIDDEN');
  assert.equal(failed(await user('channel.delete', { id: 'ch1' })).code, 'FORBIDDEN');

  // 4) 归档非默认频道：停止运行中 worker、暂停该频道计划（不动其他频道计划）、清除固定、保留消息只读、拒绝发送新消息
  store.addAgent({
    address: `w1.${created.id}.local`, channel: created.id, role: 'worker', session_id: 's1', model: 'prov/m1',
    grants: [], targets: [], failures: 0, retries: 0, paused_report: null,
    created_at: '2026-11-02T10:00:00.000Z', stopped_at: null, sweep_failed_at: null,
  });
  const sub1 = store.events.subscribeProject('schedules', { project_id: 'p1', channel_id: created.id, event_type: 'schedule.fired', target_role: 'chat', enabled: true });
  const sub2 = store.events.subscribeProject('schedules', { project_id: 'p1', channel_id: 'ch1', event_type: 'schedule.fired', target_role: 'chat', enabled: true });
  const nowMs = Date.now();
  store.schedules.save({
    channel_id: created.id, name: 'ops-cron', enabled: true, trigger_kind: 'cron', cron_expr: '0 9 * * *',
    timezone: 'Asia/Shanghai', run_at: null, event_type: null, source_app: null, filter_json: null,
    prompt: 'check ops', overlap_policy: 'skip', notify_mode: 'always',
  }, 'p1', 'sch_ops', sub1.id, nowMs + 60_000, nowMs);
  store.schedules.save({
    channel_id: 'ch1', name: 'default-cron', enabled: true, trigger_kind: 'cron', cron_expr: '0 9 * * *',
    timezone: 'Asia/Shanghai', run_at: null, event_type: null, source_app: null, filter_json: null,
    prompt: 'check default', overlap_policy: 'skip', notify_mode: 'always',
  }, 'p1', 'sch_def', sub2.id, nowMs + 60_000, nowMs);
  ok(await user('channel.post', { channel: created.id, body: '归档前的历史消息' }));

  const archived = z.object({ id: z.string(), archived_at: z.number().nullable(), pinned_at: z.number().nullable(), paused_schedules: z.number() }).parse(
    ok(await user('channel.archive', { id: created.id })),
  );
  assert.equal(typeof archived.archived_at, 'number');
  assert.equal(archived.pinned_at, null);
  assert.equal(archived.paused_schedules, 1);
  assert.ok(store.getAgent(`w1.${created.id}.local`)?.stopped_at, '归档后运行中的 worker 应已停止');
  assert.equal(store.schedules.get('sch_ops')?.enabled, false);
  assert.equal(store.schedules.get('sch_ops')?.next_run_at, null);
  assert.equal(store.schedules.get('sch_def')?.enabled, true);

  // 已归档频道禁止固定与发送消息，但可只读查看历史消息
  assert.equal(failed(await user('channel.update', { id: created.id, pinned: true })).code, 'CONFLICT');
  assert.equal(failed(await user('channel.post', { channel: created.id, body: '归档后不可发' })).code, 'CONFLICT');
  const history = z.object({ messages: z.array(z.object({ body: z.string().optional() })) }).parse(ok(await user('channel.read', { channel: created.id })));
  assert.ok(history.messages.some(m => m.body === '归档前的历史消息'));

  // 5) 恢复频道：清除 archived_at，原计划保持暂停不自动恢复，可再次发消息
  const unarchived = z.object({ archived_at: z.number().nullable() }).parse(ok(await user('channel.unarchive', { id: created.id })));
  assert.equal(unarchived.archived_at, null);
  assert.equal(store.schedules.get('sch_ops')?.enabled, false, '恢复频道后已暂停计划保持暂停');
  ok(await user('channel.post', { channel: created.id, body: '恢复后可发消息' }));
});

test('P1 #1/#2/#3：归档先落库阻断并发、清理失败报错可重试、恢复后 chat/main 可继续运行且 worker 保持停止、归档频道拒绝计划启用与立即运行', async t => {
  const { createSchedules } = await import('./schedules.ts');
  const { dir, store, config } = world(t);
  let failRemove = true;
  let releaseRemove!: () => void;
  const removeStarted = new Promise<void>(resolve => {
    releaseRemove = resolve;
  });
  let removeGate: (() => void) | null = null;
  let removeCalls = 0;

  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox: createMailbox({ store }) });
  registerManageCmds(daemon.register, store, {
    list: async () => [{ id: 'w1.ch3', name: 'w1.ch3', container_id: 'c1', status: 'running', channel: 'ch3', owner: 'w1.ch3.local', database: 'x' }],
    async remove() {
      removeCalls++;
      releaseRemove();
      if (removeGate) await new Promise<void>(r => { const done = removeGate!; removeGate = null; done(); r(); });
      if (failRemove) throw new Error('docker remove failed');
      return true;
    },
  }, config, daemon.sockets);
  const schedules = createSchedules(store, () => 0, () => new Date());
  schedules.register(daemon.register);
  const user = callAs(daemon.catalog, 'user:admin');

  const ch = channelItem.parse(ok(await user('channel.create', { project: 'p1', name: 'ops-retry' })));
  for (const [role, addr] of [['chat', `chat.${ch.id}.local`], ['main', `main.${ch.id}.local`], ['worker', `w1.${ch.id}.local`]] as const) {
    store.addAgent({
      address: addr, channel: ch.id, role, session_id: `s-${role}`, model: 'prov/m1',
      grants: [], targets: [], failures: 0, retries: 0, paused_report: null,
      created_at: '2026-11-02T10:00:00.000Z', stopped_at: null, sweep_failed_at: null,
    });
  }
  const sch = z.object({ schedule: z.object({ id: z.string() }) }).parse(ok(await user('schedule.create', {
    project_id: 'p1', channel_id: ch.id, name: 'ops-job', enabled: true, trigger_kind: 'cron',
    cron_expr: '0 9 * * *', timezone: 'Asia/Shanghai', prompt: 'run check',
  }))).schedule;

  // 触发归档并故意在 remove 异步阶段卡住/失败：archived_at 应已先落库阻断并发新消息，且不吞错
  let unblock!: () => void;
  const hold = new Promise<void>(resolve => { unblock = resolve; });
  removeGate = () => {};
  const archivePromise = user('channel.archive', { id: ch.id });
  await removeStarted;
  // 异步清理期间已落库 archived_at，并发 channel.post 立即被 CONFLICT 阻断
  assert.notEqual(store.getChannel(ch.id)?.archived_at, null, '异步清理前必须先落库 archived_at');
  assert.equal(failed(await user('channel.post', { channel: ch.id, body: '并发消息' })).code, 'CONFLICT');
  unblock();
  await hold;
  assert.equal(failed(await archivePromise).code, 'EXECUTION_FAILED', '清理失败不能被吞掉');
  assert.equal(removeCalls >= 1, true);

  // 归档后，再次归档允许完成清理重试（非静默幂等返回成功）
  failRemove = false;
  ok(await user('channel.archive', { id: ch.id }));

  // P1 #1：归档只停止 worker，不永久给 chat/main 写死 stopped_at
  assert.notEqual(store.getAgent(`w1.${ch.id}.local`)?.stopped_at, null, 'worker 应已停止');
  assert.equal(store.getAgent(`chat.${ch.id}.local`)?.stopped_at, null, 'chat 不应被永久停用');
  assert.equal(store.getAgent(`main.${ch.id}.local`)?.stopped_at, null, 'main 不应被永久停用');

  // P1 #3：归档频道无法新建、启用或立即运行计划
  assert.equal(failed(await user('schedule.create', {
    project_id: 'p1', channel_id: ch.id, name: 'blocked', enabled: true, trigger_kind: 'cron',
    cron_expr: '0 9 * * *', timezone: 'Asia/Shanghai', prompt: 'no',
  })).code, 'CONFLICT');
  assert.equal(failed(await user('schedule.update', { project_id: 'p1', id: sch.id, enabled: true })).code, 'CONFLICT');
  assert.equal(failed(await user('schedule.run_now', { project_id: 'p1', id: sch.id })).code, 'CONFLICT');

  // 恢复频道：chat/main 可收新消息，原 worker 保持停止
  ok(await user('channel.unarchive', { id: ch.id }));
  assert.notEqual(store.getAgent(`w1.${ch.id}.local`)?.stopped_at, null, '恢复频道不得复活已停止 worker');
  assert.equal(store.getAgent(`chat.${ch.id}.local`)?.stopped_at, null);
  assert.equal(store.getAgent(`main.${ch.id}.local`)?.stopped_at, null);
  ok(await user('channel.post', { channel: ch.id, body: '恢复后的新消息' }));
  assert.equal(store.inbox(`chat.${ch.id}.local`).length, 1, '恢复后新消息应进入 chat 收件箱供运行器处理');
});

test('P1 #1：删除频道/项目异步清理期间并发上传同 SHA-256 产物时，removeArtifactFiles 复查引用计数不误删在用文件', async t => {
  const { dir, store, config } = world(t);
  const artifacts = join(dir, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  const nowIso = '2026-12-18T00:00:00.000Z';

  const sharedChSha = 'a'.repeat(64);
  const orphanChSha = 'b'.repeat(64);
  const sharedProjSha = 'c'.repeat(64);
  const orphanProjSha = 'd'.repeat(64);
  for (const sha of [sharedChSha, orphanChSha, sharedProjSha, orphanProjSha]) {
    writeFileSync(join(artifacts, sha), `payload:${sha}`);
  }

  let chToDelete = '';
  let reReferencedCh = false;
  let reReferencedProj = false;
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox: createMailbox({ store }) });
  registerManageCmds(daemon.register, store, { list: async () => [] }, config, daemon.sockets, {
    artifacts,
    shell: {
      async end() {
        await Promise.resolve();
        // 模拟 store.deleteChannel 已提交、removeArtifactFiles 尚未执行的异步窗口内，另一频道上传了相同内容（同 SHA-256）
        if (chToDelete && !reReferencedCh && !store.getChannel(chToDelete)) {
          reReferencedCh = true;
          store.addArtifact({
            ref: 'artifact:concurrent-ch', project: 'p1', channel: 'ch1', name: 'reused.bin',
            mime: 'application/octet-stream', size: 12, file: sharedChSha, saved_by: 'user:admin', saved_at: nowIso, message_id: null,
          });
        }
        // 模拟 store.deleteProject 已提交、removeArtifactFiles 尚未执行的异步窗口内，另一项目上传了相同内容
        if (!reReferencedProj && !store.getProject('p2')) {
          reReferencedProj = true;
          store.addArtifact({
            ref: 'artifact:concurrent-proj', project: 'p1', channel: 'ch1', name: 'reused-proj.bin',
            mime: 'application/octet-stream', size: 12, file: sharedProjSha, saved_by: 'user:admin', saved_at: nowIso, message_id: null,
          });
        }
      },
    },
  });
  const user = callAs(daemon.catalog, 'user:admin');

  // 1) channel.delete 竞态窗口
  const ch2 = channelItem.parse(ok(await user('channel.create', { project: 'p1', name: 'race-ch' })));
  chToDelete = ch2.id;
  store.addArtifact({
    ref: 'artifact:ch-shared', project: 'p1', channel: ch2.id, name: 'shared.bin',
    mime: 'application/octet-stream', size: 12, file: sharedChSha, saved_by: 'user:admin', saved_at: nowIso, message_id: null,
  });
  store.addArtifact({
    ref: 'artifact:ch-orphan', project: 'p1', channel: ch2.id, name: 'orphan.bin',
    mime: 'application/octet-stream', size: 12, file: orphanChSha, saved_by: 'user:admin', saved_at: nowIso, message_id: null,
  });

  // 先为 p2 建好项目避免在 channel.delete 时提前触发 !store.getProject('p2')
  const p2 = createProject(store, 'p2', { now: new Date(nowIso) });
  store.addArtifact({
    ref: 'artifact:proj-shared', project: p2.project.id, channel: p2.channel.id, name: 'p-shared.bin',
    mime: 'application/octet-stream', size: 12, file: sharedProjSha, saved_by: 'user:admin', saved_at: nowIso, message_id: null,
  });
  store.addArtifact({
    ref: 'artifact:proj-orphan', project: p2.project.id, channel: p2.channel.id, name: 'p-orphan.bin',
    mime: 'application/octet-stream', size: 12, file: orphanProjSha, saved_by: 'user:admin', saved_at: nowIso, message_id: null,
  });

  ok(await user('channel.delete', { id: ch2.id }));
  assert.equal(reReferencedCh, true);
  assert.equal(store.countArtifactsByFile(sharedChSha), 1);
  assert.equal(existsSync(join(artifacts, sharedChSha)), true, '并发重新引用的内容寻址文件不得被误删');
  assert.equal(existsSync(join(artifacts, orphanChSha)), false, '无剩余引用的孤立文件应正常删除');

  // 2) project.delete 竞态窗口
  ok(await user('project.delete', { id: 'p2' }));
  assert.equal(reReferencedProj, true);
  assert.equal(store.countArtifactsByFile(sharedProjSha), 1);
  assert.equal(existsSync(join(artifacts, sharedProjSha)), true, '删项目异步窗口内被重新引用的文件不得被误删');
  assert.equal(existsSync(join(artifacts, orphanProjSha)), false, '删项目后无引用的文件应正常删除');
});
