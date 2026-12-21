import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { openAgentModels } from './agent-models.ts';
import { openProviders } from './ai-provider.ts';
import { openAgentConfig, registerRoleCmds, roleUpdateSchema } from './agent-config.ts';
import { createDaemon } from './index.ts';
import { createAuth, openPasswords } from './auth.ts';
import { BUILTIN_DUTIES, PUBLIC_RULES, systemPrompt } from './runner.ts';
import { openStore } from './store.ts';
import { createProject } from './manage.ts';

function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-role-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const providers = openProviders(dir);
  providers.repository.save({ id: 'fake', name: '假', api: 'anthropic', base_url: 'https://fake.example', models: ['m1', 'org/m2'], default_model: 'm1', status: 'unchecked', checked_at: null, error: null });
  const models = openAgentModels(dir, providers);
  const store = openStore(join(dir, 'test.sqlite'));
  t.after(() => store.close());
  createProject(store, 'p1');
  createProject(store, 'p2');
  const config = openAgentConfig(dir, models, store);
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }) });
  registerRoleCmds(daemon.register, config);
  async function call(name: string, args: unknown, caller = 'user:admin') {
    const description = daemon.catalog.describe(name, caller);
    assert.ok(!('error' in description));
    return daemon.catalog.execute({ name, arguments: args }, caller);
  }
  return { dir, providers, models, config, daemon, call, store };
}

test('账号登录的提供商未登录时报错，保留角色引用与来源，登录恢复不改配置', t => {
  const w = world(t);
  w.providers.repository.save({ id: 'codex', name: 'Codex', runtime: 'codex', api: 'responses', auth: 'chatgpt', models: ['fixture-model'], default_model: 'fixture-model', status: 'unchecked', checked_at: null, error: null });
  const models = w.models;
  const status = (value: 'login_required' | 'unavailable' | 'available') => {
    const provider = w.providers.repository.get('codex');
    assert.ok(provider);
    w.providers.repository.save({ ...provider, status: value });
  };
  const config = openAgentConfig(w.dir, models, w.store);
  config.update({ role: 'main', model: 'codex/fixture-model' });
  assert.deepEqual(config.view().roles.main.model, { configured: 'codex/fixture-model', effective: 'codex/fixture-model', source: 'system', error: 'ACCOUNT_NOT_LOGGED_IN' });
  status('unavailable');
  assert.equal(config.view().roles.main.model.error, 'ACCOUNT_REAUTH_REQUIRED');
  status('available');
  assert.equal(config.view().roles.main.model.error, null);
  assert.equal(w.providers.repository.get('codex')?.status, 'available');
  config.update({ project: 'p1', role: 'main', model: 'codex/fixture-model' });
  status('login_required');
  assert.equal(config.view('p1').roles.main.model.source, 'project');
  const provider = w.providers.repository.get('codex');
  assert.ok(provider);
  w.providers.repository.save({ ...provider, model_capabilities: { 'fixture-model': { agent: false } } });
  assert.equal(config.view().roles.main.model.error, 'MODEL_CAPABILITY_INCOMPATIBLE');
  w.providers.repository.save({ ...provider, models: [] });
  assert.equal(config.view().roles.main.model.error, 'MODEL_REFERENCE_INVALID');
});

