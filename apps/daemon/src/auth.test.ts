import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { openProviders, registerAccountCmds } from './ai-provider.ts';
import { registerArtifactCmds } from './artifact.ts';
import { openAgentModels } from './agent-models.ts';
import { openAgentConfig } from './agent-config.ts';
import { openCredentialSecrets, redactCredentialArgs, registerCredentialCmds } from './credential.ts';
import { createAuth, isLoopback, listenRefusal, openPasswords, type AuthOptions } from './auth.ts';
import { createBrowser } from './browser.ts';
import { createBrowserContainers } from './browser-container.ts';
import { createDaemon, type McpCall } from './index.ts';
import { registerUserCmds } from './user.ts';
import { createMailbox } from './mailbox.ts';
import { registerLogCmds } from './log-cmds.ts';
import { registerSystemCmds } from './system-cmds.ts';
import { openLog } from './log.ts';
import { registerManageCmds } from './manage.ts';
import { createConnectors } from './connector.ts';
import { createRunner, createTurns } from './runner.ts';
import { createApps } from './apps.ts';
import { createShell } from './shell.ts';
import { enlistAgent, registerWorkerCmds } from './worker.ts';
import { openStore } from './store.ts';

const errorBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const json = { 'content-type': 'application/json' };
const run = promisify(execFile);

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const PASSWORD = 'test-password';

// 与 main.ts 相同的目录：信箱、频道、只读管理 cmd、account.*、artifact.*、shell.*、worker.*、agent.resume/interrupt，只差 browser.*。这里的测试不起容器，desktop 和 Agent 容器换成假的，运行器不启动。
async function serve(t: TestContext, options: Partial<AuthOptions> = {}) {
  const dir = tempDir(t);
  const store = openStore(join(dir, 'octopus.sqlite'));
  t.after(() => store.close());
  for (const [id, project] of [['ch1', 'p1'], ['ch2', 'p1'], ['cx', 'p2']]) store.addChannel({ id, project, name: id, created_at: '2026-11-02T10:00:00.000Z' });
  const passwords = openPasswords(dir);
  await passwords.set(PASSWORD);
  const turns = createTurns(store);
  const secrets = openCredentialSecrets(dir);
  const apps = createApps({ store, connectors: createConnectors([]) });
  const mailbox = createMailbox({ store, turns, redact: redactCredentialArgs(secrets), resolveTarget: apps.resolveTarget });
  const logs = openLog(dir);
  const auth = createAuth({ passwords, ...options });
  const traces: McpCall[] = [];
  const daemon = createDaemon({ auth, mailbox, turns, log: logs, enabled: apps.enabled, visible: apps.visible, onMcpCall: call => traces.push(call) });
  registerUserCmds(daemon.register, auth);
  enlistAgent(store, 'w1.ch1.local', { grants: ['shell'] });
  const providers = openProviders(dir);
  const models = openAgentModels(dir, providers);
  const config = openAgentConfig(dir, models, store);
  registerManageCmds(daemon.register, store, { list: async () => [] }, config, daemon.sockets, { apps, mailbox });
  apps.register(daemon.register, mailbox);
  registerAccountCmds(daemon.register, providers, async () => {});
  registerCredentialCmds(daemon.register, { store, secrets, mailbox });
  registerLogCmds(daemon.register, logs, store);
  registerSystemCmds(daemon.register, { version: null, started_at: new Date().toISOString() }, { store });
  const noDesktop = () => { throw new Error('这里的测试不起容器'); };
  registerArtifactCmds(daemon.register, store, join(dir, 'artifacts'), { readFile: noDesktop });
  const shell = createShell({ store, desktops: { ensure: noDesktop, exec: noDesktop, list: noDesktop } });
  shell.register(daemon.register);
  t.after(() => shell.stop());
  const noContainer = async () => { throw new Error('这里的测试不起容器'); };
  createRunner({
    store, mailbox, daemon, turns, models, providers: providers.repository, config, shell, url: () => '',
    runtimes: { claude: { start: noContainer, kill: noContainer, removeVolume: noContainer, sweep: noContainer } },
  }).register(daemon.register);
  registerWorkerCmds(daemon.register, { store, mailbox, models, providers: providers.repository, config, desktops: { list: async () => [], remove: async () => false, removeWorkspace: async () => {} }, shell, browser: { closeFor: async () => {} }, daemon });
  daemon.server.listen(0, '127.0.0.1');
  await once(daemon.server, 'listening');
  t.after(() => new Promise<void>(resolve => { daemon.sockets.closeAll(); daemon.server.close(() => resolve()); daemon.server.closeAllConnections(); }));
  const address = daemon.server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(`${base}/${path}`, { method: 'POST', headers: { ...json, ...headers }, body: JSON.stringify(body) });
    return { status: response.status, headers: response.headers, body: z.record(z.string(), z.unknown()).parse(await response.json()) };
  }
  async function login(password = PASSWORD, headers: Record<string, string> = {}) {
    const response = await post('login', { account: 'admin', password }, headers);
    return { ...response, cookie: (response.headers.get('set-cookie') ?? '').split(';')[0] };
  }
  // 以某个身份 describe 后 execute。
  function caller(headers: Record<string, string>) {
    return async (name: string, args: unknown, request_id?: string) => {
      return post('execute', { name, arguments: args, request_id }, headers);
    };
  }
  const bearer = (address: string) => ({ authorization: `Bearer ${daemon.agents.issue(address)}` });
  return { dir, base, daemon, store, apps, passwords, logs, post, login, caller, bearer, traces };
}

