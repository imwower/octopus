import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { z } from 'zod';
import { agentAddress } from './address.ts';
import { createAuth, openPasswords } from './auth.ts';
import { createDaemon } from './index.ts';
import { registerLogCmds } from './log-cmds.ts';
import { openLog } from './log.ts';
import { createMailbox } from './mailbox.ts';
import { createProject, ensureOctopusProject } from './manage.ts';
import { openStore } from './store.ts';
import { callAs, failed, ok } from './testing.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-log-cmds-'));
  const store = openStore(':memory:');
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let at = new Date('2026-12-06T10:00:00.000Z');
  const now = () => at;
  const setTime = (value: string) => { at = new Date(value); };
  ensureOctopusProject(store, ':memory:', at);
  const [internal] = store.listChannels('octopus');
  const { channel: business } = createProject(store, 'business', { now: at });
  createProject(store, 'other', { now: at });
  const worker = (channel: string, name = 'builder') => {
    const address = agentAddress(name, channel);
    store.addAgent({ address, channel, role: 'worker', session_id: address, model: null, grants: [], targets: [], failures: 0,
      retries: 0, paused_report: null, created_at: now().toISOString(), stopped_at: null, sweep_failed_at: null });
    return address;
  };
  const boot = join(dir, 'bootloader.jsonl');
  const mailbox = createMailbox({ store, now });
  const auth = createAuth({ passwords: openPasswords(dir) });
  const daemon = createDaemon({ auth, mailbox });
  const log = openLog(dir, { bootloader: boot, now });
  registerLogCmds(daemon.register, log, store, now);
  const user = callAs(daemon.catalog, 'user:admin');
  return { dir, boot, store, internal, business, worker, log, mailbox, daemon, user, now, setTime };
}

const logResult = z.object({ logs: z.array(z.object({ message: z.string() })), total: z.number(),
  bootloader_unavailable: z.string().nullable(), write_failure: z.unknown() });

const messages = (result: unknown) => logResult.parse(result).logs.map(entry => entry.message);

test('log.read 按认证角色和项目隔离，旧行、bootloader 及全局状态不泄露给业务 Agent', async t => {
  const { daemon, log, boot, dir, internal, business, worker, user } = fixture(t);
  const time = '2026-12-06T09:59:00.000Z';
  writeFileSync(boot, `${JSON.stringify({ time, level: 'info', source: 'bootloader', message: '引导日志 sk-fakeBoot', project: business.project })}\n`);
  writeFileSync(join(dir, 'daemon-log.jsonl'), `${JSON.stringify({ time, level: 'info', source: 'runner', message: '旧日志' })}\n`);
  log.write('warn', 'auth', '全局认证');
  log.write('info', 'runner', '内部项目', internal.project);
  log.write('info', 'runner', '业务项目 token=fakeValue', business.project);
  log.write('info', 'runner', '其他项目', 'other');
  const full = ['其他项目', '业务项目 token=[REDACTED]', '内部项目', '全局认证', '旧日志', '引导日志 [REDACTED]'];
  assert.deepEqual(messages(ok(await user('log.read', {}))), full);
  assert.deepEqual(messages(ok(await user('log.read', { project: 'other' }))), ['其他项目']);
  for (const caller of [agentAddress('main', internal.id), worker(internal.id)]) {
    const call = callAs(daemon.catalog, caller);
    assert.deepEqual(messages(ok(await call('log.read', {}))), full);
    assert.deepEqual(messages(ok(await call('log.read', { project: 'other' }))), ['其他项目']);
  }
  for (const caller of [agentAddress('main', business.id), worker(business.id)]) {
    const call = callAs(daemon.catalog, caller);
    for (const args of [{}, { project: 'other' }, { project: 'octopus' }]) {
      const result = ok(await call('log.read', args));
      assert.deepEqual(messages(result), ['业务项目 token=[REDACTED]']);
      assert.equal(logResult.parse(result).bootloader_unavailable, null);
      assert.equal(logResult.parse(result).write_failure, null);
    }
    assert.deepEqual(messages(ok(await call('log.read', { source: 'bootloader', project: 'octopus' }))), []);
  }
  for (const caller of [agentAddress('chat', internal.id), agentAddress('chat', business.id), 'main.missing.local']) {
    assert.equal(failed(await daemon.catalog.execute({ name: 'log.read', arguments: {} }, caller)).code, 'FORBIDDEN');
  }
  for (const args of [{ extra: 1 }, { level: 'verbose' }, { since: '不是时间戳' }, { limit: 101 }]) {
    assert.equal(failed(await user('log.read', args)).code, 'INVALID_ARGUMENTS');
  }
});

