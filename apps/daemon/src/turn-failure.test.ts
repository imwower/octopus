import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyResult } from './turn-failure.ts';

test('只从标记为错误的结果正文归类失败', () => {
  assert.equal(classifyResult('{"subtype":"success","is_error":false,"result":"401 rate limit"}'), undefined);
  assert.equal(classifyResult('{"result":"rate limit"}'), undefined);
  assert.equal(classifyResult('{"is_error":true,"result":"401"}'), 'auth_required');
  assert.equal(classifyResult('{"subtype":"error_during_execution","result":"rate limit"}'), 'rate_limited');
  assert.equal(classifyResult('{"error":{"code":"quota_exceeded"}}'), 'quota_exceeded');
});
