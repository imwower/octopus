import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CmdError } from '@octopus/catalog';
import { openCredentialSecrets } from './credential.ts';
import {
  createCredentialRefresher,
  exchangeToken,
  parseExpiry,
  parseJwtExpiry,
  parseTokenRefreshConfig,
  readDotPath,
  TokenRefreshError,
  validateTokenRefreshSecrets,
  type RefreshFailedNotice,
} from './credential-refresh.ts';
import { openStore } from './store.ts';

function fakeJwt(payload: Record<string, unknown>) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.signature_placeholder`;
}

async function startServer(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>,
) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      void Promise.resolve(handler(req, res, Buffer.concat(chunks).toString('utf8'))).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return `http://127.0.0.1:${addr.port}`;
}

function setupStore(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-refresh-'));
  const store = openStore(join(dir, 'octopus.sqlite'));
  const secrets = openCredentialSecrets(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, secrets };
}

test('配置与密文校验：拒绝非法地址、内嵌账号密码、保留请求头、原型链路径与缺项', () => {
  assert.throws(() => parseTokenRefreshConfig({ mode: 'oauth2', url: 'ftp://auth.example.com/token', client_id: 'c1' }), /http 或 https/);
  assert.throws(() => parseTokenRefreshConfig({ mode: 'oauth2', url: 'https://u:p@auth.example.com/token', client_id: 'c1' }), /用户名或密码/);
  assert.throws(() => parseTokenRefreshConfig({ mode: 'oauth2', url: 'https://auth.example.com/token\r\nX: 1', client_id: 'c1' }), /格式不正确/);
  assert.throws(() => parseTokenRefreshConfig({ mode: 'oauth2', url: 'https://auth.example.com/token' }), /client_id/);
  assert.throws(() => parseTokenRefreshConfig({ mode: 'oauth2', url: 'https://auth.example.com/token', client_id: 'c1', header_name: 'Host' }), /保留头/);
  assert.throws(() => parseTokenRefreshConfig({ mode: 'oauth2', url: 'https://auth.example.com/token', client_id: 'c1', header_name: 'Bad Header' }), /格式不对/);
  assert.throws(() => parseTokenRefreshConfig({ mode: 'login', url: 'https://auth.example.com/login', username: 'u1', body_template: '{not-json' }), /合法 JSON/);
  for (const bad of ['__proto__.a', 'data.prototype.token', 'constructor']) {
    assert.throws(() => parseTokenRefreshConfig({ mode: 'login', url: 'https://auth.example.com/login', username: 'u1', token_path: bad }), /保留字段名/);
  }
  const oauthCfg = parseTokenRefreshConfig({ mode: 'oauth2', url: ' https://auth.example.com/token ', client_id: ' cid ', scope: ' read write ', header_name: 'Token' });
  assert.deepEqual(oauthCfg, { mode: 'oauth2', url: 'https://auth.example.com/token', client_id: 'cid', scope: 'read write', header_name: 'Token' });
  assert.throws(() => validateTokenRefreshSecrets(oauthCfg, {}), /refresh_token 或 client_secret/);
  assert.throws(() => validateTokenRefreshSecrets(oauthCfg, { client_secret: 'bad\nsecret' }), /换行或控制字符/);

  const loginCfg = parseTokenRefreshConfig({ mode: 'login', url: 'https://auth.example.com/login', username: 'alice' });
  assert.throws(() => validateTokenRefreshSecrets(loginCfg, {}), /password/);
  assert.throws(() => validateTokenRefreshSecrets(loginCfg, { password: 'ok', client_secret: 'no' }), /不填写 client_secret/);

  // 防原型链读取
  assert.equal(readDotPath({ data: { token: 'abc' } }, '__proto__.polluted'), undefined);
  assert.equal(readDotPath({ data: { token: 'abc' } }, 'data.constructor'), undefined);
  assert.equal(readDotPath({ data: { token: 'abc' } }, 'data.token'), 'abc');

  // 有效期解析：相对秒、Unix 秒、ISO 字符串与 JWT exp
  const nowMs = Date.parse('2026-12-15T00:00:00.000Z');
  assert.equal(parseExpiry(3600, nowMs), '2026-12-15T01:00:00.000Z');
  assert.equal(parseExpiry('1800', nowMs), '2026-12-15T00:30:00.000Z');
  assert.equal(parseExpiry(1797296400, nowMs), new Date(1797296400 * 1000).toISOString());
  assert.equal(parseExpiry('2026-12-15T02:00:00.000Z', nowMs), '2026-12-15T02:00:00.000Z');
  const jwtExpSec = Math.floor(Date.parse('2026-12-15T05:00:00.000Z') / 1000);
  assert.equal(parseJwtExpiry(fakeJwt({ exp: jwtExpSec })), '2026-12-15T05:00:00.000Z');
});

