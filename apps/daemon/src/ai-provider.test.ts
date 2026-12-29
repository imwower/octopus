import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { openAgentConfig } from './agent-config.ts';
import { openAgentModels } from './agent-models.ts';
import { createAuth, openPasswords } from './auth.ts';
import { openCredentialSecrets, redactCredentialArgs } from './credential.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { createTurns } from './runner.ts';
import { openStore } from './store.ts';
import { cachedStateFile, checkProvider, claudeCheckRunner, createProvider, deleteProvider, discoverHostProviders, fetchProviderModels, importProvider, isQuotaCooling, listProviders, markQuotaExhausted, openProviders, sanitizeProviderError, updateProvider, validateProviderBaseUrl, parseClaudeSettings, registerAccountCmds, registerHostDiscoveryCmd } from './ai-provider.ts';

import { ensureIsolatedWorkDir, probeHostCli, resolveHostBinary, type HostCliOptions } from './host-cli.ts';

const key = 'fake-key-123';

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t: TestContext, env: Record<string, string> = {}) {
  const dir = tempDir(t);
  const file = join(dir, 'settings.json');
  writeFileSync(file, JSON.stringify({
    model: 'fake-flash[1m]',
    env: { ANTHROPIC_BASE_URL: 'https://fake.example/anthropic', ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_API_KEY: '', ANTHROPIC_DEFAULT_SONNET_MODEL: 'fake-flash[1m]', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'fake-flash', ...env },
  }));
  const state = join(dir, 'state');
  return { file, state, providers: openProviders(state) };
}

test('账号登录的提供商：列表给登录状态不给 key_set，不做检查；Claude 账号记录不会被当成 API 密钥', async t => {
  const { providers, state } = fixture(t);
  const common = { models: ['fixture-model'], default_model: 'fixture-model', status: 'unchecked' as const, checked_at: null, error: null };
  providers.repository.save({ id: 'codex', name: 'Codex', runtime: 'codex', api: 'responses', auth: 'chatgpt', ...common });
  providers.repository.save({ id: 'claude-acct', name: 'Claude', runtime: 'claude', api: 'anthropic', auth: 'oauth', ...common, status: 'available' });
  const [codex, claude] = listProviders(providers);
  assert.ok('auth_status' in codex && 'auth_status' in claude);
  assert.deepEqual([codex.auth_status, claude.auth_status], ['not_logged_in', 'logged_in']);
  assert.deepEqual([codex.account_email, codex.account_plan, codex.status], [null, null, 'unchecked']);
  assert.ok(!('key_set' in codex) && !('key_set' in claude));
  assert.deepEqual(codex.model_capabilities, { 'fixture-model': { agent: null } });
  assert.equal(providers.repository.get('claude-acct')?.auth, 'oauth');
  let calls = 0;
  for (const id of ['codex', 'claude-acct']) await assert.rejects(checkProvider(providers, id, async () => { calls++; }), /不做检查/);
  assert.equal(calls, 0);
  assert.ok(!readFileSync(join(state, 'ai-providers.json'), 'utf8').includes('base_url'));
});

test('旧记录里的工具开关读时丢掉且保存时移除，照常加载；旧 Anthropic 记录按 API 密钥', t => {
  const { state } = fixture(t);
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'ai-providers.json'), JSON.stringify({ providers: [
    { id: 'old', name: 'Old', api: 'anthropic', base_url: 'https://fake.example', models: ['m'], default_model: 'm', builtin_tools: false, allow_cli_tools: false, status: 'unchecked', checked_at: null, error: null },
  ] }));
  const providers = openProviders(state);
  const [old] = providers.repository.list();
  assert.deepEqual([old.runtime, old.auth], ['claude', 'api_key']);
  assert.ok(!('builtin_tools' in old));
  assert.ok(!('allow_cli_tools' in old));
  assert.equal(isQuotaCooling(old), false);
  assert.equal(listProviders(providers)[0].quota_reset_at, undefined);
  providers.repository.save(old);
  assert.doesNotMatch(readFileSync(join(state, 'ai-providers.json'), 'utf8'), /builtin_tools|allow_cli_tools/);
});

test('解析 Claude Code 配置：base_url、去重的模型、默认模型和密钥', () => {
  assert.deepEqual(parseClaudeSettings(JSON.stringify({
    model: 'm1', env: { ANTHROPIC_BASE_URL: 'https://a.example', ANTHROPIC_API_KEY: key, ANTHROPIC_DEFAULT_OPUS_MODEL: 'm2', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'm1' },
  }), 'settings.json'), { base_url: 'https://a.example', models: ['m1', 'm2'], default_model: 'm1', key });
  for (const settings of [{}, { env: { ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_MODEL: 'm' } }, { env: { ANTHROPIC_BASE_URL: 'https://a.example', ANTHROPIC_MODEL: 'm' } }, { env: { ANTHROPIC_BASE_URL: 'https://a.example', ANTHROPIC_AUTH_TOKEN: key } }]) {
    assert.throws(() => parseClaudeSettings(JSON.stringify(settings), 'settings.json'), (e: Error) => !e.message.includes(key));
  }
});

test('settings 不是合法 JSON 时，解析和 CLI 的错误信息都不含密钥原文', async t => {
  const bad = `{"env":{"ANTHROPIC_BASE_URL":"https://a.example","ANTHROPIC_AUTH_TOKEN":${key}}}`;
  assert.throws(() => parseClaudeSettings(bad, '/x/settings.json'), (e: Error) => e.message === 'settings 文件不是有效 JSON：/x/settings.json');
  const home = tempDir(t);
  mkdirSync(join(home, '.config', 'claude-d'), { recursive: true });
  writeFileSync(join(home, '.config', 'claude-d', 'settings.json'), bad);
  const cli = join(import.meta.dirname, 'ai-provider-cli.ts');
  const error = await promisify(execFile)(process.execPath, [cli, 'import', '--from', 'claude-d'], {
    env: { ...process.env, HOME: home, OCTOPUS_STATE_DIR: join(home, 'state') },
  }).then(() => assert.fail('应当失败'), (e: { code: number; stdout: string; stderr: string }) => e);
  assert.equal(error.code, 1);
  assert.ok(!`${error.stdout}${error.stderr}`.includes(key));
  assert.match(error.stderr, /settings 文件不是有效 JSON/);
});

test('--from 只接受已知来源，原型链上的属性名不算', async t => {
  const home = tempDir(t);
  const cli = join(import.meta.dirname, 'ai-provider-cli.ts');
  for (const args of [['--from', '__proto__'], ['--from', 'constructor'], ['--from', ''], []]) {
    const error = await promisify(execFile)(process.execPath, [cli, 'import', ...args], {
      env: { ...process.env, HOME: home, OCTOPUS_STATE_DIR: join(home, 'state') },
    }).then(() => assert.fail('应当失败'), (e: { code: number; stderr: string }) => e);
    assert.equal(error.code, 1);
    assert.match(error.stderr, /--from 须为 claude-d 或 claude-o/);
  }
});

test('重复导入更新同一条记录和密钥，状态回到未检查', async t => {
  const { file, state, providers } = fixture(t);
  const first = importProvider(providers, { id: 'fake', name: 'Fake', file });
  assert.deepEqual(first, {
    id: 'fake', name: 'Fake', enabled: true, runtime: 'claude', auth: 'api_key', api: 'anthropic', base_url: 'https://fake.example/anthropic', models: ['fake-flash[1m]', 'fake-flash'],
    default_model: 'fake-flash[1m]', disabled_models: [], status: 'unchecked', checked_at: null, error: null, key_set: true,
    model_capabilities: { 'fake-flash[1m]': { agent: null }, 'fake-flash': { agent: null } },
  });
  await checkProvider(providers, 'fake', async () => {});
  writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://fake.example/v2', ANTHROPIC_AUTH_TOKEN: 'fake-key-456', ANTHROPIC_MODEL: 'fake-pro' } }));
  const second = importProvider(providers, { id: 'fake', name: 'Fake', file });
  assert.equal(second.status, 'unchecked');
  assert.ok('base_url' in second);
  assert.equal(second.base_url, 'https://fake.example/v2');
  assert.equal(listProviders(providers).length, 1);
  assert.equal(providers.keys.read('fake'), 'fake-key-456');
  assert.ok(!readFileSync(join(state, 'ai-providers.json'), 'utf8').includes('fake-key'));
});

test('模型能力声明严格校验，缺项公开 null，旧文件不生成猜测能力', t => {
  const { file, state, providers } = fixture(t);
  importProvider(providers, { id: 'fake', name: 'Fake', file });
  const provider = providers.repository.get('fake');
  assert.ok(provider);
  assert.equal(provider.model_capabilities, undefined);
  const configured = { ...provider, model_capabilities: { 'fake-flash': { agent: false } } };
  providers.repository.save(configured);
  assert.deepEqual(listProviders(providers)[0].model_capabilities, { 'fake-flash[1m]': { agent: null }, 'fake-flash': { agent: false } });
  const record = join(state, 'ai-providers.json');
  const before = readFileSync(record, 'utf8');
  assert.throws(() => providers.repository.save({ ...provider, model_capabilities: { missing: { agent: true } } }));
  assert.equal(readFileSync(record, 'utf8'), before);
  for (const capabilities of [{ 'fake-flash': { agent: false, extra: true } }, { 'fake-flash': { agent: 'true' } }, { 'fake-flash': { agent: null } }, { 'fake-flash': {} }, { missing: { agent: true } }]) {
    writeFileSync(record, JSON.stringify({ providers: [{ ...provider, model_capabilities: capabilities }] }));
    assert.throws(() => providers.repository.list());
  }
  writeFileSync(record, before);
  providers.repository.save({ ...provider, model_capabilities: { 'fake-flash': { agent: true } } });
  assert.equal(listProviders(providers)[0].model_capabilities['fake-flash'].agent, true);
});

test('密钥文件 600、目录 700，记录文件不含密钥', t => {
  const { file, state, providers } = fixture(t);
  importProvider(providers, { id: 'fake', name: 'Fake', file });
  assert.equal(statSync(state).mode & 0o777, 0o700);
  assert.equal(statSync(join(state, 'ai-provider-keys')).mode & 0o777, 0o700);
  assert.equal(statSync(join(state, 'ai-provider-keys', 'fake')).mode & 0o777, 0o600);
  assert.equal(statSync(join(state, 'ai-providers.json')).mode & 0o777, 0o600);
  assert.throws(() => providers.keys.write('../x', key), /ID/);
});

test('已存在的状态目录、密钥目录和密钥文件也收紧权限', t => {
  const { file, state } = fixture(t);
  const keyDir = join(state, 'ai-provider-keys');
  mkdirSync(keyDir, { recursive: true, mode: 0o755 });
  chmodSync(state, 0o755);
  chmodSync(keyDir, 0o755);
  writeFileSync(join(keyDir, 'fake'), 'old', { mode: 0o644 });
  writeFileSync(join(keyDir, `fake.${process.pid}.tmp`), 'stale', { mode: 0o644 });
  importProvider(openProviders(state), { id: 'fake', name: 'Fake', file });
  assert.equal(statSync(state).mode & 0o777, 0o700);
  assert.equal(statSync(keyDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(keyDir, 'fake')).mode & 0o777, 0o600);
});

