import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { bootLogFile, openBootLog, readBootLog } from './log.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-boot-log-'));
  t.after(() => {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('返回前就建好日志目录（0700）和当前文件（0600）；写入 JSON Lines，来源固定为 bootloader', t => {
  const dir = fixture(t);
  const file = bootLogFile(join(dir, 'boot.json'));
  assert.equal(file, join(dir, 'boot.json.logs', 'bootloader.jsonl'));
  const say = openBootLog(file);
  // 还没写任何一条，目录和文件已经在：启动 daemon 容器、挂载目录时不缺源路径。
  assert.equal(statSync(join(dir, 'boot.json.logs')).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(file, 'utf8'), '');
  const original = console.log;
  console.log = () => {};
  t.after(() => { console.log = original; });
  say('info', 'daemon good:1 已启动，健康检查通过');
  say('error', '退回 good:1，当前运行的是 good:1');
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0]), { time: JSON.parse(lines[0]).time, level: 'info', source: 'bootloader', message: 'daemon good:1 已启动，健康检查通过' });
  assert.equal(JSON.parse(lines[1]).level, 'error');
});

test('超过上限只保留当前和上一份', t => {
  const dir = join(fixture(t), 'boot.json.logs');
  const file = join(dir, 'bootloader.jsonl');
  // 上限比一行小：每写一条滚一次，只留最后两条。
  const say = openBootLog(file, { maxBytes: 50 });
  for (let i = 0; i < 4; i++) say('info', `第 ${i} 条`);
  assert.deepEqual(readdirSync(dir).sort(), ['bootloader.jsonl', 'bootloader.jsonl.1']);
  assert.equal(JSON.parse(readFileSync(file, 'utf8').trim()).message, '第 3 条');
  assert.equal(JSON.parse(readFileSync(`${file}.1`, 'utf8').trim()).message, '第 2 条');
  assert.ok(!existsSync(`${file}.1.1`));
});

test('建不了日志目录时向控制台说明一次并停用，消息本身的输出不受影响', t => {
  const dir = fixture(t);
  const file = bootLogFile(join(dir, 'boot.json'));
  chmodSync(dir, 0o555);
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(String(args[0])); };
  t.after(() => { console.error = original; });
  const say = openBootLog(file);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /写日志文件/);
  say('error', '退回 good:1，当前运行的是 good:1');
  assert.deepEqual(errors.slice(1), ['退回 good:1，当前运行的是 good:1']);
  assert.ok(!existsSync(file));
});

test('readBootLog 读当前和上一份，按最低级别过滤，取最后几条，按时间从早到晚；半行跳过', t => {
  const file = bootLogFile(join(fixture(t), 'boot.json'));
  mkdirSync(join(file, '..'));
  const line = (time: string, level: string, message: string) => `${JSON.stringify({ time, level, source: 'bootloader', message })}\n`;
  assert.equal(readBootLog(file, { level: 'info', limit: 10 }), undefined);
  writeFileSync(`${file}.1`, line('2026-11-10T01:00:00.000Z', 'info', '一') + line('2026-11-10T02:00:00.000Z', 'error', '二'));
  writeFileSync(file, line('2026-11-10T03:00:00.000Z', 'warn', '三') + line('2026-11-10T04:00:00.000Z', 'info', '四') + '{"time":"2026-11-10T05:00');
  assert.deepEqual(readBootLog(file, { level: 'info', limit: 10 })?.map(e => e.message), ['一', '二', '三', '四']);
  assert.deepEqual(readBootLog(file, { level: 'warn', limit: 10 })?.map(e => [e.level, e.message]), [['error', '二'], ['warn', '三']]);
  assert.deepEqual(readBootLog(file, { level: 'info', limit: 2 })?.map(e => e.message), ['三', '四']);
  assert.deepEqual(readBootLog(file, { level: 'error', limit: 10 }), [{ time: '2026-11-10T02:00:00.000Z', level: 'error', message: '二' }]);
});

test('pnpm boot logs：按配置路径找日志，--level、--limit 生效；参数不对或没有日志时报错退出', t => {
  const dir = fixture(t);
  const config = join(dir, 'boot.json');
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, 'index.ts'), 'logs', ...args], { encoding: 'utf8' });
  const missing = run(config);
  assert.equal(missing.status, 3);
  assert.match(missing.stderr, /没有日志文件/);
  const say = openBootLog(bootLogFile(config));
  const original = console.log;
  console.log = () => {};
  try {
    say('info', 'daemon good:1 已启动，健康检查通过');
    say('error', 'bad:2 启动失败：健康检查超时。已退回 good:1');
    say('info', 'daemon good:1 已在运行，健康检查通过');
  } finally {
    console.log = original;
  }
  const all = run(config);
  assert.equal(all.status, 0);
  assert.deepEqual(all.stdout.trim().split('\n').map(l => l.replace(/^\S+ /, '')), [
    'info  daemon good:1 已启动，健康检查通过', 'error bad:2 启动失败：健康检查超时。已退回 good:1', 'info  daemon good:1 已在运行，健康检查通过',
  ]);
  assert.deepEqual(run(config, '--level', 'error').stdout.trim().split('\n').length, 1);
  assert.match(run(config, '--limit', '1').stdout, /已在运行/);
  for (const bad of [['--level', 'debug'], ['--limit', '0'], ['--since', 'x']]) {
    const r = run(config, ...bad);
    assert.equal(r.status, 3, bad.join(' '));
    assert.equal(r.stdout, '');
  }
});
