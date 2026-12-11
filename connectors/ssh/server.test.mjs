import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ssh2 from 'ssh2';
import { createSshServer } from './server.mjs';

const { Server, utils } = ssh2;
const { STATUS_CODE, OPEN_MODE } = utils.sftp;
const TOKEN = 'synthetic-workspace-token-0123456789';
const WORKER = 'worker-a';
const USER = 'operator';
const PASSWORD = 'synthetic-test-password';
const SHORT_PASSWORD = 'pw123456';
const PASSPHRASE = 'synthetic-test-passphrase';
const keyPair = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = (key, options) => key.export({ format: 'pem', type: 'pkcs1', ...options });
const hostKey = pem(keyPair().privateKey);
const privateKey = keyPair().privateKey;
const rawKey = pem(privateKey);
const rawKeyLines = rawKey.trim().split('\n');
const rawKeyBody = rawKeyLines.slice(1, -1).join('');
const shortTail = rawKeyBody.slice(-4);
const shortTailKey = `${rawKeyLines[0]}\n${rawKeyBody.slice(0, -4).match(/.{1,64}/g).join('\n')}\n${shortTail}\n${rawKeyLines.at(-1)}\n`;
const encryptedKey = pem(privateKey, { cipher: 'aes-256-cbc', passphrase: PASSPHRASE });
const userPublic = utils.parseKey(rawKey).getPublicSSH();
const fingerprint = `SHA256:${createHash('sha256').update(utils.parseKey(hostKey).getPublicSSH()).digest('base64').slice(0, -1)}`;
const password = { authorization: `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}` };
const keyHeaders = key => ({ 'x-octopus-auth-type': 'key', 'x-octopus-auth-key': Buffer.from(key).toString('base64') });
const optionsHeader = options => Buffer.from(JSON.stringify(options)).toString('base64url');

async function listen(t, server, stop = () => {}) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); stop(); }));
  return server.address().port;
}

