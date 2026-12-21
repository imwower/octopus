import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, statSync, writeFileSync } from 'node:fs';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';
import { createAuth, openPasswords } from './auth.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { openStore } from './store.ts';
import { enlistAgent } from './worker.ts';

const PASSWORD = 'test-password';

// 界面目录 root 里有页面、子目录、点开头的文件，以及指到目录外的符号链接；目录外放一个不能被读到的文件。
function webDir(dir: string) {
  const root = join(dir, 'web');
  const outside = join(dir, 'outside');
  mkdirSync(join(root, 'sub'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>page</title>');
  writeFileSync(join(root, 'app.js'), 'console.log(1);');
  writeFileSync(join(root, 'sub', 'a.css'), 'body{}');
  writeFileSync(join(root, 'logo.png'), 'PNG');
  writeFileSync(join(root, '.hidden.js'), 'HIDDEN');
  writeFileSync(join(root, 'notes.txt'), 'TEXT');
  writeFileSync(join(outside, 'secret.js'), 'OUTSIDE-SECRET');
  writeFileSync(join(dir, 'secret.js'), 'OUTSIDE-SECRET');
  symlinkSync(outside, join(root, 'linked'));
  symlinkSync(join(outside, 'secret.js'), join(root, 'leak.js'));
  return root;
}

async function serve(t: TestContext, { pingMs }: { pingMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-web-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(join(dir, 'octopus.sqlite'));
  t.after(() => store.close());
  for (const [id, project] of [['ch1', 'p1'], ['ch2', 'p1'], ['cx', 'p2']]) store.addChannel({ id, project, name: id, created_at: '2026-11-04T10:00:00.000Z' });
  enlistAgent(store, 'w1.ch1.local', { grants: ['shell'] });
  // 这里测的是执行本身，不是确认：p1 打开自动执行，shell.exec、fs.delete 不等确认（确认见 approval.test.ts）。
  store.updateProject('p1', { auto_run: true });
  const passwords = openPasswords(dir);
  await passwords.set(PASSWORD);
  const root = webDir(dir);
  const daemon = createDaemon({ auth: createAuth({ passwords }), mailbox: createMailbox({ store }), web: root, pingMs });
  daemon.server.listen(0, '127.0.0.1');
  await once(daemon.server, 'listening');
  t.after(() => new Promise<void>(resolve => {
    daemon.sockets.closeAll();
    daemon.server.close(() => resolve());
    daemon.server.closeAllConnections();
  }));
  const address = daemon.server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const base = `http://127.0.0.1:${port}`;
  async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(`${base}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: response.status, headers: response.headers, body: z.record(z.string(), z.unknown()).parse(await response.json()) };
  }
  const login = await post('login', { account: 'admin', password: PASSWORD });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  function caller(headers: Record<string, string>) {
    return async (name: string, args: unknown) => {
      return post('execute', { name, arguments: args }, headers);
    };
  }
  const bearer = (address: string) => ({ authorization: `Bearer ${daemon.agents.issue(address)}` });
  return { daemon, port, base, root, cookie, post, caller, bearer };
}

// fetch 会把路径里的 .. 规范化掉，这里用原始请求，路径原样发出。
function get(port: number, path: string, method = 'GET', headers: IncomingHttpHeaders = {}) {
  return new Promise<{ status: number; body: string; bytes: Buffer; headers: IncomingMessage['headers'] }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        const bytes = Buffer.concat(chunks);
        resolve({ status: response.statusCode ?? 0, body: bytes.toString('utf8'), bytes, headers: response.headers });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('静态资源：同路径 ETag 支持弱比较、列表、HEAD 和无响应体的 304', async t => {
  const { port } = await serve(t);
  const first = await get(port, '/');
  const tag = first.headers.etag;
  assert.match(tag ?? '', /^W\/"[^"]+"$/);
  for (const [method, match] of [['GET', tag], ['GET', '"other", ' + tag?.slice(2)], ['HEAD', '*']]) {
    const hit = await get(port, '/index.html?v=1', method, { 'if-none-match': match, 'accept-encoding': 'gzip' });
    assert.equal(hit.status, 304);
    assert.equal(hit.bytes.length, 0);
    assert.equal(hit.headers.etag, tag);
    assert.equal(hit.headers.vary, 'Accept-Encoding');
    assert.equal(hit.headers['content-security-policy'], first.headers['content-security-policy']);
  }
  assert.equal((await get(port, '/', 'GET', { 'if-none-match': '"different"' })).status, 200);
});

test('静态资源：文本 Gzip 协商、HEAD 长度、禁用 gzip 与 PNG 原样响应', async t => {
  const { port, root } = await serve(t);
  const body = 'console.log("repeated static asset");\n'.repeat(100);
  writeFileSync(join(root, 'cached.mjs'), body);
  const plain = await get(port, '/cached.mjs');
  const headers = { 'accept-encoding': 'br, GZip;q=0.8' };
  const zipped = await get(port, '/cached.mjs', 'GET', headers);
  assert.equal(zipped.headers['content-encoding'], 'gzip');
  assert.equal(zipped.headers.vary, 'Accept-Encoding');
  assert.equal(plain.headers.vary, zipped.headers.vary);
  assert.equal(plain.headers.etag, zipped.headers.etag);
  assert.ok(zipped.bytes.length < plain.bytes.length);
  assert.equal(Number(zipped.headers['content-length']), zipped.bytes.length);
  assert.equal(gunzipSync(zipped.bytes).toString(), body);
  const head = await get(port, '/cached.mjs', 'HEAD', headers);
  assert.equal(head.bytes.length, 0);
  assert.equal(head.headers['content-length'], zipped.headers['content-length']);
  const declined = await get(port, '/cached.mjs', 'GET', { 'accept-encoding': 'gzip;q=0, br' });
  assert.equal(declined.headers['content-encoding'], undefined);
  assert.equal(declined.body, body);
  const png = await get(port, '/logo.png', 'GET', headers);
  assert.deepEqual([png.headers['content-encoding'], png.headers.vary, png.body], [undefined, undefined, 'PNG']);
});

test('静态资源：mtime 或 size 改变分别失效，暖缓存不绕过路径安全', async t => {
  const { port, root } = await serve(t);
  const file = join(root, 'app.js');
  const start = new Date('2026-01-01T00:00:00Z');
  utimesSync(file, start, start);
  const first = await get(port, '/app.js');
  writeFileSync(file, 'console.log(2);');
  const nextTime = new Date('2026-01-01T00:00:01Z');
  utimesSync(file, nextTime, nextTime);
  const headers = { 'if-none-match': first.headers.etag, 'accept-encoding': 'gzip' };
  const second = await get(port, '/app.js?v=2', 'GET', headers);
  assert.equal(second.status, 200);
  assert.notEqual(second.headers.etag, first.headers.etag);
  assert.equal(gunzipSync(second.bytes).toString(), 'console.log(2);');
  const secondStat = statSync(file);
  writeFileSync(file, 'console.log(333);');
  utimesSync(file, nextTime, nextTime);
  assert.equal(statSync(file).mtimeMs, secondStat.mtimeMs);
  const third = await get(port, '/app.js', 'GET', { 'if-none-match': second.headers.etag });
  assert.equal(third.status, 200);
  assert.notEqual(third.headers.etag, second.headers.etag);
  assert.equal(third.body, 'console.log(333);');
  rmSync(file);
  symlinkSync(join(root, '..', 'secret.js'), file);
  for (const path of ['/app.js', '/sub/%2e%2e/app.js', '/leak.js']) {
    const blocked = await get(port, path, 'GET', { ...headers, 'if-none-match': '*' });
    assert.equal(blocked.status, 404, path);
    assert.doesNotMatch(blocked.body, /OUTSIDE-SECRET/);
  }
});

test('静态页面：不用登录就能取，只提供目录里的界面文件', async t => {
  const { port } = await serve(t);
  const index = await get(port, '/');
  assert.equal(index.status, 200);
  assert.equal(index.body, '<!doctype html><title>page</title>');
  assert.equal(index.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(index.headers['x-content-type-options'], 'nosniff');
  assert.match(String(index.headers['content-security-policy']), /default-src 'none'; script-src 'self'/);
  assert.match(String(index.headers['content-security-policy']), /frame-src 'self'/);
  assert.match(String(index.headers['content-security-policy']), /frame-ancestors 'none'/);
  assert.equal((await get(port, '/app.js?v=1')).body, 'console.log(1);');
  assert.equal((await get(port, '/sub/a.css')).headers['content-type'], 'text/css; charset=utf-8');
  assert.equal((await get(port, '/logo.png')).headers['content-type'], 'image/png');
  assert.match(String(index.headers['content-security-policy']), /img-src 'self' data:/);
  const head = await get(port, '/index.html', 'HEAD');
  assert.deepEqual([head.status, head.body, head.headers['content-length']], [200, '', '34']);
  for (const path of [
    '/../secret.js', '/sub/../../secret.js', '/%2e%2e/secret.js', '/%2E%2E/secret.js', '/sub/%2e%2e/%2e%2e/secret.js',
    '/sub%2f..%2f..%2fsecret.js', '/..%5csecret.js', '/sub%5c..%5c..%5csecret.js', '/app.js%00.html', '/%E0%A4%A',
    '/linked/secret.js', '/leak.js', '/.hidden.js', '/notes.txt', '/sub', '/sub/', '/missing.js', '//secret.js',
  ]) {
    const response = await get(port, path);
    assert.equal(response.status, 404, path);
    assert.ok(!response.body.includes('OUTSIDE-SECRET') && !response.body.includes('HIDDEN'), path);
    assert.equal(z.object({ error: z.object({ code: z.string() }) }).parse(JSON.parse(response.body)).error.code, 'NOT_FOUND', path);
  }
  // 其他方法照旧：页面路径只认 GET/HEAD，cmd 入口只认 POST
  assert.equal((await get(port, '/', 'POST')).status, 404);
  assert.equal((await get(port, '/', 'DELETE')).status, 404);
  const entry = await get(port, '/discover');
  assert.deepEqual([entry.status, entry.headers.allow], [405, 'POST']);
});

// main.ts 提供的就是 apps/web：入口页、脚本、样式和 logo 都能取到，类型和安全头正确。
test('静态页面：apps/web 的界面文件', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-web-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(join(dir, 'octopus.sqlite'));
  t.after(() => store.close());
  const passwords = openPasswords(dir);
  await passwords.set(PASSWORD);
  const daemon = createDaemon({ auth: createAuth({ passwords }), web: join(import.meta.dirname, '../../web'), assets: { store, root: join(dir, 'assets') } });
  daemon.server.listen(0, '127.0.0.1');
  await once(daemon.server, 'listening');
  t.after(() => new Promise<void>(resolve => { daemon.server.close(() => resolve()); daemon.server.closeAllConnections(); }));
  const address = daemon.server.address();
  assert.ok(address && typeof address !== 'string');
  const index = await get(address.port, '/');
  assert.equal(index.status, 200);
  assert.match(index.body, /<script type="module" src="app.js">/);
  assert.match(String(index.headers['content-security-policy']), /script-src 'self'/);
  assert.match(String(index.headers['content-security-policy']), /media-src 'self'/);
  assert.match(String(index.headers['content-security-policy']), /frame-src 'self'/);
  for (const [path, type] of [['/capture.js', 'text/javascript'], ['/copilot.js', 'text/javascript'], ['/app.js', 'text/javascript'], ['/model.js', 'text/javascript'], ['/api.js', 'text/javascript'], ['/ui.js', 'text/javascript'], ['/pages/credentials.js', 'text/javascript'], ['/i18n.js', 'text/javascript'], ['/kit.css', 'text/css'], ['/app.css', 'text/css'], ['/assets/logo-small.png', 'image/png'], ['/assets/logo.png', 'image/png']]) {
    const response = await get(address.port, path);
    assert.equal(response.status, 200, path);
    assert.ok(String(response.headers['content-type']).startsWith(type), path);
  }
  assert.equal((await get(address.port, '/assets/logo-small.png', 'HEAD')).status, 200);
  assert.equal((await get(address.port, '/assets/artifact%3Anonexistent')).status, 401);
  const base = `http://127.0.0.1:${address.port}`;
  const login = await fetch(`${base}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: 'admin', password: PASSWORD }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const upload = await fetch(`${base}/assets`, { method: 'POST', headers: { cookie, origin: 'https://other.example' }, body: 'file' });
  assert.equal(upload.status, 403);
});

test('页面不带数据：未登录时 cmd 入口仍是 401', async t => {
  const { base } = await serve(t);
  const response = await fetch(`${base}/execute`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 401);
});

// ---------- WebSocket ----------

type Frame = { opcode: number; payload: Buffer };

function clientFrame(opcode: number, payload: Buffer, masked = true) {
  const mask = Buffer.from([1, 2, 3, 4]);
  const head = Buffer.from([0x80 | opcode, (masked ? 0x80 : 0) | payload.length]);
  const body = masked ? Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4])) : payload;
  return Buffer.concat(masked ? [head, mask, body] : [head, body]);
}

// 握手成功返回连接和逐帧读取；被拒绝时返回 HTTP 状态码。
function connect(port: number, headers: Record<string, string>, path = '/ws') {
  return new Promise<{ status: number } | { socket: Duplex; next(): Promise<Frame>; closed: Promise<void> }>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, path,
      headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': Buffer.alloc(16, 7).toString('base64'), ...headers },
    });
    req.on('response', response => { response.resume(); resolve({ status: response.statusCode ?? 0 }); });
    req.on('upgrade', (response, socket: Duplex, head: Buffer) => {
      assert.equal(response.statusCode, 101);
      let buffer = head;
      const frames: Frame[] = [];
      const waiting: ((frame: Frame) => void)[] = [];
      const drain = () => {
        while (buffer.length >= 2) {
          const size = buffer[1] & 0x7f;
          const extended = size === 126 ? 2 : size === 127 ? 8 : 0;
          if (buffer.length < 2 + extended) return;
          const length = size === 126 ? buffer.readUInt16BE(2) : size === 127 ? Number(buffer.readBigUInt64BE(2)) : size;
          if (buffer.length < 2 + extended + length) return;
          const frame = { opcode: buffer[0] & 0x0f, payload: buffer.subarray(2 + extended, 2 + extended + length) };
          buffer = buffer.subarray(2 + extended + length);
          const waiter = waiting.shift();
          if (waiter) waiter(frame);
          else frames.push(frame);
        }
      };
      socket.on('data', (chunk: Buffer) => { buffer = Buffer.concat([buffer, chunk]); drain(); });
      socket.on('error', () => {});
      const closed = once(socket, 'close').then(() => undefined);
      drain();
      resolve({
        socket, closed,
        next: () => new Promise<Frame>(r => { const frame = frames.shift(); if (frame) r(frame); else waiting.push(r); }),
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function open(port: number, headers: Record<string, string>) {
  const result = await connect(port, headers);
  assert.ok('socket' in result, JSON.stringify(result));
  return result;
}

const pushed = z.object({ type: z.literal('message'), message: z.object({ id: z.number(), channel: z.string(), from: z.string(), to: z.string(), body: z.string() }) });
const textOf = (frame: Frame) => {
  assert.equal(frame.opcode, 1);
  return pushed.parse(JSON.parse(frame.payload.toString('utf8'))).message;
};
const frameOf = (frame: Frame): unknown => {
  assert.equal(frame.opcode, 1);
  return JSON.parse(frame.payload.toString('utf8'));
};
const closeCode = (frame: Frame) => {
  assert.equal(frame.opcode, 8);
  return frame.payload.readUInt16BE(0);
};

test('WebSocket：只接受登录的 user，校验路径、Origin 和协议版本', async t => {
  const { port, cookie, bearer } = await serve(t);
  const status = async (headers: Record<string, string>, path?: string) => {
    const result = await connect(port, headers, path);
    return 'status' in result ? result.status : 101;
  };
  assert.equal(await status({}), 401);
  assert.equal(await status({ cookie: 'octopus_session=forged' }), 401);
  assert.equal(await status(bearer('w1.ch1.local')), 401);
  // 带了 Authorization 就不看 cookie，和 cmd 入口一致
  assert.equal(await status({ cookie, ...bearer('main.ch1.local') }), 401);
  assert.equal(await status({ cookie }, '/ws/x'), 404);
  assert.equal(await status({ cookie }, '/execute'), 404);
  assert.equal(await status({ cookie, origin: 'http://evil.example' }), 403);
  assert.equal(await status({ cookie, origin: `http://localhost:${port}` }), 403);
  assert.equal(await status({ cookie, origin: 'null' }), 403);
  assert.equal(await status({ cookie, 'sec-websocket-version': '8' }), 426);
  assert.equal(await status({ cookie, 'sec-websocket-key': 'short' }), 400);
  assert.equal(await status({ cookie, origin: `http://127.0.0.1:${port}` }), 101);
  assert.equal(await status({ cookie }), 101);
});

test('WebSocket：推频道时间线上的新消息，信箱里的内部消息不推', async t => {
  const { port, cookie, caller, bearer } = await serve(t);
  const ws = await open(port, { cookie, origin: `http://127.0.0.1:${port}` });
  const user = caller({ cookie });
  const main = caller(bearer('main.ch1.local'));
  assert.equal((await user('channel.post', { channel: 'cx', body: '给 p2' })).status, 200);
  const first = textOf(await ws.next());
  assert.deepEqual([first.channel, first.from, first.to, first.body], ['cx', 'user:admin', 'main.cx.local', '给 p2']);
  // 执行记录有了结果时带项目和频道
  assert.deepEqual(frameOf(await ws.next()), { type: 'record', project: 'p2', channel: 'cx' });
  // main 发给 worker 的消息不推，只推它的执行记录；只读的 channel.read 什么都不推；接下来是 main 的回复
  assert.equal((await main('outbox.send', { to: 'w1.ch1.local', body: '内部转达' })).status, 200);
  assert.deepEqual(frameOf(await ws.next()), { type: 'record', project: 'p1', channel: 'ch1' });
  assert.equal((await main('channel.read', { channel: 'ch1' })).status, 200);
  assert.equal((await main('channel.post', { channel: 'ch1', body: '收到' })).status, 200);
  const reply = textOf(await ws.next());
  assert.deepEqual([reply.channel, reply.from, reply.to, reply.body], ['ch1', 'main.ch1.local', 'channel', '收到']);
  assert.deepEqual(frameOf(await ws.next()), { type: 'record', project: 'p1', channel: 'ch1' });
  // 客户端的 ping 有 pong，数据帧丢掉不影响推送
  ws.socket.write(clientFrame(9, Buffer.from('hi')));
  const pong = await ws.next();
  assert.deepEqual([pong.opcode, pong.payload.toString()], [10, 'hi']);
  ws.socket.write(clientFrame(1, Buffer.from('{"type":"post"}')));
  assert.equal((await user('channel.post', { channel: 'ch2', body: '再来' })).status, 200);
  assert.equal(textOf(await ws.next()).body, '再来');
  assert.deepEqual(frameOf(await ws.next()), { type: 'record', project: 'p1', channel: 'ch2' });
});

test('WebSocket：登出后关闭连接；没有掩码的客户端帧按协议错误关闭', async t => {
  const { port, cookie, post } = await serve(t);
  const ws = await open(port, { cookie });
  const other = await open(port, { cookie });
  other.socket.write(clientFrame(1, Buffer.from('x'), false));
  assert.equal(closeCode(await other.next()), 1002);
  await other.closed;
  assert.equal((await post('logout', {}, { cookie })).status, 200);
  assert.equal(closeCode(await ws.next()), 4401);
  await ws.closed;
  assert.equal((await connect(port, { cookie }).then(r => 'status' in r ? r.status : 101)), 401);
});

// 同 main.ts 的关闭顺序：closeAll 后 server.close，不再调 closeAllConnections。
test('WebSocket：关闭时读的客户端收到 1001 后断开，不读的客户端也不拖住 server.close', { timeout: 15000 }, async t => {
  const { daemon, port, cookie } = await serve(t);
  const reader = await open(port, { cookie });
  const stuck = await open(port, { cookie });
  stuck.socket.pause();
  // 积压到内核缓冲装不下，但没到 MAX_BUFFERED（8 MiB）断开的线
  const big = JSON.stringify({ type: 'record', project: 'x'.repeat(64 * 1024) });
  for (let i = 0; i < 100; i++) daemon.sockets.push(big, () => true);
  for (let i = 0; i < 100; i++) assert.equal((await reader.next()).opcode, 1);
  daemon.sockets.closeAll();
  assert.equal(closeCode(await reader.next()), 1001);
  await reader.closed;
  const closed = await Promise.race([
    new Promise<boolean>(resolve => daemon.server.close(() => resolve(true))),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), 5000).unref()),
  ]);
  // 没关上时先断开客户端再报错，免得回归时整个测试文件挂住
  if (!closed) stuck.socket.destroy();
  assert.ok(closed, '不读的连接拖住了 server.close');
  // 暂停读的一端要读完积压才看得到对端断开
  stuck.socket.resume();
  await stuck.closed;
});

test('WebSocket：定时 ping，没有回应的连接断开', async t => {
  const { port, cookie } = await serve(t, { pingMs: 30 });
  const ws = await open(port, { cookie });
  assert.equal((await ws.next()).opcode, 9);
  await ws.closed;
});