test('OAuth2：支持 client_credentials、refresh_token 与 Refresh Token Rotation 原子持久化', async t => {
  const seen: URLSearchParams[] = [];
  let seq = 0;
  const base = await startServer(t, (req, res, body) => {
    assert.equal(req.method, 'POST');
    assert.match(req.headers['content-type'] ?? '', /application\/x-www-form-urlencoded/);
    const params = new URLSearchParams(body);
    seen.push(params);
    seq += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (params.get('grant_type') === 'client_credentials') {
      res.end(JSON.stringify({ access_token: `cc-tok-${seq}`, expires_in: 120 }));
      return;
    }
    // 第一次 refresh_token 返回轮换后的 refresh_token，第二次不返回（应保留已轮换值）
    if (seq === 2) {
      res.end(JSON.stringify({ access_token: 'rt-tok-1', expires_in: 120, refresh_token: 'rot-rt-2' }));
      return;
    }
    res.end(JSON.stringify({ access_token: 'rt-tok-2', expires_in: 120 }));
  });

  // 1. client_credentials
  let clock = Date.parse('2026-12-15T00:00:00.000Z');
  const cc = await exchangeToken({
    config: { mode: 'oauth2', url: `${base}/oauth/token`, client_id: 'cli-1', scope: 'api:read' },
    secrets: { client_secret: 'sec-1' },
    now: () => clock,
  });
  assert.equal(cc.access_token, 'cc-tok-1');
  assert.equal(cc.expires_at, '2026-12-15T00:02:00.000Z');
  assert.equal(seen[0].get('grant_type'), 'client_credentials');
  assert.equal(seen[0].get('client_id'), 'cli-1');
  assert.equal(seen[0].get('client_secret'), 'sec-1');
  assert.equal(seen[0].get('scope'), 'api:read');

  // 2. refresh_token + rotation 经 coordinator 落盘 0600，并在后续刷新中沿用新 refresh_token
  const { dir, store, secrets } = setupStore(t);
  const at = new Date(clock).toISOString();
  store.addCredential({
    id: 'crd_rt', name: 'oauth_rt', type: 'token',
    fields: { refresh: { mode: 'oauth2', url: `${base}/oauth/token`, client_id: 'cli-rt' } },
    version: 1, has_secret: true, header_names: [], status: 'unchecked',
    created_at: at, updated_at: at, last_used_at: null,
  });
  secrets.write('crd_rt', 1, { refresh_secrets: { client_secret: 'sec-rt', refresh_token: 'orig-rt-1' } });
  const refresher = createCredentialRefresher({ store, secrets, now: () => clock });

  // 首次 prepare（无 runtime 文件）触发刷新并拿到 rot-rt-2
  const first = await refresher.prepare({ id: 'crd_rt', version: 1 });
  assert.equal(first?.token, 'rt-tok-1');
  assert.equal(seen[1].get('grant_type'), 'refresh_token');
  assert.equal(seen[1].get('refresh_token'), 'orig-rt-1');
  const runtimePath = join(dir, 'credentials', 'crd_rt', 'v1.runtime.json');
  assert.equal(statSync(runtimePath).mode & 0o777, 0o600);
  assert.equal(secrets.readRuntime('crd_rt', 1)?.rotated_refresh_token, 'rot-rt-2');
  // 根文件保持不变
  assert.equal(secrets.read('crd_rt', 1).refresh_secrets?.refresh_token, 'orig-rt-1');

  // 推进时钟到临期窗口内（120s TTL，leadMs = 30s -> 推进 95s 后剩 25s <= 30s），触发预刷新且发送 rot-rt-2
  clock += 95_000;
  const second = await refresher.prepare({ id: 'crd_rt', version: 1 });
  assert.equal(second?.token, 'rt-tok-2');
  assert.equal(seen[2].get('refresh_token'), 'rot-rt-2');
  // 上游本次未返回新 refresh_token，运行时应保留 rot-rt-2 且记录 previous_tokens
  const rtAfter = secrets.readRuntime('crd_rt', 1);
  assert.equal(rtAfter?.rotated_refresh_token, 'rot-rt-2');
  assert.deepEqual(rtAfter?.previous_tokens, ['rt-tok-1']);
});

