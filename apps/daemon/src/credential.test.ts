import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { createAuth, openPasswords } from './auth.ts';
import { credentialReader, openCredentialSecrets, redactCredentialArgs, registerCredentialCmds, revealCredential } from './credential.ts';
import { createCredentialRefresher } from './credential-refresh.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { registerManageCmds } from './manage.ts';
import { registerNodeTokenCmds } from './node-tokens.ts';
import { createPeer } from './peer.ts';
import { createConnectors } from './connector.ts';
import { createTurns } from './runner.ts';
import { createApps, appTargetId } from './apps.ts';
import { openStore } from './store.ts';
import { enlistAgent } from './worker.ts';
import { callAs, failed, ok } from './testing.ts';

const USER = 'user:admin';
const MAIN = 'main.ch1.local';
const CHAT = 'chat.ch1.local';
const W1 = 'w1.ch1.local';
const AT = '2026-11-12T10:00:00.000Z';
const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nFAKE-SSH-KEY-0001\n-----END OPENSSH PRIVATE KEY-----';
const KEY2 = '-----BEGIN OPENSSH PRIVATE KEY-----\nFAKE-SSH-KEY-0002\n-----END OPENSSH PRIVATE KEY-----';
const TOKEN = 'FAKE-TOKEN-0003';
const PASS = 'FAKE-PASS-0004';
const HEADER = 'FAKE-HEADER-VALUE-0005';
const HEADER2 = 'FAKE-HEADER-VALUE-0006';

const view = z.strictObject({
  id: z.string(),
  name: z.string(),
  type: z.enum(['password', 'token', 'key', 'headers']),
  fields: z.record(z.string(), z.unknown()),
  has_secret: z.boolean(),
  header_names: z.array(z.string()),
  version: z.number(),
  status: z.string(),
  refresh_status: z.enum(['ok', 'failed']).nullable(),
  refresh_error: z.string().nullable(),
  token_expires_at: z.string().nullable(),
  refreshed_at: z.string().nullable(),
  refresh_secret_keys: z.array(z.string()),
  created_at: z.string(),
  updated_at: z.string(),
  last_used_at: z.string().nullable(),
  used_by: z.array(z.string()),
});
const updated = view.extend({
  rules_removed: z.number(),
  expired_requests: z.array(z.number()),
});

function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-credential-'));
  const db = join(dir, 'octopus.sqlite');
  const store = openStore(db);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const [id, project] of [['ch1', 'p1'], ['cx', 'p2']]) store.addChannel({ id, project, name: id, created_at: AT });
  enlistAgent(store, W1, { targets: ['*'] });
  const secrets = openCredentialSecrets(dir);
  const apps = createApps({ store, connectors: createConnectors([]), cmds: () => daemon.cmds() });
  const mailbox = createMailbox({ store, turns: createTurns(store), redact: redactCredentialArgs(secrets), resolveTarget: apps.resolveTarget });
  const passwords = openPasswords(dir);
  const auth = createAuth({ passwords });
  const peer = createPeer({ store, mailbox, artifacts: dir, readSecret: () => undefined, cancelWork: () => {}, report: () => {} });
  const daemon = createDaemon({ auth, mailbox, peer, revealCredential: id => revealCredential(store, secrets, id) });
  registerNodeTokenCmds(daemon.register, store);
  registerCredentialCmds(daemon.register, { store, secrets, mailbox });
  registerManageCmds(daemon.register, store, { list: async () => [] }, { model: () => undefined, createProjectRoles: () => () => {} }, daemon.sockets, { apps, mailbox });
  const runs: string[] = [];
  daemon.register({
    name: 'test.exec', description: '影响外部', schema: z.strictObject({ host: z.string() }), roles: ['worker'], risk: 'external',
    execute: ({ host }) => { runs.push(host); return {}; },
  });
  daemon.register({
    name: 'test.read', description: '可恢复', schema: z.strictObject({ host: z.string(), fail: z.boolean().optional() }), roles: ['main', 'worker'], risk: 'recoverable',
    execute: ({ host, fail }) => { if (fail) throw new Error('读不到'); runs.push(host); return {}; },
  });
  const as = (caller: string) => callAs(daemon.catalog, caller);
  const user = as(USER);
  const expose = (id: string | null, name: string, project = 'p1', base_url = `https://${name}.acme.test`) => {
    if (store.getApp(name)) store.updateApp(name, { credential: id, config: { base_url } });
    else store.addApp({ name, credential: id, kind: 'connector', connector: 'http', config: { base_url }, created_at: AT, updated_at: AT });
    store.setProjectApps(project, [...new Set([...store.projectApps(project), name])]);
  };
  const addToken = async (name = 'api_tok', serviceName: string | null = 'shop') => {
    const added = view.parse(ok(await user('credential.add', { name, type: 'token', secret: TOKEN })));
    if (serviceName) expose(added.id, serviceName);
    return added;
  };
  const list = async () => z.object({ credentials: z.array(view) }).parse(ok(await user('credential.list', {}))).credentials;
  const root = join(dir, 'credentials');
  return { dir, db, root, store, secrets, passwords, auth, apps, daemon, mailbox, runs, as, user, addToken, expose, list };
}

