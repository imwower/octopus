import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyError, classifyResult, protocolFailure } from './turn-failure.ts';

test('只从标记为错误的结果正文归类失败', () => {
  assert.equal(classifyResult('{"subtype":"success","is_error":false,"result":"401 rate limit"}'), undefined);
  assert.equal(classifyResult('{"result":"rate limit"}'), undefined);
  assert.equal(classifyResult('{"is_error":true,"result":"401"}'), 'auth_required');
  assert.equal(classifyResult('{"subtype":"error_during_execution","result":"rate limit"}'), 'rate_limited');
  assert.equal(classifyResult('{"error":{"code":"quota_exceeded"}}'), 'quota_exceeded');
});

test('连接不可达错误准确归类为 proxy_unreachable 且不误伤本地 MCP 启动失败', () => {
  for (const sample of [
    'ECONNREFUSED 127.0.0.1:443',
    'getaddrinfo ENOTFOUND api.example.invalid',
    'read ECONNRESET',
    'connect ETIMEDOUT 1.2.3.4:443',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'TypeError: fetch failed',
    'socket hang up',
    'connection timed out',
    'failed to connect to upstream',
  ]) {
    assert.equal(classifyError(sample), 'proxy_unreachable', sample);
  }
  assert.equal(classifyError('无法连接 Octopus MCP'), undefined);
  assert.equal(classifyError('API Error: 500'), undefined);
  assert.equal(protocolFailure(Object.assign(new Error('wrapper'), { cause: { code: 'ECONNREFUSED' } })), 'proxy_unreachable');
});

test('protocolFailure 遇到自引用、互相循环引用或过深嵌套 cause 时不栈溢出并安全返回', () => {
  const self: Record<string, unknown> = { message: 'loop' };
  self.cause = self;
  assert.equal(protocolFailure(self), undefined);

  const a: Record<string, unknown> = { message: 'outer' };
  const b: Record<string, unknown> = { message: 'inner', cause: a };
  a.cause = b;
  assert.equal(protocolFailure(a), undefined);

  const aHit: Record<string, unknown> = { message: 'outer' };
  const bHit: Record<string, unknown> = { code: 'ECONNREFUSED', cause: aHit };
  aHit.cause = bHit;
  assert.equal(protocolFailure(aHit), 'proxy_unreachable');

  let deep: Record<string, unknown> = { code: 'ECONNREFUSED' };
  for (let i = 0; i < 12; i++) deep = { cause: deep };
  assert.equal(protocolFailure(deep), undefined);
});