test('Login 模式：默认请求体、JSON 模板防注入、自定义路径、自动探测与 JWT exp 兜底', async t => {
  const received: unknown[] = [];
  const jwtExp = Math.floor(Date.parse('2026-12-15T06:00:00.000Z') / 1000);
  const jwtToken = fakeJwt({ sub: 'u1', exp: jwtExp });

  const base = await startServer(t, (req, res, body) => {
    const parsed = JSON.parse(body);
    received.push(parsed);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/login-default') {
      res.end(JSON.stringify({ data: { token: 'auto-detected-tok', expiresIn: 600 } }));
      return;
    }
    if (req.url === '/login-template') {
      res.end(JSON.stringify({ nested: { jwt: jwtToken } }));
      return;
    }
    res.end(JSON.stringify({ custom: { tk: 'custom-path-tok', exp: 300 } }));
  });

  const nowMs = Date.parse('2026-12-15T00:00:00.000Z');
  // 1. 默认 body + 自动探测 data.token / data.expiresIn
  const r1 = await exchangeToken({
    config: { mode: 'login', url: `${base}/login-default`, username: 'alice' },
    secrets: { password: 'plain-password-1' },
    now: () => nowMs,
  });
  assert.deepEqual(received[0], { username: 'alice', password: 'plain-password-1' });
  assert.equal(r1.access_token, 'auto-detected-tok');
  assert.equal(r1.expires_at, '2026-12-15T00:10:00.000Z');

  // 2. 自定义 JSON body_template + 特殊字符密码（验证无 JSON 注入且不二次替换 {{password}}）+ JWT exp 兜底
  const trickyPassword = 'p"\\},{{username}}';
  const r2 = await exchangeToken({
    config: {
      mode: 'login',
      url: `${base}/login-template`,
      username: 'user-{{password}}',
      body_template: JSON.stringify({ account: '{{username}}', auth: { pwd: '{{password}}', fixed: 42 } }),
      token_path: 'nested.jwt',
    },
    secrets: { password: trickyPassword },
    now: () => nowMs,
  });
  assert.deepEqual(received[1], {
    account: 'user-{{password}}',
    auth: { pwd: trickyPassword, fixed: 42 },
  });
  assert.equal(r2.access_token, jwtToken);
  assert.equal(r2.expires_at, new Date(jwtExp * 1000).toISOString());

  // 3. 自定义 token_path 与 expires_in_path
  const r3 = await exchangeToken({
    config: {
      mode: 'login',
      url: `${base}/login-custom`,
      username: 'bob',
      token_path: 'custom.tk',
      expires_in_path: 'custom.exp',
    },
    secrets: { password: 'pw2' },
    now: () => nowMs,
  });
  assert.equal(r3.access_token, 'custom-path-tok');
  assert.equal(r3.expires_at, '2026-12-15T00:05:00.000Z');
});