test('缺项使用内置职责而不写默认文件，分别更新与清除模型/职责，保留正文和私有权限', t => {
  const w = world(t);
  assert.equal(w.config.view().roles.main.model.error, 'MODEL_NOT_CONFIGURED');
  assert.equal(w.config.view().roles.main.prompt.source, 'builtin');
  assert.deepEqual(w.config.view().public_rules, PUBLIC_RULES);
  assert.ok(!existsSync(join(w.dir, 'agent-prompts.json')));
  const body = '  自定义职责\n保持原文  ';
  w.config.update({ role: 'main', model: 'fake/org/m2', prompt: body });
  assert.equal(w.models.get('main'), 'fake/org/m2');
  assert.deepEqual(w.config.view().roles.main.prompt, { configured: body, effective: body, builtin: BUILTIN_DUTIES.main.join('\n'), source: 'system' });
  assert.equal(statSync(join(w.dir, 'agent-prompts.json')).mode & 0o777, 0o600);
  assert.equal(statSync(w.dir).mode & 0o777, 0o700);
  w.config.update({ role: 'main', model: null });
  assert.equal(w.config.prompt('main'), body);
  w.config.update({ role: 'main', prompt: null });
  assert.equal(w.config.prompt('main'), BUILTIN_DUTIES.main.join('\n'));
  assert.deepEqual(JSON.parse(readFileSync(join(w.dir, 'agent-prompts.json'), 'utf8')), {});
  assert.equal(w.config.view().roles.main.model.effective, null);
});

test('内置正文独立返回，相同文字仍是自定义，只有 null 恢复内置', t => {
  const w = world(t);
  for (const role of ['main', 'worker'] as const) {
    const builtin = BUILTIN_DUTIES[role].join('\n');
    assert.equal(w.config.view().roles[role].prompt.builtin, builtin);
    w.config.update({ role, prompt: builtin });
    assert.deepEqual(w.config.view().roles[role].prompt, { configured: builtin, effective: builtin, builtin, source: 'system' });
    w.config.update({ role, prompt: null });
    assert.deepEqual(w.config.view().roles[role].prompt, { configured: null, effective: builtin, builtin, source: 'builtin' });
  }
});

test('明确不兼容模型拒绝写入，旧引用保留错误，未知能力仍可运行', async t => {
  const w = world(t);
  w.config.update({ role: 'main', model: 'fake/m1' });
  const provider = w.providers.repository.get('fake');
  assert.ok(provider);
  w.providers.repository.save({ ...provider, model_capabilities: { m1: { agent: false } } });
  assert.deepEqual(w.config.view().roles.main.model, { configured: 'fake/m1', effective: 'fake/m1', source: 'system', error: 'MODEL_CAPABILITY_INCOMPATIBLE' });
  const failure = await w.call('role.update', { role: 'main', model: 'fake/m1', prompt: '不应保存' });
  assert.ok('error' in failure && failure.error.code === 'INVALID_ARGUMENTS');
  assert.ok(!existsSync(join(w.dir, 'agent-prompts.json')));
  assert.equal(w.models.resolve('fake/m1'), undefined);
  assert.deepEqual(w.models.refs(), ['fake/org/m2']);
  assert.equal(w.models.resolve('fake/org/m2')?.model, 'org/m2');
  w.config.update({ role: 'main', model: 'fake/org/m2' });
  assert.equal(w.config.view().roles.main.model.error, null);
});

test('旧 CLI 写入与 role.get 同源，role.update 可由旧模型 reader 读取', async t => {
  const w = world(t);
  await promisify(execFile)(process.execPath, [join(import.meta.dirname, 'ai-provider-cli.ts'), 'agent-model', 'main', 'fake/m1'], { env: { ...process.env, OCTOPUS_STATE_DIR: w.dir } });
  const response = await w.call('role.get', {});
  assert.ok(!('error' in response));
  assert.deepEqual(response.result, w.config.view());
  assert.equal(w.config.view().roles.main.model.configured, 'fake/m1');
  await w.call('role.update', { role: 'main', model: 'fake/org/m2' });
  assert.equal(openAgentModels(w.dir, w.providers).get('main'), 'fake/org/m2');
  assert.equal(w.config.model('main', 'p1'), 'fake/org/m2');
  w.config.update({ project: 'p1', role: 'main', model: 'fake/m1' });
  await promisify(execFile)(process.execPath, [join(import.meta.dirname, 'ai-provider-cli.ts'), 'agent-model', 'main', 'fake/org/m2'], { env: { ...process.env, OCTOPUS_STATE_DIR: w.dir } });
  assert.equal(w.config.model('main', 'p1'), 'fake/m1');
  assert.equal(w.config.model('main', 'p2'), 'fake/org/m2');
});

