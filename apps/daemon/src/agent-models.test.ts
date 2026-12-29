import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { openAgentModels } from './agent-models.ts';
import { openProviders } from './ai-provider.ts';

const cli = join(import.meta.dirname, 'ai-provider-cli.ts');

function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-models-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, 'state');
  const providers = openProviders(state);
  for (const [id, models] of [['fake', ['fake-flash', 'org/fake-pro']], ['other', ['o1']]] as const) {
    providers.repository.save({ id, name: id, api: 'anthropic', base_url: 'https://fake.example', models: [...models], default_model: models[0], status: 'unchecked', checked_at: null, error: null });
  }
  const file = join(state, 'agent-models.json');
  const provider = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, OCTOPUS_STATE_DIR: state } })
    .then(({ stdout }) => ({ code: 0, stdout, stderr: '' }), (e: { code: number; stdout: string; stderr: string }) => e);
  return { state, file, providers, provider, read: () => JSON.parse(readFileSync(file, 'utf8')) };
}

test('pnpm provider agent-model 按角色写入，文件 600，模型名里可以再有 /', async t => {
  const w = world(t);
  assert.deepEqual(await w.provider('agent-model', 'main', 'fake/fake-flash'), { code: 0, stdout: 'main 的模型已设为 fake/fake-flash\n', stderr: '' });
  assert.equal(statSync(w.file).mode & 0o777, 0o600);
  assert.equal((await w.provider('agent-model', 'main', 'fake/org/fake-pro')).code, 0);
  assert.equal((await w.provider('agent-model', 'worker', 'other/o1')).code, 0);
  assert.deepEqual(w.read(), { main: 'fake/org/fake-pro', worker: ['other/o1'] });
});

test('提供商不存在或模型不在它的 models 里时报错并列出可选引用，不写文件', async t => {
  const w = world(t);
  for (const ref of ['missing/fake-flash', 'fake/no-such', 'fake-flash', '/fake-flash', 'fake/']) {
    const result = await w.provider('agent-model', 'main', ref);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, `模型引用不存在：${ref}；可选：fake/fake-flash、fake/org/fake-pro、other/o1\n`);
  }
  assert.ok(!existsSync(w.file));
});

test('旧 CLI 拒绝明确不兼容模型，未知能力保留原行为', async t => {
  const w = world(t);
  const provider = w.providers.repository.get('fake');
  assert.ok(provider);
  w.providers.repository.save({ ...provider, model_capabilities: { 'fake-flash': { agent: false } } });
  const denied = await w.provider('agent-model', 'main', 'fake/fake-flash');
  assert.equal(denied.code, 1);
  assert.ok(!existsSync(w.file));
  assert.equal((await w.provider('agent-model', 'main', 'fake/org/fake-pro')).code, 0);
  assert.equal(w.read().main, 'fake/org/fake-pro');
});

test('角色只能是 main、worker，拒绝 chat 与非法参数并提示用法', async t => {
  const w = world(t);
  for (const args of [['agent-model', 'chat', 'fake/fake-flash'], ['agent-model', 'user', 'fake/fake-flash'], ['agent-model', '__proto__', 'fake/fake-flash'], ['agent-model', 'main'], ['agent-model']]) {
    const result = await w.provider(...args);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /provider agent-model <main\|worker> <提供商 id>\/<模型>/);
  }
  assert.ok(!existsSync(w.file));
});

