import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityChunks, createActivitySnippet, safeActivityLine, safeToolName, toolSummary } from './agent-activity.ts';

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

test('P1-1：滚动进度片段在截断前按整行过滤凭据、轮次令牌与结构化 JSON，且不因超长左截断漏出尾部敏感值', () => {
  const snippet = createActivitySnippet(32, 'turn-secret-tok-999');
  // 跨 chunk 到达的 Bearer 凭据：整行标记污染，后续尾部碎片也不得回显
  assert.equal(snippet.push('正在校验请求头 Bea'), '正在校验请求头 Bea');
  assert.equal(snippet.push('rer sk-live-secret-1234567890'), undefined);
  assert.equal(snippet.push(' 和更多无关尾随字符直到超过三十二个字符窗口'), undefined);
  // 首块即含敏感词直接拦截
  assert.equal(snippet.push('\nAuthorization: Bea'), undefined);
  // 换行后恢复正常可读行
  assert.equal(snippet.push('\n正在汇总巡检结论'), '正在汇总巡检结论');
  // 轮次令牌与 JSON 载荷在截断前即丢弃
  assert.equal(snippet.push('\n调用 header=turn-secret-tok-999 完毕'), undefined);
  assert.equal(snippet.push('\n{"token":"abc","step":"run"}'), undefined);
  assert.equal(snippet.push('\n[1, 2, 3]'), undefined);
  assert.equal(snippet.push('\n继续下一步校验'), '继续下一步校验');
});

test('P1-1：safeToolName 仅放行紧凑工具标识符并拒绝命令参数与凭据串', () => {
  assert.equal(safeToolName('shell.exec'), 'shell.exec');
  assert.equal(safeToolName('mcp__octopus__execute'), 'execute');
  assert.equal(safeToolName('tool:v1-beta'), 'tool:v1-beta');
  assert.equal(safeToolName('curl -H "Authorization: Bearer abc" https://example.test'), undefined);
  assert.equal(safeToolName('run_command ls -la'), undefined);
  assert.equal(safeToolName('   '), undefined);
  assert.equal(safeToolName('a'.repeat(65)), undefined);
});