test('严格输入、无效引用不落盘；失效引用保留并报状态，不自动选默认模型', async t => {
  const w = world(t);
  w.config.update({ role: 'main', model: 'fake/m1', prompt: '原职责' });
  const before = ['agent-models.json', 'agent-prompts.json'].map(name => readFileSync(join(w.dir, name), 'utf8'));
  for (const args of [{ role: 'chat', prompt: 'x' }, { role: 'main' }, { role: 'main', model: ' ' }, { role: 'main', prompt: '\n' }, { role: null, prompt: 'x' }, { role: 'main', public_rules: [], prompt: 'x' }, { role: 'main', project: 'missing', prompt: 'x' }, { role: 'main', model: 'fake/missing', prompt: '不能保存' }]) {
    const r = await w.call('role.update', args);
    assert.ok('error' in r);
    assert.equal(r.error.code, 'INVALID_ARGUMENTS');
  }
  const get = await w.call('role.get', { project: null });
  assert.ok('error' in get && get.error.code === 'INVALID_ARGUMENTS');
  assert.deepEqual(['agent-models.json', 'agent-prompts.json'].map(name => readFileSync(join(w.dir, name), 'utf8')), before);
  const provider = w.providers.repository.get('fake');
  assert.ok(provider);
  w.providers.repository.save({ ...provider, models: ['org/m2'], default_model: 'org/m2' });
  assert.deepEqual(w.config.view().roles.main.model, { configured: 'fake/m1', effective: 'fake/m1', source: 'system', error: 'MODEL_REFERENCE_INVALID' });
  assert.ok(!roleUpdateSchema.safeParse({ role: 'main', prompt: null, source: 'builtin' }).success);
});

test('损坏文件与写故障真实报错；Agent 不可 discover/describe/execute', async t => {
  const w = world(t);
  for (const caller of ['main.ch1.local', 'w1.ch1.local']) {
    assert.equal(w.daemon.catalog.discover({ query: 'role.' }, caller).total, 0);
    assert.ok('error' in w.daemon.catalog.describe('role.get', caller));
    const r = await w.daemon.catalog.execute({ name: 'role.update', arguments: { role: 'main', prompt: 'x' } }, caller);
    assert.ok('error' in r && r.error.code === 'NOT_FOUND');
  }
  writeFileSync(join(w.dir, 'agent-prompts.json'), '{broken');
  const r = await w.call('role.get', {});
  assert.ok('error' in r && r.error.code === 'EXECUTION_FAILED');
  const update = await w.call('role.update', { role: 'main', model: 'fake/m1' });
  assert.ok('error' in update && update.error.code === 'EXECUTION_FAILED');
  assert.ok(!existsSync(join(w.dir, 'agent-models.json')));
});

test('HTTP 未登录401、Agent404、无效project400，写故障500不伪成功', async t => {
  const w = world(t);
  const passwords = openPasswords(w.dir);
  await passwords.set('test-password');
  w.daemon.server.listen(0, '127.0.0.1');
  await once(w.daemon.server, 'listening');
  t.after(() => new Promise<void>(resolve => { w.daemon.server.close(() => resolve()); w.daemon.server.closeAllConnections(); }));
  const address = w.daemon.server.address();
  assert.ok(address && typeof address === 'object');
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${address.port}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await post('describe', { name: 'role.get' })).status, 401);
  assert.equal((await post('describe', { name: 'role.get' }, { authorization: `Bearer ${w.daemon.agents.issue('main.ch1.local')}` })).status, 404);
  const login = await post('login', { account: 'admin', password: 'test-password' });
  const headers = { cookie: (login.headers.get('set-cookie') ?? '').split(';')[0] };
  const description = w.daemon.catalog.describe('role.update', 'user:admin');
  assert.ok(!('error' in description));
  const execute = (args: unknown) => post('execute', { name: 'role.update', arguments: args }, headers);
  assert.equal((await execute({ role: 'main', prompt: 'x', project: 'missing' })).status, 400);
  const temp = join(w.dir, `agent-prompts.json.${process.pid}.tmp`);
  mkdirSync(temp);
  const failure = await execute({ role: 'main', prompt: '正文' });
  assert.equal(failure.status, 500);
  assert.ok(!existsSync(join(w.dir, 'agent-prompts.json')));
});