test('安全防线：拒绝 3xx 重定向、限制 64 KiB 响应体、超时与错误密文脱敏', async t => {
  const SECRET = 'super-secret-client-val-9999';
  const base = await startServer(t, (req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'http://127.0.0.1/other' }).end();
      return;
    }
    if (req.url === '/oversize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'x'.repeat(70_000) }));
      return;
    }
    if (req.url === '/slow') {
      return; // 故意不响应触发超时
    }
    if (req.url === '/echo-secret-err') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_client', error_description: `bad secret ${SECRET}` }));
      return;
    }
    res.writeHead(500).end();
  });

  await assert.rejects(
    exchangeToken({ config: { mode: 'oauth2', url: `${base}/redirect`, client_id: 'c1' }, secrets: { client_secret: SECRET } }),
    err => err instanceof TokenRefreshError && err.permanent && /不允许重定向/.test(err.message),
  );
  await assert.rejects(
    exchangeToken({ config: { mode: 'oauth2', url: `${base}/oversize`, client_id: 'c1' }, secrets: { client_secret: SECRET } }),
    err => err instanceof TokenRefreshError && err.permanent && /超过大小上限/.test(err.message),
  );
  await assert.rejects(
    exchangeToken({ config: { mode: 'oauth2', url: `${base}/slow`, client_id: 'c1' }, secrets: { client_secret: SECRET }, timeoutMs: 80 }),
    err => err instanceof TokenRefreshError && /超时/.test(err.message),
  );
  await assert.rejects(
    exchangeToken({ config: { mode: 'oauth2', url: `${base}/echo-secret-err`, client_id: 'c1' }, secrets: { client_secret: SECRET } }),
    err => err instanceof TokenRefreshError && err.authRejected && !err.message.includes(SECRET) && err.message.includes('[已隐去]'),
  );
});

test('并发 single-flight 合流与预刷新窗口判断', async t => {
  let upstreamCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });

  const base = await startServer(t, async (_req, res) => {
    upstreamCalls += 1;
    const callNo = upstreamCalls;
    await gate;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: `sf-tok-${callNo}`, expires_in: 600 }));
  });

  const { store, secrets } = setupStore(t);
  let clock = Date.parse('2026-12-15T00:00:00.000Z');
  const at = new Date(clock).toISOString();
  store.addCredential({
    id: 'crd_sf', name: 'sf_tok', type: 'token',
    fields: { refresh: { mode: 'oauth2', url: `${base}/token`, client_id: 'c1' } },
    version: 1, has_secret: true, header_names: [], status: 'unchecked',
    created_at: at, updated_at: at, last_used_at: null,
  });
  secrets.write('crd_sf', 1, { refresh_secrets: { client_secret: 'sec-1' } });
  const refresher = createCredentialRefresher({ store, secrets, now: () => clock });

  // 5 个并发 prepare 合流为 1 次上游请求
  const pending = Array.from({ length: 5 }, () => refresher.prepare({ id: 'crd_sf', version: 1 }));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(upstreamCalls, 1);
  release();
  const results = await Promise.all(pending);
  assert.equal(upstreamCalls, 1);
  for (const item of results) assert.equal(item?.token, 'sf-tok-1');

  // 远未到临期窗口（600s TTL，leadMs = 60s -> 推进 100s 后剩 500s > 60s），不触发预刷新
  clock += 100_000;
  const cached = await refresher.prepare({ id: 'crd_sf', version: 1 });
  assert.equal(cached?.token, 'sf-tok-1');
  assert.equal(upstreamCalls, 1);

  // 推进到剩 50s <= 60s，触发主动预刷新
  clock += 450_000;
  const proactive = await refresher.prepare({ id: 'crd_sf', version: 1 });
  assert.equal(proactive?.token, 'sf-tok-2');
  assert.equal(upstreamCalls, 2);
});