function assertNoSecrets(w: ReturnType<typeof world>, ...outputs: unknown[]) {
  const records = JSON.stringify(w.store.search({ project: null }, { kind: 'call' }, { limit: 1000, offset: 0, order: 'asc' }).rows);
  const dbBytes = readFileSync(w.db).toString('latin1');
  for (const secret of [KEY, KEY2, TOKEN, PASS, HEADER, HEADER2]) {
    assert.ok(!records.includes(secret), `执行记录含 ${secret}`);
    assert.ok(!dbBytes.includes(secret), `库文件含 ${secret}`);
    for (const output of outputs) assert.ok(!JSON.stringify(output).includes(secret), `返回含 ${secret}`);
  }
}

test('4 类纯认证凭证添加：字段、密文文件权限、执行记录指纹与禁止泄露', async t => {
  const w = world(t);
  const pw = view.parse(ok(await w.user('credential.add', { name: 'db_user', type: 'password', fields: { username: ' admin ' }, secret: PASS })));
  const tok = view.parse(ok(await w.user('credential.add', { name: 'api_tok', type: 'token', secret: TOKEN })));
  const key = view.parse(ok(await w.user('credential.add', { name: 'deploy_key', type: 'key', fields: { username: 'deploy' }, secret: KEY })));
  const keyNoUser = view.parse(ok(await w.user('credential.add', { name: 'repo_key', type: 'key', secret: KEY2 })));
  const hdr = view.parse(ok(await w.user('credential.add', { name: 'api_hdr', type: 'headers', headers: { 'X-API-Key': HEADER, 'X-Tenant': HEADER2 } })));

  assert.match(pw.id, /^crd_[0-9a-f]{16}$/);
  assert.deepEqual([pw.name, pw.type, pw.fields, pw.has_secret, pw.header_names, pw.version, pw.status, pw.last_used_at, pw.used_by],
    ['db_user', 'password', { username: 'admin' }, true, [], 1, 'unchecked', null, []]);
  assert.deepEqual([tok.type, tok.fields, tok.has_secret, tok.header_names], ['token', {}, true, []]);
  assert.deepEqual([key.type, key.fields, key.has_secret], ['key', { username: 'deploy' }, true]);
  assert.deepEqual([keyNoUser.type, keyNoUser.fields, keyNoUser.has_secret], ['key', {}, true]);
  assert.deepEqual([hdr.type, hdr.fields, hdr.has_secret, hdr.header_names], ['headers', {}, false, ['X-API-Key', 'X-Tenant']]);

  w.expose(tok.id, 'shop_prod');
  const listed = await w.list();
  assert.deepEqual(listed.find(c => c.id === tok.id)?.used_by, ['shop_prod']);

  // 目录 700、文件 600，内容只在版本文件里
  const pwFile = join(w.root, pw.id, 'v1.json');
  const hdrFile = join(w.root, hdr.id, 'v1.json');
  assert.equal(statSync(w.root).mode & 0o777, 0o700);
  assert.equal(statSync(join(w.root, pw.id)).mode & 0o777, 0o700);
  assert.equal(statSync(pwFile).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(pwFile, 'utf8')), { secret: PASS });
  assert.deepEqual(JSON.parse(readFileSync(hdrFile, 'utf8')), { headers: { 'X-API-Key': HEADER, 'X-Tenant': HEADER2 } });

  // 执行记录里 secret 和 headers 均为 HMAC 指纹
  const calls = w.store.search({ project: null }, { cmd: 'credential.add' }, { limit: 10, offset: 0, order: 'asc' }).rows;
  assert.match(z.object({ arguments: z.object({ secret: z.string() }) }).parse(JSON.parse(calls[0].body)).arguments.secret, /^hmac-sha256:[0-9a-f]{32}$/);
  assert.match(z.object({ arguments: z.object({ headers: z.string() }) }).parse(JSON.parse(calls[4].body)).arguments.headers, /^hmac-sha256:[0-9a-f]{32}$/);
  assertNoSecrets(w, pw, tok, key, keyNoUser, hdr, listed);
  assert.equal(failed(await w.as(W1)('credential.list', {})).code, 'NOT_FOUND');
});