test('第二份 rename 失败恢复原模型字节或恢复不存在，恢复失败明确上报两项失败', t => {
  const rename = fs.renameSync;
  const w = world(t);
  const modelFile = join(w.dir, 'agent-models.json');
  for (const existing of [false, true]) {
    if (existing) writeFileSync(modelFile, '{ "main": "fake/m1" }\n');
    const original = existing ? readFileSync(modelFile, 'utf8') : undefined;
    const mock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (to === join(w.dir, 'agent-prompts.json')) throw new Error('prompt rename failed');
      return rename(from, to);
    });
    syncBuiltinESMExports();
    assert.throws(() => w.config.update({ role: 'main', model: 'fake/org/m2', prompt: '新职责' }), /prompt rename failed/);
    mock.mock.restore();
    syncBuiltinESMExports();
    if (existing) assert.equal(readFileSync(modelFile, 'utf8'), original);
    else assert.ok(!existsSync(modelFile));
  }
  let calls = 0;
  const mock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    calls++;
    if (calls === 2) throw new Error('prompt rename failed');
    if (calls === 3) throw new Error('rollback rename failed');
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => w.config.update({ role: 'main', model: 'fake/org/m2', prompt: '新职责' }), error => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.message, /模型恢复也失败/);
      assert.deepEqual(error.errors.map(e => e.message), ['prompt rename failed', 'rollback rename failed']);
      return true;
    });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('项目双角色逐字段继承、隔离、恢复与重开持久化', t => {
  const w = world(t);
  const file = join(w.dir, 'project-agent-config.json');
  assert.equal(w.config.view('p1').roles.main.prompt.source, 'builtin');
  assert.ok(!existsSync(file));
  for (const role of ['main'] as const) {
    w.config.update({ role, model: 'fake/m1', prompt: `系统 ${role}` });
    w.config.update({ project: 'p1', role, model: 'fake/org/m2' });
    let view = w.config.view('p1').roles[role];
    assert.deepEqual(view.model, { configured: 'fake/org/m2', effective: 'fake/org/m2', source: 'project', error: null });
    assert.equal(view.prompt.configured, null);
    assert.equal(view.prompt.effective, `系统 ${role}`);
    w.config.update({ project: 'p1', role, prompt: `系统 ${role}` });
    assert.equal(w.config.view('p1').roles[role].prompt.source, 'project');
    w.config.update({ role, model: 'fake/org/m2', prompt: `新系统 ${role}` });
    assert.equal(w.config.view('p1').roles[role].prompt.effective, `系统 ${role}`);
    w.config.update({ project: 'p1', role, model: null });
    view = w.config.view('p1').roles[role];
    assert.equal(view.model.configured, null);
    assert.equal(view.model.source, 'system');
    assert.equal(view.prompt.source, 'project');
    assert.equal(w.config.view('p2').roles[role].prompt.effective, `新系统 ${role}`);
    w.config.update({ project: 'p1', role, prompt: null });
    assert.equal(w.config.prompt(role, 'p1'), `新系统 ${role}`);
    assert.equal(w.config.view('p1').roles[role].prompt.builtin, BUILTIN_DUTIES[role].join('\n'));
  }
  // worker 没有单个模型，是可用模型 models：系统设置、项目整组覆盖、null 恢复继承；字段和角色不配时拒绝
  assert.throws(() => w.config.update({ role: 'worker', model: 'fake/m1' }), /worker 用 models/);
  assert.throws(() => w.config.update({ role: 'main', models: ['fake/m1'] }), /worker 用 models/);
  assert.throws(() => w.config.update({ role: 'worker', models: [] }), /至少一个/);
  assert.throws(() => w.config.update({ role: 'worker', models: ['fake/m1', 'fake/m1'] }), /不能重复/);
  w.config.update({ role: 'worker', models: ['fake/m1'] });
  let worker = w.config.view('p1').roles.worker.models;
  assert.deepEqual(worker, { configured: null, effective: ['fake/m1'], source: 'system', error: null, invalid: [] });
  w.config.update({ project: 'p1', role: 'worker', models: ['fake/org/m2', 'fake/m1'] });
  worker = w.config.view('p1').roles.worker.models;
  assert.deepEqual([worker.configured, worker.effective, worker.source], [['fake/org/m2', 'fake/m1'], ['fake/org/m2', 'fake/m1'], 'project']);
  assert.deepEqual(w.config.workerModels('p1'), ['fake/org/m2', 'fake/m1']);
  assert.deepEqual(w.config.workerModels('p2'), ['fake/m1']);
  w.config.update({ project: 'p1', role: 'worker', models: null });
  assert.deepEqual(w.config.workerModels('p1'), ['fake/m1']);
  // 之前的版本存的项目 worker 单个 model：按一项的可用模型读，下次写入时存成 models
  writeFileSync(file, JSON.stringify({ projects: { p1: { worker: { model: 'fake/org/m2' } } } }));
  assert.deepEqual(w.config.workerModels('p1'), ['fake/org/m2']);
  assert.equal(w.config.view('p1').roles.worker.models.source, 'project');
  w.config.update({ project: 'p1', role: 'worker', prompt: '只读' });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { projects: { p1: { worker: { models: ['fake/org/m2'], prompt: '只读' } } } });
  w.config.update({ project: 'p1', role: 'worker', models: null, prompt: null });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { projects: {} });
  w.config.update({ project: 'p1', role: 'main', prompt: '  保留正文\n  ' });
  assert.deepEqual(openAgentConfig(w.dir, w.models, w.store).view('p1'), w.config.view('p1'));
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('频道覆盖：默认继承项目，逐字段覆盖、恢复继承；频道须属于项目', async t => {
  const w = world(t);
  const file = join(w.dir, 'project-agent-config.json');
  const ch = w.store.listChannels('p1')[0].id, other = w.store.listChannels('p2')[0].id;
  w.config.update({ role: 'main', model: 'fake/m1', prompt: '系统 main' });
  w.config.update({ project: 'p1', role: 'main', model: 'fake/org/m2' });
  let view = w.config.view('p1', ch);
  assert.equal(view.channel, ch);
  assert.deepEqual(view.roles.main.model, { configured: null, effective: 'fake/org/m2', source: 'project', error: null });
  assert.equal(view.roles.main.prompt.source, 'system');
  w.config.update({ project: 'p1', channel: ch, role: 'main', model: 'fake/m1', prompt: '频道 main' });
  view = w.config.view('p1', ch);
  assert.deepEqual(view.roles.main.model, { configured: 'fake/m1', effective: 'fake/m1', source: 'channel', error: null });
  assert.deepEqual([view.roles.main.prompt.configured, view.roles.main.prompt.source], ['频道 main', 'channel']);
  assert.deepEqual([w.config.model('main', 'p1', ch), w.config.prompt('main', 'p1', ch), w.config.model('main', 'p1')], ['fake/m1', '频道 main', 'fake/org/m2']);
  w.config.update({ project: 'p1', channel: ch, role: 'worker', models: ['fake/org/m2'] });
  assert.deepEqual([w.config.workerModels('p1', ch), w.config.view('p1', ch).roles.worker.models.source], [['fake/org/m2'], 'channel']);
  // null 恢复继承项目，空的频道项一并去掉
  w.config.update({ project: 'p1', channel: ch, role: 'main', model: null, prompt: null });
  w.config.update({ project: 'p1', channel: ch, role: 'worker', models: null });
  assert.equal(w.config.view('p1', ch).roles.main.model.source, 'project');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { projects: { p1: { main: { model: 'fake/org/m2' } } } });
  assert.throws(() => w.config.update({ project: 'p1', channel: other, role: 'main', prompt: 'x' }), /频道不存在/);
  const result = await w.call('role.get', { project: 'p1', channel: ch });
  assert.ok(!('error' in result));
  assert.ok('error' in await w.call('role.get', { channel: ch }));
});