test('版本守卫：换取期间凭证被编辑升版时，陈旧刷新结果被丢弃且不覆盖新版本', async t => {
  let entered!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });

  const base = await startServer(t, async (_req, res) => {
    entered();
    await gate;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: 'stale-v1-tok', expires_in: 600 }));
  });

  const { store, secrets } = setupStore(t);
  const at = '2026-12-15T00:00:00.000Z';
  store.addCredential({
    id: 'crd_vg', name: 'vg_tok', type: 'token',
    fields: { refresh: { mode: 'oauth2', url: `${base}/token`, client_id: 'c1' } },
    version: 1, has_secret: true, header_names: [], status: 'unchecked',
    created_at: at, updated_at: at, last_used_at: null,
    refresh_status: 'ok', refresh_error: null, token_expires_at: at, refreshed_at: at,
  });
  secrets.write('crd_vg', 1, { refresh_secrets: { client_secret: 'sec-v1' } });
  secrets.writeRuntime('crd_vg', 1, { access_token: 'old-v1-tok', expires_at: at, refreshed_at: at });

  const refresher = createCredentialRefresher({ store, secrets, now: () => Date.parse('2026-12-15T00:05:00.000Z') });
  const inFlightRefresh = refresher.refreshOnUnauthorized({ id: 'crd_vg', version: 1 }, 'old-v1-tok');
  await enteredPromise;

  // 在刷新请求在途期间，模拟用户将凭证升级到 version=2
  const v2At = '2026-12-15T00:06:00.000Z';
  const v2Exp = '2026-12-15T01:06:00.000Z';
  store.updateCredential('crd_vg', {
    version: 2,
    refresh_status: 'ok',
    refresh_error: null,
    token_expires_at: v2Exp,
    refreshed_at: v2At,
    updated_at: v2At,
  });
  secrets.write('crd_vg', 2, { refresh_secrets: { client_secret: 'sec-v2' } });
  secrets.writeRuntime('crd_vg', 2, { access_token: 'fresh-v2-tok', expires_at: v2Exp, refreshed_at: v2At });

  release();
  const res = await inFlightRefresh;
  assert.equal(res, null);
  // v1 runtime 未被 stale-v1-tok 覆写，v2 DB 与 runtime 均完好
  assert.equal(secrets.readRuntime('crd_vg', 1)?.access_token, 'old-v1-tok');
  assert.equal(secrets.readRuntime('crd_vg', 2)?.access_token, 'fresh-v2-tok');
  const row = store.getCredential('crd_vg')!;
  assert.equal(row.version, 2);
  assert.equal(row.token_expires_at, v2Exp);
});

