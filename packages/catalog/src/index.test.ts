import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { CmdError, createCatalog } from './index.ts';

const me = 'main.ch1.local';

function setup() {
  const catalog = createCatalog();
  const calls: unknown[] = [];
  catalog.register({
    name: 'shell.exec',
    description: 'Run a shell command.\nReturns stdout.',
    schema: z.strictObject({ command: z.string() }),
    execute: async a => { calls.push(a); return { stdout: `ran ${a.command}` }; },
  });
  catalog.register({ name: 'shell.close', description: 'Close a shell session.', schema: z.strictObject({}), execute: () => ({}) });
  catalog.register({ name: 'artifact.save', description: 'Save an artifact.', schema: z.strictObject({}), execute: () => { throw new Error('disk full'); } });
  return { catalog, calls };
}

test('discover 分页：total、next_offset，末页为 null', () => {
  const { catalog } = setup();
  const p1 = catalog.discover({ limit: 2 }, me);
  assert.equal(p1.total, 3);
  assert.equal(p1.cmds.length, 2);
  assert.equal(p1.next_offset, 2);
  const p2 = catalog.discover({ limit: 2, offset: 2 }, me);
  assert.equal(p2.cmds.length, 1);
  assert.equal(p2.next_offset, null);
});

test('discover 按空白切词，全部命中 name + description 才算', () => {
  const { catalog } = setup();
  const r = catalog.discover({ query: 'SHELL  session' }, me);
  assert.deepEqual(r, { cmds: [{ name: 'shell.close', summary: 'Close a shell session.', version: null, enabled: true }], total: 1, next_offset: null });
  assert.deepEqual(catalog.discover({ query: 'shell.exec' }, me).cmds, [{ name: 'shell.exec', summary: 'Run a shell command.', version: null, enabled: true }]);
});

test('停用的 cmd：discover、describe 照常返回并带 enabled: false，execute 返回 CMD_DISABLED、不执行也不记；之前的结果照常回放', async () => {
  const off = new Set<string>();
  const log: string[] = [];
  const catalog = createCatalog({
    enabled: (name, _caller, host) => !off.has(name) && !off.has(`${name}@${host}`),
    journal: { find: () => undefined, begin: ({ request_id }) => { log.push(String(request_id)); return { finish: () => {} }; } },
  });
  catalog.register({ name: 'shell.exec', description: 'Run.', schema: z.strictObject({}), execute: () => 'ran' });
  const d = catalog.describe('shell.exec', me);
  assert.ok(!('error' in d));
  assert.equal(d.enabled, true);
  off.add('shell.exec');
  assert.deepEqual(catalog.discover({}, me).cmds, [{ name: 'shell.exec', summary: 'Run.', version: null, enabled: false }]);
  assert.deepEqual(catalog.describe('shell.exec', me), { ...d, enabled: false });
  assert.deepEqual(await catalog.execute({ name: 'shell.exec', arguments: {}, request_id: 'r1' }, me), { error: { code: 'CMD_DISABLED', message: 'shell.exec 已停用' } });
  assert.deepEqual(log, []);
  off.delete('shell.exec');
  assert.deepEqual(await catalog.execute({ name: 'shell.exec', arguments: {}, request_id: 'r2' }, me), { result: 'ran' });
  assert.deepEqual(log, ['r2']);
});

test('命令开关可按目标：describe 带 host 时按这个目标算，execute 按参数里的 host', async () => {
  const catalog = createCatalog({ enabled: (_name, _caller, host) => host !== 'b.local' });
  catalog.register({ name: 'http.get', description: 'Get.', schema: z.strictObject({ host: z.string() }), execute: () => 'got' });
  const a = catalog.describe('http.get', me, 'a.local');
  assert.ok(!('error' in a));
  assert.deepEqual([a.host, a.enabled], ['a.local', true]);
  const b = catalog.describe('http.get', me, 'b.local');
  assert.ok(!('error' in b));
  assert.equal(b.enabled, false);
  assert.deepEqual(await catalog.execute({ name: 'http.get', arguments: { host: 'a.local' } }, me), { result: 'got' });
  assert.deepEqual(await catalog.execute({ name: 'http.get', arguments: { host: 'b.local' } }, me), { error: { code: 'CMD_DISABLED', message: 'http.get 已停用' } });
});