test('项目配置写失败保留全部原字段，项目请求同样仅限 user', async t => {
  const w = world(t);
  w.config.update({ project: 'p1', role: 'main', model: 'fake/m1', prompt: '原正文' });
  const file = join(w.dir, 'project-agent-config.json');
  const before = readFileSync(file, 'utf8');
  mkdirSync(`${file}.${process.pid}.tmp`);
  const result = await w.call('role.update', { project: 'p1', role: 'main', model: 'fake/org/m2', prompt: '新正文' });
  assert.ok('error' in result && result.error.code === 'EXECUTION_FAILED');
  assert.equal(readFileSync(file, 'utf8'), before);
  for (const caller of ['main.ch1.local', 'w1.ch1.local']) {
    for (const name of ['role.get', 'role.update']) {
      assert.ok('error' in w.daemon.catalog.describe(name, caller));
      const response = await w.daemon.catalog.execute({ name, arguments: { project: 'p1', role: 'main', prompt: '越权' } }, caller);
      assert.ok('error' in response && response.error.code === 'NOT_FOUND');
    }
  }
});

test('项目失效引用与能力错误保留来源，不向系统回退；非法请求与损坏文件不写入', async t => {
  const w = world(t);
  w.config.update({ role: 'main', model: 'fake/org/m2' });
  w.config.update({ project: 'p1', role: 'main', model: 'fake/m1', prompt: '项目正文' });
  const file = join(w.dir, 'project-agent-config.json');
  const before = readFileSync(file, 'utf8');
  for (const args of [
    { project: 'missing', role: 'main', prompt: 'x' }, { project: null, role: 'main', prompt: 'x' },
    { project: ' ', role: 'main', prompt: 'x' }, { project: 'p1', role: 'main', model: 'fake/missing', prompt: 'x' },
    { project: 'p1', role: 'main', prompt: ' ' }, { project: 'p1', role: 'main', source: 'system', prompt: 'x' },
  ]) assert.ok('error' in await w.call('role.update', args));
  assert.ok('error' in await w.call('role.get', { project: 'missing' }));
  assert.equal(readFileSync(file, 'utf8'), before);
  const provider = w.providers.repository.get('fake');
  assert.ok(provider);
  w.providers.repository.save({ ...provider, model_capabilities: { m1: { agent: false } } });
  assert.deepEqual(w.config.view('p1').roles.main.model, { configured: 'fake/m1', effective: 'fake/m1', source: 'project', error: 'MODEL_CAPABILITY_INCOMPATIBLE' });
  assert.equal(w.config.model('main', 'p1'), 'fake/m1');
  assert.ok('error' in await w.call('role.update', { project: 'p1', role: 'main', model: 'fake/m1', prompt: '不保存' }));
  assert.equal(readFileSync(file, 'utf8'), before);
  w.providers.repository.save({ ...provider, models: ['org/m2'], default_model: 'org/m2' });
  assert.equal(w.config.view('p1').roles.main.model.error, 'MODEL_REFERENCE_INVALID');
  writeFileSync(file, '{broken');
  assert.throws(() => w.config.model('main', 'p1'));
  assert.ok('error' in await w.call('role.update', { project: 'p1', role: 'main', prompt: '不覆盖损坏文件' }));
  assert.equal(readFileSync(file, 'utf8'), '{broken');
});

