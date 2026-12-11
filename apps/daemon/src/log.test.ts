import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { bootLogFile, openBootLog } from '../../bootloader/src/log.ts';
import { openLog } from './log.ts';

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'octopus-log-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return join(home, 'state');
}

test('write 落盘为 JSON Lines，read 新的在前，按级别、来源、时间、关键字过滤并分页', t => {
  const dir = fixture(t);
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 3, 1, 0, 0, tick++));
  const log = openLog(dir, { now });
  log.write('info', 'daemon', '启动，监听 3000');
  log.write('warn', 'runner', '重试用尽，已暂停');
  log.write('error', 'daemon.http', '请求处理失败');
  const all = log.read();
  assert.deepEqual(all.logs.map(x => [x.level, x.source, x.message]),
    [['error', 'daemon.http', '请求处理失败'], ['warn', 'runner', '重试用尽，已暂停'], ['info', 'daemon', '启动，监听 3000']]);
  assert.equal(all.total, 3);
  assert.equal(all.next_offset, null);
  // 文件就是 JSON Lines，一条一行。
  const lines = readFileSync(join(dir, 'daemon-log.jsonl'), 'utf8').trim().split('\n');
  assert.deepEqual(JSON.parse(lines[0]), { time: JSON.parse(lines[0]).time, level: 'info', source: 'daemon', message: '启动，监听 3000' });
  // level 是最低级别，返回它和更严重的。
  assert.deepEqual(log.read({ level: 'warn' }).logs.map(x => x.level), ['error', 'warn']);
  assert.deepEqual(log.read({ level: 'info' }).logs.map(x => x.level), ['error', 'warn', 'info']);
  // 来源精确匹配。
  assert.deepEqual(log.read({ source: 'runner' }).logs.map(x => x.source), ['runner']);
  assert.equal(log.read({ source: '没有的' }).total, 0);
  // daemon 也按名称精确匹配，不带上 daemon.http、runner 这些模块的日志。
  assert.deepEqual(log.read({ source: 'daemon' }).logs.map(x => x.source), ['daemon']);
  assert.equal(log.read({ source: 'daemon', level: 'warn' }).total, 0);
  // 时间范围按写入时刻。
  const mid = all.logs[1].time;
  assert.deepEqual(log.read({ since: mid }).logs.map(x => x.level), ['error', 'warn']);
  assert.deepEqual(log.read({ until: mid }).logs.map(x => x.level), ['warn', 'info']);
  // 关键字是普通子串。
  assert.deepEqual(log.read({ keyword: '重试' }).logs.map(x => x.source), ['runner']);
  assert.equal(log.read({ keyword: 'daemon' }).total, 0);
  // 分页。
  const firstPage = log.read({ limit: 2 });
  assert.equal(firstPage.next_offset, 2);
  assert.deepEqual(log.read({ limit: 2, offset: 2 }).logs.map(x => x.message), ['启动，监听 3000']);
  // bootloader 路径没配置要如实标明。
  assert.match(all.bootloader_unavailable ?? '', /未配置/);
});

test('凭证在落盘前脱敏，保留错误上下文；读取旧行时也兜底', t => {
  const dir = fixture(t);
  const log = openLog(dir);
  const original = '请求 502: Bearer fake.jwt.token, Basic ZmFrZQ==; oct_fake ocn_fake sk-fake ghp_fake; api_key=demo; "password":"fake secret"; authorization: Bearer opaque; token=[REDACTED]';
  const expected = '请求 502: Bearer [REDACTED], Basic [REDACTED]; [REDACTED] [REDACTED] [REDACTED] [REDACTED]; api_key=[REDACTED]; "password":"[REDACTED]"; authorization: [REDACTED]; token=[REDACTED]';
  log.write('error', 'test', original, 'business');
  const file = join(dir, 'daemon-log.jsonl');
  const { time } = log.read().logs[0];
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { time, level: 'error', source: 'test', message: expected, project: 'business' });
  writeFileSync(`${file}.1`, `${JSON.stringify({ time, level: 'error', source: 'old', message: original })}\n`);
  assert.deepEqual(log.read().logs.map(entry => entry.message), [expected, expected]);
  assert.deepEqual(log.read({ project: 'business' }).logs.map(entry => entry.source), ['test']);
  assert.equal(log.read({ keyword: 'fake.jwt.token' }).total, 0);
});

test('超过大小上限滚动，只保留当前和上一份；目录 0700、文件 0600', t => {
  const dir = fixture(t);
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 3, 1, 0, 0, tick++));
  // 上限比一行小：每写一条滚一次，前两次的留在第 2、3 条的文件里再被顶掉，只剩最后两条。
  const log = openLog(dir, { maxBytes: 50, now });
  for (let i = 0; i < 4; i++) log.write('info', 'test', `第 ${i} 条`);
  assert.deepEqual(readdirSync(dir).filter(f => f.startsWith('daemon-log')).sort(), ['daemon-log.jsonl', 'daemon-log.jsonl.1']);
  const all = log.read();
  assert.deepEqual(all.logs.map(x => x.message), ['第 3 条', '第 2 条']);
  assert.equal(all.total, 2);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, 'daemon-log.jsonl')).mode & 0o777, 0o600);
});