test('同类 error 五分钟只触发一次 onError，不向内部频道刷聊天记录，通知失败与重入不影响后续日志', async t => {
  const { dir, store, mailbox, internal, business, now, setTime } = fixture(t);
  const alerted: { source: string; message: string; project?: string }[] = [];
  const channelRows: number[] = [];
  let wakeups = 0;
  mailbox.onQueued(() => { wakeups++; });
  mailbox.subscribe(row => channelRows.push(row.id));
  const logs = openLog(join(dir, 'reporting'), { now, onError(entry) {
    if (entry.source === 'broken-callback') {
      logs.write('error', 'nested', '不应递归生成通知');
      throw new Error('通知写入失败');
    }
    alerted.push({ source: entry.source, message: entry.message, ...(entry.project === undefined ? {} : { project: entry.project }) });
  } });
  const one = '计划运行失败（run_16f0ca1b-da14-4ea0-a0a4-5893593726cd）';
  logs.write('error', 'schedules', one, business.project);
  logs.write('error', 'schedules', '计划运行失败（run_c2afc902-0e68-42fe-8113-b45c2c6bbe06）', business.project);
  logs.write('warn', 'schedules', '警告不汇聚');
  logs.write('error', 'broken-callback', '构造写入失败');
  logs.write('error', 'schedules', '另一个异常 secret=fakeSecret', business.project);
  setTime('2026-12-06T10:04:59.999Z');
  logs.write('error', 'schedules', one, business.project);
  await Promise.resolve();
  assert.deepEqual(alerted, [
    { source: 'schedules', message: one, project: business.project },
    { source: 'schedules', message: '另一个异常 secret=[REDACTED]', project: business.project },
  ]);
  assert.equal(logs.read({ source: 'nested' }).total, 1);
  setTime('2026-12-06T10:05:00.000Z');
  logs.write('error', 'schedules', one, business.project);
  await Promise.resolve();
  assert.equal(alerted.length, 3);
  assert.equal(channelRows.length, 0);
  assert.equal(store.channelCursor({ project: null }, internal.id), 0);
  assert.equal(wakeups, 0);
});