test('自定义职责在前，公共规则和可信身份始终由代码追加', () => {
  const prompt = systemPrompt({ address: 'main.ch1.local', name: 'main', channel: 'ch1', project: 'missing', host: 'local', role: 'main' }, '我的职责');
  assert.ok(prompt.startsWith('我的职责\n'));
  for (const rule of PUBLIC_RULES) assert.ok(prompt.includes(rule));
  assert.ok(prompt.endsWith('本频道的 main 是 main.ch1.local。'));
});


test('思考强度按角色与频道、项目、系统继承，null 清除覆盖', t => {
  const { config, store } = world(t);
  store.addChannel({ id: 'c1', project: 'p1', name: 'c1', created_at: new Date().toISOString() });
  for (const role of ['main', 'worker'] as const) {
    config.update({ role, effort: 'low' });
    config.update({ role, project: 'p1', effort: 'medium' });
    config.update({ role, project: 'p1', channel: 'c1', effort: 'max' });
    assert.deepEqual(config.view('p1', 'c1').roles[role].effort, { configured: 'max', effective: 'max', source: 'channel' });
    config.update({ role, project: 'p1', channel: 'c1', effort: null });
    assert.equal(config.effort(role, 'p1', 'c1'), 'medium');
    assert.equal(config.effort(role, 'p2'), 'low');
    config.update({ role, effort: null });
    assert.equal(config.effort(role, 'p2'), undefined);
  }
  assert.equal(roleUpdateSchema.safeParse({ role: 'worker', effort: 'xhigh' }).success, false);
});


