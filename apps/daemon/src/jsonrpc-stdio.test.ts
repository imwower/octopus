import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createJsonRpc, JsonRpcError } from './jsonrpc-stdio.ts';

function pipePair() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const written: string[] = [];
  stdin.setEncoding('utf8');
  stdin.on('data', chunk => { written.push(chunk); });
  return {
    stdin,
    stdout,
    writtenLines: () => written.join('').split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>),
  };
}

test('jsonrpcField 控制是否携带 jsonrpc:"2.0" 字段并支持并发请求与通知', async () => {
  for (const jsonrpcField of [false, true]) {
    const io = pipePair();
    const rpc = createJsonRpc(io, { jsonrpcField });
    const notes: unknown[] = [];
    const off = rpc.on('turn/completed', p => notes.push(p));

    const p1 = rpc.request<{ ok: number }>('a', { x: 1 });
    const p2 = rpc.request<{ ok: number }>('b', { x: 2 });
    rpc.notify('initialized', {});

    const sent = io.writtenLines();
    assert.equal(sent.length, 3);
    for (const msg of sent) {
      if (jsonrpcField) assert.equal(msg.jsonrpc, '2.0');
      else assert.equal('jsonrpc' in msg, false);
    }

    // Out-of-order responses + chunked notification split across writes
    io.stdout.write(JSON.stringify({ id: sent[1].id, result: { ok: 2 } }) + '\n');
    io.stdout.write('{"method":"turn/comp');
    io.stdout.write('leted","params":{"threadId":"t1"}}\r\n');
    io.stdout.write(JSON.stringify({ id: sent[0].id, result: { ok: 1 } }) + '\n');

    assert.deepEqual(await p1, { ok: 1 });
    assert.deepEqual(await p2, { ok: 2 });
    assert.deepEqual(notes, [{ threadId: 't1' }]);

    off();
    io.stdout.write('{"method":"turn/completed","params":{"threadId":"t2"}}\n');
    assert.equal(notes.length, 1);

    rpc.close();
    await rpc.closed;
  }
});

test('双向 server -> client 请求分发：正常应答、未注册 -32601、抛错 -32603', async () => {
  const io = pipePair();
  const rpc = createJsonRpc(io, { jsonrpcField: true });

  // Unhandled before onRequest is set -> -32601
  io.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 's1', method: 'unknown/op', params: {} }) + '\n');
  await new Promise(r => setImmediate(r));
  let lines = io.writtenLines();
  assert.equal(lines[0].id, 's1');
  assert.equal((lines[0].error as { code: number }).code, -32601);

  // Register handler
  rpc.onRequest(async (method, params) => {
    if (method === 'session/request_permission') return { outcome: { outcome: 'selected', optionId: 'allow' }, seen: params };
    throw Object.assign(new Error('secret-token-should-not-echo'), { code: -32001 });
  });

  io.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 's2', method: 'session/request_permission', params: { tool: 'x' } }) + '\n');
  io.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 's3', method: 'fail/op' }) + '\n');
  await new Promise(r => setTimeout(r, 10));

  lines = io.writtenLines();
  assert.equal(lines.length, 3);
  assert.equal(lines[1].id, 's2');
  assert.deepEqual((lines[1].result as { outcome: { optionId: string } }).outcome, { outcome: 'selected', optionId: 'allow' });
  assert.equal(lines[2].id, 's3');
  assert.equal((lines[2].error as { code: number }).code, -32001);
  assert.equal(JSON.stringify(lines[2]).includes('secret-token'), false);

  rpc.close();
  await rpc.closed;
});

test('maxLine 超限时立即关闭并拒绝挂起请求，不泄露原始行内容', async () => {
  const io = pipePair();
  const rpc = createJsonRpc(io, { jsonrpcField: false, maxLine: 64 });
  const pending = rpc.request('slow');

  const secretPayload = 'Bearer TOP_SECRET_TOKEN_' + 'x'.repeat(100);
  io.stdout.write(secretPayload + '\n');

  await assert.rejects(pending, (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.equal(err.message, 'JSON-RPC line limit exceeded');
    assert.equal(err.message.includes('TOP_SECRET_TOKEN'), false);
    return true;
  });
  await rpc.closed;
});

test('stdout 关闭、stream 错误、RPC 错误与 AbortSignal 正确拒绝且不泄露原始文本', async () => {
  const io = pipePair();
  const rpc = createJsonRpc(io, { jsonrpcField: false });

  // AbortSignal pre-aborted & mid-flight abort
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(rpc.request('a', {}, pre.signal), /aborted/i);

  const mid = new AbortController();
  const midReq = rpc.request('b', {}, mid.signal);
  mid.abort();
  await assert.rejects(midReq, /aborted/i);

  // RPC error response does not leak server raw message
  const errReq = rpc.request('c');
  const sent = io.writtenLines();
  const cId = sent.find(m => m.method === 'c')!.id;
  io.stdout.write(JSON.stringify({ id: cId, error: { code: -32603, message: 'Bearer LEAKED_SECRET' } }) + '\n');
  await assert.rejects(errReq, (err: unknown) => {
    assert.ok(err instanceof JsonRpcError);
    assert.equal(err.code, -32603);
    assert.equal(err.message.includes('LEAKED_SECRET'), false);
    return true;
  });

  // stdout EOF rejects remaining pending requests
  const hanging = rpc.request('d');
  io.stdout.end();
  await assert.rejects(hanging, /JSON-RPC transport closed/);
  await rpc.closed;
});

test('子进程退出时写入还在排队：stdout 关闭后才到的 EPIPE 不成为未捕获异常', async () => {
  // stdin 不消费，写入留在队列里，模拟子进程已退出、管道另一端不再读。
  const stdin = new PassThrough({ highWaterMark: 1 });
  const stdout = new PassThrough();
  const rpc = createJsonRpc({ stdin, stdout }, { jsonrpcField: true });
  const queued = rpc.request('queued', { big: 'x'.repeat(1024) });
  stdout.end();
  stdout.resume();
  await assert.rejects(queued, /JSON-RPC transport closed/);
  await rpc.closed;
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => { uncaught.push(e); };
  process.on('uncaughtException', onUncaught);
  try {
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    // shutdown 之后才异步报出的 EPIPE：没有 error 监听时 emit 会直接抛出。
    assert.doesNotThrow(() => stdin.emit('error', epipe));
    assert.doesNotThrow(() => stdout.emit('error', epipe));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(uncaught, []);
  } finally {
    process.off('uncaughtException', onUncaught);
  }
});