test('检查成功和失败分别更新状态，错误摘要去掉密钥', async t => {
  const { file, providers } = fixture(t);
  importProvider(providers, { id: 'fake', name: 'Fake', file });
  const now = () => new Date('2026-11-02T00:00:00Z');
  let seen;
  const ok = await checkProvider(providers, 'fake', async input => { seen = input; }, now);
  assert.deepEqual(seen, { base_url: 'https://fake.example/anthropic', model: 'fake-flash[1m]', key });
  assert.equal(ok.provider.status, 'available');
  assert.equal(ok.provider.checked_at, '2026-11-02T00:00:00.000Z');
  assert.equal(ok.provider.error, null);
  const failed = await checkProvider(providers, 'fake', async () => { throw new Error(`401 invalid token ${key}\n${'x'.repeat(500)}`); }, now);
  assert.equal(failed.provider.status, 'unavailable');
  const error = failed.provider.error ?? '';
  assert.ok(error.startsWith('401 invalid token *** x'));
  assert.ok(error.length <= 200);
  assert.ok('key_set' in failed.provider);
  assert.deepEqual(providers.repository.get('fake'), (({ key_set, model_capabilities, ...p }) => p)(failed.provider));
  await assert.rejects(checkProvider(providers, 'missing', async () => {}), /未知 AI 提供商/);
});

test('旧提供商与模型属性兼容读取，写回后清除', t => {
  const { file, state, providers } = fixture(t);
  importProvider(providers, { id: 'fake', name: 'Fake', file });
  const path = join(state, 'ai-providers.json');
  const legacy = JSON.parse(readFileSync(path, 'utf8'));
  Object.assign(legacy.providers[0], { attrs: [['region', 'cn']], model_attrs: { 'fake-flash': [['vision', 'yes']] } });
  writeFileSync(path, JSON.stringify(legacy));
  const reopened = openProviders(state);
  const record = reopened.repository.get('fake');
  assert.deepEqual(record, providers.repository.get('fake'));
  assert.ok(record);
  reopened.repository.save(record);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).providers, [record]);
});

test('account.list 和 account.check 经 HTTP 调用，不返回密钥；只给 user，Agent 看不到', async t => {
  const { file, state, providers } = fixture(t);
  importProvider(providers, { id: 'fake', name: 'Fake', file });
  const passwords = openPasswords(state);
  await passwords.set('test-password');
  const daemon = createDaemon({ auth: createAuth({ passwords }) });
  registerAccountCmds(daemon.register, providers, async () => {});
  daemon.server.listen(0, '127.0.0.1');
  await once(daemon.server, 'listening');
  t.after(() => daemon.server.close());
  const address = daemon.server.address();
  assert.ok(address && typeof address !== 'string');
  const { port } = address;
  const login = await fetch(`http://127.0.0.1:${port}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: 'admin', password: 'test-password' }) });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  const post = (path: string, body: unknown, auth: Record<string, string> = { cookie }) => fetch(`http://127.0.0.1:${port}/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(body),
  }).then(r => r.text());
  async function call(name: string, args: unknown) {
    return post('execute', { name, arguments: args });
  }
  const list = await call('account.list', {});
  assert.ok(!list.includes(key));
  assert.deepEqual(z.object({ result: z.array(z.object({ id: z.string(), key_set: z.boolean() })) }).parse(JSON.parse(list)).result, [{ id: 'fake', key_set: true }]);
  const checked = await call('account.check', { id: 'fake' });
  assert.ok(!checked.includes(key));
  assert.equal(z.object({ result: z.object({ provider: z.object({ status: z.string() }) }) }).parse(JSON.parse(checked)).result.provider.status, 'available');
  for (const [name, args] of [['account.list', { extra: 1 }], ['account.check', { id: 'fake', extra: 1 }], ['account.update', { id: 'fake', extra: 1 }], ['account.update', { id: 'fake', builtin_tools: false }], ['account.update', { id: 'fake', allow_cli_tools: false }]] as const) {
    assert.equal(z.object({ error: z.object({ code: z.string() }) }).parse(JSON.parse(await call(name, args))).error.code, 'INVALID_ARGUMENTS');
  }
  for (const address of ['main.ch1.local', 'w1.ch1.local']) {
    const bearer = { authorization: `Bearer ${daemon.agents.issue(address)}` };
    assert.deepEqual(JSON.parse(await post('discover', { query: 'account' }, bearer)), { cmds: [], total: 0, next_offset: null });
    for (const [path, body] of [['describe', { name: 'account.list' }], ['execute', { name: 'account.list', arguments: {} }]] as const) {
      const denied = await post(path, body, bearer);
      assert.ok(!denied.includes(key));
      assert.equal(z.object({ error: z.object({ code: z.string() }) }).parse(JSON.parse(denied)).error.code, 'NOT_FOUND');
    }
  }
});

