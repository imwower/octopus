import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import type { Duplex } from 'node:stream';
import { createSockets, type BinarySocket } from './ws.ts';

type Frame = { fin: boolean; opcode: number; payload: Buffer };

function clientFrame(opcode: number, payload: Buffer, { fin = true, masked = true } = {}) {
  const length = payload.length;
  const head = Buffer.alloc(length < 126 ? 2 : length < 65536 ? 4 : 10);
  head[0] = (fin ? 0x80 : 0) | opcode;
  if (length < 126) head[1] = length;
  else if (length < 65536) {
    head[1] = 126;
    head.writeUInt16BE(length, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(length), 2);
  }
  if (!masked) return Buffer.concat([head, payload]);
  head[1] |= 0x80;
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  return Buffer.concat([head, mask, Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]))]);
}

const closeCode = (frame: Frame) => (assert.equal(frame.opcode, 8), frame.payload.readUInt16BE(0));

// 握手成功返回连接、响应头和逐帧读取；被拒绝时返回 HTTP 状态码。
function connect(port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number } | { socket: Duplex; headers: IncomingHttpHeaders; next(): Promise<Frame>; closed: Promise<void> }>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, path,
      headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': Buffer.alloc(16, 7).toString('base64'), ...headers },
    });
    req.on('response', response => { response.resume(); resolve({ status: response.statusCode ?? 0 }); });
    req.on('upgrade', (response, socket: Duplex, head: Buffer) => {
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
          const frame = { fin: (buffer[0] & 0x80) !== 0, opcode: buffer[0] & 0x0f, payload: Buffer.from(buffer.subarray(2 + extended, 2 + extended + length)) };
          buffer = buffer.subarray(2 + extended + length);
          const waiter = waiting.shift();
          if (waiter) waiter(frame);
          else frames.push(frame);
        }
      };
      socket.on('data', (chunk: Buffer) => { buffer = Buffer.concat([buffer, chunk]); drain(); });
      socket.on('error', () => {});
      // 服务端关闭时可能还有没读完的客户端数据，对方会 RST；只等 close，不因 error 拒绝。
      const closed = new Promise<void>(r => socket.once('close', () => r()));
      drain();
      resolve({
        socket, headers: response.headers, closed,
        next: () => new Promise<Frame>(r => { const frame = frames.shift(); if (frame) r(frame); else waiting.push(r); }),
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// 一个只接二进制连接的服务：收到的数据记下并原样回送。
async function serve(t: TestContext) {
  const sockets = createSockets();
  let valid = true;
  const servers: BinarySocket[] = [];
  const received: Buffer[] = [];
  const closed: string[] = [];
  const server = createServer();
  server.on('upgrade', (req, socket: Duplex, head: Buffer) => {
    if (req.url === '/text') {
      sockets.accept(req, socket, head, { caller: 'user:admin', valid: () => valid });
      return;
    }
    const ws = sockets.acceptBinary(req, socket, head, { caller: 'user:admin', valid: () => valid });
    if (!ws) return;
    servers.push(ws);
    ws.onData(data => { received.push(data); ws.sendBinary(data); });
    ws.onClose(() => closed.push('closed'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { sockets.closeAll(); server.close(() => resolve()); }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const open = async (headers: Record<string, string> = {}, path = '/vnc') => {
    const result = await connect(address.port, path, headers);
    assert.ok('socket' in result, JSON.stringify(result));
    return result;
  };
  return { sockets, servers, received, closed, open, invalidate: () => { valid = false; } };
}

test('二进制帧：小、中（16 位长度）、大（64 位长度）往返', async t => {
  const { open, received } = await serve(t);
  const ws = await open();
  for (const size of [0, 10, 125, 126, 300, 65_535, 65_536]) {
    const payload = Buffer.alloc(size, size % 251);
    ws.socket.write(clientFrame(2, payload));
    if (size === 0) continue;
    const echoed = await ws.next();
    assert.deepEqual([echoed.fin, echoed.opcode, echoed.payload.length], [true, 2, size]);
    assert.ok(echoed.payload.equals(payload));
  }
  // 空帧不交给 onData
  assert.equal(received.length, 6);
  ws.socket.destroy();
});

test('二进制帧：服务端发超过 64 KiB 时用 64 位长度', async t => {
  const { open, servers } = await serve(t);
  const ws = await open();
  const payload = Buffer.alloc(70_000, 9);
  await new Promise(resolve => setImmediate(resolve));
  servers[0].sendBinary(payload);
  const frame = await ws.next();
  assert.equal(frame.opcode, 2);
  assert.ok(frame.payload.equals(payload));
  ws.socket.destroy();
});

test('二进制帧：分片续帧重组后交给 onData，中间夹的 ping 回 pong', async t => {
  const { open, received } = await serve(t);
  const ws = await open();
  ws.socket.write(Buffer.concat([
    clientFrame(2, Buffer.from('ab'), { fin: false }),
    clientFrame(0, Buffer.from('cd'), { fin: false }),
    clientFrame(9, Buffer.from('hello')),
    clientFrame(0, Buffer.from('ef')),
  ]));
  const frames = [await ws.next(), await ws.next()];
  assert.deepEqual(frames.map(f => [f.opcode, f.payload.toString()]), [[10, 'hello'], [2, 'abcdef']]);
  assert.equal(Buffer.concat(received).toString(), 'abcdef');
  // pong 不回任何东西
  ws.socket.write(clientFrame(10, Buffer.from('x')));
  ws.socket.write(clientFrame(2, Buffer.from('z')));
  assert.equal((await ws.next()).payload.toString(), 'z');
  ws.socket.destroy();
});

test('二进制帧：close 回 1000 并断开，onClose 触发', async t => {
  const { open, closed, servers } = await serve(t);
  const ws = await open();
  ws.socket.write(clientFrame(8, Buffer.from([0x03, 0xe8])));
  assert.equal(closeCode(await ws.next()), 1000);
  await ws.closed;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(closed, ['closed']);
  assert.equal(servers[0].closed, true);
  assert.equal(servers[0].sendBinary(Buffer.from('late')), false);
});

test('二进制帧：客户端不发 close 帧直接断开，这边也断开并触发 onClose', { timeout: 5000 }, async t => {
  const { open, closed, servers } = await serve(t);
  const ws = await open();
  ws.socket.end();
  await ws.closed;
  while (!closed.length) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(servers[0].closed, true);
});

test('二进制帧：违反协议的连接被关闭', async t => {
  const { open } = await serve(t);
  for (const [bytes, code] of [
    [clientFrame(2, Buffer.from('x'), { masked: false }), 1002],
    [clientFrame(1, Buffer.from('text')), 1003],
    [clientFrame(0, Buffer.from('orphan')), 1002],
    [Buffer.concat([clientFrame(2, Buffer.from('a'), { fin: false }), clientFrame(2, Buffer.from('b'))]), 1002],
    [clientFrame(3, Buffer.from('reserved')), 1002],
    // 只发帧头：按声明的长度就拒绝，不等数据
    [clientFrame(2, Buffer.alloc(65_537)).subarray(0, 14), 1009],
  ] as const) {
    const ws = await open();
    ws.socket.write(bytes);
    let frame = await ws.next();
    // 分片的首帧会先被回送
    if (frame.opcode === 2) frame = await ws.next();
    assert.equal(closeCode(frame), code);
    await ws.closed;
  }
});

test('握手：客户端要 binary 子协议时回给它，没要时不回', async t => {
  const { open } = await serve(t);
  for (const [offered, chosen] of [['binary', 'binary'], ['base64, binary', 'binary'], [undefined, undefined], ['chat', undefined]] as const) {
    const ws = await open(offered === undefined ? {} : { 'sec-websocket-protocol': offered });
    assert.equal(ws.headers['sec-websocket-protocol'], chosen, String(offered));
    ws.socket.destroy();
  }
});

test('背压：对端不读时 sendBinary 返回 false 但不断开，读起来后 onDrain 触发、数据完整', { timeout: 15000 }, async t => {
  const { open, servers } = await serve(t);
  const ws = await open();
  ws.socket.pause();
  await new Promise(resolve => setImmediate(resolve));
  const [server] = servers;
  const chunk = Buffer.alloc(64 * 1024, 5);
  let sent = 0;
  while (server.sendBinary(chunk)) sent++;
  sent++;
  assert.equal(server.closed, false);
  const drained = new Promise<void>(resolve => server.onDrain(resolve));
  ws.socket.resume();
  let total = 0;
  while (total < sent * chunk.length) total += (await ws.next()).payload.length;
  await drained;
  assert.equal(total, sent * chunk.length);
  assert.equal(server.closed, false);
  ws.socket.destroy();
});

test('同一登记表：push 不发给二进制连接，会话失效时 sweep 以 4401 关闭，closeAll 以 1001 关闭', async t => {
  const { sockets, open, invalidate } = await serve(t);
  const text = await open({}, '/text');
  const binary = await open();
  sockets.push('hi', () => true);
  assert.deepEqual([(await text.next()).payload.toString()], ['hi']);
  binary.socket.write(clientFrame(2, Buffer.from('after-push')));
  // 二进制连接收到的第一帧是自己的回送，不是 push 的文字
  assert.equal((await binary.next()).payload.toString(), 'after-push');
  const other = await open();
  sockets.closeAll();
  assert.equal(closeCode(await other.next()), 1001);
  invalidate();
  const late = await open();
  sockets.sweep();
  assert.equal(closeCode(await late.next()), 4401);
  await Promise.all([text.closed, binary.closed, other.closed, late.closed]);
});