test('熔断器：invalid_grant 立即熔断、2 分钟内 3 次 401 抖动熔断、仅首次转换触发通知、manualRefresh 恢复', async t => {
  let mode: 'invalid_grant' | 'ok' = 'invalid_grant';
  let seq = 0;
  let calls = 0;
  const base = await startServer(t, (_req, res) => {
    calls += 1;
    if (mode === 'invalid_grant') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'revoked' }));
      return;
    }
    seq += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: `tok-${seq}`, expires_in: 3600 }));
  });

  const { store, secrets } = setupStore(t);
  let clock = Date.parse('2026-12-15T00:00:00.000Z');
  const at = new Date(clock).toISOString();
  const notices: RefreshFailedNotice[] = [];
  store.addCredential({
    id: 'crd_cb', name: 'cb_tok', type: 'token',
    fields: { refresh: { mode: 'oauth2', url: `${base}/token`, client_id: 'c1' } },
    version: 1, has_secret: true, header_names: [], status: 'ok',
    created_at: at, updated_at: at, last_used_at: null,
    refresh_status: 'ok', refresh_error: null, token_expires_at: '2026-12-15T01:00:00.000Z', refreshed_at: at,
  });
  secrets.write('crd_cb', 1, { refresh_secrets: { refresh_token: 'rt-1' } });
  secrets.writeRuntime('crd_cb', 1, { access_token: 'tok-0', expires_at: '2026-12-15T01:00:00.000Z', refreshed_at: at });

  const refresher = createCredentialRefresher({
    store, secrets, now: () => clock,
    onRefreshFailed: notice => notices.push(notice),
  });

  // 1. invalid_grant 立即熔断并触发一次通知
  assert.equal(await refresher.refreshOnUnauthorized({ id: 'crd_cb', version: 1 }, 'tok-0'), null);
  assert.equal(calls, 1);
  assert.equal(store.getCredential('crd_cb')?.refresh_status, 'failed');
  assert.equal(store.getCredential('crd_cb')?.refresh_error, '刷新令牌已失效，请编辑更新。');
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0], { credential_id: 'crd_cb', credential_name: 'cb_tok', reason: '刷新令牌已失效，请编辑更新。' });

  // 熔断开启后，再次 401 不再打上游也不重复发通知
  assert.equal(await refresher.refreshOnUnauthorized({ id: 'crd_cb', version: 1 }, 'tok-0'), null);
  assert.equal(calls, 1);
  assert.equal(notices.length, 1);

  // 2. 上游恢复，manualRefresh 绕过熔断并清除失败状态
  mode = 'ok';
  const recovered = await refresher.manualRefresh('crd_cb');
  assert.equal(recovered.access_token, 'tok-1');
  assert.equal(store.getCredential('crd_cb')?.refresh_status, 'ok');
  assert.equal(store.getCredential('crd_cb')?.refresh_error, null);
  assert.equal(calls, 2);

  // 3. 模拟多节点互踢：2 分钟内连续 3 次 401 刷新成功，第 4 次 401 触发抖动熔断
  clock += 5_000;
  const r1 = await refresher.refreshOnUnauthorized({ id: 'crd_cb', version: 1 }, 'tok-1');
  assert.equal(r1?.token, 'tok-2');
  clock += 5_000;
  const r2 = await refresher.refreshOnUnauthorized({ id: 'crd_cb', version: 1 }, 'tok-2');
  assert.equal(r2?.token, 'tok-3');
  clock += 5_000;
  const r3 = await refresher.refreshOnUnauthorized({ id: 'crd_cb', version: 1 }, 'tok-3');
  assert.equal(r3?.token, 'tok-4');
  const callsBeforeTrip = calls;

  clock += 5_000;
  const tripped = await refresher.refreshOnUnauthorized({ id: 'crd_cb', version: 1 }, 'tok-4');
  assert.equal(tripped, null);
  assert.equal(calls, callsBeforeTrip, '抖动熔断时不再请求上游');
  assert.equal(store.getCredential('crd_cb')?.refresh_status, 'failed');
  assert.equal(store.getCredential('crd_cb')?.refresh_error, '连续认证失败，已暂停自动刷新，请检查是否存在多节点共用账号。');
  assert.equal(notices.length, 2);
  assert.equal(notices[1].reason, '连续认证失败，已暂停自动刷新，请检查是否存在多节点共用账号。');

  // manualRefresh 恢复并清空抖动计数，之后单次 401 可以再次正常刷新
  const recovered2 = await refresher.manualRefresh('crd_cb');
  assert.equal(recovered2.access_token, 'tok-5');
  assert.equal(store.getCredential('crd_cb')?.refresh_status, 'ok');
  clock += 5_000;
  const afterReset = await refresher.refreshOnUnauthorized({ id: 'crd_cb', version: 1 }, 'tok-5');
  assert.equal(afterReset?.token, 'tok-6');
});