test('system.alerts 返回当前暂停 Agent 与按 (source, message) 折叠后的最近 20 条 error，按 since 严格排除已读', async t => {
  const { store, daemon, log, mailbox, internal, business, worker, user, setTime, boot } = fixture(t);
  assert.deepEqual(ok(await user('system.alerts', {})), { count: 0, paused_agents: [], recent_errors: [], latest_at: null, dismissed_at: null, internal_channel: internal.id });
  const address = worker(business.id);
  const stopped = worker(business.id, 'stopped');
  setTime('2026-12-06T08:10:00.000Z');
  log.write('error', 'daemon', '太早了');
  const reason = { pause_code: 'unhandled_turn' as const, pause_message: '暂停 token=fakeValue' };
  const report = store.transaction(() => mailbox.systemEvent(business.id, reason.pause_message, { type: 'agent.paused', object: `agent:${address}`, deliver: false }));
  store.updateAgent(address, { paused_report: report.id, ...reason });
  store.updateAgent(stopped, { paused_report: report.id, stopped_at: report.created_at });
  setTime('2026-12-06T09:20:00.000Z');
  log.write('error', 'schedules', '已读', business.project);
  log.write('warn', 'schedules', '警告');
  const bootAt = '2026-12-06T09:40:00.000Z';
  writeFileSync(boot, `${JSON.stringify({ time: bootAt, source: 'bootloader', level: 'error', message: '启动异常' })}\n`);
  setTime('2026-12-06T09:50:00.000Z');
  log.write('error', 'schedules', '新错误', business.project);
  setTime('2026-12-06T09:55:00.000Z');
  const newest = '2026-12-06T09:55:00.000Z';
  log.write('error', 'schedules', '新错误', business.project);
  setTime('2026-12-06T10:00:00.000Z');
  const paused_agents = [{ project: business.project, channel: business.id, address, role: 'worker', reason: '暂停 token=[REDACTED]' }];
  const newestError = { time: newest, source: 'schedules', message: '新错误', count: 2, project: business.project };
  assert.deepEqual(ok(await user('system.alerts', {})), {
    count: 4, paused_agents, latest_at: newest, dismissed_at: null, internal_channel: internal.id,
    recent_errors: [newestError, { time: bootAt, source: 'bootloader', message: '启动异常', count: 1 },
      { time: '2026-12-06T09:20:00.000Z', source: 'schedules', message: '已读', count: 1, project: business.project }],
  });
  assert.deepEqual(ok(await user('system.alerts', { since: bootAt, window_ms: 30 * 60_000 })), {
    count: 2, paused_agents, recent_errors: [newestError], latest_at: newest, dismissed_at: null, internal_channel: internal.id,
  });
  assert.deepEqual(ok(await user('system.alerts', { since: newest })), {
    count: 1, paused_agents, recent_errors: [], latest_at: report.created_at, dismissed_at: null, internal_channel: internal.id,
  });
  for (const role of [agentAddress('main', internal.id), agentAddress('chat', internal.id), address]) {
    assert.equal(failed(await callAs(daemon.catalog, role)('system.alerts', {})).code, 'NOT_FOUND');
  }
  assert.equal(failed(await user('system.alerts', { window_ms: 0 })).code, 'INVALID_ARGUMENTS');
  for (let i = 0; i < 21; i++) log.write('error', 'daemon', `错误 ${i}`);
  const capped = z.object({ count: z.number(), recent_errors: z.array(z.object({ message: z.string(), count: z.number() })) }).parse(ok(await user('system.alerts', {})));
  assert.equal(capped.count, 21);
  assert.deepEqual(capped.recent_errors.map(e => e.message), Array.from({ length: 20 }, (_, i) => `错误 ${20 - i}`));
  assert.ok(capped.recent_errors.every(e => e.count === 1));
});