async function fixture(t, overrides = {}) {
  const connections = new Set();
  const auth = [];
  const commands = [];
  const files = new Map([['/remote/binary', Buffer.from([0, 4, 255, 1, 3])], ['/remote/empty', Buffer.alloc(0)]]);
  let notifyConnect;
  let notifySlow;
  const connected = new Promise(resolve => { notifyConnect = resolve; });
  const slow = new Promise(resolve => { notifySlow = resolve; });
  const server = new Server({ hostKeys: [hostKey] }, peer => {
    connections.add(peer);
    peer.on('error', () => {});
    peer.on('close', () => connections.delete(peer));
    notifyConnect(peer);
    peer.on('authentication', ctx => {
      auth.push(ctx.method);
      if (ctx.username !== USER) return ctx.reject();
      if (ctx.method === 'password' && (ctx.password === PASSWORD || ctx.password === SHORT_PASSWORD)) return ctx.accept();
      if (ctx.method === 'publickey' && ctx.key.data.equals(userPublic)) return ctx.accept();
      ctx.reject(['password', 'publickey']);
    });
    peer.on('ready', () => peer.on('session', accept => {
      const session = accept();
      session.on('exec', (open, _reject, { command }) => {
        const stream = open();
        commands.push(command);
        if (command === 'slow') { notifySlow(stream); return; }
        if (command === 'disconnect') { peer.end(); return; }
        if (command === 'invalid') {
          stream.stderr.write(`failure: ${rawKey}\n${Buffer.from(rawKey).toString('base64')}`);
          stream.exit(12);
        } else if (command === 'large') {
          stream.write('abcdefghij');
          stream.stderr.write('error');
          stream.exit(0);
        } else if (command === 'secret') {
          stream.write('prefix ' + PASSWORD.slice(0, 5));
          stream.write(PASSWORD.slice(5));
          stream.exit(0);
        } else if (command === 'short-tail') {
          stream.write(`normal-${shortTail}-ok\n`);
          stream.exit(0);
        } else if (command === 'expand') {
          stream.write(`before:${SHORT_PASSWORD}:after`);
          stream.exit(0);
        } else {
          stream.write('ok\n');
          stream.stderr.write('note\n');
          stream.exit(0);
        }
        stream.end();
      });
      session.on('sftp', open => {
        const sftp = open();
        const handles = new Map();
        let next = 0;
        function handle(id, value) {
          const key = String(next++);
          handles.set(key, value);
          sftp.handle(id, Buffer.from(key));
        }
        sftp.on('OPENDIR', (id, path) => path === '/remote' ? handle(id, { page: 0 }) : sftp.status(id, STATUS_CODE.NO_SUCH_FILE));
        sftp.on('READDIR', (id, key) => {
          const dir = handles.get(key.toString());
          const page = dir.page++;
          if (page > 1) return sftp.status(id, STATUS_CODE.EOF);
          const filename = page === 0 ? 'binary' : 'dir';
          sftp.name(id, [{ filename, longname: filename, attrs: { size: 5, mode: page === 0 ? 0o100644 : 0o040755 } }]);
        });
        sftp.on('OPEN', (id, path, flags) => {
          if (flags & OPEN_MODE.WRITE) files.set(path, Buffer.alloc(0));
          if (!files.has(path)) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE);
          handle(id, { path });
        });
        sftp.on('READ', (id, key, offset, length) => {
          const bytes = files.get(handles.get(key.toString()).path).subarray(offset, offset + length);
          if (bytes.length === 0) return sftp.status(id, STATUS_CODE.EOF);
          sftp.data(id, bytes);
        });
        sftp.on('WRITE', (id, key, offset, bytes) => {
          const { path } = handles.get(key.toString());
          const old = files.get(path);
          const value = Buffer.alloc(Math.max(old.length, offset + bytes.length));
          old.copy(value);
          bytes.copy(value, offset);
          files.set(path, value);
          sftp.status(id, STATUS_CODE.OK);
        });
        sftp.on('CLOSE', (id, key) => { handles.delete(key.toString()); sftp.status(id, STATUS_CODE.OK); });
      });
    }));
  });
  const sshPort = await listen(t, server, () => { for (const peer of connections) peer.end(); });
  const root = mkdtempSync(join(tmpdir(), 'octopus-ssh-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, WORKER);
  mkdirSync(workspace);
  const errors = [];
  const http = createSshServer({ root, token: TOKEN, logger: { error: value => errors.push(value) }, ...overrides });
  const httpPort = await listen(t, http, () => http.closeAllConnections());
  async function call(route, { body, token = TOKEN, worker = WORKER, settings = {}, credentials = password, headers = {}, signal } = {}) {
    const response = await fetch(`http://127.0.0.1:${httpPort}${route}`, {
      method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body), signal,
      headers: { 'content-type': 'application/json', 'x-octopus-workspace-token': token, 'x-octopus-workspace': worker,
        'x-octopus-options': optionsHeader({ host: '127.0.0.1', port: sshPort, user: USER, host_fingerprint: fingerprint, ...settings }), ...credentials, ...headers },
    });
    return { status: response.status, body: await response.json() };
  }
  return { auth, commands, files, errors, call, root, workspace, connected, slow };
}

const ok = response => {
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
};

test('OpenAPI 3.1 使用现有发现、工作区、凭证与审批约定，不含正则 schema', async t => {
  const { call } = await fixture(t);
  assert.deepEqual(ok(await call('/healthz', { token: '' })), { status: 'ok' });
  const doc = ok(await call('/openapi.json', { token: '' }));
  assert.equal(doc.openapi, '3.1.0');
  assert.equal(doc['x-octopus'].id, 'ssh');
  assert.equal(doc['x-octopus'].workspace, true);
  assert.deepEqual(doc['x-octopus'].options_schema.auth, { mode: 'required', types: ['password', 'key', 'headers'] });
  assert.equal(doc.components, undefined);
  assert.equal(doc.security, undefined);
  assert.deepEqual(Object.keys(doc.paths), ['/exec', '/list', '/read', '/write']);
  for (const [route, method] of [['exec', 'post'], ['list', 'get'], ['read', 'get'], ['write', 'post']]) {
    const operation = doc.paths[`/${route}`][method];
    assert.equal(operation.operationId, route);
    assert.equal(operation['x-octopus'], undefined);
    if (method === 'post') assert.equal(operation.requestBody.content['application/json'].schema.additionalProperties, false);
    else assert.equal(operation.parameters.find(param => param.name === 'path').required, true);
  }
  assert.doesNotMatch(JSON.stringify(doc), /"pattern(?:Properties)?"/);
});