test('manualRefresh 瞬时错误与信号取消不触发熔断或失败事件，认证拒绝仍落库 failed', async t => {
  let mode: '503' | 'hang' | 'invalid_grant' = '503';
  let enteredHang!: () => void;
  const hangEntered = new Promise<void>(resolve => { enteredHang = resolve; });

  const base = await startServer(t, (_req, res) => {
    if (mode === '503') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'temporarily_unavailable' }));
      return;
    }
    if (mode === 'hang') {
      enteredHang();
      return;
    }
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid_grant' }));
  });

  const { store, secrets } = setupStore(t);
  const clock = Date.parse('2026-12-15T00:00:00.000Z');
  const at = new Date(clock).toISOString();
  const exp = new Date(clock + 3600_000).toISOString();
  const notices: RefreshFailedNotice[] = [];
  store.addCredential({
    id: 'crd_man', name: 'man_tok', type: 'token',
    fields: { refresh: { mode: 'oauth2', url: `${base}/token`, client_id: 'c1' } },
    version: 1, has_secret: true, header_names: [], status: 'ok',
    created_at: at, updated_at: at, last_used_at: null,
    refresh_status: 'ok', refresh_error: null, token_expires_at: exp, refreshed_at: at,
  });
  secrets.write('crd_man', 1, { refresh_secrets: { refresh_token: 'rt-1' } });
  secrets.writeRuntime('crd_man', 1, { access_token: 'tok-0', expires_at: exp, refreshed_at: at });

  const refresher = createCredentialRefresher({
    store, secrets, now: () => clock,
    onRefreshFailed: notice => notices.push(notice),
  });

  // 1. 瞬时 503：向上抛 EXECUTION_FAILED，但不置 failed、不发告警
  await assert.rejects(
    refresher.manualRefresh('crd_man'),
    err => err instanceof CmdError && err.code === 'EXECUTION_FAILED' && /503/.test(err.message),
  );
  assert.equal(store.getCredential('crd_man')?.refresh_status, 'ok');
  assert.equal(store.getCredential('crd_man')?.refresh_error, null);
  assert.equal(notices.length, 0);

  // 2. 手动刷新被取消：向上抛 EXECUTION_FAILED，但不置 failed、不发告警
  mode = 'hang';
  const ac = new AbortController();
  const abortedRun = refresher.manualRefresh('crd_man', ac.signal);
  await hangEntered;
  ac.abort();
  await assert.rejects(
    abortedRun,
    err => err instanceof CmdError && err.code === 'EXECUTION_FAILED' && /已取消/.test(err.message),
  );
  assert.equal(store.getCredential('crd_man')?.refresh_status, 'ok');
  assert.equal(store.getCredential('crd_man')?.refresh_error, null);
  assert.equal(notices.length, 0);

  // 3. 认证拒绝 invalid_grant：落库 failed、发告警并抛 EXECUTION_FAILED
  mode = 'invalid_grant';
  await assert.rejects(
    refresher.manualRefresh('crd_man'),
    err => err instanceof CmdError && err.code === 'EXECUTION_FAILED' && /已失效/.test(err.message),
  );
  assert.equal(store.getCredential('crd_man')?.refresh_status, 'failed');
  assert.equal(store.getCredential('crd_man')?.refresh_error, '刷新令牌已失效，请编辑更新。');
  assert.equal(notices.length, 1);
});

