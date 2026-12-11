import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cron } from './cron.ts';

const next = (expression: string, after: string, timezone = 'Asia/Shanghai') =>
  new Date(cron(expression, timezone)(Date.parse(after))).toISOString();

test('Cron 解析列表、范围和步长，按上海本地时间跨日和跨年', () => {
  assert.equal(next('*/15 9-10 * * 1,3,5', '2026-12-07T01:46:00Z'), '2026-12-07T02:00:00.000Z');
  assert.equal(next('0 0 1 1 *', '2026-12-31T16:00:00Z'), '2027-12-31T16:00:00.000Z');
  assert.equal(next('0 9 1 * 1', '2026-12-01T01:00:00Z'), '2026-12-07T01:00:00.000Z');
  assert.equal(next('0 9 * * 7', '2026-12-04T23:59:00Z'), '2026-12-06T01:00:00.000Z');
});

test('Cron 拒绝无效字段、时区和不可能的日历日期', () => {
  for (const expression of ['* * * *', '60 * * * *', '* */0 * * *', '* 10-9 * * *', '1,,2 * * * *', '* * * * 8', '0 0 31 2 *']) {
    assert.throws(() => cron(expression, 'Asia/Shanghai')(Date.now()), RangeError, expression);
  }
  assert.throws(() => cron('* * * * *', 'Asia/Unknown'), RangeError);
});

test('Cron 跳过夏令时缺口并命中重复时刻', () => {
  assert.equal(next('30 2 * * *', '2026-03-08T05:00:00Z', 'America/New_York'), '2026-03-09T06:30:00.000Z');
  assert.equal(next('30 1 * * *', '2026-11-01T04:59:00Z', 'America/New_York'), '2026-11-01T05:30:00.000Z');
  assert.equal(next('30 1 * * *', '2026-11-01T05:30:00Z', 'America/New_York'), '2026-11-01T06:30:00.000Z');
});