test('令牌、选项、凭证与参数校验失败均不尝试 SSH 认证', async t => {
  const { call, auth, commands } = await fixture(t);
  const body = { command: 'anything' };
  for (const [request, status] of [
    [{ token: 'forged', headers: { 'x-octopus-options': '!!!' } }, 403],
    [{ worker: '../worker-b' }, 400],
    [{ credentials: {} }, 401],
    [{ credentials: { authorization: 'Bearer synthetic' } }, 400],
    [{ credentials: { authorization: 'Basic !!!' } }, 400],
    [{ credentials: { authorization: `Basic ${Buffer.from('different:password').toString('base64')}` } }, 400],
    [{ credentials: { ...password, ...keyHeaders(rawKey) } }, 400],
    [{ credentials: keyHeaders('not a private key') }, 400],
    [{ credentials: keyHeaders(encryptedKey) }, 400],
    [{ credentials: { ...keyHeaders(encryptedKey), 'x-octopus-auth-passphrase': Buffer.from('wrong').toString('base64') } }, 400],
    [{ credentials: { ...keyHeaders(rawKey), 'x-octopus-auth-username': 'different' } }, 400],
    [{ settings: { host: 'user@example.invalid' } }, 400],
    [{ settings: { port: 0 } }, 400],
    [{ settings: { host_fingerprint: 'invalid' } }, 400],
    [{ body: { ...body, host: 'another.invalid' } }, 400],
    [{ body: { ...body, timeout_ms: 25_001 } }, 400],
  ]) assert.equal((await call('/exec', { body, ...request })).status, status);
  assert.equal((await call('/list?path=%00')).status, 400);
  assert.equal((await call('/list?path=%20')).status, 400);
  assert.equal((await call('/list?path=a&path=b')).status, 400);
  assert.equal((await call('/exec')).status, 405);
  assert.deepEqual(auth, []);
  assert.deepEqual(commands, []);
});

test('缺少指纹只返回待核对指纹，指纹变化拒绝，均不发送认证或命令', async t => {
  const { call, auth, commands } = await fixture(t);
  const body = { command: 'unexecuted' };
  assert.deepEqual(await call('/exec', { body, settings: { host_fingerprint: undefined } }), {
    status: 409, body: { error: `请从可信渠道核对主机指纹 ${fingerprint} 后再保存到应用` },
  });
  assert.deepEqual(await call('/exec', { body, settings: { host_fingerprint: `SHA256:${Buffer.alloc(32).toString('base64').slice(0, -1)}` } }), {
    status: 403, body: { error: 'SSH 主机指纹不匹配' },
  });
  assert.deepEqual(auth, []);
  assert.deepEqual(commands, []);
});

test('exec 使用真实 SSH 握手，支持密码、私钥及口令、cwd、退出码和有界输出', async t => {
  const { call, commands, auth } = await fixture(t);
  assert.deepEqual(ok(await call('/exec', { body: { command: 'pwd', cwd: "/tmp/a'b" } })), {
    exit_code: 0, signal: null, stdout: 'ok\n', stderr: 'note\n', truncated: false,
  });
  assert.equal(commands[0], "cd -- '/tmp/a'\\''b' && {\npwd\n}");
  ok(await call('/exec', { body: { command: 'pwd' }, credentials: keyHeaders(rawKey) }));
  ok(await call('/exec', { body: { command: 'pwd' }, credentials: {
    ...keyHeaders(encryptedKey), 'x-octopus-auth-passphrase': Buffer.from(PASSPHRASE).toString('base64'),
  } }));
  assert.deepEqual(auth, ['password', 'publickey', 'publickey', 'publickey', 'publickey']);
  assert.equal((await call('/exec', { body: { command: 'pwd' }, credentials: {
    authorization: `Basic ${Buffer.from(`${USER}:bad-password`).toString('base64')}`,
  } })).status, 401);
  assert.deepEqual(ok(await call('/exec', { body: { command: 'large', max_output_bytes: 4 } })), {
    exit_code: 0, signal: null, stdout: 'abcd', stderr: '', truncated: true,
  });
  const output = ok(await call('/exec', { body: { command: 'secret', max_output_bytes: 14 } }));
  assert.equal(output.truncated, true);
  assert.doesNotMatch(output.stdout, /synthetic/);
});