test('校验：拒绝旧协议类型和地址/范围字段、名称冲突、非法 secret 与非法 headers', async t => {
  const w = world(t);
  await w.addToken('dup_tok', null);
  const add = async (args: Record<string, unknown>) => failed(await w.user('credential.add', args));
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ name: 'dup_tok', type: 'token', secret: TOKEN }, /已有同名凭证/],
    [{ name: 'bad.local', type: 'token', secret: TOKEN }, /名称只能用/],
    // 旧 6 类全部拒绝
    [{ name: 'old_ssh', type: 'ssh', fields: { host: '10.0.0.1', username: 'u' }, secret: KEY }, /Invalid option|expected one of/],
    [{ name: 'old_http', type: 'http', fields: { url: 'shop.acme.test' }, secret: TOKEN }, /Invalid option|expected one of/],
    [{ name: 'old_mcp', type: 'mcp', fields: { url: 'mcp.acme.test' }, secret: TOKEN }, /Invalid option|expected one of/],
    [{ name: 'old_git', type: 'git', fields: { ranges: ['github.com/acme/*'] }, secret: TOKEN }, /Invalid option|expected one of/],
    [{ name: 'old_ftp', type: 'ftp', fields: { host: 'ftp.test', username: 'u' }, secret: PASS }, /Invalid option|expected one of/],
    [{ name: 'old_web', type: 'website', fields: { pages: ['app.test'], username: 'u' }, secret: PASS }, /Invalid option|expected one of/],
    // 禁止历史遗留或地址类字段
    [{ name: 'x1', type: 'token', fields: { url: 'https://a.test' }, secret: TOKEN }, /url/],
    [{ name: 'x2', type: 'password', fields: { username: 'u', host: '10.0.0.1' }, secret: PASS }, /host/],
    [{ name: 'x3', type: 'password', fields: { username: 'u', password: PASS }, secret: PASS }, /password/],
    [{ name: 'x4', type: 'token', secret: TOKEN, project: 'p1' }, /project/],
    [{ name: 'x5', type: 'password', fields: {}, secret: PASS }, /username/],
    // secret 与换行约束
    [{ name: 'x6', type: 'token' }, /请填写令牌/],
    [{ name: 'x7', type: 'password', fields: { username: 'u' } }, /请填写密码/],
    [{ name: 'x8', type: 'key' }, /请填写密钥/],
    [{ name: 'x9', type: 'token', secret: `${TOKEN}\r\nX-B: y` }, /令牌不能含换行/],
    [{ name: 'x10', type: 'password', fields: { username: 'u' }, secret: `${PASS}\n` }, /密码不能含换行/],
    [{ name: 'x11', type: 'token', secret: TOKEN, headers: { 'X-A': '1' } }, /只有自定义请求头凭证/],
    // headers 约束
    [{ name: 'h1', type: 'headers', secret: TOKEN, headers: { 'X-A': '1' } }, /不填 secret/],
    [{ name: 'h2', type: 'headers', headers: {} }, /至少填写一项/],
    [{ name: 'h3', type: 'headers', headers: { Host: 'evil.test' } }, /保留头/],
    [{ name: 'h4', type: 'headers', headers: { 'X-A': '1', 'x-a': '2' } }, /名称重复/],
    [{ name: 'h5', type: 'headers', headers: { 'X-A': `${HEADER}\r\nX-B: y` } }, /不能含换行/],
  ];
  for (const [args, pattern] of cases) {
    const err = await add(args);
    assert.equal(err.code, 'INVALID_ARGUMENTS', JSON.stringify(args));
    assert.match(err.message, pattern, JSON.stringify(args));
  }
  assertNoSecrets(w);
});

test('credential.update：改名不变版本不失效；改字段/密文/请求头升版本并级联失效全部引用服务；拒绝改类型', async t => {
  const w = world(t);
  const tok = await w.addToken('api_tok', 'shop_prod');
  w.expose(tok.id, 'shop_dev');
  const other = await w.addToken('other_tok', 'billing');
  const tProd = appTargetId('shop_prod');
  const tDev = appTargetId('shop_dev');
  const tBill = appTargetId('billing');

  w.store.addRule({ scope: 'all', project: null, cmd: 'other.exec', target_id: tProd, created_from: null, created_at: AT });
  w.store.addRule({ scope: 'project', project: 'p1', cmd: 'other.exec', target_id: tDev, created_from: null, created_at: AT });
  const billRule = w.store.addRule({ scope: 'all', project: null, cmd: 'other.exec', target_id: tBill, created_from: null, created_at: AT });
  enlistAgent(w.store, 'w2.ch1.local', { targets: [tProd, tDev, tBill] });

  // 1. 仅改名：版本不变、规则和等待请求保留
  const call1 = w.as(W1)('test.exec', { host: 'shop_prod' }, 'r-rename');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.store.waitingCalls().length, 1);
  const renamed = updated.parse(ok(await w.user('credential.update', { id: tok.id, name: 'api_tok_v2' })));
  assert.deepEqual([renamed.name, renamed.version, renamed.rules_removed, renamed.expired_requests], ['api_tok_v2', 1, 0, []]);
  assert.equal(w.store.waitingCalls().length, 1);
  assert.equal(failed(await w.user('credential.update', { id: tok.id, name: other.name })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.user('credential.update', { id: tok.id, type: 'password' })).code, 'INVALID_ARGUMENTS');

  // 2. 更新 secret：版本加一、旧密文文件保留、所有引用服务的规则/授权/等待审批全部失效，无关服务不受影响
  const rotated = updated.parse(ok(await w.user('credential.update', { id: tok.id, secret: PASS })));
  assert.deepEqual([rotated.version, rotated.status, rotated.rules_removed], [2, 'unchecked', 2]);
  assert.equal(rotated.expired_requests.length, 1);
  const err1 = failed(await call1);
  assert.equal(err1.code, 'FORBIDDEN');
  assert.match(err1.message, /凭证 api_tok_v2 已更新/);
  assert.deepEqual(JSON.parse(readFileSync(join(w.root, tok.id, 'v1.json'), 'utf8')), { secret: TOKEN });
  assert.deepEqual(JSON.parse(readFileSync(join(w.root, tok.id, 'v2.json'), 'utf8')), { secret: PASS });
  assert.deepEqual(w.store.listRules().map(r => r.id), [billRule.id]);
  assert.deepEqual(w.store.getAgent('w2.ch1.local')?.targets, [tBill]);
  assert.deepEqual(w.store.getAgent(W1)?.targets, ['*']);

  // 3. headers 凭证更新：null 保留原值，可增删键
  const hdr = view.parse(ok(await w.user('credential.add', { name: 'hdr_cred', type: 'headers', headers: { 'X-A': HEADER, 'X-B': HEADER2 } })));
  const hdrUp = updated.parse(ok(await w.user('credential.update', { id: hdr.id, headers: { 'X-A': null, 'X-C': TOKEN } })));
  assert.deepEqual([hdrUp.version, hdrUp.header_names], [2, ['X-A', 'X-C']]);
  assert.deepEqual(JSON.parse(readFileSync(join(w.root, hdr.id, 'v2.json'), 'utf8')), { headers: { 'X-A': HEADER, 'X-C': TOKEN } });

  // 4. password 凭证仅改用户名：沿用原密文到新版本，并触发级联失效
  const pw = view.parse(ok(await w.user('credential.add', { name: 'pw_cred', type: 'password', fields: { username: 'u1' }, secret: PASS })));
  const pwUp = updated.parse(ok(await w.user('credential.update', { id: pw.id, fields: { username: 'u2' } })));
  assert.deepEqual([pwUp.version, pwUp.fields], [2, { username: 'u2' }]);
  assert.deepEqual(JSON.parse(readFileSync(join(w.root, pw.id, 'v2.json'), 'utf8')), { secret: PASS });

  // 非法多余字段被拒绝且脱敏
  assert.match(failed(await w.user('credential.update', { id: pw.id, fields: { username: 'u2', password: KEY2 } })).message, /password/);
  assertNoSecrets(w, renamed, rotated, hdrUp, pwUp, await w.list());
});