test('prepare 与 refreshOnUnauthorized 合流到失败的 manualRefresh 时不抛错，分别回退未过期令牌与返回 null', async t => {
  let entered!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });

  const base = await startServer(t, async (_req, res) => {
    entered();
    await gate;
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'temporarily_unavailable' }));
  });

  const { store, secrets } = setupStore(t);
  const startMs = Date.parse('2026-12-15T00:00:00.000Z');
  // 120s TTL（leadMs = 30s），当前推进 100s（剩 20s）：进入预刷新窗口但尚未过期
  const nowMs = startMs + 100_000;
  const at = new Date(startMs).toISOString();
  const exp = new Date(startMs + 120_000).toISOString();
  store.addCredential({
    id: 'crd_join', name: 'join_tok', type: 'token',
    fields: { refresh: { mode: 'oauth2', url: `${base}/token`, client_id: 'c1' } },
    version: 1, has_secret: true, header_names: [], status: 'ok',
    created_at: at, updated_at: at, last_used_at: null,
    refresh_status: 'ok', refresh_error: null, token_expires_at: exp, refreshed_at: at,
  });
  secrets.write('crd_join', 1, { refresh_secrets: { client_secret: 'sec-1' } });
  secrets.writeRuntime('crd_join', 1, { access_token: 'unexpired-tok', expires_at: exp, refreshed_at: at });

  const refresher = createCredentialRefresher({ store, secrets, now: () => nowMs });
  const manualPromise = refresher.manualRefresh('crd_join');
  await enteredPromise;

  // 在 manualRefresh 在途时，并发进入 prepare 和 refreshOnUnauthorized 合流等待
  const prepPromise = refresher.prepare({ id: 'crd_join', version: 1 });
  const unauthPromise = refresher.refreshOnUnauthorized({ id: 'crd_join', version: 1 }, 'unexpired-tok');

  release();

  await assert.rejects(
    manualPromise,
    err => err instanceof CmdError && err.code === 'EXECUTION_FAILED',
  );
  // prepare 捕获 manualRefresh 拒绝并回退到尚未过期的现有令牌
  const prepared = await prepPromise;
  assert.equal(prepared?.token, 'unexpired-tok');
  // refreshOnUnauthorized 捕获拒绝并遵守 null 返回契约
  const retried = await unauthPromise;
  assert.equal(retried, null);
});

test('prepare 失败语义：瞬时刷新失败不带 upstreamStatus，认证/永久失败及已熔断失败带 upstreamStatus=401', async t => {
  let mode: '503' | 'invalid_grant' = '503';
  const base = await startServer(t, (_req, res) => {
    if (mode === '503') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'temporarily_unavailable' }));
      return;
    }
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid_grant' }));
  });

  const { store, secrets } = setupStore(t);
  const startMs = Date.parse('2026-12-15T00:00:00.000Z');
  const at = new Date(startMs).toISOString();
  const expiredAt = new Date(startMs - 60_000).toISOString();
  store.addCredential({
    id: 'crd_prep', name: 'prep_tok', type: 'token',
    fields: { refresh: { mode: 'oauth2', url: `${base}/token`, client_id: 'c1' } },
    version: 1, has_secret: true, header_names: [], status: 'ok',
    created_at: at, updated_at: at, last_used_at: null,
    refresh_status: 'ok', refresh_error: null, token_expires_at: expiredAt, refreshed_at: at,
  });
  secrets.write('crd_prep', 1, { refresh_secrets: { refresh_token: 'rt-1' } });
  secrets.writeRuntime('crd_prep', 1, { access_token: 'expired-tok', expires_at: expiredAt, refreshed_at: at });

  const refresher = createCredentialRefresher({ store, secrets, now: () => startMs });

  // 1. 瞬时 503：抛 EXECUTION_FAILED，但不置 refresh_status=failed，且不附带 upstreamStatus
  await assert.rejects(
    refresher.prepare({ id: 'crd_prep', version: 1 }),
    err => err instanceof CmdError && err.code === 'EXECUTION_FAILED' && err.upstreamStatus === undefined,
  );
  assert.equal(store.getCredential('crd_prep')?.refresh_status, 'ok');

  // 2. 认证拒绝 invalid_grant：落库 refresh_status=failed，并附带 upstreamStatus=401
  mode = 'invalid_grant';
  await assert.rejects(
    refresher.prepare({ id: 'crd_prep', version: 1 }),
    err => err instanceof CmdError && err.code === 'EXECUTION_FAILED' && err.upstreamStatus === 401,
  );
  assert.equal(store.getCredential('crd_prep')?.refresh_status, 'failed');

  // 3. 已熔断状态下令牌已过期：直接抛 EXECUTION_FAILED 并附带 upstreamStatus=401
  await assert.rejects(
    refresher.prepare({ id: 'crd_prep', version: 1 }),
    err => err instanceof CmdError && err.code === 'EXECUTION_FAILED' && err.upstreamStatus === 401,
  );
});