test('Claude Code 执行器经 600 的 settings 文件传密钥，不进命令行，结束后清理', async t => {
  const dir = tempDir(t);
  const claude = join(dir, 'claude');
  const record = join(dir, 'record.json');
  writeFileSync(claude, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const settings = args[args.indexOf('--settings') + 1];
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({
  args, settings, mode: fs.statSync(settings).mode & 0o777, env: JSON.parse(fs.readFileSync(settings, 'utf8')).env,
  inherited: Object.keys(process.env).filter(n => n.startsWith('ANTHROPIC_')), configDir: process.env.CLAUDE_CONFIG_DIR,
}));
const fail = process.env.FAKE_CLAUDE_FAIL;
console.log('[claude-code:notice] {}');
console.log(JSON.stringify({ type: 'result', is_error: Boolean(fail), result: fail ? 'API Error: 401 ${key}' : 'OK' }));
`);
  chmodSync(claude, 0o755);
  process.env.ANTHROPIC_AUTH_TOKEN = 'parent-token';
  t.after(() => { delete process.env.ANTHROPIC_AUTH_TOKEN; delete process.env.FAKE_CLAUDE_FAIL; });
  const run = claudeCheckRunner(claude);
  await run({ base_url: 'https://fake.example', model: 'fake-flash', key });
  const seen = JSON.parse(readFileSync(record, 'utf8'));
  assert.ok(!seen.args.join(' ').includes(key));
  assert.ok(seen.args.includes('--tools') && seen.args[seen.args.indexOf('--tools') + 1] === '');
  assert.equal(seen.mode, 0o600);
  assert.deepEqual(seen.inherited, []);
  assert.equal(seen.env.ANTHROPIC_AUTH_TOKEN, key);
  assert.equal(seen.env.ANTHROPIC_MODEL, 'fake-flash');
  assert.ok(seen.configDir.startsWith(join(seen.settings, '..')));
  assert.ok(!existsSync(seen.settings));
  process.env.FAKE_CLAUDE_FAIL = '1';
  await assert.rejects(run({ base_url: 'https://fake.example', model: 'fake-flash', key }), /401/);
});

function fakeHost(t: TestContext, names: string[]) {
  const path = tempDir(t);
  const home = tempDir(t);
  for (const name of names) writeFileSync(join(path, name), '', { mode: 0o700 });
  return { path, home, fallbackDirs: [] };
}

test('发现宿主 CLI 的版本、登录状态与模型，RPC 和持久化均不返回认证原文', async t => {
  const { providers, state } = fixture(t);
  const host = fakeHost(t, ['claude', 'codex', 'agy']);
  const run: NonNullable<HostCliOptions['run']> = async (bin, args, timeout) => {
    if (args[0] === '--version') {
      assert.equal(timeout, 5000);
      return { code: 0, stdout: `v1.2.3 (${key})`, stderr: '' };
    }
    assert.equal(timeout, bin.endsWith('/agy') ? 20000 : 8000);
    if (bin.endsWith('/claude')) {
      assert.deepEqual(args, ['auth', 'status']);
      return { code: 0, stdout: JSON.stringify({ loggedIn: true, token: key }), stderr: key };
    }
    if (bin.endsWith('/codex')) {
      assert.deepEqual(args, ['login', 'status']);
      return { code: 1, stdout: '', stderr: `Not logged in ${key}` };
    }
    assert.deepEqual(args, ['models']);
    return { code: 0, stdout: 'Fetching models...\ngemini-test\tTest model\ngemini-test\n', stderr: key };
  };
  const found = await discoverHostProviders(providers, {}, { ...host, run });
  assert.deepEqual(found.map(p => [p.id, p.status, p.cli_version]), [
    ['claude', 'available', '1.2.3'], ['codex', 'login_required', '1.2.3'], ['agy', 'available', '1.2.3'],
  ]);
  assert.deepEqual(found[2].models, ['gemini-test']);
  assert.equal(found[2].models_source, 'discovered');
  assert.equal(found[0].cli_path, join(host.path, 'claude'));
  assert.ok(!JSON.stringify(found).includes(key));
  assert.ok(!readFileSync(join(state, 'ai-providers.json'), 'utf8').includes(key));
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(tempDir(t)) }) });
  registerHostDiscoveryCmd(daemon.register, providers, { ...host, run });
  const result = await daemon.catalog.execute({ name: 'account.discover', arguments: { id: 'claude' } }, 'user:admin');
  assert.ok(JSON.stringify(result).includes('available'));
  assert.ok(!JSON.stringify(result).includes(key));
});

test('宿主 CLI 探测区分缺失、登录失败和运行异常，工作目录按键隔离', async t => {
  const host = fakeHost(t, ['claude', 'agy']);
  const missing = await probeHostCli('codex', { ...host, run: async () => { throw new Error('unexpected invocation'); } });
  assert.deepEqual(missing, { cli_path: null, cli_version: null, status: 'not_installed' });
  assert.equal(resolveHostBinary('claude', { ...host, path: '', fallbackDirs: [host.path] }), join(host.path, 'claude'));
  for (const [runtime, code, stdout, stderr, expected] of [
    ['claude', 0, '{"loggedIn":false}', '', 'login_required'],
    ['claude', 0, 'Logged in', '', 'available'],
    ['agy', 1, '', 'Please sign in', 'login_required'],
    ['agy', 1, '', 'Network error', 'unavailable'],
    ['agy', null, '', key, 'unavailable'],
  ] as const) {
    const found = await probeHostCli(runtime, { ...host, run: async () => ({ code, stdout, stderr }) });
    assert.equal(found.status, expected);
    assert.ok(!JSON.stringify(found).includes(key));
  }
  const first = ensureIsolatedWorkDir(host.home, '../role/provider');
  assert.equal(first, ensureIsolatedWorkDir(host.home, '../role/provider'));
  assert.notEqual(first, ensureIsolatedWorkDir(host.home, 'different-role'));
  assert.equal(statSync(first).mode & 0o777, 0o700);
});

test('重复发现保留用户的模型，同时保留 API 密钥条目', async t => {
  const { file, providers } = fixture(t);
  importProvider(providers, { id: 'deepseek', name: 'DeepSeek', file });
  const opts = { ...fakeHost(t, ['agy']), run: async () => ({ code: 0, stdout: 'gemini-detected', stderr: '' }) };
  const model = 'gemini-custom';
  providers.repository.save({ id: 'agy', name: 'Antigravity', runtime: 'agy', api: 'cloud_code', auth: 'google',
    models: [model], default_model: model, status: 'unchecked', checked_at: null, error: null });
  const [found] = await discoverHostProviders(providers, { id: 'agy' }, opts);
  assert.deepEqual(found.models, [model]);
  assert.equal(found.models_source, 'manual');
  assert.equal(providers.repository.get('deepseek')?.auth, 'api_key');
  assert.equal(providers.keys.read('deepseek'), key);
});


test('account.discover replaces fallback models and account.list preserves provider attributes', async t => {
  const { providers } = fixture(t);
  const host = fakeHost(t, ['agy']);
  let modelOutput = '';
  const run = async (_bin: string, args: string[]) => args[0] === '--version'
    ? { code: 0, stdout: 'agy 1.2.3', stderr: '' }
    : modelOutput ? { code: 0, stdout: modelOutput, stderr: '' } : { code: 1, stdout: '', stderr: 'Please sign in' };
  const opts = { ...host, run };
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(tempDir(t)) }) });
  registerAccountCmds(daemon.register, providers, async () => { assert.fail('unexpected provider check'); });
  registerHostDiscoveryCmd(daemon.register, providers, opts);
  const discover = async () => {
    const result = await daemon.catalog.execute({ name: 'account.discover', arguments: { id: 'agy' } }, 'user:admin');
    assert.ok(!('error' in result), JSON.stringify(result));
  };
  await discover();
  const [initial] = listProviders(providers);
  assert.equal(initial.status, 'login_required');
  assert.equal(initial.models_source, 'default');
  assert.deepEqual(initial.disabled_models, []);
  const update = (fields: object) => daemon.catalog.execute({ name: 'account.update', arguments: { id: 'agy', ...fields } }, 'user:admin');
  const disabled = [initial.default_model, 'gemini-live'];
  const saved = await update({ disabled_models: [...disabled, '  ', disabled[0]] });
  assert.ok(!('error' in saved));
  assert.deepEqual(saved.result, listProviders(providers)[0]);
  assert.deepEqual(providers.repository.get('agy')?.disabled_models, disabled);
  assert.ok('error' in await update({ disabled_models: [1] }));
  modelOutput = 'gemini-live\nclaude-live';
  await discover();
  const result = await daemon.catalog.execute({ name: 'account.list', arguments: {} }, 'user:admin');
  assert.ok(!('error' in result), JSON.stringify(result));
  const providersAfterRefresh = listProviders(providers);
  assert.deepEqual(result.result, providersAfterRefresh);
  const [listed] = providersAfterRefresh;
  assert.deepEqual(listed.models, ['gemini-live', 'claude-live']);
  assert.equal(listed.default_model, 'claude-live');
  assert.deepEqual(listed.disabled_models, disabled);
  assert.equal(listed.models_source, 'discovered');
  modelOutput = `${initial.default_model}\ngemini-live\nclaude-live`;
  const [refreshed] = await discoverHostProviders(providers, { id: 'agy' }, opts);
  assert.equal(refreshed.default_model, 'claude-live');
  assert.deepEqual(refreshed.disabled_models, disabled);
  assert.ok(!('error' in await update({ disabled_models: [] })));
  assert.deepEqual(providers.repository.get('agy')?.disabled_models, []);
});


test('重新导入保留清单外的禁用模型', t => {
  const { providers, file } = fixture(t);
  const args = { id: 'fake', name: '假', file };
  importProvider(providers, args);
  updateProvider(providers, { id: args.id, disabled_models: ['missing'] });
  assert.deepEqual(importProvider(providers, args).disabled_models, ['missing']);
});


test('检查优先使用已启用模型，全部禁用时回退默认模型', async t => {
  const { file, providers } = fixture(t);
  const { default_model } = importProvider(providers, { id: 'fake', name: 'Fake', file });
  const provider = providers.repository.get('fake');
  assert.ok(provider);
  const alternate = 'alternate';
  const models = [default_model, alternate];
  for (const [disabled_models, expected] of [[[default_model], alternate], [models, default_model]] as const) {
    providers.repository.save({ ...provider, models, disabled_models: [...disabled_models] });
    const seen: string[] = [];
    await checkProvider(providers, 'fake', async ({ model }) => { seen.push(model); });
    assert.deepEqual(seen, [expected]);
  }
});


test('额度冷却写入本地记录，30 分钟后从列表隐藏，检查成功才清除', async t => {
  const { providers, file, state } = fixture(t);
  importProvider(providers, { id: 'fake', name: 'Fake', file });
  const at = Date.now();
  const reset = at + 30 * 60_000;
  markQuotaExhausted(providers.repository, 'fake', '额度已用完', at);
  const reopened = openProviders(state);
  const stored = reopened.repository.get('fake');
  assert.ok(stored);
  assert.equal(stored.quota_exhausted_at, new Date(at).toISOString());
  assert.equal(stored.quota_reset_at, new Date(reset).toISOString());
  assert.equal(stored.quota_reason, '额度已用完');
  assert.equal(isQuotaCooling(stored, reset - 1), true);
  assert.equal(isQuotaCooling(stored, reset), false);
  assert.equal(listProviders(reopened, reset - 1)[0].quota_reset_at, stored.quota_reset_at);
  const expired = listProviders(reopened, reset)[0];
  assert.ok(!Object.keys(expired).some(key => key.startsWith('quota_')));
  const failed = await checkProvider(reopened, 'fake', async () => { throw new Error('不可用'); });
  assert.equal(failed.provider.status, 'unavailable');
  assert.equal(reopened.repository.get('fake')?.quota_reset_at, stored.quota_reset_at);
  const checked = await checkProvider(reopened, 'fake', async () => {});
  assert.equal(checked.provider.status, 'available');
  assert.ok(!Object.keys(checked.provider).some(key => key.startsWith('quota_')));
  assert.doesNotMatch(readFileSync(join(state, 'ai-providers.json'), 'utf8'), /"quota_/);
});

test('account.create：校验地址/保留 ID/重复 ID/接口格式，密钥 600 存储且不回传明文', async t => {
  const dir = tempDir(t);
  const providers = openProviders(dir);
  const passwords = openPasswords(dir);
  passwords.set('secret');
  const daemon = createDaemon({ auth: createAuth({ passwords }) });
  registerAccountCmds(daemon.register, providers, async () => {});
  const exec = (name: string, args: unknown) => daemon.catalog.execute({ name, arguments: args }, 'user:admin');

  const secret = 'sk-super-secret-value';
  const created = await exec('account.create', {
    name: 'DeepSeek Proxy',
    base_url: 'https://api.deepseek.example/anthropic',
    api_key: secret,
    models: [' deepseek-chat ', 'deepseek-reasoner', 'deepseek-chat', ''],
  });
  assert.ok(!('error' in created), JSON.stringify(created));
  const res = created.result as Record<string, unknown>;
  assert.equal(res.id, 'deepseek-proxy');
  assert.equal(res.name, 'DeepSeek Proxy');
  assert.equal(res.key_set, true);
  assert.deepEqual(res.models, ['deepseek-chat', 'deepseek-reasoner']);
  assert.equal(res.default_model, 'deepseek-chat');
  assert.doesNotMatch(JSON.stringify(res), new RegExp(secret));
  assert.doesNotMatch(readFileSync(join(dir, 'ai-providers.json'), 'utf8'), new RegExp(secret));
  const keyPath = join(dir, 'ai-provider-keys', 'deepseek-proxy');
  assert.equal(readFileSync(keyPath, 'utf8'), secret);
  assert.equal(statSync(keyPath).mode & 0o777, 0o600);

  // 同名自动追加后缀；允许本机 http
  const second = await exec('account.create', {
    name: 'DeepSeek Proxy',
    base_url: 'http://127.0.0.1:8080/anthropic',
    api_key: 'sk-local',
    models: ['m1'],
  });
  assert.ok(!('error' in second));
  assert.equal((second.result as { id: string }).id, 'deepseek-proxy-2');

  // 显式重复 ID、保留 ID、不支持协议与非法 URL 均拒绝
  for (const bad of [
    { id: 'deepseek-proxy', name: 'Dup', base_url: 'https://a.example', api_key: 'k', models: ['m'] },
    { id: 'claude', name: 'Reserved', base_url: 'https://a.example', api_key: 'k', models: ['m'] },
    { id: 'codex-cli', name: 'Reserved2', base_url: 'https://a.example', api_key: 'k', models: ['m'] },
    { name: 'Unsupported', api: 'unsupported', base_url: 'https://a.example', api_key: 'k', models: ['m'] },
    { name: 'Insecure', base_url: 'http://remote.example/v1', api_key: 'k', models: ['m'] },
    { name: 'Creds', base_url: 'https://user:pass@a.example', api_key: 'k', models: ['m'] },
    { name: 'File', base_url: 'file:///etc/passwd', api_key: 'k', models: ['m'] },
    { name: 'Ctrl', base_url: 'https://a.example/\nfoo', api_key: 'k', models: ['m'] },
    { name: 'NoKey', base_url: 'https://a.example', api_key: '   ', models: ['m'] },
    { name: 'NoModels', base_url: 'https://a.example', api_key: 'k', models: ['  '] },
  ]) {
    const failed = await exec('account.create', bad);
    assert.ok('error' in failed, `expected failure for ${JSON.stringify(bad)}`);
    assert.equal(failed.error.code, 'INVALID_ARGUMENTS');
  }
});

test('account.update：第三方提供商可改名称/地址/密钥/模型，空密钥保留原值；官方 CLI 禁止改连接信息', async t => {
  const dir = tempDir(t);
  const providers = openProviders(dir);
  createProvider(providers, {
    id: 'custom', name: 'Custom', base_url: 'https://a.example', api_key: 'sk-old', models: ['m1', 'm2'],
  });
  await checkProvider(providers, 'custom', async () => {});
  assert.equal(providers.repository.get('custom')?.status, 'available');

  // 留空 api_key 且地址不变：保留原密钥且状态保持 available
  const renamed = updateProvider(providers, { id: 'custom', name: 'Custom 2', api_key: '', models: ['m1', 'm3'], disabled_models: ['m3'] });
  assert.equal(renamed.name, 'Custom 2');
  assert.deepEqual(renamed.models, ['m1', 'm3']);
  assert.deepEqual(renamed.disabled_models, ['m3']);
  assert.equal(renamed.status, 'available');
  assert.equal(providers.keys.read('custom'), 'sk-old');

  // 更换 api_key：写入新密钥并重置状态为 unchecked，响应不含明文
  const rotated = updateProvider(providers, { id: 'custom', api_key: 'sk-new', base_url: 'https://b.example' });
  assert.equal(rotated.status, 'unchecked');
  assert.equal(providers.keys.read('custom'), 'sk-new');
  assert.doesNotMatch(JSON.stringify(rotated), /sk-new/);

  // 官方 CLI 提供商允许改 disabled_models，禁止改 name/base_url/api_key/models
  providers.repository.save({
    id: 'claude', name: 'Claude', runtime: 'claude', api: 'anthropic', auth: 'oauth',
    models: ['claude-sonnet-5-5'], default_model: 'claude-sonnet-5-5', status: 'available', checked_at: null, error: null,
  });
  assert.deepEqual(updateProvider(providers, { id: 'claude', disabled_models: ['claude-sonnet-5-5'] }).disabled_models, ['claude-sonnet-5-5']);
  for (const patch of [{ name: 'X' }, { base_url: 'https://x.example' }, { api_key: 'k' }, { models: ['m'] }]) {
    assert.throws(() => updateProvider(providers, { id: 'claude', ...patch }), /官方 CLI 提供商不支持修改/);
  }
});

test('account.delete：删除第三方提供商与密钥；拒绝官方 CLI 及仍被引用的提供商', t => {
  const dir = tempDir(t);
  const providers = openProviders(dir);
  createProvider(providers, {
    id: 'zhipu', name: 'Zhipu', base_url: 'https://zhipu.example', api_key: 'sk-z', models: ['glm-5'],
  });
  providers.repository.save({
    id: 'codex', name: 'Codex', runtime: 'codex', api: 'responses', auth: 'chatgpt',
    models: ['gpt-6-sol'], default_model: 'gpt-6-sol', status: 'available', checked_at: null, error: null,
  });

  // 官方 CLI 不能删除
  assert.throws(() => deleteProvider(providers, 'codex'), /官方 CLI 提供商不能删除/);

  // 被系统/项目角色引用时不能删除，错误带 used_by
  const agentModels = openAgentModels(dir, providers);
  const agentConfig = openAgentConfig(dir, agentModels, { listChannels: () => [] });
  agentModels.set('main', 'zhipu/glm-5');
  assert.throws(
    () => deleteProvider(providers, 'zhipu', id => agentConfig.providerReferences(id)),
    err => err instanceof CmdError && /系统默认 · main/.test(err.message) && err.used_by?.includes('系统默认 · main') === true,
  );
  assert.ok(providers.repository.get('zhipu'));

  // 解除引用后可删除，配置与密钥文件同时移除
  agentModels.set('main', null);
  assert.deepEqual(deleteProvider(providers, 'zhipu', id => agentConfig.providerReferences(id)), { id: 'zhipu', deleted: true });
  assert.equal(providers.repository.get('zhipu'), undefined);
  assert.equal(providers.keys.has('zhipu'), false);
});

test('account.fetch_models：读取 /v1/models、服务端复用密钥、拒绝非本机 http 与重定向', async t => {
  const dir = tempDir(t);
  const providers = openProviders(dir);
  const seenHeaders: Record<string, string | string[] | undefined>[] = [];
  const server = createServer((req, res) => {
    seenHeaders.push(req.headers);
    if (req.url === '/redirect/v1/models') {
      res.writeHead(302, { location: 'https://evil.example/steal' });
      res.end();
      return;
    }
    if (req.url === '/unauth/v1/models') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid key' }));
      return;
    }
    if (req.url === '/anthropic/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }, { id: 'model-a' }] }));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  // 直接传入 base_url + api_key
  const fetched = await fetchProviderModels(providers, { base_url: `${base}/anthropic`, api_key: 'sk-live' });
  assert.deepEqual(fetched, { models: ['model-a', 'model-b'] });
  assert.equal(seenHeaders[0]['x-api-key'], 'sk-live');
  assert.equal(seenHeaders[0]['anthropic-version'], '2023-06-01');

  // 传已存提供商 id 且不传 api_key：服务端复用密钥
  createProvider(providers, {
    id: 'local-p', name: 'Local', base_url: `${base}/anthropic`, api_key: 'sk-stored', models: ['model-a'],
  });
  const reused = await fetchProviderModels(providers, { id: 'local-p' });
  assert.deepEqual(reused, { models: ['model-a', 'model-b'] });
  assert.equal(seenHeaders[1]['x-api-key'], 'sk-stored');

  // 拒绝重定向，不跟随也不泄露密钥
  await assert.rejects(
    fetchProviderModels(providers, { base_url: `${base}/redirect`, api_key: 'sk-secret-redirect' }),
    err => err instanceof Error && /重定向/.test(err.message) && !err.message.includes('sk-secret-redirect'),
  );

  // 401 不泄露密钥
  await assert.rejects(
    fetchProviderModels(providers, { base_url: `${base}/unauth`, api_key: 'sk-secret-401' }),
    err => err instanceof Error && /密钥无效/.test(err.message) && !err.message.includes('sk-secret-401'),
  );

  // 拒绝非本机 http
  await assert.rejects(
    fetchProviderModels(providers, { base_url: 'http://remote.example', api_key: 'sk-remote' }),
    /仅本机地址允许 http/,
  );

  // P1-2：传已存 id 但修改了 base_url 且未传新 api_key 时拒绝，不向新地址发送旧密钥
  const beforeCount = seenHeaders.length;
  await assert.rejects(
    fetchProviderModels(providers, { id: 'local-p', base_url: `${base}/other` }),
    err => err instanceof CmdError && err.code === 'INVALID_ARGUMENTS' && /重新填写 API 密钥/.test(err.message),
  );
  assert.equal(seenHeaders.length, beforeCount);

  // P1-6：base_url 带 /v1 时不拼出 /v1/v1/models，且同时发送 x-api-key 与 Bearer
  const v1Fetched = await fetchProviderModels(providers, { base_url: `${base}/anthropic/v1`, api_key: 'sk-v1' });
  assert.deepEqual(v1Fetched, { models: ['model-a', 'model-b'] });
  const lastHeaders = seenHeaders.at(-1)!;
  assert.equal(lastHeaders['x-api-key'], 'sk-v1');
  assert.equal(lastHeaders.authorization, 'Bearer sk-v1');
});

test('P1-1：account.create/update/fetch_models 的调用历史对 api_key 做指纹脱敏（含校验失败）', async t => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'test.sqlite');
  const store = openStore(dbPath);
  t.after(() => store.close());
  const secrets = openCredentialSecrets(dir);
  const turns = createTurns(store);
  const mailbox = createMailbox({ store, turns, redact: redactCredentialArgs(secrets) });
  const providers = openProviders(dir);
  const passwords = openPasswords(dir);
  await passwords.set('secret');
  const daemon = createDaemon({ auth: createAuth({ passwords }), mailbox });
  registerAccountCmds(daemon.register, providers, async () => {});
  const exec = (name: string, args: unknown, request_id?: string) =>
    daemon.catalog.execute({ name, arguments: args, ...(request_id ? { request_id } : {}) }, 'user:admin');

  const k1 = 'sk-plain-create-secret-111';
  const k2 = 'sk-plain-update-secret-222';
  const k3 = 'sk-plain-fetch-secret-333';
  const kFail = 'sk-TESTONLY-REDACTION-CREATE-FAIL-0000';

  const r1 = await exec('account.create', {
    id: 'redacted-p', name: 'Redacted', base_url: 'https://a.example', api_key: k1, models: ['m1'],
  }, 'req-create-1');
  assert.ok(!('error' in r1));
  // 相同参数重试命中幂等，不重复创建
  const r1Retry = await exec('account.create', {
    id: 'redacted-p', name: 'Redacted', base_url: 'https://a.example', api_key: k1, models: ['m1'],
  }, 'req-create-1');
  assert.ok(!('error' in r1Retry));

  const r2 = await exec('account.update', {
    id: 'redacted-p', base_url: 'https://b.example', api_key: k2,
  });
  assert.ok(!('error' in r2));

  // 校验失败的 create / fetch_models 也不得落库明文 api_key
  const rFailCreate = await exec('account.create', {
    id: 'claude', name: 'Bad', base_url: 'https://a.example', api_key: kFail, models: ['m1'],
  });
  assert.ok('error' in rFailCreate);
  const rFailFetch = await exec('account.fetch_models', {
    base_url: 'http://remote.example', api_key: k3,
  });
  assert.ok('error' in rFailFetch);

  const rawDb = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => rawDb.close());
  const rows = rawDb.prepare('SELECT cmd, body, replay FROM messages WHERE kind = ?').all('call') as Array<{ cmd: string; body: string; replay: string | null }>;
  assert.ok(rows.length >= 4);
  for (const row of rows) {
    const dump = `${row.body}\n${row.replay ?? ''}`;
    for (const secret of [k1, k2, k3, kFail]) {
      assert.ok(!dump.includes(secret), `plaintext secret leaked in ${row.cmd}: ${dump}`);
    }
    if (['account.create', 'account.update', 'account.fetch_models'].includes(row.cmd)) {
      const parsed = JSON.parse(row.body) as { arguments?: { api_key?: string } };
      assert.match(parsed.arguments?.api_key ?? '', /^hmac-sha256:/);
    }
  }
});

test('P1-2 & P1-6：update 变更 base_url 须提供新密钥；validateProviderBaseUrl 拒绝 query/hash 并规范化尾部斜杠', t => {
  const dir = tempDir(t);
  const providers = openProviders(dir);
  createProvider(providers, {
    id: 'p-url', name: 'P', base_url: 'https://a.example/anthropic/', api_key: 'sk-old', models: ['m1'],
  });
  const createdP = providers.repository.get('p-url');
  assert.ok(createdP && createdP.auth === 'api_key');
  assert.equal(createdP.base_url, 'https://a.example/anthropic');

  // 变更 base_url 但不提供新 api_key：拒绝
  assert.throws(
    () => updateProvider(providers, { id: 'p-url', base_url: 'https://evil.example/anthropic' }),
    err => err instanceof CmdError && err.code === 'INVALID_ARGUMENTS' && /新的 API 密钥/.test(err.message),
  );
  assert.throws(
    () => updateProvider(providers, { id: 'p-url', base_url: 'https://evil.example/anthropic', api_key: '   ' }),
    err => err instanceof CmdError && err.code === 'INVALID_ARGUMENTS',
  );

  // 同一地址（仅尾部斜杠不同）允许不重填密钥
  const same = updateProvider(providers, { id: 'p-url', base_url: 'https://a.example/anthropic/' });
  assert.equal(same.auth, 'api_key');
  assert.equal(same.base_url, 'https://a.example/anthropic');

  // 拒绝 query 与 hash
  for (const bad of ['https://a.example/v1?x=1', 'https://a.example/v1?', 'https://a.example/v1#frag', 'https://a.example/v1#']) {
    assert.throws(() => validateProviderBaseUrl(bad), err => err instanceof CmdError && err.code === 'INVALID_ARGUMENTS');
  }
});

test('P1-3：运行中轮次使用的提供商禁止删除，轮次结束后可删除', t => {
  const dir = tempDir(t);
  const store = openStore(join(dir, 'test.sqlite'));
  t.after(() => store.close());
  const turns = createTurns(store);
  const providers = openProviders(dir);
  createProvider(providers, {
    id: 'in-flight', name: 'InFlight', base_url: 'https://a.example', api_key: 'sk-1', models: ['m1'],
  });

  turns.begin('chat.ch1.local', 1, [], 'in-flight');
  assert.throws(
    () => deleteProvider(providers, 'in-flight', id => turns.activeProviderRefs(id)),
    err => err instanceof CmdError && err.used_by?.includes('运行中轮次 chat.ch1.local') === true,
  );
  assert.ok(providers.repository.get('in-flight'));

  turns.end('chat.ch1.local');
  assert.deepEqual(deleteProvider(providers, 'in-flight', id => turns.activeProviderRefs(id)), { id: 'in-flight', deleted: true });
  assert.equal(providers.repository.get('in-flight'), undefined);
});

test('P1-4：并发删除或修改配置后，过期的 account.check 结果不得复活或覆盖新配置', async t => {
  const dir = tempDir(t);
  const providers = openProviders(dir);
  createProvider(providers, {
    id: 'race-del', name: 'RaceDel', base_url: 'https://a.example', api_key: 'sk-a', models: ['m1'],
  });

  // 场景 A：检查进行中删除提供商，检查结束后不得复活
  let releaseDel!: () => void;
  const delPending = checkProvider(providers, 'race-del', () => new Promise<void>(r => { releaseDel = r; }));
  deleteProvider(providers, 'race-del');
  releaseDel();
  await delPending;
  assert.equal(providers.repository.get('race-del'), undefined);
  assert.equal(providers.keys.has('race-del'), false);

  // 场景 B：检查进行中更新了 base_url 和密钥，过期检查结束后不得覆盖 unchecked 状态
  createProvider(providers, {
    id: 'race-upd', name: 'RaceUpd', base_url: 'https://a.example', api_key: 'sk-a', models: ['m1'],
  });
  let releaseUpd!: () => void;
  const updPending = checkProvider(providers, 'race-upd', () => new Promise<void>(r => { releaseUpd = r; }));
  updateProvider(providers, { id: 'race-upd', base_url: 'https://b.example', api_key: 'sk-b' });
  releaseUpd();
  const res = await updPending;
  assert.equal(res.provider.status, 'unchecked');
  const raceUpd = providers.repository.get('race-upd');
  assert.ok(raceUpd && raceUpd.auth === 'api_key');
  assert.equal(raceUpd.status, 'unchecked');
  assert.equal(raceUpd.base_url, 'https://b.example');
  assert.equal(providers.keys.read('race-upd'), 'sk-b');
});

test('P1-5：删除提供商时清理其 CLI 会话映射，复用同 ID 重建不继承旧会话', t => {
  const dir = tempDir(t);
  const store = openStore(join(dir, 'test.sqlite'));
  t.after(() => store.close());
  const providers = openProviders(dir);
  createProvider(providers, {
    id: 'reuse-p', name: 'Reuse', base_url: 'https://a.example', api_key: 'sk-a', models: ['m1'],
  });
  store.providerSessions.set('chat.ch1.local', 'reuse-p', 'sess-1', 'ext-old-uuid');
  assert.equal(store.providerSessions.get('chat.ch1.local', 'reuse-p')?.external_id, 'ext-old-uuid');

  deleteProvider(providers, 'reuse-p', undefined, id => store.providerSessions.deleteByProvider(id));
  assert.equal(store.providerSessions.get('chat.ch1.local', 'reuse-p'), null);

  createProvider(providers, {
    id: 'reuse-p', name: 'Reuse New', base_url: 'https://b.example', api_key: 'sk-b', models: ['m2'],
  });
  assert.equal(store.providerSessions.get('chat.ch1.local', 'reuse-p'), null);
});

test('P1-7：创建、更新、删除在配置持久化失败时回滚密钥变更，保持一致可重试', t => {
  const dir = tempDir(t);
  const real = openProviders(dir);

  // createProvider：save 失败时删掉刚写的密钥
  const failCreate: typeof real = {
    keys: real.keys,
    repository: { ...real.repository, save() { throw new Error('disk full'); } },
  };
  assert.throws(
    () => createProvider(failCreate, { id: 'atomic-c', name: 'C', base_url: 'https://a.example', api_key: 'sk-c', models: ['m1'] }),
    /disk full/,
  );
  assert.equal(real.keys.has('atomic-c'), false);

  // updateProvider：save 失败时恢复旧密钥
  createProvider(real, { id: 'atomic-u', name: 'U', base_url: 'https://a.example', api_key: 'sk-old', models: ['m1'] });
  const failUpdate: typeof real = {
    keys: real.keys,
    repository: { ...real.repository, save() { throw new Error('disk full'); } },
  };
  assert.throws(
    () => updateProvider(failUpdate, { id: 'atomic-u', base_url: 'https://b.example', api_key: 'sk-new' }),
    /disk full/,
  );
  assert.equal(real.keys.read('atomic-u'), 'sk-old');
  const atomicU = real.repository.get('atomic-u');
  assert.ok(atomicU && atomicU.auth === 'api_key');
  assert.equal(atomicU.base_url, 'https://a.example');

  // deleteProvider：repository.delete 失败时恢复原密钥
  const failDelete: typeof real = {
    keys: real.keys,
    repository: { ...real.repository, delete() { throw new Error('io err'); } },
  };
  assert.throws(() => deleteProvider(failDelete, 'atomic-u'), /io err/);
  assert.equal(real.keys.read('atomic-u'), 'sk-old');
  assert.ok(real.repository.get('atomic-u'));
});

test('P1-6：claudeCheckRunner 规范化 /v1 并同时设置 ANTHROPIC_AUTH_TOKEN 与 ANTHROPIC_API_KEY', async t => {
  const dir = tempDir(t);
  const capture = join(dir, 'captured.json');
  const fakeBin = join(dir, 'fake-claude');
  writeFileSync(fakeBin, `#!/bin/sh
settings=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--settings" ]; then settings="$2"; shift 2; continue; fi
  shift
done
cp "$settings" "${capture}"
echo '{"is_error":false,"result":"OK"}'
`);
  chmodSync(fakeBin, 0o755);
  const run = claudeCheckRunner(fakeBin);
  await run({ base_url: 'https://api.example/anthropic/v1/', model: 'm1', key: 'sk-check-both' });
  const written = JSON.parse(readFileSync(capture, 'utf8')) as { env: Record<string, string> };
  assert.equal(written.env.ANTHROPIC_BASE_URL, 'https://api.example/anthropic');
  assert.equal(written.env.ANTHROPIC_AUTH_TOKEN, 'sk-check-both');
  assert.equal(written.env.ANTHROPIC_API_KEY, 'sk-check-both');
});

test('account.fetch_models：只读 risk=read、去重排序、支持 /models 路径、403/超时/超大响应脱敏报错、非 user 角色拒绝', async t => {
  const dir = tempDir(t);
  const store = openStore(join(dir, 'test.sqlite'));
  t.after(() => store.close());
  const secrets = openCredentialSecrets(dir);
  const turns = createTurns(store);
  const mailbox = createMailbox({ store, turns, redact: redactCredentialArgs(secrets) });
  const providers = openProviders(dir);
  const passwords = openPasswords(dir);
  await passwords.set('secret');
  const daemon = createDaemon({ auth: createAuth({ passwords }), mailbox });
  registerAccountCmds(daemon.register, providers, async () => {});

  assert.equal((daemon.catalog.describe('account.fetch_models', 'user:admin') as { risk?: string }).risk, 'read');
  assert.equal(daemon.catalog.discover({ query: 'account.fetch_models' }, 'w1.ch1.local').cmds.length, 0);
  const workerDenied = await daemon.catalog.execute({ name: 'account.fetch_models', arguments: { base_url: 'https://a.example', api_key: 'sk-x' } }, 'w1.ch1.local');
  assert.ok('error' in workerDenied && workerDenied.error.code === 'NOT_FOUND');

  const server = createServer((req, res) => {
    if (req.url === '/sorted/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'z-model' }, { id: 'a-model' }, { id: 'z-model' }, { id: 'm-model' }] }));
      return;
    }
    if (req.url === '/forbidden/v1/models') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden key' }));
      return;
    }
    if (req.url === '/slow/v1/models') {
      setTimeout(() => { res.writeHead(200).end('{}'); }, 300);
      return;
    }
    if (req.url === '/huge/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('x'.repeat(2048));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  const sorted = await fetchProviderModels(providers, { base_url: `${base}/sorted/models`, api_key: 'sk-probe-1' });
  assert.deepEqual(sorted, { models: ['a-model', 'm-model', 'z-model'] });

  await assert.rejects(
    fetchProviderModels(providers, { base_url: `${base}/forbidden`, api_key: 'sk-secret-403' }),
    err => err instanceof Error && /密钥无效或无权限/.test(err.message) && !err.message.includes('sk-secret-403'),
  );
  await assert.rejects(
    fetchProviderModels(providers, { base_url: `${base}/slow`, api_key: 'sk-secret-timeout' }, { timeoutMs: 40 }),
    err => err instanceof Error && /超时/.test(err.message) && !err.message.includes('sk-secret-timeout'),
  );
  await assert.rejects(
    fetchProviderModels(providers, { base_url: `${base}/huge`, api_key: 'sk-secret-huge' }, { maxBytes: 256 }),
    err => err instanceof Error && /响应过大/.test(err.message) && !err.message.includes('sk-secret-huge'),
  );
});


test('状态文件缓存只解析一次，保留 mtime 的等长外部改写也立即生效', t => {
  const file = join(tempDir(t), 'config.json');
  let parses = 0;
  const config = cachedStateFile(file, text => { parses++; return Number(text); }, () => 0);
  assert.equal(config.read(), 0);
  writeFileSync(file, '1');
  utimesSync(file, 1, 1);
  assert.equal(config.read(), 1);
  assert.equal(config.read(), 1);
  assert.equal(parses, 1);
  writeFileSync(file, '2');
  utimesSync(file, 1, 1);
  assert.equal(config.read(), 2);
  assert.equal(parses, 2);
});

test('P1-3 & P1-4：readBoundedText 异常归一、保存时规范化 /models 尾缀与 /v1/models 404 回退 /models', async t => {
  const dir = tempDir(t);
  const providers = openProviders(dir);

  // P1-4：createProvider / updateProvider 规范化 /v1/models -> /v1、/models -> 根地址
  const createdV1 = createProvider(providers, {
    id: 'norm-v1', name: 'Norm V1', base_url: 'https://api.example.com/v1/models/', api_key: 'sk-1', models: ['m1'],
  });
  assert.equal(createdV1.auth, 'api_key');
  assert.equal(createdV1.base_url, 'https://api.example.com/v1');

  const createdRoot = createProvider(providers, {
    id: 'norm-root', name: 'Norm Root', base_url: 'https://api.example.com/models', api_key: 'sk-2', models: ['m1'],
  });
  assert.equal(createdRoot.auth, 'api_key');
  assert.equal(createdRoot.base_url, 'https://api.example.com');

  const updated = updateProvider(providers, {
    id: 'norm-root', base_url: 'https://gateway.example.com/v1/models', api_key: 'sk-3',
  });
  assert.equal(updated.auth, 'api_key');
  assert.equal(updated.base_url, 'https://gateway.example.com/v1');

  // P1-4：不以 /v1 或 /models 结尾时，先请求 /v1/models，404 时回退 /models
  const seenUrls: string[] = [];
  const fallbackRes = await fetchProviderModels(
    providers,
    { base_url: 'https://compat.example.com/anthropic', api_key: 'sk-fb' },
    {
      fetch: async (input) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.endsWith('/v1/models')) return new Response('not found', { status: 404 });
        if (url.endsWith('/models')) {
          return new Response(JSON.stringify({ data: [{ id: 'fallback-b' }, { id: 'fallback-a' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('unexpected', { status: 500 });
      },
    },
  );
  assert.deepEqual(seenUrls, [
    'https://compat.example.com/anthropic/v1/models',
    'https://compat.example.com/anthropic/models',
  ]);
  assert.deepEqual(fallbackRes, { models: ['fallback-a', 'fallback-b'] });

  // 显式以 /v1 结尾时 404 不做多余回退
  const v1Urls: string[] = [];
  await assert.rejects(
    fetchProviderModels(
      providers,
      { base_url: 'https://compat.example.com/v1', api_key: 'sk-v1' },
      {
        fetch: async (input) => {
          v1Urls.push(String(input));
          return new Response('not found', { status: 404 });
        },
      },
    ),
    err => err instanceof CmdError && err.code === 'EXECUTION_FAILED' && /HTTP 404/.test(err.message),
  );
  assert.deepEqual(v1Urls, ['https://compat.example.com/v1/models']);

  // P1-3：响应体流读取超时 -> 超时 CmdError；普通流错误 -> 连不上 CmdError
  const makeFailingStreamResponse = (err: Error) => new Response(new ReadableStream({
    pull(controller) { controller.error(err); },
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  await assert.rejects(
    fetchProviderModels(
      providers,
      { base_url: 'https://stream.example.com', api_key: 'sk-timeout-stream' },
      {
        fetch: async () => makeFailingStreamResponse(new DOMException('timed out', 'TimeoutError')),
      },
    ),
    err => err instanceof CmdError && err.code === 'EXECUTION_FAILED' && err.message === '读取模型超时，请检查接口地址',
  );

  await assert.rejects(
    fetchProviderModels(
      providers,
      { base_url: 'https://stream.example.com', api_key: 'sk-reset-stream' },
      {
        fetch: async () => makeFailingStreamResponse(new TypeError('socket hang up')),
      },
    ),
    err => err instanceof CmdError && err.code === 'EXECUTION_FAILED' && err.message === '连不上这个地址',
  );
});

test('account.update 持久化后触发 onModelsChanged 钩子，校验失败时不触发', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-provider-hook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const providers = openProviders(dir);
  createProvider(providers, {
    id: 'p1',
    name: 'P1',
    base_url: 'https://api.example.com',
    api_key: 'sk-test-123456',
    models: ['m1', 'm2'],
    disabled_models: ['m1'],
  });
  const changed: string[] = [];
  const cmds = new Map<string, (args: unknown) => unknown>();
  registerAccountCmds(
    entry => { cmds.set(entry.name, args => entry.execute(entry.schema.parse(args), {} as never)); },
    providers,
    async () => {},
    { onModelsChanged: id => changed.push(id) },
  );
  cmds.get('account.update')!({ id: 'p1', disabled_models: [] });
  assert.deepEqual(changed, ['p1']);
  assert.throws(() => cmds.get('account.update')!({ id: 'missing', disabled_models: [] }));
  assert.deepEqual(changed, ['p1']);
});

test('提供商级 enabled：旧记录默认 true，CLI 与第三方切换保留 disabled_models 且触发 onModelsChanged，禁用时 checkProvider 跳过外部调用原样返回', async t => {
  const { file, state, providers } = fixture(t);
  // 旧文件不带 enabled 字段，读取时补全为 true
  writeFileSync(join(state, 'ai-providers.json'), JSON.stringify({
    providers: [
      { id: 'legacy', name: 'Legacy', api: 'anthropic', base_url: 'https://legacy.example', models: ['m1', 'm2'], disabled_models: ['m2'], default_model: 'm1', status: 'available', checked_at: null, error: null },
      { id: 'agy', name: 'Antigravity', runtime: 'agy', api: 'cloud_code', auth: 'google', models: ['g1', 'g2'], disabled_models: ['g2'], default_model: 'g1', status: 'available', checked_at: null, error: null },
    ],
  }), { mode: 0o600 });
  const reopened = openProviders(state);
  assert.equal(reopened.repository.get('legacy')?.enabled, true);
  assert.equal(listProviders(reopened).find(p => p.id === 'legacy')?.enabled, true);

  const changed: string[] = [];
  const cmds = new Map<string, (args: unknown) => unknown>();
  registerAccountCmds(
    entry => { cmds.set(entry.name, args => entry.execute(entry.schema.parse(args), {} as never)); },
    reopened,
    async () => { throw new Error('should not run check on disabled provider'); },
    { onModelsChanged: id => changed.push(id) },
  );

  // 第三方切换 enabled 保留 disabled_models，且不改变列表顺序
  assert.deepEqual(listProviders(reopened).map(p => p.id), ['legacy', 'agy']);
  const apiOff = cmds.get('account.update')!({ id: 'legacy', enabled: false }) as { enabled: boolean; disabled_models: string[] };
  assert.equal(apiOff.enabled, false);
  assert.deepEqual(apiOff.disabled_models, ['m2']);
  assert.deepEqual(changed, ['legacy']);
  assert.deepEqual(listProviders(reopened).map(p => p.id), ['legacy', 'agy']);
  const apiOnAgain = cmds.get('account.update')!({ id: 'legacy', enabled: true }) as { enabled: boolean };
  assert.equal(apiOnAgain.enabled, true);
  assert.deepEqual(listProviders(reopened).map(p => p.id), ['legacy', 'agy']);
  cmds.get('account.update')!({ id: 'legacy', enabled: false });
  assert.deepEqual(listProviders(reopened).map(p => p.id), ['legacy', 'agy']);
  changed.splice(1);
  // 禁用态跳过 account.check 外部调用并原样返回当前视图
  let ran = false;
  const skipped = await checkProvider(reopened, 'legacy', async () => { ran = true; });
  assert.equal(ran, false);
  assert.equal(skipped.duration_ms, 0);
  assert.equal(skipped.provider.id, 'legacy');
  assert.equal(skipped.provider.enabled, false);
  assert.equal(skipped.provider.status, 'available');

  // 重复导入保留 enabled: false
  importProvider(reopened, { id: 'legacy', name: 'Legacy', file });
  assert.equal(reopened.repository.get('legacy')?.enabled, false);

  // CLI 切换 enabled 保留 disabled_models，改 disabled_models 保留 enabled
  const cliOff = cmds.get('account.update')!({ id: 'agy', enabled: false }) as { enabled: boolean; disabled_models: string[] };
  assert.equal(cliOff.enabled, false);
  assert.deepEqual(cliOff.disabled_models, ['g2']);
  const cliDisabledEdit = cmds.get('account.update')!({ id: 'agy', disabled_models: ['g1'] }) as { enabled: boolean; disabled_models: string[] };
  assert.equal(cliDisabledEdit.enabled, false);
  assert.deepEqual(cliDisabledEdit.disabled_models, ['g1']);
  const cliOn = cmds.get('account.update')!({ id: 'agy', enabled: true }) as { enabled: boolean; disabled_models: string[] };
  assert.equal(cliOn.enabled, true);
  assert.deepEqual(cliOn.disabled_models, ['g1']);
  assert.deepEqual(changed, ['legacy', 'agy', 'agy', 'agy']);
});

test('discoverHostProviders：禁用跳过零探测；启动跳过 agy models 保留历史或首次 unchecked；持久化脱敏 error 并在成功时清零', async t => {
  const { providers } = fixture(t);
  const host = fakeHost(t, ['claude', 'codex', 'agy']);
  const invoked: Array<{ bin: string; args: string[] }> = [];

  // 1) 首次启动发现：agy 仅跑 --version，不调用 agy models，记录为 unchecked + 默认清单
  const firstBoot = await discoverHostProviders(providers, { trigger: 'startup' }, {
    ...host,
    run: async (bin, args) => {
      invoked.push({ bin, args });
      if (args[0] === '--version') return { code: 0, stdout: '1.5.28', stderr: '' };
      return { code: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: '' };
    },
  });
  const agyFirst = firstBoot.find(p => p.id === 'agy')!;
  assert.equal(agyFirst.status, 'unchecked');
  assert.equal(agyFirst.cli_version, '1.5.28');
  assert.equal(agyFirst.checked_at, null);
  assert.equal(agyFirst.error, null);
  assert.ok(agyFirst.models.length > 0);
  assert.ok(!invoked.some(c => c.bin.endsWith('/agy') && c.args[0] === 'models'));

  // 2) 手动刷新：agy 超时写入脱敏 error: 'probe_timeout'（不含原始 stderr）
  const secret = 'ya29-super-secret-token';
  const [timedOut] = await discoverHostProviders(providers, { id: 'agy', trigger: 'manual' }, {
    ...host,
    run: async (_bin, args) => args[0] === '--version'
      ? { code: 0, stdout: '1.5.28', stderr: '' }
      : { code: null, stdout: '', stderr: secret, timedOut: true },
  });
  assert.equal(timedOut.status, 'unavailable');
  assert.equal(timedOut.error, 'probe_timeout');
  assert.ok(!JSON.stringify(timedOut).includes(secret));

  // 3) 再次启动发现：已有 agy 保留原 status/models/default_model/error/checked_at，仅更新 cli_version
  invoked.length = 0;
  const savedCheckedAt = timedOut.checked_at;
  const [secondBootAgy] = await discoverHostProviders(providers, { id: 'agy', trigger: 'startup' }, {
    ...host,
    run: async (bin, args) => {
      invoked.push({ bin, args });
      return { code: 0, stdout: '1.5.29', stderr: '' };
    },
  });
  assert.equal(secondBootAgy.status, 'unavailable');
  assert.equal(secondBootAgy.error, 'probe_timeout');
  assert.equal(secondBootAgy.checked_at, savedCheckedAt);
  assert.equal(secondBootAgy.cli_version, '1.5.29');
  assert.deepEqual(invoked.map(c => c.args), [['--version']]);

  // 4) 手动刷新成功：清除 error: null 并更新模型
  const [recovered] = await discoverHostProviders(providers, { id: 'agy', trigger: 'manual' }, {
    ...host,
    run: async (_bin, args) => args[0] === '--version'
      ? { code: 0, stdout: '1.5.29', stderr: '' }
      : { code: 0, stdout: 'gemini-fresh-high\n', stderr: '' },
  });
  assert.equal(recovered.status, 'available');
  assert.equal(recovered.error, null);
  assert.deepEqual(recovered.models, ['gemini-fresh-high']);

  // 5) 禁用 agy 后：全量刷新与单项刷新均零探测，原样返回
  updateProvider(providers, { id: 'agy', enabled: false });
  invoked.length = 0;
  const globalAfterDisable = await discoverHostProviders(providers, {}, {
    ...host,
    run: async (bin, args) => {
      invoked.push({ bin, args });
      if (bin.endsWith('/agy')) throw new Error('disabled agy must not be probed');
      return { code: 0, stdout: args[0] === '--version' ? '2.0.0' : JSON.stringify({ loggedIn: true }), stderr: '' };
    },
  });
  assert.ok(!invoked.some(c => c.bin.endsWith('/agy')));
  assert.equal(globalAfterDisable.find(p => p.id === 'agy')?.enabled, false);
  assert.deepEqual(globalAfterDisable.find(p => p.id === 'agy')?.models, ['gemini-fresh-high']);

  invoked.length = 0;
  const [singleAfterDisable] = await discoverHostProviders(providers, { id: 'agy' }, {
    ...host,
    run: async (bin, args) => {
      invoked.push({ bin, args });
      throw new Error('disabled agy must not be probed');
    },
  });
  assert.deepEqual(invoked, []);
  assert.equal(singleAfterDisable.enabled, false);
  assert.equal(singleAfterDisable.status, 'available');
});

test('account.discover 刷新 CLI 版本与 Codex 模型：兼容缺 models_source 的旧记录、不降级覆盖、跨临时消失保留 model_capabilities', async t => {
  const { providers, state } = fixture(t);
  const host = fakeHost(t, ['codex']);
  const codexHome = join(host.home, '.codex');
  let version = '0.119.0';
  let discoveredModels: string[] | null = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-astra'];
  let discoveredCallbacks = 0;

  // 预存缺 models_source 的旧 Codex 记录（含 disabled_models 与 model_capabilities，以及不在静态新列表里的旧模型）
  providers.repository.save({
    id: 'codex', name: 'Codex', runtime: 'codex', api: 'responses', auth: 'chatgpt',
    cli_version: '0.110.0',
    models: ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-luna'],
    default_model: 'gpt-6-astra',
    disabled_models: ['gpt-6.2-sol'],
    model_capabilities: {
      'gpt-6-astra': { agent: true },
      'gpt-5.6-luna': { agent: false },
    },
    status: 'available', checked_at: null, error: null,
  });

  const run = async (_bin: string, args: string[]) => args[0] === '--version'
    ? { code: 0, stdout: `codex-cli ${version}\n`, stderr: '' }
    : { code: 0, stdout: 'Logged in', stderr: '' };

  // 1) 启动阶段无 models_cache.json（static fallback）：不得用静态清单覆盖/删掉旧记录中的模型（保留 gpt-5.6-sol）
  const [bootNoCache] = await discoverHostProviders(providers, { id: 'codex', trigger: 'startup' }, {
    ...host, codexHome, run,
    probeCodexModels: async () => { throw new Error('startup must not invoke codex app-server'); },
  });
  assert.deepEqual(bootNoCache.models, ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-luna']);
  assert.equal(bootNoCache.models_source, undefined);

  // 2) 启动阶段存在本地 models_cache.json：对缺 models_source 的旧 Codex 记录直接升级，但不误标为 discovered
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, 'models_cache.json'), JSON.stringify({
    models: [
      { slug: 'gpt-6.3-astra', priority: 1, visibility: 'list' },
      { slug: 'gpt-6-astra', priority: 2, visibility: 'list' },
    ],
  }));
  const [bootWithCache] = await discoverHostProviders(providers, { id: 'codex', trigger: 'startup' }, {
    ...host, codexHome, run,
    probeCodexModels: async () => { throw new Error('startup must not invoke codex app-server'); },
  });
  assert.deepEqual(bootWithCache.models, ['gpt-6.3-astra', 'gpt-6-astra']);
  assert.equal(bootWithCache.models_source, 'default');
  // 即使 gpt-5.6-luna 暂时消失，持久化中的 model_capabilities 仍保留且可正常重读
  assert.equal(bootWithCache.model_capabilities['gpt-5.6-luna'], undefined);
  assert.deepEqual(providers.repository.get('codex')?.model_capabilities?.['gpt-5.6-luna'], { agent: false });
  assert.deepEqual(openProviders(state).repository.get('codex')?.model_capabilities?.['gpt-5.6-luna'], { agent: false });

  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(tempDir(t)) }) });
  registerHostDiscoveryCmd(daemon.register, providers, {
    ...host, codexHome, run,
    probeCodexModels: async () => discoveredModels,
    onDiscovered: () => { discoveredCallbacks++; },
  });

  const runDiscover = async () => {
    const res = await daemon.catalog.execute({ name: 'account.discover', arguments: { id: 'codex' } }, 'user:admin');
    assert.ok(!('error' in res), JSON.stringify(res));
    return (res.result as ReturnType<typeof listProviders>)[0];
  };

  // 3) 手动刷新走实时 RPC：更新 cli_version 与模型列表，models_source 标记为 discovered，保留原 default_model、disabled_models 与能力声明
  const first = await runDiscover();
  assert.equal(discoveredCallbacks, 1);
  assert.equal(first.cli_version, '0.119.0');
  assert.deepEqual(first.models, ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-astra']);
  assert.equal(first.models_source, 'discovered');
  assert.equal(first.default_model, 'gpt-6-astra');
  assert.deepEqual(first.disabled_models, ['gpt-6.2-sol']);
  assert.deepEqual(first.model_capabilities['gpt-6-astra'], { agent: true });
  assert.deepEqual(providers.repository.get('codex')?.model_capabilities?.['gpt-5.6-luna'], { agent: false });

  // 4) 后续启动（仅读过期缓存）与手动刷新瞬时 RPC 失败回退过期缓存：均不得降级覆盖已 discovered 的模型列表，但仍刷新 cli_version
  writeFileSync(join(codexHome, 'models_cache.json'), JSON.stringify({
    models: [{ slug: 'gpt-stale-cache', priority: 1, visibility: 'list' }],
  }));
  version = '0.120.0';
  const [startupStaleCache] = await discoverHostProviders(providers, { id: 'codex', trigger: 'startup' }, {
    ...host, codexHome, run,
    probeCodexModels: async () => { throw new Error('startup must not invoke codex app-server'); },
  });
  assert.equal(startupStaleCache.cli_version, '0.120.0');
  assert.deepEqual(startupStaleCache.models, ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-astra']);
  assert.equal(startupStaleCache.models_source, 'discovered');

  version = '0.121.0';
  discoveredModels = null;
  const transient = await runDiscover();
  assert.equal(discoveredCallbacks, 2);
  assert.equal(transient.cli_version, '0.121.0');
  assert.deepEqual(transient.models, ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-astra']);
  assert.equal(transient.models_source, 'discovered');

  // 5) 原默认模型下线时优先选第一个未禁用模型；且暂时消失的 gpt-5.6-luna 重新出现后仍保留其 agent: false 能力声明
  discoveredModels = ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-5.6-luna'];
  const shifted = await runDiscover();
  assert.equal(shifted.default_model, 'gpt-6.3-astra');
  assert.deepEqual(shifted.disabled_models, ['gpt-6.2-sol']);
  assert.deepEqual(shifted.model_capabilities['gpt-5.6-luna'], { agent: false });

  // 6) models_source 为 default 的旧 Codex 记录在无缓存启动时不缩小模型列表；显式 manual 记录不被 RPC 覆盖
  providers.repository.save({
    id: 'codex', name: 'Codex', runtime: 'codex', api: 'responses', auth: 'chatgpt',
    models: ['gpt-6-astra', 'gpt-5.6-sol'],
    default_model: 'gpt-6-astra',
    models_source: 'default',
    status: 'available', checked_at: null, error: null,
  });
  const emptyCodexHome = join(host.home, '.codex-empty');
  const [defaultNoCache] = await discoverHostProviders(providers, { id: 'codex', trigger: 'startup' }, {
    ...host, codexHome: emptyCodexHome, run,
  });
  assert.deepEqual(defaultNoCache.models, ['gpt-6-astra', 'gpt-5.6-sol']);
  assert.equal(defaultNoCache.models_source, 'default');

  providers.repository.save({
    id: 'codex', name: 'Codex', runtime: 'codex', api: 'responses', auth: 'chatgpt',
    models: ['my-manual-codex'],
    default_model: 'my-manual-codex',
    models_source: 'manual',
    status: 'available', checked_at: null, error: null,
  });
  const [manualKept] = await discoverHostProviders(providers, { id: 'codex', trigger: 'manual' }, {
    ...host, codexHome, run,
    probeCodexModels: async () => ['gpt-6.3-astra'],
  });
  assert.deepEqual(manualKept.models, ['my-manual-codex']);
  assert.equal(manualKept.models_source, 'manual');
});

test('checkProvider 失败脱敏暴露 error 并记录单条脱敏 ERROR 日志', async t => {
  const dir = tempDir(t);
  const providers = openProviders(dir);
  const secretKey = 'sk-opencode-live-secret-999';
  createProvider(providers, {
    id: 'opencode-go',
    name: 'OpenCode Go',
    base_url: 'https://opencode.example/anthropic',
    api_key: secretKey,
    models: ['glm-5.3-flash', 'glm-5.4'],
    disabled_models: ['glm-5.4'],
    default_model: 'glm-5.3-flash',
  });

  const logs: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  t.after(() => { console.error = origError; });

  const res = await checkProvider(providers, 'opencode-go', async () => {
    throw new Error(
      `HTTP 403 Model access is disabled for glm-5.3-flash at https://opencode.example/v1/messages?api_key=leak-query&sig=1 ` +
      `Authorization: Bearer tok-bearer-secret x-api-key: ${secretKey} other=sk-other-secret-777`,
    );
  });

  assert.equal(res.provider.status, 'unavailable');
  assert.ok(res.provider.error);
  assert.match(res.provider.error, /HTTP 403 Model access is disabled for glm-5\.3-flash/);
  assert.doesNotMatch(res.provider.error, /sk-opencode-live-secret-999|tok-bearer-secret|sk-other-secret-777|leak-query|sig=1/);
  assert.match(res.provider.error, /https:\/\/opencode\.example\/v1\/messages\b/);

  // 只记录一条脱敏 ERROR 日志，包含 id/name/api/model 与失败摘要且不含凭据或查询参数
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^\[ERROR\] ai-provider check failed id=opencode-go name="OpenCode Go" api=anthropic model=glm-5\.3-flash reason=/);
  assert.doesNotMatch(logs[0], /sk-opencode-live-secret-999|tok-bearer-secret|sk-other-secret-777|leak-query|sig=1/);

  // 空 key 传入 sanitizeProviderError 不破坏文本
  assert.equal(sanitizeProviderError('403 forbidden for model-a', ''), '403 forbidden for model-a');
});