test('credential.delete：被服务引用时拒绝删除并列出服务名；解除引用后可删除并清理密文目录', async t => {
  const w = world(t);
  const tok = await w.addToken('shop_tok', 'shop_prod');
  w.expose(tok.id, 'shop_dev');
  const blocked = failed(await w.user('credential.delete', { id: tok.id }));
  assert.equal(blocked.code, 'INVALID_ARGUMENTS');
  assert.match(blocked.message, /shop_dev/);
  assert.match(blocked.message, /shop_prod/);
  assert.ok(w.store.getCredential(tok.id));
  assert.ok(existsSync(join(w.root, tok.id)));

  // 解除服务引用后再删除
  w.store.updateApp('shop_prod', { credential: null });
  w.store.updateApp('shop_dev', { credential: null });
  assert.deepEqual(ok(await w.user('credential.delete', { id: tok.id })), { deleted: tok.id });
  assert.equal(w.store.getCredential(tok.id), undefined);
  assert.ok(!existsSync(join(w.root, tok.id)));
  assert.match(failed(await w.user('credential.delete', { id: tok.id })).message, /凭证不存在/);
});

test('幂等：同一 request_id 同样内容拿回原结果、只执行一次；换了凭证内容报冲突', async t => {
  const w = world(t);
  const args = { name: 'idem_tok', type: 'token', secret: TOKEN };
  const first = ok(await w.user('credential.add', args, 'r1'));
  assert.deepEqual(ok(await w.user('credential.add', args, 'r1')), first);
  assert.equal(failed(await w.user('credential.add', { ...args, secret: PASS }, 'r1')).code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await w.list()).length, 1);
  assertNoSecrets(w);
});

test('指纹密钥已存在时权限收紧到 600；凭证 cmd 注册时 mailbox 没传 redact 直接失败', t => {
  const w = world(t);
  const keyFile = join(w.root, 'fingerprint.key');
  chmodSync(keyFile, 0o644);
  const before = readFileSync(keyFile, 'utf8');
  openCredentialSecrets(w.dir);
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  assert.equal(readFileSync(keyFile, 'utf8'), before);
  const mailbox = createMailbox({ store: w.store });
  const bare = createDaemon({ auth: createAuth({ passwords: openPasswords(w.dir) }), mailbox });
  assert.throws(() => registerCredentialCmds(bare.register, { store: w.store, secrets: openCredentialSecrets(w.dir), mailbox }), /createMailbox 要传 redact/);
});

const listedTargets = z.object({ targets: z.array(z.record(z.string(), z.unknown())) });