test('角色读取保留禁用模型，写入时拒绝选用', async t => {
  const w = world(t);
  const ref = 'fake/org/m2';
  w.config.update({ role: 'main', model: ref });
  w.config.update({ project: 'p1', role: 'worker', models: [ref] });
  const provider = w.providers.repository.get('fake');
  assert.ok(provider);
  w.providers.repository.save({ ...provider, disabled_models: ['org/m2'] });
  const view = w.config.view('p1');
  assert.equal(view.roles.main.model.effective, ref);
  assert.equal(view.roles.main.model.error, 'MODEL_DISABLED');
  assert.deepEqual(view.roles.worker.models.invalid, [{ ref, error: 'MODEL_DISABLED' }]);
  assert.deepEqual(w.models.refs(), ['fake/m1']);
  assert.throws(() => w.config.update({ role: 'main', model: ref }), /已禁用/);
  assert.throws(() => w.config.update({ project: 'p2', role: 'worker', models: [ref] }), /已禁用/);
  w.config.update({ role: 'main', effort: 'high' });
  assert.equal(w.config.view().roles.main.model.configured, ref);
  w.providers.repository.save({ ...provider, models: ['m1'], disabled_models: ['org/m2'] });
  const result = await w.call('role.get', { project: 'p1' });
  assert.match(JSON.stringify(result), /MODEL_DISABLED/);
});

test('registerRoleCmds 仅在 role.update 成功时触发 onChanged 回调，校验失败时不触发', async t => {
  const w = world(t);
  w.store.addChannel({ id: 'c1', project: 'p1', name: 'c1', created_at: new Date().toISOString() });
  let changes = 0;
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(w.dir) }) });
  registerRoleCmds(daemon.register, w.config, { onChanged: () => { changes += 1; } });
  const call = (name: string, args: unknown) => daemon.catalog.execute({ name, arguments: args }, 'user:admin');

  assert.ok(!('error' in await call('role.update', { role: 'main', model: 'fake/m1' })));
  assert.equal(changes, 1);
  assert.ok(!('error' in await call('role.update', { project: 'p1', role: 'main', model: 'fake/org/m2' })));
  assert.equal(changes, 2);
  assert.ok(!('error' in await call('role.update', { project: 'p1', channel: 'c1', role: 'main', model: 'fake/m1' })));
  assert.equal(changes, 3);
  assert.ok(!('error' in await call('role.update', { project: 'p1', channel: 'c1', role: 'main', model: null })));
  assert.equal(changes, 4);

  assert.ok('error' in await call('role.update', { role: 'main', model: 'fake/missing' }));
  assert.ok('error' in await call('role.update', { project: 'missing', role: 'main', model: 'fake/m1' }));
  assert.equal(changes, 4, 'role.update 失败时不得触发 onChanged');
});