test('checkProvider 多模型 403/404 自动顺延尝试下一个启用模型，401 立即中止，全部失败保留模型名', async t => {
  const dir = tempDir(t);
  const providers = openProviders(dir);

  // 1) 默认模型 403 时自动尝试下一个启用模型，成功后更新 default_model 并标记 available
  createProvider(providers, {
    id: 'fb-403',
    name: 'Fallback 403',
    base_url: 'https://fb.example/anthropic',
    api_key: 'sk-fb-secret',
    models: ['glm-5.3-flash', 'glm-off', 'glm-5.4'],
    disabled_models: ['glm-off'],
    default_model: 'glm-5.3-flash',
  });
  const tried403: string[] = [];
  const res403 = await checkProvider(providers, 'fb-403', async p => {
    tried403.push(p.model);
    if (p.model === 'glm-5.3-flash') {
      throw new Error('403 Model glm-5.3-flash is not enabled for this workspace');
    }
  });
  assert.deepEqual(tried403, ['glm-5.3-flash', 'glm-5.4']);
  assert.equal(res403.provider.status, 'available');
  assert.equal(res403.provider.error, null);
  assert.equal(res403.provider.default_model, 'glm-5.4');

  // 2) 401 鉴权失败立即停止，不再顺延尝试其他模型
  createProvider(providers, {
    id: 'stop-401',
    name: 'Stop 401',
    base_url: 'https://auth.example/v1',
    api_key: 'sk-bad-secret',
    models: ['m1', 'm2', 'm3'],
    default_model: 'm1',
  });
  const tried401: string[] = [];
  const res401 = await checkProvider(providers, 'stop-401', async p => {
    tried401.push(p.model);
    throw new Error('OpenAI 兼容接口请求失败（HTTP 401）：invalid api key');
  });
  assert.deepEqual(tried401, ['m1']);
  assert.equal(res401.provider.status, 'unavailable');
  assert.equal(res401.provider.default_model, 'm1');
  assert.match(res401.provider.error ?? '', /HTTP 401/);

  // 3) 404 最多顺延尝试 3 个启用模型，全部失败后标记 unavailable 并保留失败模型名
  createProvider(providers, {
    id: 'cap-404',
    name: 'Cap 404',
    base_url: 'https://cap.example/v1',
    api_key: 'sk-cap-secret',
    models: ['m1', 'm2', 'm3', 'm4'],
    default_model: 'm1',
  });
  const tried404: string[] = [];
  const res404 = await checkProvider(providers, 'cap-404', async p => {
    tried404.push(p.model);
    throw new Error('OpenAI 兼容接口请求失败（HTTP 404）');
  });
  assert.deepEqual(tried404, ['m1', 'm2', 'm3']);
  assert.equal(res404.provider.status, 'unavailable');
  assert.match(res404.provider.error ?? '', /m3.*HTTP 404/);
});

