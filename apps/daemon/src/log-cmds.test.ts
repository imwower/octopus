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
  let emittedAlerts = 0;
  registerLogCmds(daemon.register, log, store, now, { emitAlert: () => { emittedAlerts += 1; } });
  const user = callAs(daemon.catalog, 'user:admin');
  return { dir, boot, store, internal, business, worker, log, mailbox, daemon, user, now, setTime, emittedAlerts: () => emittedAlerts };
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
  for (const caller of ['main.missing.local']) {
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
  const firstAll = z.object({
    count: z.number(),
    paused_agents: z.array(z.object({ key: z.string(), project: z.string(), channel: z.string(), address: z.string(), role: z.string(), reason: z.string().nullable() })),
    recent_errors: z.array(z.unknown()),
    latest_at: z.string().nullable(),
    dismissed_at: z.string().nullable(),
    internal_channel: z.string().nullable(),
  }).parse(ok(await user('system.alerts', {})));
  assert.equal(firstAll.paused_agents.length, 1);
  const pausedKey = firstAll.paused_agents[0].key;
  assert.match(pausedKey, /^[a-f0-9]{64}$/);
  assert.ok(!pausedKey.includes('fakeValue'));
  const paused_agents = [{ key: pausedKey, project: business.project, channel: business.id, address, role: 'worker', reason: '暂停 token=[REDACTED]' }];
  const newestError = { time: newest, source: 'schedules', message: '新错误', count: 2, project: business.project };
  assert.deepEqual(firstAll, {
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

test('system.alerts_dismiss 支持单条与全部忽略已暂停 Agent：持久化 meta、不改暂停态、自动清理失活键、状态变化重现并推 WS 广播', async t => {
  const { daemon, store, log, mailbox, internal, business, worker, user, setTime, emittedAlerts } = fixture(t);
  const w1 = worker(business.id, 'w1');
  const w2 = worker(business.id, 'w2');
  const dirty = worker(business.id, 'dirty');
  setTime('2026-12-06T09:30:00.000Z');
  const rep1 = store.transaction(() => mailbox.systemEvent(business.id, '额度不足', { type: 'agent.paused', object: `agent:${w1}`, deliver: false }));
  store.updateAgent(w1, { paused_report: rep1.id, pause_code: 'quota_exceeded', pause_message: '额度不足' });
  setTime('2026-12-06T09:35:00.000Z');
  const rep2 = store.transaction(() => mailbox.systemEvent(business.id, '模型不可用', { type: 'agent.paused', object: `agent:${w2}`, deliver: false }));
  store.updateAgent(w2, { paused_report: rep2.id, pause_code: 'no_model', pause_message: '模型不可用' });
  store.updateAgent(dirty, { stopped_at: '2026-12-06T09:36:00.000Z', sweep_failed_at: '2026-12-06T09:36:05.000Z' });
  setTime('2026-12-06T09:40:00.000Z');
  log.write('error', 'daemon', '运行异常');
  setTime('2026-12-06T09:45:00.000Z');

  const alertsSchema = z.object({
    count: z.number(),
    paused_agents: z.array(z.object({ key: z.string(), address: z.string(), reason: z.string().nullable() })),
    recent_errors: z.array(z.object({ message: z.string() })),
    latest_at: z.string().nullable(),
    dismissed_at: z.string().nullable(),
  });
  const initial = alertsSchema.parse(ok(await user('system.alerts', {})));
  assert.equal(initial.count, 4);
  const k1 = initial.paused_agents.find(a => a.address === w1)!.key;
  const k2 = initial.paused_agents.find(a => a.address === w2)!.key;
  const kDirty = initial.paused_agents.find(a => a.address === dirty)!.key;
  assert.equal(new Set([k1, k2, kDirty]).size, 3);

  // 1) 非法参数组合与非 user 角色拒绝，且拒绝时不触发 emitAlert
  assert.equal(failed(await user('system.alerts_dismiss', { key: k1, at: '2026-12-06T09:45:00.000Z' })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user('system.alerts_dismiss', { key: k1, keys: [k1] })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user('system.alerts_dismiss', { key: k1, keys: [] })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user('system.alerts_dismiss', { keys: [''] })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user('system.alerts_dismiss', { key: '0'.repeat(64) })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user('system.alerts_dismiss', { extra: 1 })).code, 'INVALID_ARGUMENTS');
  for (const role of [agentAddress('main', internal.id), agentAddress('chat', internal.id), w1]) {
    assert.equal(failed(await callAs(daemon.catalog, role)('system.alerts_dismiss', { key: k1 })).code, 'NOT_FOUND');
  }
  assert.equal(emittedAlerts(), 0);

  // 2) 单条忽略 w1：不推进 alerts_dismissed_at，不修改 agents.paused_report，触发 emitAlert
  const singleRes = ok(await user('system.alerts_dismiss', { key: k1 }));
  assert.deepEqual(singleRes, { dismissed_at: null, dismissed_key: k1 });
  assert.equal(emittedAlerts(), 1);
  assert.equal(store.getAgent(w1)?.paused_report, rep1.id);
  const afterSingle = alertsSchema.parse(ok(await user('system.alerts', {})));
  assert.equal(afterSingle.count, 3);
  assert.deepEqual(afterSingle.paused_agents.map(a => a.address).sort(), [dirty, w2].sort());
  assert.equal(afterSingle.recent_errors.length, 1);
  assert.equal(afterSingle.dismissed_at, null);

  // 3) 全部忽略（混合告警）：同时忽略剩余暂停 Agent（含清理失败 worker）与近期异常，不修改 agents.paused_report
  const allRes = ok(await user('system.alerts_dismiss', {}));
  assert.deepEqual(allRes, { dismissed_at: '2026-12-06T09:45:00.000Z' });
  assert.equal(emittedAlerts(), 2);
  assert.equal(store.getAgent(w2)?.paused_report, rep2.id);
  const afterAll = alertsSchema.parse(ok(await user('system.alerts', {})));
  assert.equal(afterAll.count, 0);
  assert.deepEqual(afterAll.paused_agents, []);
  assert.deepEqual(afterAll.recent_errors, []);
  assert.equal(afterAll.latest_at, null);

  // 4) 新的暂停事件（恢复后再次暂停）、原因变化（同 paused_report）、sweep_failed_at 变化均生成新 key 并自动重现
  setTime('2026-12-06T09:50:00.000Z');
  store.updateAgent(w1, { paused_report: null, pause_code: null, pause_message: null });
  const rep1New = store.transaction(() => mailbox.systemEvent(business.id, '模型超时', { type: 'agent.paused', object: `agent:${w1}`, deliver: false }));
  store.updateAgent(w1, { paused_report: rep1New.id, pause_code: 'unhandled_turn', pause_message: '模型超时' });
  store.updateAgent(dirty, { sweep_failed_at: '2026-12-06T09:50:10.000Z' });
  // w2 仅变化 pause_message（不换 paused_report）也必须产生新 key 重现
  store.updateAgent(w2, { pause_message: '提供商已禁用' });
  const reappeared = alertsSchema.parse(ok(await user('system.alerts', {})));
  assert.equal(reappeared.count, 3);
  assert.deepEqual(reappeared.paused_agents.map(a => a.address).sort(), [dirty, w1, w2].sort());
  const k1New = reappeared.paused_agents.find(a => a.address === w1)!.key;
  const k2ReasonChanged = reappeared.paused_agents.find(a => a.address === w2)!.key;
  assert.notEqual(k1New, k1);
  assert.notEqual(k2ReasonChanged, k2);
  assert.equal(reappeared.latest_at, '2026-12-06T09:50:10.000Z');

  // 5) 忽略新键 k1New 时自动裁剪失活旧键（k1、旧 k2、旧 kDirty），且旧键不再被接受
  store.updateAgent(w2, { paused_report: null, pause_code: null, pause_message: null });
  assert.equal(failed(await user('system.alerts_dismiss', { key: k1 })).code, 'INVALID_ARGUMENTS');
  ok(await user('system.alerts_dismiss', { key: k1New }));
  const storedKeys = JSON.parse(store.getMeta('alerts_dismissed_paused_keys') ?? '[]') as string[];
  assert.deepEqual(storedKeys, [k1New]);

  // 6) 仅暂停 Agent 场景（无近期异常）的全部忽略同样生效并推进水位
  setTime('2026-12-06T09:55:00.000Z');
  const pausedOnly = alertsSchema.parse(ok(await user('system.alerts', {})));
  assert.equal(pausedOnly.recent_errors.length, 0);
  assert.equal(pausedOnly.paused_agents.length, 1);
  assert.equal(pausedOnly.paused_agents[0].address, dirty);
  assert.deepEqual(ok(await user('system.alerts_dismiss', {})), { dismissed_at: '2026-12-06T09:55:00.000Z' });
  assert.equal(alertsSchema.parse(ok(await user('system.alerts', {}))).count, 0);
});

test('system.alerts_dismiss 持久化到 SQLite 文件后重启重载保持忽略状态且不改写 paused_report', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-log-cmds-reload-'));
  const dbPath = join(dir, 'octopus.sqlite');
  let at = new Date('2026-12-06T10:00:00.000Z');
  const now = () => at;
  const boot = join(dir, 'bootloader.jsonl');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const bootInstance = () => {
    const store = openStore(dbPath);
    const mailbox = createMailbox({ store, now });
    const auth = createAuth({ passwords: openPasswords(dir) });
    const daemon = createDaemon({ auth, mailbox });
    const log = openLog(dir, { bootloader: boot, now });
    registerLogCmds(daemon.register, log, store, now);
    return { store, mailbox, user: callAs(daemon.catalog, 'user:admin') };
  };

  const first = bootInstance();
  ensureOctopusProject(first.store, dbPath, at);
  const { channel: business } = createProject(first.store, 'business', { now: at });
  const w1 = agentAddress('w1', business.id);
  first.store.addAgent({
    address: w1, channel: business.id, role: 'worker', session_id: w1, model: null, grants: [], targets: [], failures: 0,
    retries: 0, paused_report: null, created_at: at.toISOString(), stopped_at: null, sweep_failed_at: null,
  });
  const rep = first.store.transaction(() => first.mailbox.systemEvent(business.id, '额度不足', { type: 'agent.paused', object: `agent:${w1}`, deliver: false }));
  first.store.updateAgent(w1, { paused_report: rep.id, pause_code: 'quota_exceeded', pause_message: '额度不足' });
  const before = z.object({ paused_agents: z.array(z.object({ key: z.string() })) }).parse(ok(await first.user('system.alerts', {})));
  assert.equal(before.paused_agents.length, 1);
  ok(await first.user('system.alerts_dismiss', { key: before.paused_agents[0].key }));
  first.store.close();

  // 重新打开 SQLite 文件验证持久化与 paused_report 不变
  const second = bootInstance();
  t.after(() => second.store.close());
  const afterReload = z.object({ count: z.number(), paused_agents: z.array(z.unknown()) }).parse(ok(await second.user('system.alerts', {})));
  assert.equal(afterReload.count, 0);
  assert.deepEqual(afterReload.paused_agents, []);
  assert.equal(second.store.getAgent(w1)?.paused_report, rep.id);
});

test('system.alerts_dismiss 按 keys 与 at 精确批量忽略：不吞掉并发未见暂停告警，单传 at 不吞暂停告警，空对象 {} 仍全部忽略', async t => {
  const { store, log, mailbox, business, worker, user, setTime, emittedAlerts } = fixture(t);
  const wA = worker(business.id, 'wA');
  const wB = worker(business.id, 'wB');
  const wC = worker(business.id, 'wC');

  setTime('2026-12-06T09:30:00.000Z');
  const repA = store.transaction(() => mailbox.systemEvent(business.id, 'A 暂停', { type: 'agent.paused', object: `agent:${wA}`, deliver: false }));
  store.updateAgent(wA, { paused_report: repA.id, pause_code: 'quota_exceeded', pause_message: 'A 暂停' });
  setTime('2026-12-06T09:35:00.000Z');
  const repB = store.transaction(() => mailbox.systemEvent(business.id, 'B 暂停', { type: 'agent.paused', object: `agent:${wB}`, deliver: false }));
  store.updateAgent(wB, { paused_report: repB.id, pause_code: 'no_model', pause_message: 'B 暂停' });
  setTime('2026-12-06T09:40:00.000Z');
  log.write('error', 'daemon', '异常 1');
  setTime('2026-12-06T09:45:00.000Z');

  const alertsSchema = z.object({
    count: z.number(),
    paused_agents: z.array(z.object({ key: z.string(), address: z.string() })),
    recent_errors: z.array(z.object({ message: z.string() })),
    dismissed_at: z.string().nullable(),
  });
  const initial = alertsSchema.parse(ok(await user('system.alerts', {})));
  assert.equal(initial.count, 3);
  const kA = initial.paused_agents.find(a => a.address === wA)!.key;
  const kB = initial.paused_agents.find(a => a.address === wB)!.key;

  // 非法参数组合拒绝，不触发 emitAlert
  assert.equal(failed(await user('system.alerts_dismiss', { key: kA, keys: [kA] })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user('system.alerts_dismiss', { key: kA, at: '2026-12-06T09:40:00.000Z' })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user('system.alerts_dismiss', { keys: [''] })).code, 'INVALID_ARGUMENTS');
  assert.equal(emittedAlerts(), 0);

  // keys: [] 不吞任何暂停告警，也不推进水位
  assert.deepEqual(ok(await user('system.alerts_dismiss', { keys: [] })), { dismissed_at: null });
  assert.equal(alertsSchema.parse(ok(await user('system.alerts', {}))).count, 3);

  // 传 keys + at：仅忽略 A 与 <= at 的异常（忽略已失效键），并发未见的 B 保持可见
  assert.deepEqual(
    ok(await user('system.alerts_dismiss', { keys: [kA, 'stale-nonexistent-key'], at: '2026-12-06T09:40:00.000Z' })),
    { dismissed_at: '2026-12-06T09:40:00.000Z' },
  );
  const afterBatch = alertsSchema.parse(ok(await user('system.alerts', {})));
  assert.equal(afterBatch.count, 1);
  assert.deepEqual(afterBatch.paused_agents.map(a => a.address), [wB]);
  assert.deepEqual(afterBatch.recent_errors, []);
  assert.deepEqual(JSON.parse(store.getMeta('alerts_dismissed_paused_keys') ?? '[]'), [kA]);

  // 仅传 at（不含 keys）：推进水位清理新异常，但不隐式吞掉未列出的暂停告警 B
  setTime('2026-12-06T09:42:00.000Z');
  log.write('error', 'daemon', '异常 2');
  setTime('2026-12-06T09:45:00.000Z');
  assert.deepEqual(
    ok(await user('system.alerts_dismiss', { at: '2026-12-06T09:42:00.000Z' })),
    { dismissed_at: '2026-12-06T09:42:00.000Z' },
  );
  const afterAtOnly = alertsSchema.parse(ok(await user('system.alerts', {})));
  assert.equal(afterAtOnly.count, 1);
  assert.deepEqual(afterAtOnly.paused_agents.map(a => a.address), [wB]);
  assert.deepEqual(afterAtOnly.recent_errors, []);

  // 仅传 keys（不含 at）：仅忽略 B，不推进 alerts_dismissed_at，新到达的异常 3 仍可见
  setTime('2026-12-06T09:43:00.000Z');
  log.write('error', 'daemon', '异常 3');
  setTime('2026-12-06T09:45:00.000Z');
  assert.deepEqual(
    ok(await user('system.alerts_dismiss', { keys: [kB] })),
    { dismissed_at: '2026-12-06T09:42:00.000Z' },
  );
  const afterKeysOnly = alertsSchema.parse(ok(await user('system.alerts', {})));
  assert.equal(afterKeysOnly.count, 1);
  assert.deepEqual(afterKeysOnly.paused_agents, []);
  assert.deepEqual(afterKeysOnly.recent_errors.map(e => e.message), ['异常 3']);

  // 空对象 {} 仍默认忽略当前全部活跃暂停告警与异常并推进水位
  setTime('2026-12-06T09:44:00.000Z');
  const repC = store.transaction(() => mailbox.systemEvent(business.id, 'C 暂停', { type: 'agent.paused', object: `agent:${wC}`, deliver: false }));
  store.updateAgent(wC, { paused_report: repC.id, pause_code: 'unhandled_turn', pause_message: 'C 暂停' });
  setTime('2026-12-06T09:45:00.000Z');
  assert.deepEqual(ok(await user('system.alerts_dismiss', {})), { dismissed_at: '2026-12-06T09:45:00.000Z' });
  const afterDismissAll = alertsSchema.parse(ok(await user('system.alerts', {})));
  assert.equal(afterDismissAll.count, 0);
  assert.deepEqual(afterDismissAll.paused_agents, []);
  assert.deepEqual(afterDismissAll.recent_errors, []);
});

test('system.alerts 对清理失败 worker 透出持久化脱敏原因并在原因变化时刷新事件键', async t => {
  const { store, business, worker, user, setTime } = fixture(t);
  const dirty = worker(business.id, 'dirty');
  setTime('2026-12-06T09:50:00.000Z');
  store.updateAgent(dirty, {
    stopped_at: '2026-12-06T09:50:00.000Z',
    sweep_failed_at: '2026-12-06T09:50:05.000Z',
    sweep_failed_reason: '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理',
  });
  const schema = z.object({
    paused_agents: z.array(z.object({ key: z.string(), address: z.string(), reason: z.string().nullable() })),
  });
  const first = schema.parse(ok(await user('system.alerts', {})));
  assert.equal(first.paused_agents.length, 1);
  assert.equal(first.paused_agents[0].reason, '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理');

  store.updateAgent(dirty, {
    sweep_failed_reason: 'Docker 服务不可用，请确认 Docker 已运行后重试清理',
  });
  const second = schema.parse(ok(await user('system.alerts', {})));
  assert.equal(second.paused_agents[0].reason, 'Docker 服务不可用，请确认 Docker 已运行后重试清理');
  assert.notEqual(second.paused_agents[0].key, first.paused_agents[0].key);
});