test('半行和坏行跳过，bootloader 日志合并进来，查不到时如实标明', t => {
  const dir = fixture(t);
  const boot = join(dir, 'bootloader.jsonl');
  mkdirSync(dir, { recursive: true });
  const good1 = JSON.stringify({ time: '2026-04-01T00:00:00.000Z', level: 'info', source: 'bootloader', message: 'daemon good:1 已启动' });
  const good2 = JSON.stringify({ time: '2026-04-01T00:01:00.000Z', level: 'error', source: 'bootloader', message: '退回 good:1' });
  // 最后一行截掉一截，模拟 bootloader 中途被拔掉。
  writeFileSync(boot, `${good1}\n${good2}\n${good2.slice(0, good2.length - 8)}`);
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 3, 1, 0, 5, tick++));
  const log = openLog(dir, { bootloader: boot, now });
  log.write('info', 'daemon', '本机启动');
  const merged = log.read();
  assert.deepEqual(merged.logs.map(x => [x.source, x.message]),
    [['daemon', '本机启动'], ['bootloader', '退回 good:1'], ['bootloader', 'daemon good:1 已启动']]);
  assert.equal(merged.total, 3);
  assert.equal(merged.bootloader_unavailable, null);
  // 来源是 bootloader 时两边都读、按来源精确过滤；只看 daemon 时跳过 bootloader 文件，没有查询就不标不可达。
  assert.equal(log.read({ source: 'bootloader' }).total, 2);
  // daemon 文件里写着 bootloader 来源的条目（如经 daemon 转写的）也算进来。
  log.write('warn', 'bootloader', '经 daemon 记下');
  assert.equal(log.read({ source: 'bootloader' }).total, 3);
  const onlyDaemon = log.read({ source: 'daemon' });
  assert.equal(onlyDaemon.total, 1);
  assert.equal(onlyDaemon.bootloader_unavailable, null);
  // 路径配了但文件不在：照常返回自己的日志，并标明 bootloader 不可达。
  const missing = openLog(dir, { bootloader: join(dir, 'missing.jsonl'), now });
  assert.match(missing.read().bootloader_unavailable ?? '', /文件不存在/);
  // 路径不是文件而是目录：读不了的错误也标出来。
  const blocked = join(dir, 'boot-dir');
  mkdirSync(blocked);
  const broken = openLog(dir, { bootloader: blocked, now });
  assert.match(broken.read().bootloader_unavailable ?? '', /读不到 bootloader 日志/);
});

test('bootloader 按目录写、滚动之后，daemon 经 OCTOPUS_BOOTLOADER_LOG 指向的当前文件读到新文件和 .1', t => {
  const dir = fixture(t);
  const boot = bootLogFile(join(dir, 'bootloader.json'));
  // 一行约 107 字节：前两条在一个文件里，第三条写入前滚动。
  const say = openBootLog(boot, { maxBytes: 250 });
  const original = console.log;
  console.log = () => {};
  t.after(() => { console.log = original; });
  for (let i = 0; i < 3; i++) say('info', `第 ${i} 次升级检查`);
  assert.ok(readFileSync(`${boot}.1`, 'utf8').length > 0);
  const log = openLog(join(dir, 'state'), { bootloader: boot });
  const read = log.read({ source: 'bootloader' });
  assert.equal(read.bootloader_unavailable, null);
  assert.deepEqual(read.logs.map(x => x.message), ['第 2 次升级检查', '第 1 次升级检查', '第 0 次升级检查']);
});

test('daemon 自己的日志读不了时报错，不当成没有日志', t => {
  const dir = fixture(t);
  const log = openLog(dir);
  log.write('info', 'daemon', '已启动');
  rmSync(join(dir, 'daemon-log.jsonl'));
  mkdirSync(join(dir, 'daemon-log.jsonl'));
  assert.throws(() => log.read(), /读不到系统日志/);
});

test('写不进去时不抛错：连续失败只在标准错误说明一次，之后照常重试，恢复后接着写；log.read 带最近一次写入失败', t => {
  const dir = fixture(t);
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 3, 1, 0, 0, tick++));
  const errors: unknown[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args[0]); });
  const log = openLog(dir, { now });
  log.write('info', 'daemon', '写之前');
  assert.equal(log.read().write_failure, null);
  // 新开一个实例（还没打开文件），日志文件的位置被目录占住：打开失败。
  const file = join(dir, 'daemon-log.jsonl');
  const small = openLog(dir, { now });
  rmSync(file);
  mkdirSync(file);
  assert.doesNotThrow(() => small.write('warn', 'auth', '第一次失败'));
  assert.doesNotThrow(() => small.write('warn', 'auth', '第二次失败'));
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /写系统日志失败/);
  // 恢复后接着写，失败标记保留，说明中间有日志缺失。
  rmSync(file, { recursive: true });
  small.write('info', 'auth', '恢复了');
  const read = small.read();
  assert.deepEqual(read.logs.map(x => x.message), ['恢复了']);
  assert.equal(read.write_failure?.at, new Date(Date.UTC(2026, 3, 1, 0, 0, 2)).toISOString());
  assert.match(read.write_failure?.error ?? '', /EISDIR|illegal operation/);
});