test('fetchProviderModels：/anthropic 地址连续 404 时回退至同源父路径 /v1/models 与 /models，401/403 立即终止', async t => {
  const dir = tempDir(t);
  const providers = openProviders(dir);

  // 1) https://api.deepseek.com/anthropic -> /anthropic/v1/models (404) -> /anthropic/models (404) -> /v1/models (200)
  const seenV1: string[] = [];
  const resV1 = await fetchProviderModels(
    providers,
    { base_url: 'https://api.deepseek.com/anthropic', api_key: 'sk-ds-test' },
    {
      fetch: async input => {
        const url = String(input);
        seenV1.push(url);
        if (url === 'https://api.deepseek.com/v1/models') {
          return new Response(JSON.stringify({ data: [{ id: 'deepseek-reasoner' }, { id: 'deepseek-chat' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('not found', { status: 404 });
      },
    },
  );
  assert.deepEqual(seenV1, [
    'https://api.deepseek.com/anthropic/v1/models',
    'https://api.deepseek.com/anthropic/models',
    'https://api.deepseek.com/v1/models',
  ]);
  assert.deepEqual(resV1, { models: ['deepseek-chat', 'deepseek-reasoner'] });

  // 2) 父路径 /v1/models 也 404 时再试父路径 /models（大小写不敏感 /Anthropic/）
  const seenRoot: string[] = [];
  const resRoot = await fetchProviderModels(
    providers,
    { base_url: 'https://gateway.example.com/proxy/Anthropic/', api_key: 'sk-ds-test-2' },
    {
      fetch: async input => {
        const url = String(input);
        seenRoot.push(url);
        if (url === 'https://gateway.example.com/proxy/models') {
          return new Response(JSON.stringify({ data: [{ id: 'deepseek-chat' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('not found', { status: 404 });
      },
    },
  );
  assert.deepEqual(seenRoot, [
    'https://gateway.example.com/proxy/Anthropic/v1/models',
    'https://gateway.example.com/proxy/Anthropic/models',
    'https://gateway.example.com/proxy/v1/models',
    'https://gateway.example.com/proxy/models',
  ]);
  assert.deepEqual(resRoot, { models: ['deepseek-chat'] });

  // 3) 401/403 立即停止，不继续尝试回退路径
  for (const status of [401, 403]) {
    const seenAuth: string[] = [];
    await assert.rejects(
      fetchProviderModels(
        providers,
        { base_url: 'https://api.deepseek.com/anthropic', api_key: 'sk-bad-auth' },
        {
          fetch: async input => {
            seenAuth.push(String(input));
            return new Response('denied', { status });
          },
        },
      ),
      err => err instanceof CmdError && err.code === 'EXECUTION_FAILED' && /密钥无效或无权限/.test(err.message),
    );
    assert.deepEqual(seenAuth, ['https://api.deepseek.com/anthropic/v1/models']);
  }
});

test('checkProvider 同步发现模型：保留手动别名与已勾选禁用筛选，/models 404 不影响连通性通过', async t => {
  const dir = tempDir(t);
  const providers = openProviders(dir);

  // 1) 已有 disabled_models（用户精简过列表）：新发现模型追加到 models 且默认纳入 disabled_models，不破坏原勾选与手动别名
  createProvider(providers, {
    id: 'curated',
    name: 'Curated',
    base_url: 'https://api.deepseek.com/anthropic',
    api_key: 'sk-curated',
    models: ['deepseek-chat', 'deepseek-flash[1m]', 'deepseek-old'],
    disabled_models: ['deepseek-old'],
    default_model: 'deepseek-chat',
  });
  const changed: string[] = [];
  const resCurated = await checkProvider(providers, 'curated', async () => {}, undefined, {
    onModelsChanged: id => changed.push(id),
    fetch: async input => {
      const url = String(input);
      if (url === 'https://api.deepseek.com/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }, { id: 'deepseek-v4' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    },
  });
  assert.equal(resCurated.provider.status, 'available');
  assert.equal(resCurated.added_models, 2);
  assert.deepEqual(resCurated.provider.models, ['deepseek-chat', 'deepseek-flash[1m]', 'deepseek-old', 'deepseek-reasoner', 'deepseek-v4']);
  assert.deepEqual(resCurated.provider.disabled_models, ['deepseek-old', 'deepseek-reasoner', 'deepseek-v4']);
  assert.equal(resCurated.provider.default_model, 'deepseek-chat');
  assert.deepEqual(changed, ['curated']);

  // 2) 未精简（disabled_models 为空）：新发现模型直接保持启用
  createProvider(providers, {
    id: 'open-all',
    name: 'OpenAll',
    base_url: 'https://relay.example/v1',
    api_key: 'sk-open-all',
    models: ['m1'],
    default_model: 'm1',
  });
  const resOpen = await checkProvider(providers, 'open-all', async () => {}, undefined, {
    fetch: async () => new Response(JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  });
  assert.equal(resOpen.provider.status, 'available');
  assert.equal(resOpen.added_models, 1);
  assert.deepEqual(resOpen.provider.models, ['m1', 'm2']);
  assert.deepEqual(resOpen.provider.disabled_models, []);

  // 3) 中转不支持 /models（返回 404）：保留原有模型列表且连通性检查照常通过
  createProvider(providers, {
    id: 'no-models-ep',
    name: 'NoModels',
    base_url: 'https://relay.example/v1',
    api_key: 'sk-no-models',
    models: ['manual-m1'],
    default_model: 'manual-m1',
  });
  const resFallback = await checkProvider(providers, 'no-models-ep', async () => {}, undefined, {
    fetch: async () => new Response('not found', { status: 404 }),
  });
  assert.equal(resFallback.provider.status, 'available');
  assert.equal(resFallback.added_models, 0);
  assert.deepEqual(resFallback.provider.models, ['manual-m1']);
});

test('结构化 model_capabilities：创建/更新增量合并与清除、CLI 自动探测且刷新保留管理员手工覆写', async t => {
  const dir = tempDir(t);
  const providers = openProviders(dir);

  // 1) 第三方提供商：支持在 create/update 上配置 web_search 与 image_generation，默认未声明时不输出冗余键
  const created = createProvider(providers, {
    id: 'custom-caps',
    name: 'Custom Caps',
    base_url: 'https://caps.example/v1',
    api_key: 'sk-caps-1',
    models: ['m-default', 'm-rich'],
    default_model: 'm-default',
    model_capabilities: {
      'm-rich': { web_search: true, image_generation: true },
    },
  });
  assert.deepEqual(created.model_capabilities['m-default'], { agent: null });
  assert.deepEqual(created.model_capabilities['m-rich'], { agent: null, web_search: true, image_generation: true });

  // 增量更新只改单个字段，保留同模型其他能力；传 null 清除显式覆盖
  const updated = updateProvider(providers, {
    id: 'custom-caps',
    model_capabilities: {
      'm-rich': { web_search: false },
      'm-default': { agent: false, web_search: true },
    },
  });
  assert.deepEqual(updated.model_capabilities['m-rich'], { agent: null, web_search: false, image_generation: true });
  assert.deepEqual(updated.model_capabilities['m-default'], { agent: false, web_search: true });

  const cleared = updateProvider(providers, {
    id: 'custom-caps',
    model_capabilities: { 'm-rich': { image_generation: null } },
  });
  assert.deepEqual(cleared.model_capabilities['m-rich'], { agent: null, web_search: false });

  // 2) 宿主机 CLI 自动探测填充 true 能力，但管理员显式改过的 false 跨刷新保留，新增模型仍继承探测值
  const host = fakeHost(t, ['claude', 'codex', 'agy']);
  let codexModels = ['gpt-6.3-astra', 'gpt-6.2-sol'];
  const run = async (bin: string, args: string[]) => {
    if (args[0] === '--version') return { code: 0, stdout: '1.0.0\n', stderr: '' };
    if (bin.endsWith('/claude')) return { code: 0, stdout: '{"loggedIn":true}', stderr: '' };
    if (bin.endsWith('/codex') && args[0] === 'login') return { code: 0, stdout: 'Logged in', stderr: '' };
    if (bin.endsWith('/agy')) return { code: 0, stdout: 'Signed in', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const discovered = await discoverHostProviders(providers, { trigger: 'manual' }, {
    ...host,
    run,
    probeCodexModels: async () => codexModels,
    probeCodexCapabilities: async () => ({ web_search: true, image_generation: true }),
  });
  const claude = discovered.find(p => p.id === 'claude')!;
  const codex = discovered.find(p => p.id === 'codex')!;
  const agy = discovered.find(p => p.id === 'agy')!;
  assert.equal(claude.model_capabilities[claude.models[0]].web_search, true);
  assert.equal(claude.model_capabilities[claude.models[0]].image_generation, undefined);
  assert.equal(codex.model_capabilities['gpt-6.3-astra'].web_search, true);
  assert.equal(codex.model_capabilities['gpt-6.3-astra'].image_generation, true);
  assert.equal(agy.model_capabilities[agy.models[0]].web_search, undefined);
  assert.equal(agy.model_capabilities[agy.models[0]].image_generation, undefined);

  // 管理员手动关闭 gpt-6.3-astra 的生图、开启 agy 某模型的联网
  updateProvider(providers, { id: 'codex', model_capabilities: { 'gpt-6.3-astra': { image_generation: false } } });
  updateProvider(providers, { id: 'agy', model_capabilities: { [agy.models[0]]: { web_search: true } } });

  // 再次刷新且 Codex 发现一个新模型：已有模型的管理员覆写保留，新模型自动继承探测能力
  codexModels = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.4-new'];
  const refreshed = await discoverHostProviders(providers, { trigger: 'manual' }, {
    ...host,
    run,
    probeCodexModels: async () => codexModels,
    probeCodexCapabilities: async () => ({ web_search: true, image_generation: true }),
  });
  const codex2 = refreshed.find(p => p.id === 'codex')!;
  const agy2 = refreshed.find(p => p.id === 'agy')!;
  assert.equal(codex2.model_capabilities['gpt-6.3-astra'].web_search, true);
  assert.equal(codex2.model_capabilities['gpt-6.3-astra'].image_generation, false);
  assert.equal(codex2.model_capabilities['gpt-6.4-new'].web_search, true);
  assert.equal(codex2.model_capabilities['gpt-6.4-new'].image_generation, true);
  assert.equal(agy2.model_capabilities[agy.models[0]].web_search, true);
  assert.equal('detected_capabilities' in codex2, false);

  // 3) 宿主关闭生图后再次探测返回 false：未覆写的模型自动撤回为 false，手工显式开启的模型继续保留覆写
  updateProvider(providers, { id: 'codex', model_capabilities: { 'gpt-6.2-sol': { image_generation: true } } });
  const retracted = await discoverHostProviders(providers, { trigger: 'manual' }, {
    ...host,
    run,
    probeCodexModels: async () => codexModels,
    probeCodexCapabilities: async () => ({ web_search: true, image_generation: false }),
  });
  const codex3 = retracted.find(p => p.id === 'codex')!;
  assert.equal(codex3.model_capabilities['gpt-6.4-new'].web_search, true);
  assert.equal(codex3.model_capabilities['gpt-6.4-new'].image_generation, false);
  assert.equal(codex3.model_capabilities['gpt-6.2-sol'].image_generation, true);

  // 清除人工覆盖（null）后回退到最新自动探测的 false
  const clearedCodex = updateProvider(providers, {
    id: 'codex',
    model_capabilities: { 'gpt-6.2-sol': { image_generation: null } },
  });
  assert.equal(clearedCodex.model_capabilities['gpt-6.2-sol'].image_generation, false);

  // 探测失败（返回 null）时保留上次自动探测的能力，不误清空
  const failedProbe = await discoverHostProviders(providers, { trigger: 'manual' }, {
    ...host,
    run,
    probeCodexModels: async () => codexModels,
    probeCodexCapabilities: async () => null,
  });
  const codex4 = failedProbe.find(p => p.id === 'codex')!;
  assert.equal(codex4.model_capabilities['gpt-6.4-new'].web_search, true);
  assert.equal(codex4.model_capabilities['gpt-6.4-new'].image_generation, false);
});