test('目标可见范围与服务锚定：target.list 按服务列出并含 program/credential_type，不含密文；执行与规则按 service:<name>', async t => {
  const w = world(t);
  const tok = await w.addToken('shop_tok', 'shop_prod');
  w.expose(tok.id, 'shop_dev');
  const docs = await w.addToken('docs_tok', null);
  w.expose(docs.id, 'docs_p2', 'p2');

  const names = (caller: string) => w.apps.visibleTargets(caller).map(x => x.name);
  assert.deepEqual(names(MAIN), ['shop_dev', 'shop_prod']);
  assert.deepEqual(names('main.cx.local'), ['docs_p2']);
  assert.deepEqual(names(W1), ['shop_dev', 'shop_prod']);
  assert.deepEqual([names(CHAT), names(USER)], [[], []]);
  assert.deepEqual(w.apps.usableTargets(MAIN), []);

  const mainTargets = listedTargets.parse(ok(await w.as(MAIN)('target.list', {}))).targets;
  assert.deepEqual(mainTargets, [
    { name: 'local', type: 'local' },
    { name: 'shop_dev', type: 'app', connector: 'http', credential_type: 'token', status: 'unchecked', apps: [{ name: 'shop_dev', enabled: true }] },
    { name: 'shop_prod', type: 'app', connector: 'http', credential_type: 'token', status: 'unchecked', apps: [{ name: 'shop_prod', enabled: true }] },
  ]);
  assert.deepEqual(listedTargets.parse(ok(await w.as(W1)('target.list', { query: 'prod' }))).targets.map(x => x.name), ['shop_prod']);
  for (const caller of [CHAT, USER]) assert.equal(failed(await w.as(caller)('target.list', {})).code, 'NOT_FOUND');

  // 执行记录记 service:<name> 和凭证版本；成功后更新实际凭证的 last_used_at，失败不更新
  ok(await w.as(W1)('test.read', { host: 'shop_prod' }));
  assert.ok(w.store.getCredential(tok.id)?.last_used_at);
  w.store.updateCredential(tok.id, { last_used_at: null });
  failed(await w.as(W1)('test.read', { host: 'shop_prod', fail: true }));
  assert.equal(w.store.getCredential(tok.id)?.last_used_at, null);
  ok(await w.as(MAIN)('test.read', { host: 'shop_prod' }));
  ok(await w.as(W1)('test.read', { host: 'local' }));
  const readRows = w.store.search({ project: 'p1' }, { cmd: 'test.read' }, { limit: 10, offset: 0, order: 'asc' }).rows;
  assert.deepEqual(readRows.map(r => [r.from, r.credential_id, r.credential_version, r.outcome]), [
    [W1, 'app:shop_prod', 1, 'succeeded'],
    [W1, 'app:shop_prod', 1, 'failed'],
    [MAIN, null, null, 'succeeded'],
    [W1, null, null, 'succeeded'],
  ]);

  // 规则和审批锚定在 service:<name>，rule.list 显示服务名
  const pending = w.as(W1)('test.exec', { host: 'shop_prod' });
  await new Promise(resolve => setImmediate(resolve));
  const [waiting] = w.store.waitingCalls();
  assert.deepEqual([waiting.target, waiting.credential_id, waiting.credential_version], ['shop_prod', 'app:shop_prod', 1]);
  ok(await w.user('approval.decide', { id: waiting.id, decision: 'project' }));
  ok(await pending);
  const rules = z.object({ rules: z.array(z.object({ cmd: z.string(), target_id: z.string().nullable(), target: z.string().nullable() })) }).parse(ok(await w.user('rule.list', {}))).rules;
  assert.deepEqual(rules, [{ cmd: 'test.exec', target_id: 'app:shop_prod', target: 'shop_prod' }]);
  ok(await w.as(W1)('test.exec', { host: 'shop_prod' }));
  assert.deepEqual(w.runs.slice(-2), ['shop_prod', 'shop_prod']);
  assertNoSecrets(w, mainTargets, rules);
});

test('credentialReader：按记录 ID 和版本读取 4 类纯凭证，只允许白名单类型，兼容历史数组格式 headers', async t => {
  const w = world(t);
  const tok = view.parse(ok(await w.user('credential.add', { name: 'tok', type: 'token', secret: TOKEN })));
  const pw = view.parse(ok(await w.user('credential.add', { name: 'pw', type: 'password', fields: { username: 'ops' }, secret: PASS })));
  const hdr = view.parse(ok(await w.user('credential.add', { name: 'hdr', type: 'headers', headers: { 'X-API-Key': HEADER } })));
  const key = view.parse(ok(await w.user('credential.add', { name: 'ssh_k', type: 'key', fields: { username: 'deploy' }, secret: KEY })));

  const readHttp = credentialReader(w.store, w.secrets, ['token', 'password', 'headers']);
  assert.deepEqual(readHttp({ id: tok.id, version: 1 }), { type: 'token', fields: {}, secret: TOKEN });
  assert.deepEqual(readHttp({ id: pw.id, version: 1 }), { type: 'password', fields: { username: 'ops' }, secret: PASS });
  assert.deepEqual(readHttp({ id: hdr.id, version: 1 }), { type: 'headers', fields: {}, headers: { 'X-API-Key': HEADER } });
  assert.throws(() => readHttp({ id: key.id, version: 1 }), /类型不支持/);
  assert.throws(() => readHttp({ id: 'crd_0000000000000000', version: 1 }), /凭证不存在/);
});

