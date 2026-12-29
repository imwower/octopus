import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityChunks, createActivitySnippet, safeActivityLine, toolSummary } from './agent-activity.ts';

test('活动行去控制字符、截断并过滤跨块凭据', () => {
  const lines: string[] = [];
  const write = activityChunks(raw => {
    const line = safeActivityLine(raw, 'current-turn-value');
    if (line) lines.push(line);
  });
  write(Buffer.from('Authorization: Bea'));
  write(Buffer.from('rer sensitive\nAPI_KEY=test\nOPENAI_API_KEY=short\nMYSQL_PWD=short\npassword=hunter\npostgresql://host/test\ncurrent-turn-value\n'));
  const utf8 = Buffer.from('\x1b[31m进度\x1b[0m\n');
  write(utf8.subarray(0, 7));
  write(utf8.subarray(7));
  write(Buffer.from(`${'x '.repeat(100)}\n`));
  assert.deepEqual(lines, ['进度', 'x '.repeat(90)]);
});

test('活动行丢弃变量、命令参数和访问密钥中的凭据', () => {
  for (const line of [
    'export PGPASSWORD=hunter2!',
    'GHTOKEN=abc123xyz',
    'mysql -uroot -pS3cr3t!x db',
    'aws_access_key_id = AKIAIOSFODNN7EXAMPLE',
    'sshpass -p hunter2 ssh host',
    'DB_PASS=hunter2',
    'redis-cli -a s3cretpw',
    'user=alice pass=hunter2',
    'AKIAIOSFODNN7EXAMPLE',
  ]) assert.equal(safeActivityLine(line), undefined, line);
});

test('工具摘要只展示命令名与允许的 shell 可执行文件', () => {
  assert.equal(toolSummary('execute', 'shell.exec', { command: 'curl https://example.test -H "Authorization: Bearer private"' }), 'shell.exec · curl');
  assert.equal(toolSummary('execute', 'shell.exec', { command: 'private-executable arg' }), 'shell.exec');
  assert.equal(toolSummary('execute', 'credential.add', { password: 'private' }), 'credential.add');
});

test('滚动进度片段提取最新可读单行、去 Markdown 前缀并在超长时左截断', () => {
  const snippet = createActivitySnippet(24);
  assert.equal(snippet.push('### 1. 正在检查'), '1. 正在检查');
  assert.equal(snippet.push('日志\n- OK'), '1. 正在检查日志 OK');
  assert.equal(snippet.push('\n> 第二阶段：开始汇总全部巡检结果与异常明细并输出最终结论报告'), '…始汇总全部巡检结果与异常明细并输出最终结论报告');
  snippet.reset();
  assert.equal(snippet.push('   \n  '), undefined);
  assert.equal(snippet.push('重新开始'), '重新开始');
});