test('worker 的可用模型：旧文件里的单值与遗留 chat 键兼容读取，写入时剥离 chat 并存成列表；至少一个、不重复、引用要存在', t => {
  const w = world(t);
  mkdirSync(w.state, { recursive: true });
  writeFileSync(w.file, JSON.stringify({ chat: 'other/o1', main: 'other/o1', worker: 'fake/fake-flash' }));
  const models = openAgentModels(w.state, w.providers);
  assert.equal(models.get('main'), 'other/o1');
  assert.deepEqual(models.workers(), ['fake/fake-flash']);
  models.setWorkers(['fake/fake-flash', 'other/o1']);
  assert.deepEqual(w.read(), { main: 'other/o1', worker: ['fake/fake-flash', 'other/o1'] });
  assert.throws(() => models.setWorkers([]), /至少一个/);
  assert.throws(() => models.setWorkers(['other/o1', 'other/o1']), /不能重复/);
  assert.throws(() => models.setWorkers(['fake/no-such']), /模型引用不存在/);
  assert.deepEqual(models.workers(), ['fake/fake-flash', 'other/o1']);
  models.setWorkers(null);
  assert.deepEqual(w.read(), { main: 'other/o1' });
});


test('模型缓存立即看到外部改写、删除和本进程写入', t => {
  const w = world(t);
  const models = openAgentModels(w.state, w.providers);
  models.set('main', 'fake/fake-flash');
  assert.equal(models.get('main'), 'fake/fake-flash');
  writeFileSync(w.file, JSON.stringify({ main: 'other/o1', worker: ['other/o1'] }));
  assert.equal(models.get('main'), 'other/o1');
  models.workers()?.pop();
  assert.deepEqual(models.workers(), ['other/o1']);
  models.set('main', 'fake/org/fake-pro');
  assert.equal(models.get('main'), 'fake/org/fake-pro');
  rmSync(w.file);
  assert.equal(models.get('main'), undefined);
});

test('提供商禁用后从候选排除，已有引用报 MODEL_DISABLED（优先于未知模型），重新启用后恢复且保留单模型禁用', t => {
  const w = world(t);
  const fake = w.providers.repository.get('fake')!;
  w.providers.repository.save({ ...fake, disabled_models: ['org/fake-pro'] });
  const models = openAgentModels(w.state, w.providers);
  assert.deepEqual(models.refs().sort(), ['fake/fake-flash', 'other/o1']);
  models.set('main', 'fake/fake-flash');

  // 禁用整个提供商
  w.providers.repository.save({ ...w.providers.repository.get('fake')!, enabled: false });
  assert.deepEqual(models.refs(), ['other/o1']);
  assert.equal(models.error('fake/fake-flash'), 'MODEL_DISABLED');
  assert.equal(models.error('fake/nonexistent'), 'MODEL_DISABLED');
  assert.equal(models.resolve('fake/fake-flash'), undefined);
  assert.throws(() => models.set('main', 'fake/fake-flash'), /模型引用不存在/);
  assert.throws(() => models.setWorkers(['fake/fake-flash']), /模型引用不存在/);

  // 重新启用提供商后恢复可用模型，原单模型禁用保持不变
  w.providers.repository.save({ ...w.providers.repository.get('fake')!, enabled: true });
  assert.deepEqual(models.refs().sort(), ['fake/fake-flash', 'other/o1']);
  assert.equal(models.error('fake/fake-flash'), null);
  assert.equal(models.error('fake/org/fake-pro'), 'MODEL_DISABLED');
  assert.ok(models.resolve('fake/fake-flash'));
});

test('available() 动态透出已启用的模型能力声明并排除 agent: false 模型', t => {
  const w = world(t);
  const fake = w.providers.repository.get('fake')!;
  w.providers.repository.save({
    ...fake,
    model_capabilities: {
      'fake-flash': { agent: true, web_search: true, image_generation: false },
      'org/fake-pro': { agent: false, web_search: true },
    },
  });
  const other = w.providers.repository.get('other')!;
  w.providers.repository.save({
    ...other,
    model_capabilities: {
      o1: { web_search: true, image_generation: true },
    },
  });
  const models = openAgentModels(w.state, w.providers);
  const avail = models.available();
  assert.deepEqual(
    avail.map(x => ({ ref: x.ref, capabilities: x.capabilities })),
    [
      { ref: 'fake/fake-flash', capabilities: ['web_search'] },
      { ref: 'other/o1', capabilities: ['web_search', 'image_generation'] },
    ],
  );
});