test('POST /api/credentials/:id/reveal：仅管理员会话可调、防 Agent/节点/跨源、no-store 且不写执行记录', async t => {
  const w = world(t);
  const tok = view.parse(ok(await w.user('credential.add', { name: 'tok_r', type: 'token', secret: TOKEN })));
  const pw = view.parse(ok(await w.user('credential.add', { name: 'pw_r', type: 'password', fields: { username: 'ops' }, secret: PASS })));
  const key = view.parse(ok(await w.user('credential.add', { name: 'key_r', type: 'key', secret: KEY })));
  const hdr = view.parse(ok(await w.user('credential.add', { name: 'hdr_r', type: 'headers', headers: { 'X-API-Key': HEADER, 'X-Region': HEADER2 } })));

  await new Promise<void>(resolve => w.daemon.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => w.daemon.server.close(() => resolve())));
  const address = w.daemon.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;

  // 管理员登录获取 session cookie
  await w.passwords.set('test-admin-password-1');
  const loginRes = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: 'admin', password: 'test-admin-password-1' }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];
  assert.match(cookie, /^octopus_session=/);

  // 未登录 -> 401
  const unauth = await fetch(`${base}/api/credentials/${tok.id}/reveal`, { method: 'POST' });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get('cache-control'), 'no-store');

  // 无效 cookie -> 401
  const badCookie = await fetch(`${base}/api/credentials/${tok.id}/reveal`, {
    method: 'POST',
    headers: { cookie: 'octopus_session=invalid' },
  });
  assert.equal(badCookie.status, 401);

  // GET 方法 -> 405
  const wrongMethod = await fetch(`${base}/api/credentials/${tok.id}/reveal`, {
    method: 'GET',
    headers: { cookie },
  });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('cache-control'), 'no-store');

  // 跨源 Origin -> 403
  const crossOrigin = await fetch(`${base}/api/credentials/${tok.id}/reveal`, {
    method: 'POST',
    headers: { cookie, origin: 'https://evil.example' },
  });
  assert.equal(crossOrigin.status, 403);

  // Agent 令牌（worker / main / chat）-> 403，且即便同时带了 cookie 也不放行
  for (const agent of [W1, MAIN, CHAT]) {
    const agentToken = w.daemon.agents.issue(agent);
    const res = await fetch(`${base}/api/credentials/${tok.id}/reveal`, {
      method: 'POST',
      headers: { authorization: `Bearer ${agentToken}`, cookie },
    });
    assert.equal(res.status, 403, `${agent} 不应能调用 reveal`);
  }

  // 节点访问令牌 -> 403
  ok(await w.user('account.node_access_update', { enabled: true }));
  const { key: nodeKey } = w.store.transaction(() => w.store.nodeTokens.issue('test-node', { projects: ['p1'], connectors: [], apps: [] }));
  const nodeRes = await fetch(`${base}/api/credentials/${tok.id}/reveal`, {
    method: 'POST',
    headers: { authorization: `Bearer ${nodeKey}`, cookie },
  });
  assert.equal(nodeRes.status, 403);

  // 不存在的凭证 -> 404
  const missing = await fetch(`${base}/api/credentials/crd_0000000000000000/reveal`, {
    method: 'POST',
    headers: { cookie },
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('cache-control'), 'no-store');

  // 管理员正常查看 4 类凭证明文
  const beforeRows = w.store.search({ project: null }, { kind: 'call' }, { limit: 1000, offset: 0, order: 'asc' }).rows.length;
  const reveal = async (id: string) => {
    const res = await fetch(`${base}/api/credentials/${id}/reveal`, {
      method: 'POST',
      headers: { cookie, origin: base },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return res.json();
  };
  assert.deepEqual(await reveal(tok.id), { id: tok.id, type: 'token', secret: TOKEN });
  assert.deepEqual(await reveal(pw.id), { id: pw.id, type: 'password', secret: PASS });
  assert.deepEqual(await reveal(key.id), { id: key.id, type: 'key', secret: KEY });
  assert.deepEqual(await reveal(hdr.id), { id: hdr.id, type: 'headers', headers: { 'X-API-Key': HEADER, 'X-Region': HEADER2 } });

  // 不写执行记录，credential.list 依然不含明文，且未注册为任何 cmd
  const afterRows = w.store.search({ project: null }, { kind: 'call' }, { limit: 1000, offset: 0, order: 'asc' }).rows.length;
  assert.equal(afterRows, beforeRows);
  assert.ok(!w.daemon.cmds().some(c => c.name.includes('reveal')));
  assertNoSecrets(w, await w.list());
});

test('自动刷新凭证：保存时验真、编辑失败不回滚/不失效规则、仅改名不重换、credential.refresh 不升版本不撤规则、脱敏、reveal 与删运行时文件', async t => {
  let failExchange = true;
  let seq = 0;
  let exchangeCalls = 0;
  const authServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      exchangeCalls += 1;
      if (failExchange) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_client' }));
        return;
      }
      seq += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: `live-access-token-${seq}`, expires_in: 3600, refresh_token: `rotated-rt-${seq}` }));
    });
  });
  await new Promise<void>(resolve => authServer.listen(0, '127.0.0.1', resolve));
  t.after(() => { authServer.closeAllConnections(); authServer.close(); });
  const addr = authServer.address();
  assert.ok(addr && typeof addr === 'object');
  const tokenUrl = `http://127.0.0.1:${addr.port}/oauth/token`;

  const w = world(t);
  const CLIENT_SECRET = 'SUPER-SECRET-CLIENT-001';
  const REFRESH_TOKEN = 'SUPER-SECRET-RT-001';
  const NEW_SECRET = 'SUPER-SECRET-CLIENT-002';

  // 1. credential.add 保存时验真失败：不落库、不写密文文件
  const failAdd = failed(await w.user('credential.add', {
    name: 'auto_api',
    type: 'token',
    fields: { refresh: { mode: 'oauth2', url: tokenUrl, client_id: 'cli-1', header_name: 'Token' } },
    refresh_secrets: { client_secret: CLIENT_SECRET, refresh_token: REFRESH_TOKEN },
  }));
  assert.equal(failAdd.code, 'EXECUTION_FAILED');
  assert.equal(w.store.credentialByName('auto_api'), undefined);
  assert.equal((await w.list()).length, 0);

  // 2. credential.add 保存时验真成功：写 v1.json 与 v1.runtime.json (0600)，不泄露密文
  failExchange = false;
  const added = view.parse(ok(await w.user('credential.add', {
    name: 'auto_api',
    type: 'token',
    fields: { refresh: { mode: 'oauth2', url: tokenUrl, client_id: 'cli-1', header_name: 'Token' } },
    refresh_secrets: { client_secret: CLIENT_SECRET, refresh_token: REFRESH_TOKEN },
  })));
  assert.equal(added.version, 1);
  assert.equal(added.refresh_status, 'ok');
  assert.equal(added.refresh_error, null);
  assert.ok(added.token_expires_at);
  assert.ok(added.refreshed_at);
  assert.deepEqual(added.refresh_secret_keys, ['client_secret', 'refresh_token']);
  const runtimeFile = join(w.dir, 'credentials', added.id, 'v1.runtime.json');
  assert.equal(existsSync(runtimeFile), true);
  assert.equal(statSync(runtimeFile).mode & 0o777, 0o600);

  // 执行记录里 refresh_secrets 的值全部换成了指纹，且数据库不含任何密文
  const addCalls = w.store.search({ project: null }, { cmd: 'credential.add' }, { limit: 10, offset: 0, order: 'asc' }).rows;
  const lastAddArgs = z.object({ arguments: z.object({ refresh_secrets: z.record(z.string(), z.string()) }) }).parse(JSON.parse(addCalls.at(-1)!.body)).arguments;
  assert.match(lastAddArgs.refresh_secrets.client_secret, /^hmac-sha256:[0-9a-f]{32}$/);
  assert.match(lastAddArgs.refresh_secrets.refresh_token, /^hmac-sha256:[0-9a-f]{32}$/);
  const dbDump = readFileSync(w.db).toString('latin1');
  for (const s of [CLIENT_SECRET, REFRESH_TOKEN, NEW_SECRET, 'live-access-token-1', 'rotated-rt-1']) {
    assert.ok(!dbDump.includes(s), `数据库不应含密文 ${s}`);
  }

  // 绑定应用与确认规则、worker 目标授权
  w.expose(added.id, 'shop_auto', 'p1');
  const target = appTargetId('shop_auto');
  const rule = w.store.addRule({ scope: 'all', project: null, cmd: 'test.exec', target_id: target, created_from: null, created_at: AT });
  enlistAgent(w.store, 'w3.ch1.local', { targets: [target] });

  // 3. credential.update 仅改名：不触发上游换取、不升版本、不撤规则
  const callsBeforeRename = exchangeCalls;
  const renamed = updated.parse(ok(await w.user('credential.update', { id: added.id, name: 'auto_api_v1' })));
  assert.equal(exchangeCalls, callsBeforeRename);
  assert.equal(renamed.version, 1);
  assert.equal(renamed.rules_removed, 0);
  assert.ok(w.store.listRules().some(r => r.id === rule.id));

  // 4. credential.refresh 手动刷新：换新运行时令牌，不升版本，不撤规则和 worker 授权
  const refreshed = view.parse(ok(await w.user('credential.refresh', { id: added.id })));
  assert.equal(refreshed.version, 1);
  assert.equal(refreshed.refresh_status, 'ok');
  assert.equal(w.secrets.readRuntime(added.id, 1)?.access_token, 'live-access-token-2');
  assert.ok(w.store.listRules().some(r => r.id === rule.id));
  assert.deepEqual(w.store.getAgent('w3.ch1.local')?.targets, [target]);

  // revealCredential 返回当前访问令牌 + 有效 refresh_secrets（含轮换后的 refresh_token）
  const revealed = revealCredential(w.store, w.secrets, added.id);
  assert.deepEqual(revealed, {
    id: added.id,
    type: 'token',
    secret: 'live-access-token-2',
    refresh_secrets: { client_secret: CLIENT_SECRET, refresh_token: 'rotated-rt-2' },
  });

  // 5. credential.update 编辑验真失败：原版本、原 runtime、规则与 worker 授权全部保持不变
  failExchange = true;
  const failUpd = failed(await w.user('credential.update', {
    id: added.id,
    refresh_secrets: { client_secret: NEW_SECRET },
  }));
  assert.equal(failUpd.code, 'EXECUTION_FAILED');
  assert.equal(w.store.getCredential(added.id)?.version, 1);
  assert.equal(w.secrets.readRuntime(added.id, 1)?.access_token, 'live-access-token-2');
  assert.ok(w.store.listRules().some(r => r.id === rule.id));
  assert.deepEqual(w.store.getAgent('w3.ch1.local')?.targets, [target]);

  // 6. credential.update 编辑验真成功：升版本到 v2、写 v2.runtime.json、撤销关联应用规则和授权
  failExchange = false;
  const okUpd = updated.parse(ok(await w.user('credential.update', {
    id: added.id,
    refresh_secrets: { client_secret: NEW_SECRET },
  })));
  assert.equal(okUpd.version, 2);
  assert.equal(okUpd.rules_removed, 1);
  assert.equal(w.secrets.readRuntime(added.id, 2)?.access_token, 'live-access-token-3');
  assert.deepEqual(w.store.getAgent('w3.ch1.local')?.targets, []);

  // 7. 切回静态令牌：升版本到 v3，清空 4 个刷新状态列；此时 credential.refresh 应被拒绝
  const backStatic = updated.parse(ok(await w.user('credential.update', {
    id: added.id,
    fields: {},
    secret: TOKEN,
  })));
  assert.equal(backStatic.version, 3);
  assert.deepEqual(backStatic.fields, {});
  assert.equal(backStatic.refresh_status, null);
  assert.equal(backStatic.refresh_error, null);
  assert.equal(backStatic.token_expires_at, null);
  assert.equal(backStatic.refreshed_at, null);
  assert.deepEqual(backStatic.refresh_secret_keys, []);
  assert.equal(failed(await w.user('credential.refresh', { id: added.id })).code, 'INVALID_ARGUMENTS');

  // 8. 解绑后删除凭证，连同 v*.runtime.json 一起清除
  w.expose(null, 'shop_auto', 'p1');
  ok(await w.user('credential.delete', { id: added.id }));
  assert.equal(existsSync(join(w.dir, 'credentials', added.id)), false);
  assert.equal(existsSync(runtimeFile), false);
});