test('超时和 HTTP 中止关闭 SSH 连接，非正常断开不伪报成功', { timeout: 5000 }, async t => {
  const { call, slow, connected } = await fixture(t);
  const pending = call('/exec', { body: { command: 'slow', timeout_ms: 750 } });
  const peer = await connected;
  const closed = once(peer, 'close');
  await slow;
  assert.deepEqual(await pending, { status: 504, body: { error: 'SSH 操作超时，远程操作可能仍在运行' } });
  await closed;
  assert.equal((await call('/exec', { body: { command: 'disconnect' } })).status, 502);
  const another = await fixture(t);
  const abort = new AbortController();
  const cancelled = assert.rejects(another.call('/exec', { body: { command: 'slow' }, signal: abort.signal }), { name: 'AbortError' });
  const nextClosed = once(await another.connected, 'close');
  await another.slow;
  abort.abort();
  await cancelled;
  await nextClosed;
});

test('SFTP 列目录、读二进制及内联写入，按上限截断', async t => {
  const { call, files } = await fixture(t);
  assert.deepEqual(ok(await call('/list?path=/remote')), {
    entries: [{ name: 'binary', size: 5, type: 'file' }, { name: 'dir', size: 5, type: 'directory' }], truncated: false,
  });
  assert.deepEqual(ok(await call('/list?path=/remote&limit=1')), { entries: [{ name: 'binary', size: 5, type: 'file' }], truncated: true });
  assert.deepEqual(ok(await call('/read?path=/remote/binary&max_bytes=3')), { content_base64: 'AAT/', bytes_read: 3, truncated: true });
  assert.deepEqual(ok(await call('/read?path=/remote/empty')), { content_base64: '', bytes_read: 0, truncated: false });
  assert.deepEqual(ok(await call('/write', { body: { path: '/remote/text', content: '你好' } })), { bytes_written: 6 });
  assert.equal(files.get('/remote/text').toString(), '你好');
  assert.deepEqual(ok(await call('/write', { body: { path: '/remote/text', content: '' } })), { bytes_written: 0 });
  assert.equal(files.get('/remote/text').length, 0);
  ok(await call('/write', { body: { path: '/remote/raw', content_base64: 'AAT/' } }));
  assert.deepEqual(files.get('/remote/raw'), Buffer.from([0, 4, 255]));
  assert.equal((await call('/write', { body: { path: '/remote/raw', content_base64: '!!!' } })).status, 400);
  assert.equal((await call('/write', { body: { path: '/remote/raw', content: '', workspace_path: 'in' } })).status, 400);
});

test('工作区交换要求令牌，拒绝遍历、链接、覆盖和部分下载', async t => {
  const { call, files, root, workspace } = await fixture(t);
  const download = '/read?path=/remote/binary&workspace_path=';
  assert.equal((await call(`${download}copy`, { token: 'wrong' })).status, 403);
  assert.equal((await call(`${download}partial&max_bytes=2`)).status, 413);
  assert.equal(existsSync(join(workspace, 'partial')), false);
  assert.deepEqual(ok(await call(`${download}copy`)), { bytes_read: 5, truncated: false });
  assert.deepEqual(readFileSync(join(workspace, 'copy')), files.get('/remote/binary'));
  assert.equal((await call(`${download}copy`)).status, 409);
  mkdirSync(join(root, 'worker-b'));
  const other = join(root, 'worker-b', 'other');
  writeFileSync(other, 'not accessible');
  symlinkSync(join(root, 'worker-b'), join(workspace, 'escape'));
  symlinkSync(other, join(workspace, 'symlink'));
  linkSync(other, join(workspace, 'hardlink'));
  for (const path of ['../worker-b/other', 'escape/other', 'symlink', 'hardlink', '%2e%2e/worker-b/other']) {
    assert.equal((await call('/write', { body: { path: '/remote/new', workspace_path: path } })).status, 400, path);
  }
  assert.equal((await call(`${download}escape/new`)).status, 400);
  assert.equal(existsSync(join(root, 'worker-b', 'new')), false);
  assert.deepEqual(ok(await call('/write', { body: { path: '/remote/new', workspace_path: 'copy' } })), { bytes_written: 5 });
  assert.deepEqual(files.get('/remote/new'), files.get('/remote/binary'));
});