test('version 来自所属程序：discover 的每一项和 describe 都带上', () => {
  const catalog = createCatalog({ version: name => name.startsWith('http.') ? '1.0.3' : '1.0.0' });
  catalog.register({ name: 'http.get', description: 'Get.', schema: z.strictObject({}), execute: () => 'got' });
  catalog.register({ name: 'shell.exec', description: 'Run.', schema: z.strictObject({}), execute: () => 'ran' });
  assert.deepEqual(catalog.discover({}, me).cmds.map(c => [c.name, c.version]), [['http.get', '1.0.3'], ['shell.exec', '1.0.0']]);
  const d = catalog.describe('http.get', me);
  assert.ok(!('error' in d));
  assert.equal(d.version, '1.0.3');
});

test('dynamic 给出的 cmd 和注册的一样能 discover、describe、execute；同名时注册的优先', async () => {
  const entry = { name: 'shop.list', description: 'List.', input_schema: { type: 'object' }, schema: z.strictObject({ host: z.string() }), execute: (a: unknown) => ({ listed: a }) };
  const catalog = createCatalog({ dynamic: { list: () => [entry, { name: 'shell.exec', description: 'Shadowed.' }], get: name => name === 'shop.list' ? entry : undefined } });
  catalog.register({ name: 'shell.exec', description: 'Run.', schema: z.strictObject({}), execute: () => 'ran' });
  assert.deepEqual(catalog.discover({}, me).cmds.map(c => [c.name, c.summary]), [['shell.exec', 'Run.'], ['shop.list', 'List.']]);
  const d = catalog.describe('shop.list', me);
  assert.ok(!('error' in d));
  assert.deepEqual(d.input_schema, { type: 'object' });
  assert.deepEqual(await catalog.execute({ name: 'shop.list', arguments: { host: 'x.local' } }, me), { result: { listed: { host: 'x.local' } } });
  const bad = await catalog.execute({ name: 'shop.list', arguments: {} }, me);
  assert.ok('error' in bad && bad.error.code === 'INVALID_ARGUMENTS');
});

test('describe 返回 JSON Schema，没有 revision', () => {
  const { catalog } = setup();
  const d = catalog.describe('shell.exec', me);
  assert.deepEqual(d, {
    name: 'shell.exec',
    description: 'Run a shell command.\nReturns stdout.',
    input_schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
      additionalProperties: false,
    },
    version: null,
    enabled: true,
  });
});

test('execute 成功只返回 result；请求里不需要 revision', async () => {
  const { catalog } = setup();
  const r = await catalog.execute({ name: 'shell.exec', arguments: { command: 'pwd' } }, me);
  assert.deepEqual(r, { result: { stdout: 'ran pwd' } });
});

test('未知 cmd 返回 NOT_FOUND', async () => {
  const { catalog } = setup();
  const d = catalog.describe('shell.nope', me);
  assert.ok('error' in d);
  assert.equal(d.error.code, 'NOT_FOUND');
  const r = await catalog.execute({ name: 'shell.nope', arguments: {} }, me);
  assert.ok('error' in r);
  assert.equal(r.error.code, 'NOT_FOUND');
});

test('schema 校验失败返回 INVALID_ARGUMENTS，不执行', async () => {
  const { catalog, calls } = setup();
  for (const args of [{}, { command: 1 }, { command: 'ls', extra: true }, null]) {
    const r = await catalog.execute({ name: 'shell.exec', arguments: args }, me);
    assert.ok('error' in r);
    assert.equal(r.error.code, 'INVALID_ARGUMENTS');
  }
  assert.equal(calls.length, 0);
});