test('system.alerts_dismiss 持久化单调忽略水位并过滤旧 error，不回退且仅 user 可用', async t => {
  const { daemon, log, internal, business, worker, user, setTime } = fixture(t);
  const address = worker(business.id);
  setTime('2026-12-06T09:30:00.000Z');
  log.write('error', 'daemon', '旧错误 1');
  setTime('2026-12-06T09:40:00.000Z');
  log.write('error', 'daemon', '旧错误 2');
  setTime('2026-12-06T09:45:00.000Z');

  // 1) 忽略到 09:40 后，system.alerts 不再返回旧错误，并返回 dismissed_at
  assert.deepEqual(ok(await user('system.alerts_dismiss', { at: '2026-12-06T09:40:00.000Z' })), {
    dismissed_at: '2026-12-06T09:40:00.000Z',
  });
  assert.deepEqual(ok(await user('system.alerts', {})), {
    count: 0, paused_agents: [], recent_errors: [], latest_at: null,
    dismissed_at: '2026-12-06T09:40:00.000Z', internal_channel: internal.id,
  });

  // 2) 传入更早的 at 不允许回退水位
  assert.deepEqual(ok(await user('system.alerts_dismiss', { at: '2026-12-06T09:20:00.000Z' })), {
    dismissed_at: '2026-12-06T09:40:00.000Z',
  });

  // 3) 新错误晚于水位时正常返回，即使客户端传更早的 since 仍按持久化水位过滤
  setTime('2026-12-06T09:42:00.000Z');
  log.write('error', 'daemon', '新错误 3');
  setTime('2026-12-06T09:45:00.000Z');
  assert.deepEqual(ok(await user('system.alerts', { since: '2026-12-06T09:20:00.000Z' })), {
    count: 1,
    paused_agents: [],
    recent_errors: [{ time: '2026-12-06T09:42:00.000Z', source: 'daemon', message: '新错误 3', count: 1 }],
    latest_at: '2026-12-06T09:42:00.000Z',
    dismissed_at: '2026-12-06T09:40:00.000Z',
    internal_channel: internal.id,
  });

  // 4) 省略 at 时使用当前服务端时间，非 user 角色不可调用
  assert.deepEqual(ok(await user('system.alerts_dismiss', {})), {
    dismissed_at: '2026-12-06T09:45:00.000Z',
  });
  assert.equal(failed(await callAs(daemon.catalog, address)('system.alerts_dismiss', {})).code, 'NOT_FOUND');

  // 5) 未来时间戳会被钳制到服务端当前时间，绝不能永久静默后续错误
  assert.deepEqual(ok(await user('system.alerts_dismiss', { at: '2099-01-01T00:00:00.000Z' })), {
    dismissed_at: '2026-12-06T09:45:00.000Z',
  });
  setTime('2026-12-06T09:46:00.000Z');
  log.write('error', 'daemon', '未来水位后的新错误');
  setTime('2026-12-06T09:47:00.000Z');
  assert.deepEqual(ok(await user('system.alerts', {})), {
    count: 1,
    paused_agents: [],
    recent_errors: [{ time: '2026-12-06T09:46:00.000Z', source: 'daemon', message: '未来水位后的新错误', count: 1 }],
    latest_at: '2026-12-06T09:46:00.000Z',
    dismissed_at: '2026-12-06T09:45:00.000Z',
    internal_channel: internal.id,
  });
});

test('system.alerts 保留已停止但工作区清理失败的 worker，清理完成后自动消失', async t => {
  const { store, business, worker, user, setTime } = fixture(t);
  const dirty = worker(business.id, 'dirty');
  const clean = worker(business.id, 'clean');
  setTime('2026-12-06T09:50:00.000Z');
  store.updateAgent(dirty, { stopped_at: '2026-12-06T09:50:00.000Z', sweep_failed_at: '2026-12-06T09:50:05.000Z' });
  store.updateAgent(clean, { stopped_at: '2026-12-06T09:50:00.000Z', sweep_failed_at: null });
  setTime('2026-12-06T09:51:00.000Z');
  const first = z.object({
    count: z.number(),
    paused_agents: z.array(z.object({
      address: z.string(),
      stopped_at: z.string().optional(),
      sweep_failed_at: z.string().optional(),
      reason: z.string().nullable(),
    })),
  }).parse(ok(await user('system.alerts', {})));
  assert.equal(first.count, 1);
  assert.equal(first.paused_agents.length, 1);
  assert.equal(first.paused_agents[0].address, dirty);
  assert.equal(first.paused_agents[0].stopped_at, '2026-12-06T09:50:00.000Z');
  assert.equal(first.paused_agents[0].sweep_failed_at, '2026-12-06T09:50:05.000Z');
  store.updateAgent(dirty, { sweep_failed_at: null });
  const cleared = z.object({ count: z.number(), paused_agents: z.array(z.unknown()) }).parse(ok(await user('system.alerts', {})));
  assert.equal(cleared.count, 0);
  assert.deepEqual(cleared.paused_agents, []);
});