test('错误响应和日志均不回显私钥、口令或原始异常，下载不落盘回显凭证', async t => {
  const { call, files, errors, workspace } = await fixture(t);
  const failed = await call('/exec', { body: { command: 'invalid' }, credentials: keyHeaders(rawKey) });
  assert.equal(failed.status, 422);
  assert.equal(failed.body.exit_code, 12);
  assert.doesNotMatch(failed.body.stderr, /PRIVATE KEY/);
  assert.ok(failed.body.stderr.includes('[已隐去]'));
  assert.ok(!failed.body.stderr.includes(Buffer.from(rawKey).toString('base64')));
  files.set('/remote/secret', Buffer.from(`prefix:${PASSWORD}`));
  assert.equal((await call('/read?path=/remote/secret&workspace_path=secret')).status, 422);
  assert.equal(existsSync(join(workspace, 'secret')), false);
  assert.deepEqual(errors, ['SSH 远程命令执行失败', 'SSH 连接器请求失败']);

  class Broken extends EventEmitter {
    connect() { this.emit('error', new Error(`${rawKey} ${PASSPHRASE}`)); }
    destroy() {}
  }
  const broken = await fixture(t, { connect: () => new Broken() });
  assert.deepEqual(await broken.call('/exec', { body: { command: 'invalid' }, credentials: keyHeaders(rawKey) }), {
    status: 502, body: { error: 'SSH 连接或操作失败' },
  });
  assert.deepEqual(broken.errors, ['SSH 连接器请求失败']);
});

test('带短尾行的私钥不误报 422 或篡改正常输出', async t => {
  const { call, files } = await fixture(t);
  const content = Buffer.from(`normal-${shortTail}-ok`);
  files.set('/remote/normal', content);
  const readRes = ok(await call('/read?path=/remote/normal', { credentials: keyHeaders(shortTailKey) }));
  assert.deepEqual(Buffer.from(readRes.content_base64, 'base64'), content);
  assert.equal(readRes.truncated, false);
  const execRes = ok(await call('/exec', { body: { command: 'short-tail' }, credentials: keyHeaders(shortTailKey) }));
  assert.equal(execRes.stdout, `normal-${shortTail}-ok\n`);
  assert.equal(execRes.truncated, false);
});

test('短口令脱敏膨胀后不静默截断尾部且 truncated 准确', async t => {
  const { call } = await fixture(t);
  const shortAuth = { authorization: `Basic ${Buffer.from(`${USER}:${SHORT_PASSWORD}`).toString('base64')}` };
  const full = ok(await call('/exec', { body: { command: 'expand', max_output_bytes: 64 }, credentials: shortAuth }));
  assert.equal(full.stdout, 'before:[已隐去]:after');
  assert.equal(full.truncated, false);

  const bounded = ok(await call('/exec', { body: { command: 'expand', max_output_bytes: 21 }, credentials: shortAuth }));
  assert.equal(bounded.stdout, 'before:[已隐去]:af');
  assert.equal(Buffer.byteLength(bounded.stdout, 'utf8'), 21);
  assert.equal(bounded.truncated, true);
  assert.ok(!bounded.stdout.includes(SHORT_PASSWORD));
});

test('支持 SOCKET_PATH 监听 UDS、读取 /openapi.json 并优雅清理 socket', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-ssh-uds-'));
  const root = join(dir, 'workspaces');
  mkdirSync(root);
  const socketPath = join(dir, 'ssh.sock');
  const child = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { ...process.env, WORKSPACES_ROOT: root, SOCKET_PATH: socketPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    rmSync(dir, { recursive: true, force: true });
  });
  child.stdin.end(`${TOKEN}\n`);
  const udsGet = path => new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, path, method: 'GET' }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end();
  });
  let doc;
  for (let i = 0; i < 40; i++) {
    try {
      const res = await udsGet('/openapi.json');
      if (res.status === 200) { doc = res.body; break; }
    } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(doc, '应能在 UDS 上读取 /openapi.json');
  assert.equal(doc['x-octopus'].id, 'ssh');
  assert.equal(doc['x-octopus'].options_schema.fields.some(f => f.name === 'base_url'), false);
  assert.equal(lstatSync(socketPath).mode & 0o777, 0o600);
  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.equal(existsSync(socketPath), false);
});