test('同 request_id 重试返回同一结果，只执行一次（含并发）', async () => {
  const { catalog, calls } = setup();
  const req = { name: 'shell.exec', arguments: { command: 'date' }, request_id: 'req-1' };
  const [a, b] = await Promise.all([catalog.execute(req, me), catalog.execute({ ...req, arguments: { command: 'date' } }, me)]);
  const c = await catalog.execute(req, me);
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
  assert.equal(calls.length, 1);
  // 响应丢失期间 cmd 改了：重试仍拿到原结果，不重复执行
  catalog.register({ name: 'shell.exec', description: 'Run a shell command. v2', schema: z.strictObject({ command: z.string() }), execute: a => { calls.push(a); return 'v2'; } });
  assert.deepEqual(await catalog.execute(req, me), a);
  assert.equal(calls.length, 1);
  // 不同 request_id、不带 request_id 都会再执行
  await catalog.execute({ ...req, request_id: 'req-2' }, me);
  await catalog.execute({ ...req, request_id: undefined }, me);
  assert.equal(calls.length, 3);
});

test('同 request_id 换参数返回 IDEMPOTENCY_CONFLICT', async () => {
  const { catalog, calls } = setup();
  const req = { name: 'shell.exec', arguments: { command: 'date' }, request_id: 'req-1' };
  await catalog.execute(req, me);
  const r = await catalog.execute({ ...req, arguments: { command: 'rm -rf /tmp/x' } }, me);
  assert.ok('error' in r);
  assert.equal(r.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(calls.length, 1);
});

test('执行抛错返回 EXECUTION_FAILED，同 request_id 重试不再执行', async () => {
  const { catalog } = setup();
  let runs = 0;
  catalog.register({ name: 'artifact.save', description: 'Save an artifact.', schema: z.strictObject({}), execute: () => { runs++; throw new Error('disk full'); } });
  const req = { name: 'artifact.save', arguments: {}, request_id: 'req-1' };
  const r = await catalog.execute(req, me);
  assert.deepEqual(r, { error: { code: 'EXECUTION_FAILED', message: 'disk full' } });
  assert.deepEqual(await catalog.execute(req, me), r);
  assert.equal(runs, 1);
});

test('cmd 名称须形如 模块.动作', () => {
  const { catalog } = setup();
  assert.throws(() => catalog.register({ name: 'exec', description: '', schema: z.strictObject({}), execute: () => null }));
});

test('调用资格已作废（signal 已中止）：返回 FORBIDDEN，不执行也不写 journal', async () => {
  const log: unknown[] = [];
  const catalog = createCatalog({ journal: { find: () => undefined, begin: call => { log.push(call); return { finish: () => {} }; } } });
  const calls: unknown[] = [];
  catalog.register({ name: 'worker.spawn', description: 'Spawn.', schema: z.strictObject({}), execute: a => { calls.push(a); return {}; } });
  const d = catalog.describe('worker.spawn', me);
  assert.ok(!('error' in d));
  const controller = new AbortController();
  controller.abort();
  const r = await catalog.execute({ name: 'worker.spawn', arguments: {}, request_id: 'r1' }, me, controller.signal);
  assert.ok('error' in r);
  assert.equal(r.error.code, 'FORBIDDEN');
  assert.deepEqual([calls, log], [[], []]);
});

test('注入的 journal：执行前写请求、结束后写结果，find 命中则按原结果返回', async () => {
  const log: unknown[] = [];
  const stored = { args: { command: 'date' }, outcome: { result: 'earlier' } };
  const catalog = createCatalog({
    journal: {
      find: (caller, name, request_id) => caller === me && request_id === 'old' ? stored : undefined,
      begin: call => { log.push(['begin', call]); return { finish: outcome => { log.push(['finish', outcome]); } }; },
    },
  });
  catalog.register({ name: 'shell.exec', description: 'Run.', schema: z.strictObject({ command: z.string() }), execute: (a, call) => ({ ran: a.command, caller: call.caller, request_id: call.request_id }) });
  const d = catalog.describe('shell.exec', me);
  assert.ok(!('error' in d));
  assert.deepEqual(await catalog.execute({ name: 'shell.exec', arguments: { command: 'date' }, request_id: 'old' }, me), stored.outcome);
  const conflict = await catalog.execute({ name: 'shell.exec', arguments: { command: 'ls' }, request_id: 'old' }, me);
  assert.ok('error' in conflict);
  assert.equal(conflict.error.code, 'IDEMPOTENCY_CONFLICT');
  const r = await catalog.execute({ name: 'shell.exec', arguments: { command: 'pwd' }, request_id: 'new' }, me);
  assert.deepEqual(r, { result: { ran: 'pwd', caller: me, request_id: 'new' } });
  assert.deepEqual(log, [['begin', { caller: me, name: 'shell.exec', request_id: 'new', arguments: { command: 'pwd' }, signal: undefined }], ['finish', r]]);
});

test('journal 给出 recorded：同一 request_id 按记录里的形式比较参数，执行中和已结束的都一样；处理器拿到原参数', async () => {
  const stored = new Map<string, unknown>();
  let release = () => {};
  const catalog = createCatalog({
    journal: {
      recorded: (_name, args) => ({ ...z.object({ secret: z.string() }).loose().parse(args), secret: `fp:${z.object({ secret: z.string() }).parse(args).secret.length}` }),
      find: (_caller, _name, request_id) => stored.has(request_id) ? { args: stored.get(request_id), outcome: { result: 'earlier' } } : undefined,
      begin: () => ({ finish: () => {} }),
    },
  });
  const seen: unknown[] = [];
  catalog.register({ name: 'cred.add', description: 'Add.', schema: z.strictObject({ secret: z.string() }), execute: async a => { seen.push(a); await new Promise<void>(resolve => { release = resolve; }); return 'done'; } });
  const d = catalog.describe('cred.add', me);
  assert.ok(!('error' in d));
  stored.set('old', { secret: 'fp:3' });
  assert.deepEqual(await catalog.execute({ name: 'cred.add', arguments: { secret: 'abc' }, request_id: 'old' }, me), { result: 'earlier' });
  const conflict = await catalog.execute({ name: 'cred.add', arguments: { secret: 'abcd' }, request_id: 'old' }, me);
  assert.ok('error' in conflict && conflict.error.code === 'IDEMPOTENCY_CONFLICT');
  const running = catalog.execute({ name: 'cred.add', arguments: { secret: 'xyz' }, request_id: 'new' }, me);
  const inflightConflict = await catalog.execute({ name: 'cred.add', arguments: { secret: 'xyzw' }, request_id: 'new' }, me);
  assert.ok('error' in inflightConflict && inflightConflict.error.code === 'IDEMPOTENCY_CONFLICT');
  const same = catalog.execute({ name: 'cred.add', arguments: { secret: 'xyz' }, request_id: 'new' }, me);
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.deepEqual([await running, await same], [{ result: 'done' }, { result: 'done' }]);
  assert.deepEqual(seen, [{ secret: 'xyz' }]);
});

test('journal 给出 gate：先等它，得到 Failure 就不执行并作为结果；放行后等待期间 signal 中止的也不执行', async () => {
  const outcomes: unknown[] = [];
  let release: (denied: undefined | { error: { code: 'FORBIDDEN'; message: string; note: string } }) => void = () => {};
  const catalog = createCatalog({ journal: { find: () => undefined, begin: () => ({ finish: outcome => { outcomes.push(outcome); }, gate: new Promise(resolve => { release = resolve; }) }) } });
  let runs = 0;
  catalog.register({ name: 'shell.exec', description: 'Run.', schema: z.strictObject({}), execute: () => ++runs });
  const d = catalog.describe('shell.exec', me);
  assert.ok(!('error' in d));
  const denied = { error: { code: 'FORBIDDEN' as const, message: '用户拒绝了这次调用：换个目录', note: '换个目录' } };
  const first = catalog.execute({ name: 'shell.exec', arguments: {} }, me);
  await new Promise(setImmediate);
  assert.equal(runs, 0);
  release(denied);
  assert.deepEqual(await first, denied);
  const controller = new AbortController();
  const second = catalog.execute({ name: 'shell.exec', arguments: {} }, me, controller.signal);
  controller.abort();
  release(undefined);
  const aborted = await second;
  assert.ok('error' in aborted);
  assert.equal(aborted.error.code, 'FORBIDDEN');
  const third = catalog.execute({ name: 'shell.exec', arguments: {} }, me);
  release(undefined);
  assert.deepEqual(await third, { result: 1 });
  assert.equal(outcomes.length, 3);
});

test('幂等按调用者区分：同一 request_id 在不同调用者下各自执行，互不冲突（含并发）', async () => {
  const { catalog, calls } = setup();
  const req = { name: 'shell.exec', arguments: { command: 'date' }, request_id: 'same' };
  const [a, b] = await Promise.all([catalog.execute(req, 'chat.ch1.local'), catalog.execute({ ...req, arguments: { command: 'ls' } }, 'w1.ch1.local')]);
  assert.deepEqual([a, b].map(r => 'result' in r && r.result), [{ stdout: 'ran date' }, { stdout: 'ran ls' }]);
  assert.equal(calls.length, 2);
  // 各自重试拿回自己的结果；换参数只和自己的记录冲突
  assert.deepEqual(await catalog.execute(req, 'chat.ch1.local'), a);
  const conflict = await catalog.execute(req, 'w1.ch1.local');
  assert.ok('error' in conflict);
  assert.equal(conflict.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(calls.length, 2);
});

test('allows 过滤 discover，describe/execute 再校验一次：看不到的 cmd 返回 NOT_FOUND，不执行', async () => {
  let runs = 0;
  const catalog = createCatalog({ allows: (caller, name) => caller === 'user:admin' || !name.startsWith('account.') });
  catalog.register({ name: 'account.list', description: 'List accounts.', schema: z.strictObject({}), execute: () => ++runs });
  catalog.register({ name: 'shell.close', description: 'Close.', schema: z.strictObject({}), execute: () => 'closed' });
  assert.deepEqual(catalog.discover({}, 'main.ch1.local').cmds.map(c => c.name), ['shell.close']);
  assert.deepEqual(catalog.discover({}, 'user:admin').cmds.map(c => c.name), ['account.list', 'shell.close']);
  const d = catalog.describe('account.list', 'user:admin');
  assert.ok(!('error' in d));
  const hidden = catalog.describe('account.list', 'main.ch1.local');
  assert.ok('error' in hidden);
  assert.equal(hidden.error.code, 'NOT_FOUND');
  const denied = await catalog.execute({ name: 'account.list', arguments: {} }, 'main.ch1.local');
  assert.ok('error' in denied);
  assert.equal(denied.error.code, 'NOT_FOUND');
  assert.equal(runs, 0);
  assert.deepEqual(await catalog.execute({ name: 'account.list', arguments: {} }, 'user:admin'), { result: 1 });
});

test('处理器抛出 uncertain 的 CmdError：错误里带 uncertain，journal 拿到的也是', async () => {
  const outcomes: unknown[] = [];
  const catalog = createCatalog({ journal: { find: () => undefined, begin: () => ({ finish: outcome => { outcomes.push(outcome); } }) } });
  catalog.register({ name: 'shell.exec', description: 'Run.', schema: z.strictObject({}), execute: () => { throw new CmdError('EXECUTION_FAILED', '结果不明', { uncertain: true }); } });
  const d = catalog.describe('shell.exec', me);
  assert.ok(!('error' in d));
  const failure = { error: { code: 'EXECUTION_FAILED', message: '结果不明', uncertain: true } };
  assert.deepEqual(await catalog.execute({ name: 'shell.exec', arguments: {} }, me), failure);
  assert.deepEqual(outcomes, [failure]);
});

test('处理器抛出 CmdError 时返回其错误码', async () => {
  const catalog = createCatalog();
  catalog.register({ name: 'outbox.send', description: 'Send.', schema: z.strictObject({}), execute: () => { throw new CmdError('FORBIDDEN', '不能发给这个收件人'); } });
  const d = catalog.describe('outbox.send', me);
  assert.ok(!('error' in d));
  assert.deepEqual(await catalog.execute({ name: 'outbox.send', arguments: {} }, me), { error: { code: 'FORBIDDEN', message: '不能发给这个收件人' } });
});


test('项目隐藏指令与服务停用指令分别返回 NOT_FOUND 和 CMD_DISABLED', async () => {
  let visible = true;
  let enabled = true;
  let runs = 0;
  const catalog = createCatalog({ allows: () => visible, enabled: () => enabled });
  catalog.register({ name: 'browser.new_page', description: 'Open a page.', schema: z.strictObject({ host: z.string() }), execute: () => ++runs });
  const request = { name: 'browser.new_page', arguments: { host: 'chrome' } };
  enabled = false;
  assert.deepEqual(catalog.discover({}, me).cmds.map(c => [c.name, c.enabled]), [['browser.new_page', false]]);
  const disabled = await catalog.execute(request, me);
  assert.ok('error' in disabled);
  assert.equal(disabled.error.code, 'CMD_DISABLED');
  visible = false;
  assert.deepEqual(catalog.discover({}, me).cmds, []);
  const hidden = await catalog.execute(request, me);
  assert.ok('error' in hidden);
  assert.equal(hidden.error.code, 'NOT_FOUND');
  assert.equal(runs, 0);
  visible = true;
  enabled = true;
  assert.deepEqual(await catalog.execute(request, me), { result: 1 });
});

test('disabledReason 在 discover、describe 与 execute 中准确透传 3 种禁用原因', async () => {
  let reason: 'app_disabled' | 'project_disabled' | 'cmd_disabled' | undefined = 'app_disabled';
  const catalog = createCatalog({
    enabled: () => reason === undefined,
    disabledReason: () => reason,
  });
  catalog.register({ name: 'tool.run', description: '工具执行', schema: z.strictObject({}), execute: () => ({ ok: true }) });

  for (const [r, hint] of [
    ['app_disabled', /全局禁用/],
    ['project_disabled', /当前项目或频道未开启/],
    ['cmd_disabled', /命令开关已关闭/],
  ] as const) {
    reason = r;
    const listed = catalog.discover({}, me).cmds[0];
    assert.equal(listed.enabled, false);
    assert.equal(listed.disabled_reason, r);
    const described = catalog.describe('tool.run', me);
    assert.ok(!('error' in described));
    assert.equal(described.enabled, false);
    assert.equal(described.disabled_reason, r);
    const res = await catalog.execute({ name: 'tool.run', arguments: {} }, me);
    assert.ok('error' in res);
    assert.equal(res.error.code, 'CMD_DISABLED');
    assert.equal(res.error.disabled_reason, r);
    assert.match(res.error.message, hint);
  }

  reason = undefined;
  const listedOn = catalog.discover({}, me).cmds[0];
  assert.equal(listedOn.enabled, true);
  assert.equal('disabled_reason' in listedOn, false);
  const describedOn = catalog.describe('tool.run', me);
  assert.ok(!('error' in describedOn));
  assert.equal(describedOn.enabled, true);
  assert.equal('disabled_reason' in describedOn, false);
  assert.deepEqual(await catalog.execute({ name: 'tool.run', arguments: {} }, me), { result: { ok: true } });
});