test('管理员改密码：文件保护、成功及失败幂等、旧密码失效、会话保留、记录和推送不含密码或哈希', async t => {
  const { dir, base, store, passwords, post, login, caller, logs } = await serve(t);
  const { cookie } = await login();
  const user = caller({ cookie });
  const file = join(dir, 'admin-password.json');
  const before = readFileSync(file, 'utf8');
  const next = 'new-private-password';
  const wrong = { current_password: 'wrong-private-password', new_password: next };
  const frames: unknown[] = [];
  const socket = await new Promise<import('node:stream').Duplex>((resolve, reject) => {
    const req = request(base + '/ws', { headers: { cookie, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': Buffer.alloc(16, 7).toString('base64') } });
    req.on('upgrade', (_response, socket, head) => { frames.push(head.toString()); resolve(socket); });
    req.on('error', reject);
    req.end();
  });
  socket.on('data', data => frames.push(String(data)));
  t.after(() => socket.destroy());
  const failed = await user('user.set_password', wrong, 'wrong-password');
  assert.equal(code(failed), 'CURRENT_PASSWORD_INCORRECT');
  assert.deepEqual(await user('user.set_password', wrong, 'wrong-password'), failed);
  assert.equal(readFileSync(file, 'utf8'), before);
  for (const new_password of ['', 'admin']) {
    assert.equal(code(await user('user.set_password', { current_password: PASSWORD, new_password })), 'INVALID_ARGUMENTS');
    assert.equal(readFileSync(file, 'utf8'), before);
  }
  const args = { current_password: PASSWORD, new_password: next, host: 'unknown-field-private-password', extra: 'extra-private-password' };
  const changed = await user('user.set_password', args, 'change-password');
  assert.deepEqual(changed.body.result, { account: 'admin', changed: true });
  assert.deepEqual(await user('user.set_password', args, 'change-password'), changed);
  assert.equal(code(await user('user.set_password', { ...args, new_password: 'different' }, 'change-password')), 'IDEMPOTENCY_CONFLICT');
  assert.equal(await passwords.verify(PASSWORD), false);
  assert.equal(await passwords.verify(next), true);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal((await user('system.health', {})).status, 200);
  assert.equal((await login(PASSWORD)).status, 401);
  assert.equal((await login(next)).status, 200);
  const row = store.findCall('user:admin', 'user.set_password', 'change-password');
  assert.ok(row);
  assert.equal(row.target, null);
  assert.equal(row.replay, null);
  assert.match(row.body, /hmac-sha256:/);
  const failedRow = store.findCall('user:admin', 'user.set_password', 'wrong-password');
  const malformed = await user('user.set_password', { current_password: { [next]: next }, new_password: next, [next]: next }, 'malformed-password');
  assert.equal(code(malformed), 'INVALID_ARGUMENTS');
  assert.equal(store.findCall('user:admin', 'user.set_password', 'malformed-password'), undefined);
  const record = z.object({ hash: z.string(), salt: z.string() }).parse(JSON.parse(readFileSync(file, 'utf8')));
  const pushed = once(socket, 'data');
  assert.equal((await user('channel.post', { channel: 'ch1', body: 'push-check' })).status, 200);
  await pushed;
  assert.ok(JSON.stringify(frames).includes('push-check'));
  const exposed = JSON.stringify([row, failedRow, malformed, logs.read({}), frames]);
  for (const secret of [PASSWORD, next, wrong.current_password, args.host, args.extra, record.hash, record.salt]) assert.equal(exposed.includes(secret), false);
  assert.equal((await post('logout', {}, { cookie })).status, 200);
});

test('密码修改与登录共用失败计数，失败重试不再次计数，锁定结束后可以修改', async t => {
  let at = 1000;
  const { login, caller } = await serve(t, { now: () => at, maxFailures: 2, lockMs: 1000 });
  const { cookie } = await login();
  const user = caller({ cookie });
  const args = { current_password: 'wrong', new_password: 'updated-password' };
  assert.equal(code(await user('user.set_password', args, 'failed-retry')), 'CURRENT_PASSWORD_INCORRECT');
  assert.equal(code(await user('user.set_password', args, 'failed-retry')), 'CURRENT_PASSWORD_INCORRECT');
  assert.equal((await login('wrong')).status, 401);
  assert.equal(code(await user('user.set_password', { ...args, current_password: PASSWORD })), 'TOO_MANY_ATTEMPTS');
  assert.equal((await login()).status, 429);
  at += 1001;
  assert.equal((await user('user.set_password', { ...args, current_password: PASSWORD })).status, 200);
});

test('Agent 不可发现、描述或调用改密码，拒绝及 MCP trace 不泄露参数', async t => {
  const { dir, post, bearer, traces } = await serve(t);
  const before = readFileSync(join(dir, 'admin-password.json'), 'utf8');
  for (const address of ['chat.ch1.local', 'main.ch1.local', 'w1.ch1.local']) {
    const headers = bearer(address);
    const found = await post('discover', { query: 'user.set_password' }, headers);
    assert.equal(found.body.total, 0);
    assert.equal(code(await post('describe', { name: 'user.set_password' }, headers)), 'NOT_FOUND');
    const denied = await post('execute', { name: 'user.set_password', arguments: { current_password: PASSWORD, new_password: 'agent-secret' } }, headers);
    assert.equal(code(denied), 'NOT_FOUND');
    const mcp = await post('mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'execute', arguments: { name: 'user.set_password', arguments: { current_password: PASSWORD, new_password: 'agent-secret' } } } }, headers);
    assert.equal(JSON.stringify([denied, mcp, traces]).includes('agent-secret'), false);
    assert.equal(JSON.stringify([denied, mcp, traces]).includes(PASSWORD), false);
  }
  assert.equal(new Set(traces.map(call => call.args)).size, 1);
  assert.equal(readFileSync(join(dir, 'admin-password.json'), 'utf8'), before);
});

const code = (r: { body: unknown }) => errorBody.parse(r.body).error.code;
// 参数指向的资源不存在（含调用者范围外的）：状态码、错误码、文案是否为“不存在”。
const missing = (r: { status: number; body: unknown }, message = /不存在/) => [r.status, code(r), message.test(errorBody.parse(r.body).error.message)];

test('系统日志写不进去：登录失败仍回 401，不变成 500；恢复后接着记', async t => {
  const { dir, login, logs } = await serve(t);
  t.mock.method(console, 'error', () => {});
  mkdirSync(join(dir, 'daemon-log.jsonl'));
  const wrong = await login('wrong');
  assert.deepEqual([wrong.status, code(wrong)], [401, 'LOGIN_FAILED']);
  assert.equal((await login()).status, 200);
  rmSync(join(dir, 'daemon-log.jsonl'), { recursive: true });
  assert.equal((await login('wrong')).status, 401);
  const read = logs.read({ source: 'auth' });
  assert.deepEqual(read.logs.map(l => l.message), ['登录失败：账号 admin']);
  assert.notEqual(read.write_failure, null);
});

const corrupted = ['{"hash":FILE-SECRET}', '{"algorithm":"md5","hash":"FILE-SECRET"}'];

test('密码文件损坏时返回通用 500，日志是固定文案，没有请求内容和文件内容', async t => {
  const { dir, post } = await serve(t);
  const logged = t.mock.method(console, 'error', () => {});
  for (const content of corrupted) {
    writeFileSync(join(dir, 'admin-password.json'), content);
    const response = await post('login', { account: 'admin', password: 'BODY-SECRET' }, { cookie: 'octopus_session=COOKIE-SECRET' });
    assert.equal(response.status, 500);
    assert.deepEqual(response.body, { error: { code: 'EXECUTION_FAILED', message: '请求处理失败' } });
    const line = String(logged.mock.calls.at(-1)?.arguments[0]);
    assert.match(line, /^请求处理失败：Error: 管理员密码文件已损坏/);
    assert.ok(!/BODY-SECRET|COOKIE-SECRET|FILE-SECRET/.test(line), line);
  }
  assert.equal(logged.mock.callCount(), 2);
});

test('密码还是默认值时 /login 一律拒绝，正确和错误的密码都一样，不下发会话、不计失败；改密后能登录，改回默认又拒绝', async t => {
  const { dir, login, passwords } = await serve(t, { maxFailures: 2 });
  rmSync(join(dir, 'admin-password.json'));
  for (const password of ['admin', 'wrong', 'other', 'admin']) {
    const refused = await login(password);
    assert.deepEqual([refused.status, refused.body, refused.headers.get('set-cookie')], [403, { error: { code: 'FORBIDDEN', message: '管理员密码还是默认值，请先运行 pnpm admin set-password' } }, null]);
  }
  await passwords.set('a-new-password');
  assert.equal((await login('wrong')).status, 401);
  assert.equal((await login('a-new-password')).status, 200);
  await passwords.set('admin');
  assert.equal((await login('admin')).status, 403);
});

test('未登录访问三个入口返回 401；密码错误 401；登录成功下发会话 cookie；退出后会话失效', async t => {
  const { post, login, logs } = await serve(t);
  for (const path of ['discover', 'describe', 'execute']) {
    const response = await post(path, { name: 'account.list' });
    assert.deepEqual([response.status, code(response)], [401, 'UNAUTHENTICATED']);
    assert.equal((await post(path, {}, { cookie: 'octopus_session=forged' })).status, 401);
    assert.equal((await post(path, {}, { authorization: 'Bearer forged' })).status, 401);
    assert.equal((await post(path, {}, { authorization: 'Basic YWRtaW46YWRtaW4=' })).status, 401);
  }
  const wrong = await login('wrong');
  assert.deepEqual([wrong.status, code(wrong), wrong.headers.get('set-cookie')], [401, 'LOGIN_FAILED', null]);
  const unknown = await post('login', { account: 'root', password: 'admin' });
  assert.deepEqual([unknown.status, code(unknown)], [401, 'LOGIN_FAILED']);
  // 系统日志只记已有的账号；账号框里的原文可能是误填的密码，不记。
  const typo = await post('login', { account: 'hunter2-secret', password: 'x' });
  assert.equal(typo.status, 401);
  assert.deepEqual(logs.read({ source: 'auth' }).logs.map(l => l.message), ['登录失败：未知账号', '登录失败：未知账号', '登录失败：账号 admin']);
  assert.ok(!JSON.stringify(logs.read()).includes('hunter2-secret'));
  assert.equal((await post('login', { account: 'admin' })).status, 400);

  const ok = await login();
  assert.equal(ok.status, 200);
  assert.equal(ok.body.account, 'admin');
  const set = ok.headers.get('set-cookie') ?? '';
  assert.match(set, /^octopus_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=43200$/);
  assert.ok(!set.includes('Secure'));
  assert.equal((await post('discover', {}, { cookie: ok.cookie })).status, 200);

  const out = await post('logout', {}, { cookie: ok.cookie });
  assert.equal(out.status, 200);
  assert.match(out.headers.get('set-cookie') ?? '', /^octopus_session=; .*Max-Age=0/);
  assert.equal((await post('discover', {}, { cookie: ok.cookie })).status, 401);
});

// 用 node:http 发请求。end 为 false 时写完 chunks 不结束请求，等服务端回复：能收到回复说明服务端没等请求体读完。
function rawPost(base: string, path: string, headers: Record<string, string>, chunks: Buffer[], end = true) {
  return new Promise<{ status: number; connection: string | undefined; body: unknown }>((resolve, reject) => {
    const req = request(`${base}/${path}`, { method: 'POST', headers: { ...json, ...headers } }, response => {
      const parts: Buffer[] = [];
      response.on('data', (chunk: Buffer) => parts.push(chunk));
      response.on('end', () => {
        resolve({ status: response.statusCode ?? 0, connection: response.headers.connection, body: JSON.parse(Buffer.concat(parts).toString('utf8')) });
        req.destroy();
      });
      response.on('error', reject);
    });
    req.on('error', reject);
    for (const chunk of chunks) req.write(chunk);
    if (end) req.end();
    else req.flushHeaders();
  });
}

test('请求体超过 1 MiB 返回 413 并关闭连接，不读完整个请求体；正常登录不受影响', async t => {
  const { base, login } = await serve(t);
  // 声明超限：只发请求头，不发请求体也立即回复
  const declared = await rawPost(base, 'login', { 'content-length': String(2 * 1024 * 1024) }, [], false);
  assert.deepEqual([declared.status, declared.connection, code(declared)], [413, 'close', 'PAYLOAD_TOO_LARGE']);
  // 不带 content-length（chunked）：实际字节数刚超过上限、请求还没结束时就回复
  const pieces = Array.from({ length: 16 }, () => Buffer.alloc(64 * 1024, 'x'));
  const chunked = await rawPost(base, 'login', {}, [Buffer.from('{"account":"admin","password":"'), ...pieces], false);
  assert.deepEqual([chunked.status, chunked.connection, code(chunked)], [413, 'close', 'PAYLOAD_TOO_LARGE']);
  const ok = await login();
  assert.equal(ok.status, 200);
  const small = Buffer.from(JSON.stringify({ account: 'admin', password: PASSWORD }));
  assert.equal((await rawPost(base, 'login', {}, [small])).status, 200);
});

test('经 HTTPS 反向代理登录时 cookie 加 Secure', async t => {
  const { login } = await serve(t);
  assert.match((await login(PASSWORD, { 'x-forwarded-proto': 'https' })).headers.get('set-cookie') ?? '', /; Secure$/);
});

test('会话到期失效', async t => {
  let clock = 0;
  const { post, login } = await serve(t, { now: () => clock, sessionTtlMs: 1000 });
  const { cookie } = await login();
  clock = 999;
  assert.equal((await post('discover', {}, { cookie })).status, 200);
  clock = 1000;
  assert.equal((await post('discover', {}, { cookie })).status, 401);
});

test('连续登录失败后短时锁定，锁定期间正确密码也被拒；到期后恢复', async t => {
  let clock = 0;
  const { login } = await serve(t, { now: () => clock, maxFailures: 3, lockMs: 60_000 });
  // 并发的猜测也逐次计数
  const guesses = await Promise.all([login('a'), login('b'), login('c'), login('d')]);
  assert.deepEqual(guesses.map(g => g.status), [401, 401, 401, 429]);
  const locked = await login();
  assert.deepEqual([locked.status, code(locked), locked.headers.get('retry-after'), locked.headers.get('set-cookie')], [429, 'TOO_MANY_ATTEMPTS', '60', null]);
  clock = 59_000;
  assert.equal((await login()).headers.get('retry-after'), '1');
  clock = 60_000;
  assert.equal((await login()).status, 200);
  // 成功登录清零计数
  assert.deepEqual([(await login('x')).status, (await login('y')).status, (await login()).status], [401, 401, 200]);
});

test('Agent 令牌：每个地址一个，重新签发作废旧令牌；不能为非 Agent 地址签发，也没有 HTTP 申请入口', async t => {
  const { daemon, post, login } = await serve(t);
  const first = daemon.agents.issue('main.ch1.local');
  assert.equal((await post('discover', {}, { authorization: `Bearer ${first}` })).status, 200);
  const second = daemon.agents.issue('main.ch1.local');
  assert.equal((await post('discover', {}, { authorization: `Bearer ${first}` })).status, 401);
  assert.equal((await post('discover', {}, { authorization: `Bearer ${second}` })).status, 200);
  daemon.agents.revoke('main.ch1.local');
  assert.equal((await post('discover', {}, { authorization: `Bearer ${second}` })).status, 401);
  for (const address of ['user:admin', 'web1.local', 'local', 'Main.ch1.local']) assert.throws(() => daemon.agents.issue(address), /不是 Agent 地址/);
  const { cookie } = await login();
  for (const path of ['token', 'agent-token', 'tokens/issue']) assert.equal((await post(path, { address: 'main.ch1.local' }, { cookie })).status, 404);
  // 带了 Authorization 就只认令牌，不再回落到 cookie
  assert.equal((await post('discover', {}, { cookie, authorization: 'Bearer forged' })).status, 401);
});

// design.md 第 7 节权限表中已注册的 cmd。
const visible: Record<string, string[]> = {
  user: ['account.check', 'account.clear_quota', 'account.create', 'account.delete', 'account.fetch_models', 'account.list', 'account.update', 'agent.get', 'agent.interrupt', 'agent.list', 'agent.resume', 'app.add', 'app.get', 'app.list', 'app.project_options', 'app.remove', 'app.update', 'approval.decide', 'approval.list', 'artifact.get', 'artifact.list', 'channel.archive', 'channel.create', 'channel.delete', 'channel.dialogue', 'channel.list', 'channel.mark_read', 'channel.post', 'channel.read', 'channel.ui_respond', 'channel.unarchive', 'channel.update', 'conn.close', 'conn.list', 'credential.add', 'credential.delete', 'credential.list', 'credential.refresh', 'credential.update', 'desktop.get', 'desktop.health', 'desktop.list', 'desktop.recycle', 'desktop.restart', 'history.chain_stats', 'history.get', 'history.search', 'log.read', 'project.create', 'project.delete', 'project.get', 'project.list', 'project.update', 'rule.list', 'rule.revoke', 'schedule.create', 'schedule.delete', 'schedule.get', 'schedule.list', 'schedule.run_now', 'schedule.update', 'system.alerts', 'system.alerts_dismiss', 'system.config_update', 'system.health', 'user.set_password', 'worker.stop', 'worker.update'],
  // main 只调度：没有 channel.post、shell.*、browser.*、artifact.save
  main: ['agent.get', 'agent.list', 'agent.progress', 'agent.resume', 'agent.sleep', 'artifact.delete', 'artifact.get', 'artifact.list', 'channel.dialogue', 'channel.list', 'channel.read', 'desktop.get', 'desktop.health', 'desktop.list', 'desktop.recycle', 'desktop.restart', 'history.chain_stats', 'history.get', 'history.search', 'inbox.ack', 'inbox.claim', 'inbox.read', 'log.read', 'outbox.send', 'project.get', 'schedule.create', 'schedule.delete', 'schedule.get', 'schedule.list', 'schedule.run_now', 'schedule.update', 'target.list', 'worker.spawn', 'worker.stop', 'worker.update'],
  worker: ['agent.get', 'agent.list', 'agent.progress', 'artifact.save', 'history.chain_stats', 'history.get', 'history.search', 'inbox.ack', 'inbox.claim', 'inbox.read', 'log.read', 'outbox.send', 'shell.close', 'shell.exec', 'target.list'],
  chat: ['agent.get', 'artifact.get', 'channel.dialogue', 'channel.post', 'channel.read', 'history.chain_stats', 'history.get', 'history.search', 'inbox.ack', 'inbox.claim', 'inbox.read', 'outbox.send', 'schedule.get', 'schedule.list'],
};

test('user 与 chat、main、worker 各自只看到、只能执行自己的 cmd；越权不进目录，chat 执行 log.read 返回 FORBIDDEN', async t => {
  const { post, login, bearer, store } = await serve(t);
  const identities: Record<string, Record<string, string>> = {
    user: { cookie: (await login()).cookie }, main: bearer('main.ch1.local'), worker: bearer('w1.ch1.local'), chat: bearer('chat.ch1.local'),
  };
  const names = z.object({ cmds: z.array(z.object({ name: z.string() })), total: z.number() });
  const all = [...new Set(Object.values(visible).flat())].sort();
  const described = new Set<string>();
  for (const [role, headers] of Object.entries(identities)) {
    const found = names.parse((await post('discover', { limit: 100 }, headers)).body);
    assert.deepEqual(found.cmds.map(c => c.name).sort(), visible[role], role);
    assert.equal(found.total, visible[role].length);
    for (const name of visible[role]) {
      assert.equal((await post('describe', { name }, headers)).status, 200, `${role} describe ${name}`);
      described.add(name);
    }
  }
  assert.deepEqual([...described].sort(), all);
  const app = await post('execute', { name: 'app.get', arguments: { name: 'daemon' } }, identities.user);
  assert.equal(app.status, 200);
  assert.equal(z.object({ result: z.object({ name: z.string() }) }).parse(app.body).result.name, 'daemon');
  const before = store.search({ project: 'p1' }, { kind: 'call' }, { limit: 1000, offset: 0, order: 'asc' }).total;
  for (const [role, headers] of Object.entries(identities)) {
    for (const name of all.filter(n => !visible[role].includes(n))) {
      const described = await post('describe', { name }, headers);
      assert.deepEqual([described.status, code(described)], [404, 'NOT_FOUND'], `${role} describe ${name}`);
      const executed = await post('execute', { name, arguments: {} }, headers);
      const expected = role === 'chat' && name === 'log.read' ? [403, 'FORBIDDEN'] : [404, 'NOT_FOUND'];
      assert.deepEqual([executed.status, code(executed)], expected, `${role} execute ${name}`);
    }
  }
  // 越权调用没有执行，也没有写执行记录
  assert.equal(store.search({ project: 'p1' }, { kind: 'call' }, { limit: 1000, offset: 0, order: 'asc' }).total, before);
});

test('浏览器接管命令仅登录用户可调用，Agent 不能发现或执行', async t => {
  const { dir, daemon, store, apps, post, login, bearer } = await serve(t);
  const container = createBrowserContainers({ instance: dir, database: 'auth-test', docker: {
    async run(args) {
      assert.deepEqual(args.slice(0, 2), ['container', 'inspect']);
      return { code: 1, stdout: '', stderr: 'No such container' };
    },
    spawn() { assert.fail('不应启动容器或连接浏览器'); },
  } });
  createBrowser({ store, artifacts: dir, container }).register(daemon.register, { apps });
  const user = { cookie: (await login()).cookie };
  for (const name of ['browsers.activate_page', 'browsers.close_page']) {
    const args = { name, arguments: { target: 'chrome', page_id: 'popup' } };
    assert.equal((await post('describe', { name }, user)).status, 200);
    const stopped = await post('execute', args, user);
    assert.equal(code(stopped), 'INVALID_ARGUMENTS');
    assert.match(errorBody.parse(stopped.body).error.message, /浏览器未启动/);
    for (const address of ['chat.ch1.local', 'main.ch1.local', 'w1.ch1.local']) {
      const headers = bearer(address);
      for (const response of [await post('describe', { name }, headers), await post('execute', args, headers)]) {
        assert.deepEqual([response.status, code(response)], [404, 'NOT_FOUND']);
      }
    }
  }
});

const scheduleInput = { name: '发布检查', trigger_kind: 'cron', cron_expr: '0 9 * * 1-5', prompt: '检查发布进度' };
const planResult = z.object({ schedule: z.object({ id: z.string(), project_id: z.string(), channel_id: z.string(), name: z.string() }) });
const pendingPlans = z.object({ approvals: z.array(z.object({ id: z.number(), cmd: z.string(), project: z.string(), channel: z.string(), target: z.string(),
  schedule_summary: z.object({ name: z.string(), prompt: z.string(), trigger_kind: z.string(), cron_expr: z.string(), channel_id: z.string(), changes: z.array(z.string()).optional() }),
})) });

test('main 的计划写入须审批，规则和自动执行同样生效，用户管理直接执行', { timeout: 10000 }, async t => {
  const { caller, login, bearer, store } = await serve(t);
  const user = caller({ cookie: (await login()).cookie });
  const main = caller(bearer('main.ch1.local'));
  const waitApproval = async (cmd: string) => {
    for (let i = 0; i < 100; i++) {
      const { approvals } = pendingPlans.parse((await user('approval.list', {})).body.result);
      const entry = approvals.find(a => a.cmd === cmd);
      if (entry) return entry;
      await delay(10);
    }
    assert.fail(`${cmd} 未进入等待审批`);
  };
  const create = main('schedule.create', scheduleInput, 'new-plan');
  const pending = await waitApproval('schedule.create');
  assert.deepEqual([pending.project, pending.channel, pending.target], ['p1', 'ch1', 'local']);
  assert.deepEqual(pending.schedule_summary, { ...scheduleInput, channel_id: 'ch1' });
  assert.deepEqual(store.schedules.list('p1'), []);
  assert.equal((await user('approval.decide', { id: pending.id, decision: 'project' })).status, 200);
  const { schedule } = planResult.parse((await create).body.result);
  const { id } = schedule;
  assert.deepEqual([schedule.project_id, schedule.channel_id, store.schedules.get(id)?.prompt], ['p1', 'ch1', scheduleInput.prompt]);
  assert.equal((await main('schedule.create', { ...scheduleInput, name: '按规则', channel_id: 'ch2' }, 'rule-plan')).status, 200);
  assert.equal(store.findCall('main.ch1.local', 'schedule.create', 'rule-plan')?.authorization, 'rule');

  const move = main('schedule.update', { id, channel_id: 'ch2', enabled: false }, 'move-plan');
  const update = await waitApproval('schedule.update');
  assert.deepEqual([update.channel, update.schedule_summary.channel_id, update.schedule_summary.changes], ['ch1', 'ch2', ['channel_id', 'enabled']]);
  assert.equal(store.schedules.get(id)?.channel_id, 'ch1');
  assert.equal((await user('approval.decide', { id: update.id, decision: 'once' })).status, 200);
  assert.equal((await move).status, 200);
  assert.equal(store.schedules.get(id)?.enabled, false);
  assert.equal(store.schedules.get(id)?.channel_id, 'ch2');
  const history = z.object({ schedule_summary: z.object({ channel_id: z.string(), name: z.string() }) });
  assert.deepEqual(history.parse((await user('history.get', { id: update.id })).body.result).schedule_summary, { channel_id: 'ch2', name: scheduleInput.name });

  const run = main('schedule.run_now', { id }, 'run-plan');
  const runApproval = await waitApproval('schedule.run_now');
  assert.deepEqual([runApproval.channel, runApproval.schedule_summary.channel_id], ['ch1', 'ch2']);
  assert.deepEqual(store.schedules.recent(id, 5), []);
  assert.equal((await user('approval.decide', { id: runApproval.id, decision: 'once' })).status, 200);
  assert.equal((await run).status, 200);
  assert.equal(store.schedules.recent(id, 5).length, 1);

  const remove = main('schedule.delete', { id }, 'delete-plan');
  const deletion = await waitApproval('schedule.delete');
  assert.deepEqual([deletion.channel, deletion.schedule_summary.channel_id], ['ch1', 'ch2']);
  assert.ok(store.schedules.get(id));
  assert.equal((await user('approval.decide', { id: deletion.id, decision: 'reject' })).status, 200);
  assert.equal(code(await remove), 'FORBIDDEN');
  assert.ok(store.schedules.get(id));

  const key = { id, project_id: 'p1' };
  for (const enabled of [true, false]) {
    assert.equal((await user('schedule.update', { ...key, enabled })).status, 200);
    assert.equal(store.schedules.get(id)?.enabled, enabled);
  }
  assert.equal((await user('schedule.run_now', key)).status, 200);
  assert.equal(store.schedules.recent(id, 5).length, 2);
  assert.equal((await user('schedule.delete', key)).status, 200);
  assert.equal(store.schedules.get(id), undefined);
  assert.deepEqual(pendingPlans.parse((await user('approval.list', {})).body.result).approvals, []);

  assert.equal((await user('project.update', { id: 'p2', auto_run: true })).status, 200);
  const secondMain = caller(bearer('main.cx.local'));
  assert.equal((await secondMain('schedule.create', scheduleInput, 'auto-plan')).status, 200);
  assert.equal(store.findCall('main.cx.local', 'schedule.create', 'auto-plan')?.authorization, 'auto');
  assert.equal(store.schedules.list('p2')[0]?.channel_id, 'cx');
});

test('计划 Agent 只能访问本项目，停用计划模块会拒绝调用并作废等待中的变更', { timeout: 10000 }, async t => {
  const { caller, login, bearer, post, store } = await serve(t);
  const user = caller({ cookie: (await login()).cookie });
  const mainHeaders = bearer('main.ch1.local');
  const main = caller(mainHeaders);
  const chat = caller(bearer('chat.ch1.local'));
  const { schedule: foreign } = planResult.parse((await user('schedule.create', { ...scheduleInput, project_id: 'p2', channel_id: 'cx' })).body.result);
  for (const agent of [main, chat]) {
    assert.deepEqual(z.object({ schedules: z.array(z.unknown()) }).parse((await agent('schedule.list', {})).body.result).schedules, []);
    assert.equal(code(await agent('schedule.list', { project_id: 'p2' })), 'FORBIDDEN');
    for (const scope of [{}, { project_id: 'p2' }]) assert.equal(code(await agent('schedule.get', { ...scope, id: foreign.id })), 'FORBIDDEN');
  }
  for (const scope of [{}, { project_id: 'p2' }]) {
    assert.equal(code(await main('schedule.create', { ...scheduleInput, ...scope, channel_id: 'cx' })), 'FORBIDDEN');
    for (const cmd of ['schedule.update', 'schedule.delete', 'schedule.run_now']) {
      assert.equal(code(await main(cmd, { ...scope, id: foreign.id })), 'FORBIDDEN');
      assert.equal(code(await chat(cmd, { ...scope, id: foreign.id })), 'NOT_FOUND');
    }
  }
  assert.equal(code(await chat('schedule.create', scheduleInput)), 'NOT_FOUND');
  const { schedule: own } = planResult.parse((await user('schedule.create', { ...scheduleInput, project_id: 'p1', channel_id: 'ch2' })).body.result);
  for (const agent of [main, chat]) assert.equal(planResult.parse((await agent('schedule.get', { id: own.id })).body.result).schedule.id, own.id);
  assert.equal(code(await main('schedule.update', { id: own.id, channel_id: 'cx' })), 'FORBIDDEN');
  assert.deepEqual(pendingPlans.parse((await user('approval.list', {})).body.result).approvals, []);
  const queued = main('schedule.update', { id: own.id, enabled: false }, 'disabled-plan');
  for (let i = 0; i < 100 && !store.findCall('main.ch1.local', 'schedule.update', 'disabled-plan'); i++) await delay(10);
  assert.equal(store.findCall('main.ch1.local', 'schedule.update', 'disabled-plan')?.state, 'waiting');
  assert.equal((await user('project.update', { id: 'p1', disabled_apps: ['schedules'] })).status, 200);
  assert.equal(code(await queued), 'FORBIDDEN');
  assert.equal(store.schedules.get(own.id)?.enabled, true);
  const described = await post('describe', { name: 'schedule.create' }, mainHeaders);
  assert.deepEqual([described.status, described.body.enabled], [200, false]);
  assert.equal(code(await main('schedule.create', scheduleInput)), 'CMD_DISABLED');
  assert.equal(code(await main('schedule.list', {})), 'CMD_DISABLED');
  assert.equal(code(await chat('schedule.get', { id: own.id })), 'CMD_DISABLED');
});

test('user 能用 account.* 和 channel.*，Agent 不能用 account.*', async t => {
  const { caller, login, bearer } = await serve(t);
  const user = caller({ cookie: (await login()).cookie });
  const list = await user('account.list', {});
  assert.deepEqual([list.status, list.body.result], [200, []]);
  const channels = await user('channel.list', {});
  assert.deepEqual(z.object({ channels: z.array(z.object({ id: z.string() })) }).parse(channels.body.result).channels.map(c => c.id), ['ch1', 'ch2', 'cx']);
  assert.equal((await user('channel.read', { channel: 'cx' })).status, 200);
  assert.deepEqual(missing(await user('channel.read', { channel: 'nope' })), [400, 'INVALID_ARGUMENTS', true]);
  for (const address of ['main.ch1.local', 'w1.ch1.local', 'chat.ch1.local']) {
    const agent = caller(bearer(address));
    assert.equal(code(await agent('account.list', {})), 'NOT_FOUND');
    assert.equal(code(await agent('account.check', { id: 'x' })), 'NOT_FOUND');
  }
});

test('只读管理 cmd：按角色收窄范围，没有的数据返回空或不存在', async t => {
  const { caller, login, bearer, daemon } = await serve(t);
  const user = caller({ cookie: (await login()).cookie });
  const main = caller(bearer('main.ch1.local'));
  const worker = caller(bearer('w1.ch1.local'));
  const agents = z.object({ agents: z.array(z.object({ address: z.string(), role: z.string(), inbox: z.number(), model: z.null(), desktop: z.null() })) });
  const addresses = async (call: typeof user, args: object) => agents.parse((await call('agent.list', args)).body.result).agents.map(a => a.address);
  assert.deepEqual(await addresses(user, {}), ['chat.ch1.local', 'main.ch1.local', 'w1.ch1.local', 'chat.ch2.local', 'main.ch2.local', 'chat.cx.local', 'main.cx.local']);
  assert.deepEqual(await addresses(user, { project: 'p2' }), ['chat.cx.local', 'main.cx.local']);
  assert.deepEqual(await addresses(main, {}), ['chat.ch1.local', 'main.ch1.local', 'w1.ch1.local', 'chat.ch2.local', 'main.ch2.local']);
  assert.deepEqual(await addresses(main, { role: 'main' }), ['main.ch1.local', 'main.ch2.local']);
  assert.deepEqual(await addresses(main, { project: 'p2' }), []);
  assert.deepEqual(await addresses(worker, {}), ['chat.ch1.local', 'main.ch1.local', 'w1.ch1.local']);
  assert.deepEqual(await addresses(worker, { role: 'worker' }), ['w1.ch1.local']);

  // inbox 是真实的待处理数
  const chat = caller({ authorization: `Bearer ${daemon.agents.issue('chat.ch1.local')}` });
  assert.equal((await chat('outbox.send', { to: 'main.ch1.local', body: '你好' })).status, 200);
  assert.equal(z.object({ inbox: z.number() }).parse((await user('agent.get', { address: 'main.ch1.local' })).body.result).inbox, 1);
  // 跨项目、范围外与不存在报同样的错
  for (const address of ['main.cx.local', 'w9.ch1.local', 'main.nope.local', 'main.ch1.mbp']) assert.deepEqual(missing(await main('agent.get', { address })), [400, 'INVALID_ARGUMENTS', true], address);
  assert.deepEqual(missing(await worker('agent.get', { address: 'main.ch2.local' })), [400, 'INVALID_ARGUMENTS', true]);
  for (const channel of ['cx', 'nope']) assert.deepEqual(missing(await main('channel.read', { channel })), [400, 'INVALID_ARGUMENTS', true], channel);

  const project = z.object({ id: z.string(), channels: z.array(z.object({ id: z.string() })) });
  assert.deepEqual(project.parse((await main('project.get', {})).body.result).channels.map(c => c.id), ['ch1', 'ch2']);
  assert.deepEqual(missing(await main('project.get', { id: 'p2' })), [400, 'INVALID_ARGUMENTS', true]);
  assert.equal(project.parse((await user('project.get', { id: 'p2' })).body.result).id, 'p2');
  const noId = await user('project.get', {});
  assert.deepEqual([noId.status, code(noId)], [400, 'INVALID_ARGUMENTS']);
  assert.match(errorBody.parse(noId.body).error.message, /须提供项目 id/);
  assert.deepEqual(missing(await user('project.get', { id: 'none' })), [400, 'INVALID_ARGUMENTS', true]);

  for (const call of [user, main]) {
    assert.deepEqual((await call('desktop.list', {})).body.result, { desktops: [] });
    assert.deepEqual(missing(await call('desktop.get', { id: 'd1' })), [400, 'INVALID_ARGUMENTS', true]);
  }
  assert.deepEqual(missing(await user('account.check', { id: 'none' }), /未知 AI 提供商/), [400, 'INVALID_ARGUMENTS', true]);
});

test('管理查询和领取的执行记录只存摘要：本频道 worker、chat 读不到 main 查到的完整结果，main 自己按 request_id 回放完整结果', async t => {
  const { caller, bearer } = await serve(t);
  const main = caller(bearer('main.ch1.local'));
  assert.equal((await caller(bearer('chat.ch1.local'))('outbox.send', { to: 'main.ch1.local', body: 'chat 发给 main 的正文' })).status, 200);
  const queries: [string, object][] = [
    ['agent.get', { address: 'main.ch2.local' }], ['agent.list', {}], ['project.get', {}], ['desktop.list', {}], ['inbox.claim', {}],
  ];
  const first: unknown[] = [];
  for (const [i, [name, args]] of queries.entries()) {
    const r = await main(name, args, `q${i}`);
    assert.equal(r.status, 200, name);
    first.push(r.body);
  }
  const results = ['chat.ch2.local', '"inbox"', '"channels"', '"desktops"', 'replay'];
  // 消息本身在 ch1，chat 能读到；worker 只能看自己收发的消息
  const leaked = (json: string, markers = [...results, 'chat 发给 main 的正文']) => markers.filter(s => json.includes(s));

  const worker = caller(bearer('w1.ch1.local'));
  const records = z.object({ messages: z.array(z.object({ id: z.number(), from: z.string(), cmd: z.string().nullable() })) });
  const calls = records.parse((await worker('history.search', { kind: 'call', limit: 100 })).body.result).messages.filter(r => r.from === 'main.ch1.local');
  assert.deepEqual(calls.map(r => r.cmd).sort(), queries.map(([name]) => name).sort());
  assert.deepEqual(leaked(JSON.stringify((await worker('history.search', { limit: 100 })).body)), []);
  for (const r of calls) {
    const got = await worker('history.get', { id: r.id });
    assert.equal(got.status, 200);
    assert.deepEqual(leaked(JSON.stringify(got.body)), [], r.cmd ?? '');
  }
  const agentGet = z.object({ result: z.unknown() }).parse((await worker('history.get', { id: calls.find(r => r.cmd === 'agent.get')?.id })).body.result);
  assert.deepEqual(agentGet.result, { address: 'main.ch2.local' });

  const read = await caller(bearer('chat.ch1.local'))('channel.read', { channel: 'ch1', limit: 100 });
  assert.equal(read.status, 200);
  assert.deepEqual(leaked(JSON.stringify(read.body), results), []);

  for (const [i, [name, args]] of queries.entries()) assert.deepEqual((await main(name, args, `q${i}`)).body, first[i], name);
  assert.equal(z.object({ inbox: z.number(), project: z.string() }).parse(z.object({ result: z.unknown() }).parse(first[0]).result).project, 'p1');
});

test('不同调用者用同一个 request_id，结果互相隔离；同一调用者换参数才冲突', async t => {
  const { caller, login, bearer } = await serve(t);
  const user = caller({ cookie: (await login()).cookie });
  const main = caller(bearer('main.ch1.local'));
  const mainCx = caller(bearer('main.cx.local'));
  const [a, b, c] = await Promise.all([
    user('agent.list', { project: 'p2' }, 'same'), main('agent.list', {}, 'same'), mainCx('agent.list', { role: 'chat' }, 'same'),
  ]);
  assert.deepEqual([a.status, b.status, c.status], [200, 200, 200]);
  const addresses = (r: { body: Record<string, unknown> }) => z.object({ agents: z.array(z.object({ address: z.string() })) }).parse(r.body.result).agents.map(x => x.address);
  assert.deepEqual(addresses(a), ['chat.cx.local', 'main.cx.local']);
  assert.deepEqual(addresses(b), ['chat.ch1.local', 'main.ch1.local', 'w1.ch1.local', 'chat.ch2.local', 'main.ch2.local']);
  assert.deepEqual(addresses(c), ['chat.cx.local']);
  // 各自重试拿回自己的结果
  assert.deepEqual((await user('agent.list', { project: 'p2' }, 'same')).body, a.body);
  assert.deepEqual((await main('agent.list', {}, 'same')).body, b.body);
  assert.equal(code(await main('agent.list', { role: 'main' }, 'same')), 'IDEMPOTENCY_CONFLICT');
});

test('监听地址：回环地址可用默认密码；非回环地址在默认密码下拒绝启动，改密码后可以', async t => {
  const dir = tempDir(t);
  const passwords = openPasswords(dir);
  for (const host of ['127.0.0.1', '127.0.0.53', '::1', 'localhost']) {
    assert.ok(isLoopback(host), host);
    assert.equal(await listenRefusal(host, passwords), undefined);
  }
  for (const host of ['0.0.0.0', '::', '10.0.0.21', 'example.com', '::ffff:127.0.0.1']) {
    assert.ok(!isLoopback(host), host);
    assert.match(await listenRefusal(host, passwords) ?? '', /默认的 admin.*pnpm admin set-password/);
  }
  await passwords.set('a-new-password');
  assert.equal(await listenRefusal('0.0.0.0', passwords), undefined);
});

test('密码文件损坏时，监听非回环地址报固定文案，不带文件内容', async t => {
  const dir = tempDir(t);
  const passwords = openPasswords(dir);
  for (const content of corrupted) {
    writeFileSync(join(dir, 'admin-password.json'), content);
    await assert.rejects(listenRefusal('0.0.0.0', passwords), (e: Error) => /管理员密码文件已损坏/.test(e.message) && !e.message.includes('FILE-SECRET'));
  }
  const state = join(dir, 'state');
  mkdirSync(state);
  writeFileSync(join(state, 'admin-password.json'), corrupted[0]);
  const error = await run(process.execPath, [join(import.meta.dirname, 'main.ts')], {
    env: { ...process.env, OCTOPUS_HOST: '0.0.0.0', PORT: '0', OCTOPUS_STATE_DIR: state, OCTOPUS_DB: join(dir, 'octopus.sqlite') }, timeout: 10_000,
  }).then(() => assert.fail('应当拒绝启动'), (e: { code: number; stdout: string; stderr: string }) => e);
  assert.equal(error.code, 1);
  assert.match(error.stderr, /管理员密码文件已损坏/);
  assert.ok(!`${error.stdout}${error.stderr}`.includes('FILE-SECRET'), error.stderr);
});

test('pnpm start 监听 0.0.0.0 且密码为默认时退出，不打开库、不监听', async t => {
  const dir = tempDir(t);
  const main = join(import.meta.dirname, 'main.ts');
  const db = join(dir, 'octopus.sqlite');
  const error = await run(process.execPath, [main], {
    env: { ...process.env, OCTOPUS_HOST: '0.0.0.0', PORT: '0', OCTOPUS_STATE_DIR: join(dir, 'state'), OCTOPUS_DB: db }, timeout: 10_000,
  }).then(() => assert.fail('应当拒绝启动'), (e: { code: number; stdout: string; stderr: string }) => e);
  assert.equal(error.code, 1);
  assert.match(error.stderr, /0\.0\.0\.0 不是本机回环地址.*默认的 admin.*拒绝启动/);
  assert.equal(error.stdout, '');
  assert.ok(!existsSync(db));
});

test('pnpm admin set-password 从 stdin 改密码：旧密码失效，哈希文件 600 且没有明文，运行中的 daemon 不用重启', async t => {
  const { dir, login } = await serve(t);
  assert.equal((await login()).status, 200);
  const cli = join(import.meta.dirname, 'admin-cli.ts');
  const env = { ...process.env, OCTOPUS_STATE_DIR: dir };
  const setPassword = (input: string) => {
    const pending = run(process.execPath, [cli, 'set-password'], { env });
    pending.child.stdin?.end(input);
    return pending;
  };
  const done = await setPassword('correct horse battery\n');
  assert.match(done.stdout, /管理员密码已更新/);
  const file = join(dir, 'admin-password.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const content = readFileSync(file, 'utf8');
  assert.ok(!content.includes('correct horse') && !content.includes('admin'), content);
  assert.deepEqual(Object.keys(JSON.parse(content)).sort(), ['N', 'algorithm', 'hash', 'p', 'r', 'salt']);
  assert.equal((await login()).status, 401);
  assert.equal((await login('correct horse battery')).status, 200);
  // 再设一次，盐不同
  await setPassword('correct horse battery');
  assert.notEqual(JSON.parse(readFileSync(file, 'utf8')).salt, JSON.parse(content).salt);
  assert.equal((await login('correct horse battery')).status, 200);

  const empty = await setPassword('\n').then(() => assert.fail('空密码应当失败'), (e: { code: number; stderr: string }) => e);
  assert.deepEqual([empty.code, empty.stderr.trim()], [1, '密码不能为空']);
  const usage = await run(process.execPath, [cli, 'set-password', 'in-argv'], { env }).then(() => assert.fail('不接受参数里的密码'), (e: { code: number }) => e);
  assert.equal(usage.code, 1);
});