test('系统和项目配置缓存不隔离文件编辑、更新或事务回退', t => {
  const { config, dir } = world(t);
  const prompts = join(dir, 'agent-prompts.json');
  config.update({ role: 'main', prompt: 'old prompt', effort: 'low' });
  assert.equal(config.prompt('main'), 'old prompt');
  writeFileSync(prompts, JSON.stringify({ main: 'new prompt', effort: { main: 'high' } }));
  assert.equal(config.prompt('main'), 'new prompt');
  assert.equal(config.effort('main'), 'high');
  const undo = config.createProjectRoles('p1', [{ role: 'main', prompt: 'project prompt' }]);
  assert.equal(config.prompt('main', 'p1'), 'project prompt');
  undo();
  assert.equal(config.prompt('main', 'p1'), 'new prompt');
  config.update({ project: 'p1', role: 'worker', models: ['fake/m1'] });
  config.workerModels('p1').push('external/invalid');
  config.view('p1').roles.worker.models.configured?.pop();
  assert.deepEqual(config.workerModels('p1'), ['fake/m1']);
});

test('旧版 JSON 配置文件含 chat 键时平滑兼容读取不崩溃，新写入拒绝 chat 并清理遗留键', async t => {
  const w = world(t);
  const ch = w.store.listChannels('p1')[0].id;
  writeFileSync(join(w.dir, 'agent-models.json'), JSON.stringify({
    chat: 'fake/m1',
    main: 'fake/org/m2',
    worker: ['fake/m1'],
  }));
  writeFileSync(join(w.dir, 'agent-prompts.json'), JSON.stringify({
    chat: '旧 chat 职责',
    main: '系统 main 职责',
    effort: { chat: 'low', main: 'high' },
  }));
  writeFileSync(join(w.dir, 'project-agent-config.json'), JSON.stringify({
    projects: {
      p1: {
        chat: { model: 'fake/m1', prompt: '项目旧 chat', effort: 'low' },
        main: { model: 'fake/m1', prompt: '项目 main', effort: 'medium' },
      },
    },
    channels: {
      [ch]: {
        chat: { model: 'fake/org/m2', prompt: '频道旧 chat' },
        worker: { models: ['fake/org/m2'] },
      },
    },
  }));
  const freshModels = openAgentModels(w.dir, w.providers);
  const freshConfig = openAgentConfig(w.dir, freshModels, w.store);
  const sysView = freshConfig.view();
  assert.equal(sysView.roles.main.model.effective, 'fake/org/m2');
  assert.equal(sysView.roles.main.prompt.effective, '系统 main 职责');
  assert.equal(sysView.roles.main.effort.effective, 'high');
  assert.deepEqual(sysView.roles.worker.models.effective, ['fake/m1']);
  assert.equal('chat' in sysView.roles, false);

  const chView = freshConfig.view('p1', ch);
  assert.equal(chView.roles.main.model.effective, 'fake/m1');
  assert.equal(chView.roles.main.prompt.effective, '项目 main');
  assert.equal(chView.roles.main.effort.effective, 'medium');
  assert.deepEqual(chView.roles.worker.models.effective, ['fake/org/m2']);

  // 写入拒绝 chat 角色
  const denied = await w.call('role.update', { role: 'chat', prompt: '禁止' });
  assert.ok('error' in denied && denied.error.code === 'INVALID_ARGUMENTS');
  assert.deepEqual(freshConfig.providerReferences('fake').sort(), ['系统默认 · main', '系统默认 · worker', '项目 p1', `频道 ${ch}`].sort());
});