test('credential.refresh_failed 系统事件只投递给引用该凭证的项目，且不含密文', async t => {
  const SECRET = 'SECRET-PW-NEVER-LEAK';
  const authServer = createServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid_grant', error_description: `bad ${SECRET}` }));
  });
  await new Promise<void>(resolve => authServer.listen(0, '127.0.0.1', resolve));
  t.after(() => { authServer.closeAllConnections(); authServer.close(); });
  const addr = authServer.address();
  assert.ok(addr && typeof addr === 'object');

  const w = world(t);
  const at = '2026-12-15T00:00:00.000Z';
  w.store.addCredential({
    id: 'crd_evt', name: 'evt_tok', type: 'token',
    fields: { refresh: { mode: 'oauth2', url: `http://127.0.0.1:${addr.port}/token`, client_id: 'c1' } },
    version: 1, has_secret: true, header_names: [], status: 'ok',
    created_at: at, updated_at: at, last_used_at: null,
    refresh_status: 'ok', refresh_error: null, token_expires_at: '2026-12-15T01:00:00.000Z', refreshed_at: at,
  });
  w.secrets.write('crd_evt', 1, { refresh_secrets: { refresh_token: SECRET } });
  w.secrets.writeRuntime('crd_evt', 1, { access_token: 'tok-0', expires_at: '2026-12-15T01:00:00.000Z', refreshed_at: at });
  // 只有 p1 的应用绑定了该凭证，p2 未绑定
  w.expose('crd_evt', 'svc_p1', 'p1');

  const refresher = createCredentialRefresher({
    store: w.store,
    secrets: w.secrets,
    onRefreshFailed: notice => w.mailbox.credentialRefreshFailed(notice.credential_id, notice.credential_name, notice.reason),
  });
  assert.equal(await refresher.refreshOnUnauthorized({ id: 'crd_evt', version: 1 }, 'tok-0'), null);

  const p1Msgs = w.store.search({ project: 'p1' }, {}, { limit: 20, offset: 0, order: 'asc' }).rows;
  const p2Msgs = w.store.search({ project: 'p2' }, {}, { limit: 20, offset: 0, order: 'asc' }).rows;
  const p1Alerts = p1Msgs.filter(m => m.event_type === 'credential.refresh_failed');
  const p2Alerts = p2Msgs.filter(m => m.event_type === 'credential.refresh_failed');
  assert.equal(p1Alerts.length, 1);
  assert.equal(p2Alerts.length, 0);
  assert.match(p1Alerts[0].body, /刷新/);
  assert.ok(!p1Alerts[0].body.includes(SECRET));
});