import { openProviders } from './ai-provider.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { z } from 'zod';
import type { ExecuteResult } from '@octopus/catalog';
import { createAuth, openPasswords } from './auth.ts';
import { createDaemon } from './index.ts';
import { createMailbox, type MailboxOptions } from './mailbox.ts';
import { openStore, type NewRow, type Store } from './store.ts';
import { enlistAgent } from './worker.ts';
import { openAgentConfig, registerRoleCmds } from './agent-config.ts';
import { openAgentModels } from './agent-models.ts';
import { callAs, failed, ok } from './testing.ts';

const sent = z.object({ id: z.number(), chain_id: z.string(), hops: z.number() });
const message = z.object({ id: z.number(), kind: z.string(), from: z.string(), to: z.string(), status: z.string(), chain_id: z.string().nullable(), hops: z.number() });
const claimed = z.object({ messages: z.array(message.extend({ body: z.string(), claimed_at: z.string() })) });
const found = z.object({ messages: z.array(message.extend({ cmd: z.string().nullable() })), total: z.number(), next_offset: z.number().nullable() });
const read = z.object({ messages: z.array(message), next_after: z.number().nullable() });

// 直接用 journal 的测试：cmd 都按 daemon 内部级别，不经确认。
const internal = () => ({ risk: 'internal' as const });

// 参数指向的资源不存在（含跨项目的）报 INVALID_ARGUMENTS，不用 NOT_FOUND（那是 cmd 不存在）。
function missing(r: ExecuteResult, message: RegExp) {
  const error = failed(r);
  assert.equal(error.code, 'INVALID_ARGUMENTS', error.message);
  assert.match(error.message, message);
}

function world(t: TestContext, options: Partial<MailboxOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-mailbox-'));
  const path = join(dir, 'octopus.sqlite');
  let clock = Date.parse('2026-11-02T10:00:00.000Z');
  const now = () => new Date(clock);
  let store = openStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const [id, project] of [['ch1', 'p1'], ['ch2', 'p1'], ['cx', 'p2']]) store.addChannel({ id, project, name: id, created_at: now().toISOString() });
  for (const address of ['w1.ch1.local', 'w2.ch1.local', 'w3.ch1.local']) enlistAgent(store, address, { now: now() });
  const auth = createAuth({ passwords: openPasswords(dir) });
  let mailbox = createMailbox({ store, now, ...options });
  // 一个 daemon 目录服务所有调用者，角色过滤照常生效；这里在进程内直接以某个调用者调用。
  let daemon = createDaemon({ auth, mailbox });

  const as = (caller: string) => callAs(daemon.catalog, caller);

  return {
    as, path,
    get store() { return store; },
    get mailbox() { return mailbox; },
    get daemon() { return daemon; },
    tick(ms: number) { clock += ms; },
    // 模拟重启：关库再开，catalog 和内存状态全部丢掉。
    restart() {
      store.close();
      store = openStore(path);
      mailbox = createMailbox({ store, now, ...options });
      daemon = createDaemon({ auth, mailbox });
    },
  };
}

test('role journal 从建立起只含摘要，原 user 完整回放与原参数冲突跨重启保持', async t => {
  const w = world(t);
  const dir = mkdtempSync(join(tmpdir(), 'octopus-role-journal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = openAgentConfig(dir, openAgentModels(dir, openProviders(dir)), { listChannels: project => w.store.listChannels(project) });
  registerRoleCmds(w.daemon.register, config);
  const user = w.as('user:admin');
  const args = { role: 'chat', prompt: '秘密职责正文' };
  const first = await user('role.update', args, 'role-1');
  const row = w.store.findCall('user:admin', 'role.update', 'role-1');
  assert.ok(row);
  assert.equal(row.project, null);
  assert.equal(row.channel, null);
  assert.ok(!row.body.includes(args.prompt));
  assert.ok(row.replay?.includes(args.prompt));
  assert.deepEqual(await user('role.update', args, 'role-1'), first);
  assert.equal(failed(await user('role.update', { ...args, prompt: '不同的秘密正文' }, 'role-1')).code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(w.mailbox.journal(internal).find('user:other', 'role.update', 'role-1'), undefined);
  assert.equal(w.mailbox.journal(internal).find('main.ch1.local', 'role.update', 'role-1'), undefined);
  w.restart();
  registerRoleCmds(w.daemon.register, config);
  assert.deepEqual(await w.as('user:admin')('role.update', args, 'role-1'), first);
  assert.equal(failed(await w.as('user:admin')('role.update', { ...args, prompt: '不同的秘密正文' }, 'role-1')).code, 'IDEMPOTENCY_CONFLICT');
  const get = await w.as('user:admin')('role.get', {}, 'role-get');
  assert.ok(JSON.stringify(ok(get)).includes(args.prompt));
  assert.ok(!w.store.findCall('user:admin', 'role.get', 'role-get')?.body.includes(args.prompt));

  const { finish } = w.mailbox.journal(internal).begin({ caller: 'user:admin', name: 'role.update', request_id: 'role-failed', arguments: args });
  const executing = w.store.findCall('user:admin', 'role.update', 'role-failed');
  assert.ok(executing && !executing.body.includes(args.prompt));
  const error = { error: { code: 'EXECUTION_FAILED' as const, message: `写失败：${args.prompt}` } };
  finish(error);
  const failedRow = w.store.findCall('user:admin', 'role.update', 'role-failed');
  assert.ok(failedRow && !failedRow.body.includes(args.prompt));
  assert.deepEqual(w.mailbox.journal(internal).find('user:admin', 'role.update', 'role-failed'), { args, outcome: error });
  // 即便执行记录被归属到项目，公开 get/search 也没有 replay 或正文。
  const visible = w.store.insert({ project: 'p1', channel: 'ch1', from: failedRow.from, to: 'daemon', kind: 'call', body: failedRow.body,
    status: 'done', request_id: null, chain_id: null, hops: 0, created_at: failedRow.created_at, cmd: 'role.update', replay: failedRow.replay });
  const record = ok(await w.as('main.ch1.local')('history.get', { id: visible.id }));
  assert.ok(!JSON.stringify(record).includes(args.prompt));
  assert.ok(!JSON.stringify(record).includes('replay'));
  const search = ok(await w.as('main.ch1.local')('history.search', { cmd: 'role.update' }));
  assert.ok(!JSON.stringify(search).includes(args.prompt));
});

test('项目 role journal 准确归属且所有阶段仅公开摘要，回放保留完整参数', async t => {
  const w = world(t);
  const dir = mkdtempSync(join(tmpdir(), 'octopus-project-role-journal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = openAgentConfig(dir, openAgentModels(dir, openProviders(dir)), { listChannels: project => w.store.listChannels(project) });
  registerRoleCmds(w.daemon.register, config);
  const user = w.as('user:admin');
  const args = { project: 'p1', role: 'main', prompt: '仅用户可见的项目职责' };
  const first = await user('role.update', args, 'project-role');
  ok(first);
  const row = w.store.findCall('user:admin', 'role.update', 'project-role');
  assert.ok(row);
  assert.equal(row.project, 'p1');
  assert.equal(row.channel, null);
  assert.deepEqual(JSON.parse(row.body).arguments, { scope: 'project', project: 'p1', role: 'main', fields: ['prompt'] });
  assert.deepEqual(JSON.parse(row.body).result, { scope: 'project', project: 'p1', status: 'succeeded' });
  const main = w.as('main.ch1.local');
  assert.ok(!JSON.stringify(ok(await main('history.get', { id: row.id }))).includes(args.prompt));
  assert.ok(!JSON.stringify(ok(await main('history.search', { cmd: 'role.update' }))).includes('replay'));
  assert.equal(failed(await w.as('main.cx.local')('history.get', { id: row.id })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user('role.update', { ...args, project: 'p2' }, 'project-role')).code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(failed(await user('role.update', { ...args, prompt: '换正文' }, 'project-role')).code, 'IDEMPOTENCY_CONFLICT');
  const { finish } = w.mailbox.journal(internal).begin({ caller: 'user:admin', name: 'role.update', request_id: 'project-error', arguments: args });
  const executing = w.store.findCall('user:admin', 'role.update', 'project-error');
  assert.ok(executing && executing.project === 'p1' && !executing.body.includes(args.prompt));
  finish({ error: { code: 'EXECUTION_FAILED', message: args.prompt } });
  assert.ok(!w.store.findCall('user:admin', 'role.update', 'project-error')?.body.includes(args.prompt));
  w.restart();
  registerRoleCmds(w.daemon.register, config);
  assert.deepEqual(await w.as('user:admin')('role.update', args, 'project-role'), first);
  ok(await w.as('user:admin')('role.get', { project: 'p1' }, 'project-get'));
  assert.equal(w.store.findCall('user:admin', 'role.get', 'project-get')?.project, 'p1');
  assert.ok(!w.store.findCall('user:admin', 'role.get', 'project-get')?.body.includes(args.prompt));
  failed(await w.as('user:admin')('role.get', { project: 'missing' }, 'missing-project'));
  assert.equal(w.store.findCall('user:admin', 'role.get', 'missing-project')?.project, null);
});

type Call = ReturnType<ReturnType<typeof world>['as']>;
const send = async (call: Call, args: object, request_id?: string) => sent.parse(ok(await call('outbox.send', args, request_id)));
const statuses = (store: Store, ids: number[]) => ids.map(id => store.get(id)?.status);

test('claim/ack：queued → claimed → done，一次领取全部待处理消息', async t => {
  const w = world(t);
  const chat = w.as('chat.ch1.local');
  const main = w.as('main.ch1.local');
  const a = await send(chat, { to: 'main.ch1.local', body: '截一张图' });
  const b = await send(chat, { to: 'main.ch1.local', body: '再加一张', chain_id: a.chain_id });
  assert.deepEqual([a.hops, b.hops], [1, 2]);
  assert.deepEqual(statuses(w.store, [a.id, b.id]), ['queued', 'queued']);

  const first = claimed.parse(ok(await main('inbox.claim', {})));
  assert.deepEqual(first.messages.map(m => [m.id, m.status, m.body, m.from]), [[a.id, 'claimed', '截一张图', 'chat.ch1.local'], [b.id, 'claimed', '再加一张', 'chat.ch1.local']]);
  assert.deepEqual(claimed.parse(ok(await main('inbox.claim', {}))).messages, []);
  assert.deepEqual(statuses(w.store, [a.id, b.id]), ['claimed', 'claimed']);

  assert.deepEqual(ok(await main('inbox.ack', { ids: [a.id, b.id] })), { acked: [a.id, b.id] });
  assert.deepEqual(statuses(w.store, [a.id, b.id]), ['done', 'done']);
  // 重复 ack 不报错；别人的消息、未领取的消息不能 ack
  ok(await main('inbox.ack', { ids: [a.id] }));
  missing(await chat('inbox.ack', { ids: [a.id] }), /消息不存在/);
  const c = await send(chat, { to: 'main.ch1.local', body: '第三条' });
  assert.match(failed(await main('inbox.ack', { ids: [c.id] })).message, /未领取/);
  assert.equal(w.store.get(c.id)?.status, 'queued');
});

test('同 request_id 重复投递只写一条，重启后仍去重；换参数冲突', async t => {
  const w = world(t);
  const args = { to: 'main.ch1.local', body: '你好' };
  const first = await send(w.as('chat.ch1.local'), args, 'req-1');
  assert.deepEqual(await send(w.as('chat.ch1.local'), args, 'req-1'), first);
  assert.equal(w.store.get(first.id)?.request_id, 'req-1');
  w.restart();
  const chat = w.as('chat.ch1.local');
  assert.deepEqual(await send(chat, { body: '你好', to: 'main.ch1.local' }, 'req-1'), first);
  const conflict = failed(await chat('outbox.send', { ...args, body: '换了内容' }, 'req-1'));
  assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');
  const inbox = claimed.parse(ok(await w.as('main.ch1.local')('inbox.claim', {})));
  assert.deepEqual(inbox.messages.map(m => m.id), [first.id]);
});

test('领取超时退回 queued，下次领取重新送达', async t => {
  const w = world(t, { claimTimeoutMs: 60_000 });
  const main = w.as('main.ch1.local');
  const m = await send(w.as('chat.ch1.local'), { to: 'main.ch1.local', body: '任务' });
  assert.equal(claimed.parse(ok(await main('inbox.claim', {}))).messages.length, 1);
  w.tick(60_000);
  assert.deepEqual(claimed.parse(ok(await main('inbox.claim', {}))).messages, []);
  w.tick(1);
  // 任何一次领取都会把超时的消息退回
  ok(await w.as('main.ch2.local')('inbox.claim', {}));
  assert.equal(w.store.get(m.id)?.status, 'queued');
  const again = claimed.parse(ok(await main('inbox.claim', {})));
  assert.deepEqual(again.messages.map(x => [x.id, x.claimed_at]), [[m.id, '2026-11-02T10:01:00.001Z']]);
  // 超时退回后没再领取的消息不能 ack；重新领取后可以
  ok(await main('inbox.ack', { ids: [m.id] }));
  assert.equal(w.store.get(m.id)?.status, 'done');
});

test('没有跳数上限：hops 照常递增，只有 outbox.send 算一跳；main 和 worker 可以一直来回', async t => {
  const w = world(t);
  const chat = w.as('chat.ch1.local');
  const main = w.as('main.ch1.local');
  const worker = w.as('w1.ch1.local');
  const one = await send(chat, { to: 'main.ch1.local', body: '开始' });
  ok(await chat('channel.post', { channel: 'ch1', body: '不算一跳' }));
  const chain_id = one.chain_id;
  const hops = [one.hops];
  for (let i = 0; i < 15; i++) {
    hops.push((await send(main, { to: 'w1.ch1.local', body: `去 ${i}`, chain_id })).hops);
    hops.push((await send(worker, { to: 'main.ch1.local', body: `回 ${i}`, chain_id })).hops);
  }
  assert.deepEqual(hops, Array.from({ length: 31 }, (_, i) => i + 1));
  assert.equal(found.parse(ok(await main('history.search', { kind: 'report' }))).total, 0);
});

test('同一链路实际参与的 worker 超过上限时报错：不写消息、不写通知，链路照常能用', async t => {
  const w = world(t, { maxWorkers: 2 });
  const main = w.as('main.ch1.local');
  const start = await send(w.as('chat.ch1.local'), { to: 'main.ch1.local', body: '分三份做' });
  const chain_id = start.chain_id;
  await send(main, { to: 'w1.ch1.local', body: 'a', chain_id });
  await send(main, { to: 'w2.ch1.local', body: 'b', chain_id });
  await send(main, { to: 'w1.ch1.local', body: 'a2', chain_id });
  const over = failed(await main('outbox.send', { to: 'w3.ch1.local', body: 'c', chain_id }));
  assert.equal(over.code, 'FORBIDDEN');
  assert.match(over.message, /worker 超出上限 2/);
  assert.equal(found.parse(ok(await main('history.search', { agent: 'w3.ch1.local' }))).total, 0);
  // 链路没有停止状态，已参与的 worker 继续收发；换一条链路也能用 w3
  await send(main, { to: 'w1.ch1.local', body: 'a3', chain_id });
  await send(w.as('w1.ch1.local'), { to: 'main.ch1.local', body: 'done', chain_id });
  await send(main, { to: 'w3.ch1.local', body: 'c' });
  assert.equal(found.parse(ok(await main('history.search', { kind: 'report' }))).total, 0);
  assert.equal(found.parse(ok(await main('history.search', { kind: 'message' }))).total, 7);
});

test('同一链路 worker 上限仅统计活跃 worker：停止旧 worker 后允许继续向新 worker 发信', async t => {
  const w = world(t, { maxWorkers: 2 });
  const main = w.as('main.ch1.local');
  const nowIso = new Date().toISOString();
  for (const name of ['w1', 'w2', 'w3']) {
    const address = `${name}.ch1.local`;
    if (!w.store.getAgent(address)) {
      w.store.addAgent({
        address, channel: 'ch1', role: 'worker',
        session_id: `sid-${name}`, model: 'prov/m1', grants: ['*'], targets: ['*'],
        failures: 0, retries: 0, created_at: nowIso, stopped_at: null, paused_report: null,
        sweep_failed_at: null,
      });
    }
  }
  const start = await send(w.as('chat.ch1.local'), { to: 'main.ch1.local', body: '分阶段长任务' });
  const chain_id = start.chain_id;
  await send(main, { to: 'w1.ch1.local', body: 'step 1', chain_id });
  await send(main, { to: 'w2.ch1.local', body: 'step 2', chain_id });
  assert.equal(failed(await main('outbox.send', { to: 'w3.ch1.local', body: 'step 3', chain_id })).code, 'FORBIDDEN');
  // 停止 w1 后，活跃 worker 数降为 1，同链路允许派给 w3
  w.store.updateAgent('w1.ch1.local', { stopped_at: nowIso });
  const okStep3 = await send(main, { to: 'w3.ch1.local', body: 'step 3', chain_id });
  assert.equal(okStep3.chain_id, chain_id);
});

test('history.search/get、channel.read 不改变消息状态', async t => {
  const w = world(t, { claimTimeoutMs: 1000 });
  const chat = w.as('chat.ch1.local');
  const main = w.as('main.ch1.local');
  const worker = w.as('w1.ch1.local');
  const queued = await send(chat, { to: 'main.ch1.local', body: 'q' });
  const toWorker = await send(main, { to: 'w1.ch1.local', body: 'c' });
  ok(await worker('inbox.claim', {}));
  w.tick(5000);
  const ids = [queued.id, toWorker.id];
  const before = ids.map(id => w.store.get(id));
  for (const call of [main, worker]) {
    ok(await call('history.search', {}));
    for (const id of ids) await call('history.get', { id });
  }
  ok(await main('channel.read', { channel: 'ch1' }));
  ok(await chat('channel.read', { channel: 'ch1' }));
  ok(await main('channel.list', {}));
  // 超时的领取也不会因为查询而退回
  assert.deepEqual(ids.map(id => w.store.get(id)), before);
  assert.deepEqual(statuses(w.store, ids), ['queued', 'claimed']);
  assert.deepEqual(claimed.parse(ok(await main('inbox.claim', {}))).messages.map(m => m.id), [queued.id]);
});

test('查询不跨项目', async t => {
  const w = world(t);
  const m = await send(w.as('chat.ch1.local'), { to: 'main.ch1.local', body: 'p1 的消息' });
  const other = w.as('main.cx.local');
  assert.deepEqual(ok(await other('channel.list', {})), { host: 'local', channels: [{ id: 'cx', project: 'p2', name: 'cx', created_at: '2026-11-02T10:00:00.000Z', is_default: false, archived_at: null, pinned_at: null }] });
  const result = found.parse(ok(await other('history.search', {})));
  assert.ok(result.messages.every(x => x.from.endsWith('.cx.local')), JSON.stringify(result));
  assert.equal(found.parse(ok(await other('history.search', { channel: 'ch1' }))).total, 0);
  missing(await other('history.get', { id: m.id }), /消息不存在/);
  missing(await other('channel.read', { channel: 'ch1' }), /频道不存在/);
  missing(await other('outbox.send', { to: 'main.ch1.local', body: 'x' }), /收件人不存在/);
  missing(await w.as('chat.cx.local')('outbox.send', { to: 'main.cx.local', body: 'x', chain_id: m.chain_id }), /链路不存在/);
  assert.equal(failed(await w.as('local')('history.search', {})).code, 'NOT_FOUND');
  assert.match(failed(await w.as('main.nochannel.local')('history.search', {})).message, /不是已有频道里的 Agent/);
});

test('user 查记录：给 project 查这个项目，不给查不属于项目的全局记录；按记录类型、执行结果筛选；Agent 不能指定 project', async t => {
  const w = world(t);
  const user = w.as('user:admin');
  const toMain = await send(w.as('chat.ch1.local'), { to: 'main.ch1.local', body: 'p1 的消息' });
  const other = await send(w.as('chat.cx.local'), { to: 'main.cx.local', body: 'p2 的消息' });
  failed(await w.as('main.ch1.local')('outbox.send', { to: 'w9.ch1.local', body: 'x' }));
  ok(await user('channel.list', {}));
  const listed = z.object({ messages: z.array(message.extend({ cmd: z.string().nullable(), channel: z.string().nullable(), outcome: z.string().nullable() })), total: z.number() });
  const all = (r: ExecuteResult) => listed.parse(ok(r)).messages;

  const p1 = all(await user('history.search', { project: 'p1', limit: 100 }));
  assert.ok(p1.some(m => m.id === toMain.id) && p1.every(m => m.id !== other.id && m.channel !== null && m.channel !== 'cx'), JSON.stringify(p1));
  assert.deepEqual(all(await user('history.search', { project: 'p1', kind: 'message' })).map(m => m.id), [toMain.id]);
  const failedCalls = all(await user('history.search', { project: 'p1', kind: 'call', outcome: 'failed' }));
  assert.deepEqual(failedCalls.map(m => [m.from, m.cmd, m.outcome]), [['main.ch1.local', 'outbox.send', 'failed']]);
  assert.deepEqual(all(await user('history.search', { project: 'p1', channel: 'cx' })), []);
  assert.deepEqual(all(await user('history.search', { project: 'p2', kind: 'message' })).map(m => m.id), [other.id]);

  const global = all(await user('history.search', { limit: 100 }));
  assert.ok(global.some(m => m.cmd === 'channel.list') && global.every(m => m.channel === null && m.from === 'user:admin'), JSON.stringify(global));
  assert.equal(z.object({ body: z.string() }).parse(ok(await user('history.get', { id: other.id }))).body, 'p2 的消息');
  missing(await user('history.get', { id: 99999 }), /消息不存在/);
  missing(await user('history.search', { project: 'nope' }), /项目不存在/);
  assert.equal(failed(await w.as('main.ch1.local')('history.search', { project: 'p1' })).code, 'INVALID_ARGUMENTS');
});

test('worker 查本频道记录和自己的 inbox/outbox；main 查本项目全部', async t => {
  const w = world(t);
  const chat = w.as('chat.ch1.local');
  const main = w.as('main.ch1.local');
  const w1 = w.as('w1.ch1.local');
  const toMain = await send(chat, { to: 'main.ch1.local', body: 'chat→main' });
  const toW1 = await send(main, { to: 'w1.ch1.local', body: 'main→w1' });
  const toW2 = await send(main, { to: 'w2.ch1.local', body: 'main→w2' });
  const fromW1 = await send(w1, { to: 'main.ch1.local', body: 'w1→main' });
  const ch2 = await send(w.as('chat.ch2.local'), { to: 'main.ch2.local', body: 'ch2 chat→main' });

  const all = (r: ExecuteResult) => found.parse(ok(r)).messages;
  const workerView = all(await w1('history.search', { limit: 100 }));
  const workerMessages = workerView.filter(m => m.kind === 'message').map(m => m.id).sort((a, b) => a - b);
  assert.deepEqual(workerMessages, [toW1.id, fromW1.id]);
  const workerCalls = workerView.filter(m => m.kind === 'call');
  assert.deepEqual(new Set(workerCalls.map(m => m.from)), new Set(['chat.ch1.local', 'main.ch1.local', 'w1.ch1.local']));
  assert.ok(workerView.every(m => m.from !== 'chat.ch2.local'));
  for (const id of [toMain.id, toW2.id, ch2.id]) missing(await w1('history.get', { id }), /消息不存在/);
  assert.equal(z.object({ body: z.string() }).parse(ok(await w1('history.get', { id: toW1.id }))).body, 'main→w1');

  const mainView = all(await main('history.search', { kind: 'message', limit: 100 }));
  assert.deepEqual(mainView.map(m => m.id), [ch2.id, fromW1.id, toW2.id, toW1.id, toMain.id]);
  for (const id of [toMain.id, toW2.id, ch2.id]) ok(await main('history.get', { id }));
  // 筛选和分页
  assert.deepEqual(all(await main('history.search', { channel: 'ch2', kind: 'message' })).map(m => m.id), [ch2.id]);
  assert.deepEqual(all(await main('history.search', { agent: 'w2.ch1.local' })).map(m => m.id), [toW2.id]);
  assert.ok(all(await main('history.search', { cmd: 'outbox.send' })).every(m => m.kind === 'call' && m.cmd === 'outbox.send'));
  const paged = found.parse(ok(await main('history.search', { kind: 'message', limit: 2, offset: 2 })));
  assert.deepEqual([paged.messages.map(m => m.id), paged.total, paged.next_offset], [[toW2.id, toW1.id], 5, 4]);
  assert.equal(found.parse(ok(await main('history.search', { until: '2026-11-02T10:00:00Z' }))).total, 0);
  assert.equal(found.parse(ok(await main('history.search', { since: '2026-11-02T18:00:00+08:00', kind: 'message' }))).total, 5);
});

test('执行记录：每次 execute 记一跳，含最小状态；结果不含凭证内容', async t => {
  const w = world(t);
  const main = w.as('main.ch1.local');
  const m = await send(main, { to: 'w1.ch1.local', body: '截图' }, 'req-9');
  failed(await main('inbox.ack', { ids: [m.id] }));
  const calls = found.parse(ok(await main('history.search', { kind: 'call' }))).messages;
  // 这次查询本身在执行前就已记下
  assert.deepEqual(calls.map(c => c.cmd), ['history.search', 'inbox.ack', 'outbox.send']);
  const sendCall = calls.find(c => c.cmd === 'outbox.send');
  assert.ok(sendCall);
  const record = ok(await main('history.get', { id: sendCall.id }));
  assert.deepEqual(record, {
    id: sendCall.id, kind: 'call', from: 'main.ch1.local', to: 'daemon', status: 'done', channel: 'ch1', chain_id: null, hops: 0,
    request_id: 'req-9', created_at: '2026-11-02T10:00:00.000Z', claimed_at: null,
    origin: 'main', reply_to: null, event_type: null, event_object: null,
    cmd: 'outbox.send', target: null, state: 'result', authorization: 'direct', credential_id: null, credential_version: null,
    outcome: 'succeeded', finished_at: '2026-11-02T10:00:00.000Z',
    arguments: { to: 'w1.ch1.local', body: '截图' },
    result: m, error: undefined,
  });
  const ackCall = calls.find(c => c.cmd === 'inbox.ack');
  assert.ok(ackCall);
  assert.deepEqual(z.object({ outcome: z.string(), error: z.object({ message: z.string() }) }).parse(ok(await main('history.get', { id: ackCall.id }))).outcome, 'failed');

  // 第 9 步以后凭证由执行层写入记录 ID 和版本；查询只返回这两项引用
  const withCredential = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'daemon', kind: 'call', status: 'done', request_id: null, chain_id: null, hops: 0,
    body: JSON.stringify({ arguments: { command: 'pwd' }, result: { stdout: '/' } }), created_at: '2026-11-02T10:00:01.000Z',
    cmd: 'shell.exec', target: 'web1.local', state: 'result', authorization: 'auto', credential_id: 'cred-7', credential_version: 3, outcome: 'succeeded',
  });
  const hit = z.object({ messages: z.array(z.record(z.string(), z.unknown())) }).parse(ok(await main('history.search', { target: 'web1.local' })));
  assert.deepEqual(hit.messages.map(x => x.id), [withCredential.id]);
  assert.deepEqual(Object.keys(hit.messages[0]).sort(), ['chain_id', 'channel', 'cmd', 'created_at', 'event_object', 'event_type', 'from', 'hops', 'id', 'kind', 'origin', 'outcome', 'preview', 'reply_to', 'rule_scope', 'status', 'target', 'to']);
  const full = z.record(z.string(), z.unknown()).parse(ok(await w.as('w1.ch1.local')('history.get', { id: withCredential.id })));
  assert.deepEqual(Object.keys(full).filter(k => /cred|secret|token|password/i.test(k)), ['credential_id', 'credential_version']);
  assert.deepEqual([full.credential_id, full.credential_version], ['cred-7', 3]);
});

test('重启前没结束的调用记为 uncertain，同 request_id 不重放', async t => {
  const w = world(t);
  const { finish } = w.mailbox.journal(internal).begin({ caller: 'main.ch1.local', name: 'outbox.send', request_id: 'req-lost', arguments: { to: 'w1.ch1.local', body: 'x' } });
  assert.equal(typeof finish, 'function');
  w.restart();
  const main = w.as('main.ch1.local');
  const r = failed(await main('outbox.send', { to: 'w1.ch1.local', body: 'x' }, 'req-lost'));
  assert.equal(r.code, 'EXECUTION_FAILED');
  assert.match(r.message, /结果不明/);
  assert.equal(found.parse(ok(await main('history.search', { kind: 'message' }))).total, 0);
  const record = w.store.findCall('main.ch1.local', 'outbox.send', 'req-lost');
  assert.deepEqual([record?.state, record?.outcome], ['result', 'uncertain']);
});

test('经 HTTP 调用信箱 cmd', async t => {
  const w = world(t);
  const daemon = w.daemon;
  const token = daemon.agents.issue('chat.ch1.local');
  daemon.server.listen(0, '127.0.0.1');
  await once(daemon.server, 'listening');
  t.after(() => new Promise<void>(resolve => { daemon.server.close(() => resolve()); daemon.server.closeAllConnections(); }));
  const address = daemon.server.address();
  assert.ok(address && typeof address !== 'string');
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const discovered = z.object({ cmds: z.array(z.object({ name: z.string() })) }).parse((await post('discover', { limit: 100 })).body);
  assert.deepEqual(discovered.cmds.map(c => c.name).sort(), ['channel.dialogue', 'channel.post', 'channel.read', 'history.chain_stats', 'history.get', 'history.search', 'inbox.ack', 'inbox.claim', 'inbox.read', 'outbox.send', 'schedule.get', 'schedule.list']);
  const request = { name: 'outbox.send', arguments: { to: 'main.ch1.local', body: '经 HTTP' }, request_id: 'http-1' };
  const first = await post('execute', request);
  assert.equal(first.status, 200);
  assert.deepEqual(await post('execute', request), first);
  const { result } = z.object({ result: sent }).parse(first.body);
  assert.deepEqual(claimed.parse(ok(await w.as('main.ch1.local')('inbox.claim', {}))).messages.map(m => [m.id, m.from, m.body]), [[result.id, 'chat.ch1.local', '经 HTTP']]);
  // 跨项目的收件人与不存在相同
  const foreign = await post('execute', { ...request, request_id: undefined, arguments: { to: 'main.cx.local', body: 'x' } });
  assert.deepEqual([foreign.status, z.object({ error: z.object({ code: z.string() }) }).parse(foreign.body).error.code], [400, 'INVALID_ARGUMENTS']);
});

test('幂等键按调用者区分：不同调用者用同一 request_id 互不可见、不冲突', async t => {
  const w = world(t);
  const p1 = w.as('main.ch1.local');
  const p2 = w.as('main.cx.local');
  const m = await send(w.as('chat.ch1.local'), { to: 'main.ch1.local', body: 'p1 的正文' }, 'same');
  const other = await send(w.as('chat.cx.local'), { to: 'main.cx.local', body: 'p2 的正文' }, 'same');
  assert.notEqual(other.id, m.id);
  const mine = claimed.parse(ok(await p1('inbox.claim', {}, 'claim-1')));
  const theirs = claimed.parse(ok(await p2('inbox.claim', {}, 'claim-1')));
  assert.deepEqual(mine.messages.map(x => x.body), ['p1 的正文']);
  assert.deepEqual(theirs.messages.map(x => x.body), ['p2 的正文']);
  // 重启后各自重试，仍各拿各的结果
  w.restart();
  assert.deepEqual(claimed.parse(ok(await w.as('main.cx.local')('inbox.claim', {}, 'claim-1'))), theirs);
  assert.deepEqual(claimed.parse(ok(await w.as('main.ch1.local')('inbox.claim', {}, 'claim-1'))), mine);
});

test('查询类调用的执行记录只存摘要：worker 读不到 main 跨频道查到的正文', async t => {
  const w = world(t);
  const main = w.as('main.ch1.local');
  const secret = await send(w.as('chat.ch2.local'), { to: 'main.ch2.local', body: 'ch2 的私密正文' });
  const toW2 = await send(main, { to: 'w2.ch1.local', body: '给 w2 的正文' });
  // 带 request_id，完整结果会存进 replay 列；对外仍只能看到摘要
  ok(await main('history.get', { id: secret.id }, 'r1'));
  ok(await main('history.get', { id: toW2.id }, 'r2'));
  ok(await main('history.search', { channel: 'ch2', kind: 'message' }, 'r3'));
  ok(await main('channel.read', { channel: 'ch2' }, 'r4'));
  ok(await main('channel.list', {}, 'r5'));
  assert.ok(w.store.findCall('main.ch1.local', 'channel.read', 'r4')?.replay?.includes('私密正文'));
  const w1 = w.as('w1.ch1.local');
  // 列表里能看到 main 自己 send 的参数（本频道记录），看不到 main 查到的 ch2 正文和 replay；worker 不能用 channel.read
  const json = JSON.stringify(ok(await w1('history.search', { limit: 100 })));
  assert.ok(!json.includes('私密正文') && !json.includes('replay'), json);
  assert.equal(failed(await w1('channel.read', { channel: 'ch1', limit: 100 })).code, 'NOT_FOUND');
  const records = found.parse(ok(await w1('history.search', { kind: 'call', limit: 100 }))).messages;
  const reads = records.filter(r => r.from === 'main.ch1.local' && r.cmd !== 'outbox.send');
  assert.equal(reads.length, 5);
  for (const r of reads) {
    const full = ok(await w1('history.get', { id: r.id }));
    const json = JSON.stringify(full);
    assert.ok(!json.includes('私密正文') && !json.includes('给 w2 的正文') && !json.includes('replay'), json);
  }
  const get = z.object({ result: z.unknown() }).parse(ok(await w1('history.get', { id: reads.find(r => r.cmd === 'history.get')?.id })));
  assert.ok([{ id: secret.id }, { id: toW2.id }].some(x => JSON.stringify(x) === JSON.stringify(get.result)));
  const search = z.object({ result: z.unknown() }).parse(ok(await w1('history.get', { id: reads.find(r => r.cmd === 'history.search')?.id })));
  assert.deepEqual(search.result, { count: 1, ids: [secret.id], total: 1, next_offset: null });
  // 别的 cmd 结果照旧记录
  const sendRecord = records.find(r => r.cmd === 'outbox.send' && r.from === 'main.ch1.local');
  assert.deepEqual(z.object({ result: z.unknown() }).parse(ok(await w1('history.get', { id: sendRecord?.id }))).result, toW2);
});

test('连续 channel.read，单条执行记录的体积不随次数增长', async t => {
  const w = world(t);
  const main = w.as('main.ch1.local');
  await send(w.as('chat.ch1.local'), { to: 'main.ch1.local', body: '正文'.repeat(100) });
  for (let i = 0; i < 20; i++) ok(await main('channel.read', { channel: 'ch1', limit: 5 }, `read-${i}`));
  const sizes = found.parse(ok(await main('history.search', { cmd: 'channel.read', limit: 100 }))).messages
    .reverse().map(r => w.store.get(r.id)?.body.length ?? 0);
  assert.equal(sizes.length, 20);
  // 前几次读取命中条数还在增加，之后每次都是 5 条 id，体积不再变化
  const steady = sizes.slice(5);
  assert.ok(Math.max(...steady) - Math.min(...steady) <= 2, JSON.stringify(sizes));
  assert.ok(Math.max(...sizes) < 300, JSON.stringify(sizes));
});

test('查询类调用按 request_id 回放：同参数返回第一次的结果，换参数 409，别的调用者看不到', async t => {
  const w = world(t);
  const main = w.as('main.ch1.local');
  const chat = w.as('chat.ch1.local');
  const a = await send(chat, { to: 'main.ch1.local', body: '第一条' });
  // 回放的是 JSON 序列化后的结果，和经 HTTP 收到的一样（值为 undefined 的键不出现）
  const json = (r: ExecuteResult) => JSON.parse(JSON.stringify(ok(r)));
  const first = json(await main('history.search', { kind: 'message' }, 'q1'));
  const firstRead = json(await main('channel.read', { channel: 'ch1' }, 'q2'));
  const firstGet = json(await main('history.get', { id: a.id }, 'q3'));
  // 数据中途变了：多一条消息，a 被领取
  await send(chat, { to: 'main.ch1.local', body: '第二条' });
  ok(await main('inbox.claim', {}));
  assert.deepEqual(ok(await main('history.search', { kind: 'message' }, 'q1')), first);
  assert.deepEqual(ok(await main('channel.read', { channel: 'ch1' }, 'q2')), firstRead);
  assert.deepEqual(ok(await main('history.get', { id: a.id }, 'q3')), firstGet);
  assert.equal(found.parse(ok(await main('history.search', { kind: 'message' }))).total, 2);
  // 重启后仍按原结果回放
  w.restart();
  const again = w.as('main.ch1.local');
  assert.deepEqual(ok(await again('history.search', { kind: 'message' }, 'q1')), first);
  assert.equal(failed(await again('history.search', { kind: 'call' }, 'q1')).code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(failed(await again('channel.read', { channel: 'ch2' }, 'q2')).code, 'IDEMPOTENCY_CONFLICT');
  // 别的调用者用同一个 ID：执行自己的查询，不冲突，看不到 main 的结果
  const other = found.parse(ok(await w.as('main.cx.local')('history.search', { kind: 'message' }, 'q1')));
  assert.equal(other.total, 0);
  assert.equal(found.parse(ok(await w.as('w1.ch1.local')('history.search', { kind: 'message' }, 'q1'))).total, 0);
});

test('新库上同一调用者 × cmd × request_id 只能有一条执行记录', t => {
  const { store } = world(t);
  const call: NewRow = {
    project: 'p1', channel: 'ch1', from: 'main.ch1.local', to: 'daemon', kind: 'call', body: '{}', status: 'done',
    request_id: 'same', chain_id: null, hops: 0, created_at: '2026-11-02T10:00:00.000Z', cmd: 'outbox.send',
  };
  store.insert(call);
  assert.throws(() => store.insert(call), /UNIQUE/);
  // 换调用者或 cmd 都不算重复；不带 request_id 的调用可以有多条
  store.insert({ ...call, from: 'chat.ch1.local' });
  store.insert({ ...call, cmd: 'inbox.ack' });
  store.insert({ ...call, request_id: null });
  store.insert({ ...call, request_id: null });
});

test('host 不是本机的地址视同不存在：不能作调用者，也不能作收件人', async t => {
  const w = world(t);
  const daemon = w.daemon;
  const token = daemon.agents.issue('main.ch1.mbp');
  daemon.server.listen(0, '127.0.0.1');
  await once(daemon.server, 'listening');
  t.after(() => new Promise<void>(resolve => { daemon.server.close(() => resolve()); daemon.server.closeAllConnections(); }));
  const address = daemon.server.address();
  assert.ok(address && typeof address !== 'string');
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  await send(w.as('chat.ch1.local'), { to: 'main.ch1.local', body: 'ch1 的正文' });
  const denied = await post('execute', { name: 'channel.read', arguments: { channel: 'ch1' } });
  assert.equal(denied.status, 500);
  assert.ok(!JSON.stringify(denied.body).includes('ch1 的正文'));
  assert.match(z.object({ error: z.object({ message: z.string() }) }).parse(denied.body).error.message, /不是已有频道里的 Agent/);

  const main = w.as('main.ch1.local');
  missing(await main('outbox.send', { to: 'w1.ch1.mbp', body: 'x' }), /收件人不存在/);
  assert.match(failed(await w.as('main.ch1.mbp')('outbox.send', { to: 'w1.ch1.mbp', body: 'x' })).message, /不是已有频道里的 Agent/);
  assert.equal(found.parse(ok(await main('history.search', { kind: 'message' }))).total, 1);
});

test('收件人限制：chat、worker 只能发给本频道 main，main 只能发给本频道 chat 和已派生、没停止的 worker，都不跨频道', async t => {
  const w = world(t);
  enlistAgent(w.store, 'w1.ch2.local');
  const chat = w.as('chat.ch1.local');
  const w1 = w.as('w1.ch1.local');
  const main = w.as('main.ch1.local');
  for (const [call, to] of [
    [chat, 'w1.ch1.local'], [chat, 'main.ch2.local'], [chat, 'chat.ch1.local'],
    [w1, 'chat.ch1.local'], [w1, 'w2.ch1.local'], [w1, 'main.ch2.local'],
    [main, 'main.ch1.local'], [main, 'main.ch2.local'], [main, 'chat.ch2.local'], [main, 'w1.ch2.local'],
  ] as const) assert.equal(failed(await call('outbox.send', { to, body: 'x' })).code, 'FORBIDDEN', to);
  // 跨项目的收件人对谁都是不存在，不暴露别的项目；没派生的 worker 也是不存在
  missing(await chat('outbox.send', { to: 'main.cx.local', body: 'x' }), /收件人不存在/);
  missing(await main('outbox.send', { to: 'chat.cx.local', body: 'x' }), /收件人不存在/);
  missing(await main('outbox.send', { to: 'w9.ch1.local', body: 'x' }), /收件人不存在/);
  // 已停止的 worker 收不到
  w.store.updateAgent('w3.ch1.local', { stopped_at: '2026-11-02T10:00:00.000Z' });
  const stopped = failed(await main('outbox.send', { to: 'w3.ch1.local', body: 'x' }));
  assert.equal(stopped.code, 'FORBIDDEN');
  assert.match(stopped.message, /已停止/);
  await send(main, { to: 'w1.ch1.local', body: 'x' });
  await send(chat, { to: 'main.ch1.local', body: 'x' });
  await send(w1, { to: 'main.ch1.local', body: 'x' });
  // main 的结论发给 chat，进 chat 的 inbox
  const answer = await send(main, { to: 'chat.ch1.local', body: '做完了' });
  assert.deepEqual(claimed.parse(ok(await chat('inbox.claim', {}))).messages.map(m => [m.id, m.from, m.body]), [[answer.id, 'main.ch1.local', '做完了']]);
  // 被拒的投递不写进信箱；重放同一 request_id 仍是 FORBIDDEN
  assert.equal(found.parse(ok(await main('history.search', { kind: 'message', limit: 100 }))).total, 4);
  assert.equal(failed(await chat('outbox.send', { to: 'w1.ch1.local', body: 'x' }, 'deny-1')).code, 'FORBIDDEN');
  assert.equal(failed(await chat('outbox.send', { to: 'w1.ch1.local', body: 'x' }, 'deny-1')).code, 'FORBIDDEN');
});

test('history.search 返回规则范围 rule_scope 和脱敏 error_summary，preview 不泄露原始错误且无 ReDoS，history.get 保留完整 rule 与 error', async t => {
  const w = world(t);
  const projectRule = { id: 1, scope: 'project' as const, project: 'p1', cmd: 'shell.exec', target_id: 'local' };
  const globalRule = { id: 2, scope: 'all' as const, project: null, cmd: 'http.post', target_id: 'app:shop' };
  const rProject = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'daemon', kind: 'call', status: 'done',
    request_id: null, chain_id: null, hops: 1, created_at: '2026-11-02T10:01:00.000Z',
    cmd: 'shell.exec', target: 'local', state: 'result', authorization: 'rule', outcome: 'succeeded',
    body: JSON.stringify({ arguments: { host: 'local', command: 'pwd' }, rule: projectRule, result: { exit_code: 0 } }),
  });
  const rGlobalFail = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'daemon', kind: 'call', status: 'done',
    request_id: null, chain_id: null, hops: 1, created_at: '2026-11-02T10:02:00.000Z',
    cmd: 'http.post', target: 'shop', state: 'result', authorization: 'rule', outcome: 'failed',
    body: JSON.stringify({
      arguments: { host: 'shop' }, rule: globalRule,
      error: {
        code: 'EXECUTION_FAILED',
        message: 'HTTP 500 https://example.com/file?sig=secret&token=xyz Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig password=secret123\n    at fetch (/app/index.js:10:2)\n    at run (/app/run.js:20:3)',
      },
    }),
  });
  const rInvalidUrl = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'daemon', kind: 'call', status: 'done',
    request_id: null, chain_id: null, hops: 1, created_at: '2026-11-02T10:02:30.000Z',
    cmd: 'http.post', target: 'shop', state: 'result', authorization: null, outcome: 'failed',
    body: JSON.stringify({
      arguments: { host: 'shop' },
      error: { code: 'INVALID_ARGUMENTS', message: '下载地址无效：https://example.com/file?sig=secret&token=xyz' },
    }),
  });
  const rRejected = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'daemon', kind: 'call', status: 'done',
    request_id: null, chain_id: null, hops: 1, created_at: '2026-11-02T10:03:00.000Z',
    cmd: 'shell.exec', target: 'local', state: 'result', authorization: null, outcome: 'rejected',
    body: JSON.stringify({
      arguments: { host: 'local', command: 'rm -rf /' },
      error: { code: 'FORBIDDEN', message: '用户拒绝了这次调用：危险操作', note: '危险操作' },
    }),
  });
  const rHugeSpace = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'daemon', kind: 'call', status: 'done',
    request_id: null, chain_id: null, hops: 1, created_at: '2026-11-02T10:04:00.000Z',
    cmd: 'shell.exec', target: 'local', state: 'result', authorization: null, outcome: 'failed',
    body: JSON.stringify({
      arguments: { host: 'local' },
      error: { code: 'INVALID_ARGUMENTS', message: `参数错误${' '.repeat(200_000)}at fn (x.js:1:1)` },
    }),
  });

  const user = w.as('user:admin');
  const itemSchema = z.object({ id: z.number(), rule_scope: z.enum(['project', 'global']).nullable().optional(), error_summary: z.string().optional(), preview: z.string().optional() });
  const t0 = performance.now();
  const items = z.object({ messages: z.array(itemSchema) }).parse(ok(await user('history.search', { project: 'p1', channel: 'ch1', kind: 'call', limit: 20 }))).messages;
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `history.search took too long (${elapsedMs.toFixed(1)}ms)`);

  const byId = new Map(items.map(m => [m.id, m]));
  assert.equal(byId.get(rProject.id)?.rule_scope, 'project');
  assert.equal(byId.get(rProject.id)?.error_summary, undefined);

  const failItem = byId.get(rGlobalFail.id);
  assert.equal(failItem?.rule_scope, 'global');
  assert.equal(failItem?.error_summary, '执行失败');
  for (const field of [failItem?.error_summary ?? '', failItem?.preview ?? '']) {
    assert.ok(!field.includes('sig=secret') && !field.includes('token=xyz') && !field.includes('eyJhbGci') && !field.includes('secret123') && !field.includes('at fetch'));
  }

  const invalidItem = byId.get(rInvalidUrl.id);
  assert.ok(invalidItem?.error_summary && invalidItem.error_summary.includes('[URL]'));
  for (const field of [invalidItem?.error_summary ?? '', invalidItem?.preview ?? '']) {
    assert.ok(!field.includes('sig=secret') && !field.includes('token=xyz'));
  }

  const rejItem = byId.get(rRejected.id);
  assert.equal(rejItem?.rule_scope, null);
  assert.equal(rejItem?.error_summary, '用户拒绝了这次调用：危险操作');

  assert.equal(byId.get(rHugeSpace.id)?.error_summary, '参数错误');

  // history.get 仍保留完整 rule 快照与 error
  const full = z.object({ rule: z.object({ id: z.number(), scope: z.string() }), error: z.object({ code: z.string(), message: z.string() }) })
    .parse(ok(await user('history.get', { id: rGlobalFail.id })));
  assert.deepEqual([full.rule.id, full.rule.scope, full.error.code], [2, 'all', 'EXECUTION_FAILED']);
});

const posted = message.extend({ body: z.string(), channel: z.string() });

test('channel.post：user、本频道 chat 可以，别的频道、跨项目、不存在的频道报不存在，main 和 worker 看不到', async t => {
  const w = world(t);
  const user = w.as('user:admin');
  const chat = w.as('chat.ch1.local');
  const mine = posted.parse(ok(await user('channel.post', { channel: 'ch1', body: '  截一张图  ' })));
  assert.deepEqual([mine.from, mine.to, mine.kind, mine.status, mine.hops, mine.body], ['user:admin', 'chat.ch1.local', 'message', 'queued', 0, '截一张图']);
  assert.ok(mine.chain_id);
  const reply = posted.parse(ok(await chat('channel.post', { channel: 'ch1', body: '收到，正在处理' })));
  assert.deepEqual([reply.from, reply.to, reply.status, reply.chain_id], ['chat.ch1.local', 'channel', 'done', null]);
  for (const [call, channel] of [[chat, 'ch2'], [chat, 'cx'], [w.as('chat.cx.local'), 'ch1'], [user, 'nope']] as const) {
    missing(await call('channel.post', { channel, body: 'x' }), /频道不存在/);
  }
  for (const agent of ['w1.ch1.local', 'main.ch1.local']) assert.equal(failed(await w.as(agent)('channel.post', { channel: 'ch1', body: 'x' })).code, 'NOT_FOUND', agent);
  assert.equal(failed(await user('channel.post', { channel: 'ch1', body: '   ' })).code, 'INVALID_ARGUMENTS');
  const timeline = read.parse(ok(await user('channel.read', { channel: 'ch1' }))).messages.filter(m => m.kind === 'message');
  assert.deepEqual(timeline.map(m => m.id), [mine.id, reply.id]);
});

test('channel.post：user 的消息进本频道 chat 的 inbox，开启链路但不算一跳；chat 的回复不进任何 inbox', async t => {
  const w = world(t);
  const chat = w.as('chat.ch1.local');
  const mine = posted.parse(ok(await w.as('user:admin')('channel.post', { channel: 'ch1', body: '你好' })));
  ok(await chat('channel.post', { channel: 'ch1', body: '收到' }));
  const inbox = claimed.parse(ok(await chat('inbox.claim', {}))).messages;
  assert.deepEqual(inbox.map(m => [m.id, m.body, m.chain_id]), [[mine.id, '你好', mine.chain_id]]);
  ok(await chat('inbox.ack', { ids: [mine.id] }));
  assert.equal(w.store.get(mine.id)?.status, 'done');
  const chain_id = z.string().parse(mine.chain_id);
  assert.equal((await send(chat, { to: 'main.ch1.local', body: '用户要你好', chain_id })).hops, 1);
  // 两边 inbox 里只有 outbox.send 投来的，chat 那条“收到”不在任何 inbox
  assert.deepEqual(['main.ch1.local', 'chat.ch1.local'].map(a => w.store.inbox(a).map(r => r.body)), [['用户要你好'], []]);
  // worker 能在本频道记录里看到频道对话（第 5.1 节），看不到 chat 和 main 之间的信箱消息
  const seen = found.parse(ok(await w.as('w1.ch1.local')('history.search', { kind: 'message', limit: 100 }))).messages.map(m => [m.from, m.to]);
  assert.deepEqual(seen, [['chat.ch1.local', 'channel'], ['user:admin', 'chat.ch1.local']]);
});

test('channel.post 的执行记录：user 的记到目标频道，chat 的记到自己频道；频道不存在时不归属任何频道', async t => {
  const w = world(t);
  ok(await w.as('user:admin')('channel.post', { channel: 'cx', body: '给 p2' }, 'u1'));
  ok(await w.as('chat.ch1.local')('channel.post', { channel: 'ch1', body: '回复' }, 'c1'));
  failed(await w.as('user:admin')('channel.post', { channel: 'nope', body: 'x' }, 'u2'));
  const where = (caller: string, request_id: string) => {
    const row = w.store.findCall(caller, 'channel.post', request_id);
    return [row?.project, row?.channel, row?.outcome];
  };
  assert.deepEqual(where('user:admin', 'u1'), ['p2', 'cx', 'succeeded']);
  assert.deepEqual(where('chat.ch1.local', 'c1'), ['p1', 'ch1', 'succeeded']);
  assert.deepEqual(where('user:admin', 'u2'), [null, null, 'failed']);
  // 同一 request_id 重试不会再发一条
  ok(await w.as('user:admin')('channel.post', { channel: 'cx', body: '给 p2' }, 'u1'));
  assert.equal(read.parse(ok(await w.as('user:admin')('channel.read', { channel: 'cx' }))).messages.filter(m => m.kind === 'message').length, 1);
  // main 读得到本项目频道上 user 的执行记录
  const calls = found.parse(ok(await w.as('main.cx.local')('history.search', { cmd: 'channel.post' }))).messages;
  assert.deepEqual(calls.map(m => m.from), ['user:admin']);
});

test('新消息通知：只通知频道时间线上的消息，回滚的不通知', async t => {
  const w = world(t);
  const seen: { kind: string; channel: string | null }[] = [];
  w.mailbox.subscribe(m => seen.push({ kind: m.kind, channel: m.channel }));
  const chat = w.as('chat.ch1.local');
  await send(chat, { to: 'main.ch1.local', body: 'a' });
  ok(await w.as('user:admin')('channel.post', { channel: 'ch2', body: 'b' }));
  ok(await chat('channel.post', { channel: 'ch1', body: 'c' }));
  // 系统通知提交后才 publish，事务回滚的那条不会有 publish
  assert.throws(() => w.store.transaction(() => {
    w.mailbox.systemEvent('ch1', '回滚的', { type: 'worker.stopped', object: 'agent:w1.ch1.local' });
    throw new Error('回滚');
  }), /回滚/);
  w.mailbox.publish(w.store.transaction(() => w.mailbox.systemEvent('ch1', 'd', { type: 'worker.stopped', object: 'agent:w1.ch1.local' })));
  assert.deepEqual(seen, [{ kind: 'message', channel: 'ch2' }, { kind: 'message', channel: 'ch1' }, { kind: 'report', channel: 'ch1' }]);
  assert.equal(w.mailbox.canRead('user:admin', 'cx'), true);
  assert.equal(w.mailbox.canRead('chat.ch1.local', 'ch2'), false);
  assert.equal(w.mailbox.canRead('main.ch1.local', 'ch2'), true);
  assert.equal(w.mailbox.canRead('main.ch1.local', 'cx'), false);
  assert.equal(w.mailbox.canRead('user:admin', 'nope'), false);
});

test('已读位置与未读数：只计时间线上的消息和通知，不计本人消息、内部 inbox 和执行记录；读到才前进、不后退，只给 user，记录不归属频道', async t => {
  const w = world(t);
  const user = w.as('user:admin');
  const chat = w.as('chat.ch1.local');
  const unread = async (call = user) => Object.fromEntries(z.object({ channels: z.array(z.object({ id: z.string(), unread: z.number() })) }).parse(ok(await call('channel.list', {}))).channels.map(c => [c.id, c.unread]));
  const marked = z.object({ channel: z.string(), last_read: z.number(), unread: z.number() });
  assert.deepEqual(await unread(), { ch1: 0, ch2: 0, cx: 0 });

  // 自己的消息不算；chat 的回复和系统通知算；chat 转给 main、main 发给 worker 的内部消息和执行记录都不算
  const mine = z.object({ id: z.number() }).parse(ok(await user('channel.post', { channel: 'ch1', body: '你好' }, 'u1')));
  const toMain = await send(chat, { to: 'main.ch1.local', body: '转交' }, 'c1');
  await send(w.as('main.ch1.local'), { to: 'w1.ch1.local', body: '干活' }, 'm1');
  const reply = z.object({ id: z.number() }).parse(ok(await chat('channel.post', { channel: 'ch1', body: '收到' })));
  const report = w.store.transaction(() => w.mailbox.systemEvent('ch1', '已停止', { type: 'worker.stopped', object: 'agent:w1.ch1.local' }));
  assert.deepEqual(await unread(), { ch1: 2, ch2: 0, cx: 0 });
  // 别的用户的消息算未读，本人的不算
  const other = w.as('user:guest');
  assert.deepEqual(await unread(other), { ch1: 3, ch2: 0, cx: 0 });

  // 读到 chat 的回复：剩下系统通知
  assert.deepEqual(marked.parse(ok(await user('channel.mark_read', { channel: 'ch1', id: reply.id }))), { channel: 'ch1', last_read: reply.id, unread: 1 });
  // 不后退
  assert.deepEqual(marked.parse(ok(await user('channel.mark_read', { channel: 'ch1', id: mine.id }))), { channel: 'ch1', last_read: reply.id, unread: 1 });
  assert.deepEqual(marked.parse(ok(await user('channel.mark_read', { channel: 'ch1', id: report.id }))).unread, 0);
  assert.deepEqual(await unread(), { ch1: 0, ch2: 0, cx: 0 });
  // 按读者分开保存
  assert.deepEqual(await unread(other), { ch1: 3, ch2: 0, cx: 0 });

  // 只能推进到时间线上、本频道里的行：内部消息、执行记录、别的频道和不存在的都拒绝
  const call = w.store.findCall('user:admin', 'channel.post', 'u1');
  assert.ok(call);
  for (const [channel, id] of [['ch1', toMain.id], ['ch1', call.id], ['ch2', reply.id], ['ch1', 99999]] as const) missing(await user('channel.mark_read', { channel, id }), /消息不存在/);
  missing(await user('channel.mark_read', { channel: 'nope', id: reply.id }), /频道不存在/);
  for (const args of [{ channel: 'ch1' }, { channel: 'ch1', id: 0 }, { channel: 'ch1', id: 1.5 }, { channel: 'ch1', id: reply.id, reader: 'user:guest' }]) {
    assert.equal(failed(await user('channel.mark_read', args)).code, 'INVALID_ARGUMENTS', JSON.stringify(args));
  }

  // 只给 user；Agent 的 channel.list 不带未读数
  for (const address of ['main.ch1.local', 'chat.ch1.local', 'w1.ch1.local']) assert.equal(failed(await w.as(address)('channel.mark_read', { channel: 'ch1', id: reply.id })).code, 'NOT_FOUND');
  const listed = z.object({ channels: z.array(z.record(z.string(), z.unknown())) }).parse(ok(await w.as('main.ch1.local')('channel.list', {})));
  assert.ok(listed.channels.every(c => !('unread' in c)));

  // 已读位置的执行记录不归属任何项目和频道，Agent 读不到
  ok(await user('channel.mark_read', { channel: 'ch1', id: report.id }, 'r-read'));
  const record = w.store.findCall('user:admin', 'channel.mark_read', 'r-read');
  assert.deepEqual([record?.project, record?.channel], [null, null]);
  assert.equal(found.parse(ok(await w.as('main.ch1.local')('history.search', { cmd: 'channel.mark_read' }))).total, 0);

  // 新消息到达后重新计数；重启后位置还在
  const late = w.store.transaction(() => w.mailbox.systemEvent('ch1', '处理中断，正在继续', { type: 'agent.interrupted', object: 'agent:w1.ch1.local' }));
  assert.deepEqual(await unread(), { ch1: 1, ch2: 0, cx: 0 });
  w.restart();
  assert.deepEqual(await unread(w.as('user:admin')), { ch1: 1, ch2: 0, cx: 0 });
  assert.ok(late.id > report.id);
});

test('channel.dialogue：只返回用户与 chat 的纯对话历史，支持 limit/before 反向分页且严格隔离权限', async t => {
  const w = world(t);
  const user = w.as('user:admin');
  const chat = w.as('chat.ch1.local');
  const main = w.as('main.ch1.local');
  const worker = w.as('w1.ch1.local');
  const dialogueSchema = z.object({
    channel: z.string(),
    name: z.string(),
    messages: z.array(z.object({ id: z.number(), origin: z.string().nullable(), body: z.string(), kind: z.string(), hops: z.number() })),
    has_more: z.boolean(),
    next_before: z.number().nullable(),
  });

  // 混入 25 条用户↔chat 对话、内部信箱消息（chat->main、main->worker、main->chat）、系统通知、执行记录，以及其他频道对话
  const dialogueIds: number[] = [];
  for (let i = 1; i <= 25; i++) {
    const res = z.object({ id: z.number() }).parse(ok(await (i % 2 === 1 ? user : chat)('channel.post', { channel: 'ch1', body: `对话-${i}` })));
    dialogueIds.push(res.id);
    if (i === 5) {
      await send(chat, { to: 'main.ch1.local', body: '内部转交' });
      await send(main, { to: 'w1.ch1.local', body: '派给 worker' });
      await send(main, { to: 'chat.ch1.local', body: '内部汇报' });
      w.store.transaction(() => w.mailbox.systemEvent('ch1', '系统通知噪音', { type: 'worker.stopped', object: 'agent:w1.ch1.local' }));
    }
  }
  ok(await user('channel.post', { channel: 'ch2', body: '同项目其他频道消息' }));
  ok(await user('channel.post', { channel: 'cx', body: '其他项目频道消息' }));

  // chat 默认读取当前频道最近 20 条，按时间正序（旧→新）返回，无内部消息/系统通知/执行记录
  const page1 = dialogueSchema.parse(ok(await chat('channel.dialogue', {})));
  assert.equal(page1.channel, 'ch1');
  assert.equal(page1.messages.length, 20);
  assert.deepEqual(page1.messages.map(m => m.id), dialogueIds.slice(5, 25));
  assert.ok(page1.messages.every(m => m.kind === 'message' && m.hops === 0 && (m.origin === 'user' || m.origin === 'chat')));
  assert.equal(page1.has_more, true);
  assert.equal(page1.next_before, dialogueIds[5]);

  // 用 before=next_before 向更早历史翻页，拿到剩余 5 条（旧→新），has_more=false、next_before=null
  const page2 = dialogueSchema.parse(ok(await chat('channel.dialogue', { before: page1.next_before ?? undefined, limit: 10 })));
  assert.deepEqual(page2.messages.map(m => m.id), dialogueIds.slice(0, 5));
  assert.equal(page2.has_more, false);
  assert.equal(page2.next_before, null);

  // 边界与非法参数校验：limit 1..50，未知字段（如 project）被拒绝
  for (const args of [{ limit: 0 }, { limit: 51 }, { limit: 1.5 }, { before: 0 }, { project: 'p2' }]) {
    assert.equal(failed(await chat('channel.dialogue', args)).code, 'INVALID_ARGUMENTS', JSON.stringify(args));
  }

  // chat 传本频道允许，传其他频道（同项目或跨项目）一律 FORBIDDEN 拒绝
  assert.equal(dialogueSchema.parse(ok(await chat('channel.dialogue', { channel: 'ch1', limit: 2 }))).messages.length, 2);
  assert.equal(failed(await chat('channel.dialogue', { channel: 'ch2' })).code, 'FORBIDDEN');
  assert.equal(failed(await chat('channel.dialogue', { channel: 'cx' })).code, 'FORBIDDEN');

  // main 默认当前频道，可读同项目 ch2，跨项目 cx 拒绝
  assert.equal(dialogueSchema.parse(ok(await main('channel.dialogue', { limit: 3 }))).channel, 'ch1');
  const ch2 = dialogueSchema.parse(ok(await main('channel.dialogue', { channel: 'ch2' })));
  assert.deepEqual(ch2.messages.map(m => m.body), ['同项目其他频道消息']);
  assert.equal(ch2.has_more, false);
  assert.equal(ch2.next_before, null);
  missing(await main('channel.dialogue', { channel: 'cx' }), /频道不存在/);

  // user 须指定 channel，可读任意存在频道
  assert.equal(failed(await user('channel.dialogue', {})).code, 'INVALID_ARGUMENTS');
  assert.deepEqual(dialogueSchema.parse(ok(await user('channel.dialogue', { channel: 'cx' }))).messages.map(m => m.body), ['其他项目频道消息']);

  // worker 无权调用 channel.dialogue
  assert.equal(failed(await worker('channel.dialogue', {})).code, 'NOT_FOUND');
});

test('channel.dialogue：超长单条消息与多条累计超预算时保证合法 JSON、截断标记与游标连续翻页', async t => {
  const w = world(t);
  const user = w.as('user:admin');
  const chat = w.as('chat.ch1.local');
  const pageSchema = z.object({
    channel: z.string(),
    name: z.string(),
    messages: z.array(z.object({ id: z.number(), body: z.string(), truncated: z.boolean().optional() })),
    has_more: z.boolean(),
    next_before: z.number().nullable(),
  });

  // 1) 多条累计超 36,000 字符：写入 5 条每条 12,000 字符的消息，逐页翻完不丢任何一条
  const ids: number[] = [];
  for (let i = 1; i <= 5; i++) {
    const res = z.object({ id: z.number() }).parse(ok(await (i % 2 === 1 ? user : chat)('channel.post', {
      channel: 'ch1', body: `M${i}-` + 'a'.repeat(12_000),
    })));
    ids.push(res.id);
  }
  const collected: number[] = [];
  let before: number | undefined;
  let pages = 0;
  while (true) {
    const raw = ok(await chat('channel.dialogue', { ...(before === undefined ? {} : { before }), limit: 20 }));
    assert.ok(JSON.stringify({ result: raw }).length <= 36_000);
    const page = pageSchema.parse(raw);
    assert.ok(page.messages.length >= 1);
    // 每页内部保持旧→新正序
    for (let j = 1; j < page.messages.length; j++) assert.ok(page.messages[j].id > page.messages[j - 1].id);
    collected.unshift(...page.messages.map(m => m.id));
    pages++;
    if (!page.has_more) {
      assert.equal(page.next_before, null);
      break;
    }
    assert.equal(page.next_before, page.messages[0].id);
    before = page.next_before ?? undefined;
    assert.ok(pages <= 10, '分页应正常收敛');
  }
  assert.ok(pages >= 2, '多条超预算应拆成多页返回');
  assert.deepEqual(collected, ids);

  // 2) 单条正文 > 50,000 字符：保留该最新消息并截断标记 truncated: true，保留游标且总 JSON <= 36,000
  const huge = z.object({ id: z.number() }).parse(ok(await user('channel.post', {
    channel: 'ch1', body: 'HEAD-' + 'x'.repeat(55_000) + '-TAIL',
  })));
  const rawHuge = ok(await chat('channel.dialogue', { limit: 20 }));
  assert.ok(JSON.stringify({ result: rawHuge }).length <= 36_000);
  const hugePage = pageSchema.parse(rawHuge);
  assert.equal(hugePage.messages.length, 1);
  assert.equal(hugePage.messages[0].id, huge.id);
  assert.equal(hugePage.messages[0].truncated, true);
  assert.ok(hugePage.messages[0].body.startsWith('HEAD-'));
  assert.ok(hugePage.messages[0].body.length < 40_000);
  assert.equal(hugePage.has_more, true);
  assert.equal(hugePage.next_before, huge.id);
});

test('channel.dialogue：排除外部事件经 chat 发出的频道广播通知，保留正常对话与普通时间线展示', async t => {
  const w = world(t);
  const user = w.as('user:admin');
  const chat = w.as('chat.ch1.local');

  const normalUser = z.object({ id: z.number() }).parse(ok(await user('channel.post', { channel: 'ch1', body: '正常用户提问' })));
  const normalChat = z.object({ id: z.number() }).parse(ok(await chat('channel.post', { channel: 'ch1', body: '正常前台回复' })));

  // 模拟外部事件投递唤醒 chat 后由 chat 发出频道广播通知，并写入 event_deliveries.posted
  const subId = 'sub-event-broadcast';
  const appended = w.store.transaction(() => {
    const ev = w.store.events.append('gitops.mr_opened', { title: 'MR #1' }, {
      project: 'p1', channel: 'ch1', at: '2026-12-05T00:00:00.000Z',
      origin: { caller: 'daemon', request_id: null, cause_id: null },
    });
    w.store.events.reserve(ev.id, subId, 'chat.ch1.local', '通知频道');
    return ev;
  });
  const eventBroadcast = z.object({ id: z.number() }).parse(ok(await chat('channel.post', { channel: 'ch1', body: '事件广播：收到 MR #1' })));
  w.store.events.saveAction({ id: appended.id, subscription_id: subId }, 'posted', eventBroadcast.id);

  // channel.dialogue 排除事件广播通知，仅保留正常用户↔chat 对话
  const dialogue = z.object({ messages: z.array(z.object({ id: z.number(), body: z.string() })) }).parse(ok(await chat('channel.dialogue', {})));
  assert.deepEqual(dialogue.messages.map(m => m.id), [normalUser.id, normalChat.id]);

  // 普通时间线 channel.read 仍然保留该事件广播通知
  const timeline = z.object({ messages: z.array(z.object({ id: z.number() })) }).parse(ok(await user('channel.read', { channel: 'ch1', limit: 50 })));
  assert.ok(timeline.messages.some(m => m.id === eventBroadcast.id));
});

test('channel.read：view="chat" 过滤内部消息与普通调用、保留聊天与审批相关记录，支持 before 倒序分页与 cursor 衔接增量读取', async t => {
  const w = world(t);
  const user = w.as('user:admin');
  const chat = w.as('chat.ch1.local');
  const chatPage = z.object({
    name: z.string(),
    messages: z.array(z.object({ id: z.number(), kind: z.string(), cmd: z.string().nullable().optional() })),
    has_more: z.boolean(),
    next_before: z.number().nullable(),
    cursor: z.number(),
  });

  const m1 = z.object({ id: z.number() }).parse(ok(await user('channel.post', { channel: 'ch1', body: '消息 1' })));
  const m2 = z.object({ id: z.number() }).parse(ok(await chat('channel.post', { channel: 'ch1', body: '回复 2' })));
  const internalMsg = await send(chat, { to: 'main.ch1.local', body: '内部转交' });
  const report = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'daemon', to: 'chat.ch1.local', kind: 'report', body: '系统通知',
    status: 'done', request_id: null, chain_id: null, hops: 0, created_at: '2026-12-05T00:00:01.000Z', origin: 'system',
  });
  const directCall = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'daemon', kind: 'call', body: JSON.stringify({ arguments: {} }),
    status: 'done', request_id: 'c-direct', chain_id: null, hops: 0, created_at: '2026-12-05T00:00:02.000Z',
    cmd: 'shell.exec', target: 'local', state: 'result', authorization: 'direct', outcome: 'succeeded', origin: 'worker',
  });
  const plainRuleCall = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'daemon', kind: 'call', body: JSON.stringify({ arguments: {} }),
    status: 'done', request_id: 'c-plain-rule', chain_id: null, hops: 0, created_at: '2026-12-05T00:00:03.000Z',
    cmd: 'shell.exec', target: 'local', state: 'result', authorization: 'rule', outcome: 'succeeded', origin: 'worker',
  });
  const onceCall = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'daemon', kind: 'call', body: JSON.stringify({ arguments: {} }),
    status: 'done', request_id: 'c-once', chain_id: null, hops: 0, created_at: '2026-12-05T00:00:04.000Z',
    cmd: 'shell.exec', target: 'local', state: 'result', authorization: 'once', outcome: 'succeeded', origin: 'worker',
  });
  const decidedRuleCall = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'daemon', kind: 'call', body: JSON.stringify({ arguments: {} }),
    status: 'done', request_id: 'c-decided-rule', chain_id: null, hops: 0, created_at: '2026-12-05T00:00:05.000Z',
    cmd: 'shell.exec', target: 'local', state: 'result', authorization: 'rule', outcome: 'succeeded', origin: 'worker',
  });
  const releasedRuleCall = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'daemon', kind: 'call', body: JSON.stringify({ arguments: {} }),
    status: 'done', request_id: 'c-released-rule', chain_id: null, hops: 0, created_at: '2026-12-05T00:00:06.000Z',
    cmd: 'shell.exec', target: 'local', state: 'result', authorization: 'rule', outcome: 'succeeded', origin: 'worker',
  });
  const decideCall = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'user:admin', to: 'daemon', kind: 'call',
    body: JSON.stringify({ arguments: { id: decidedRuleCall.id, decision: 'project' }, result: { released: [releasedRuleCall.id] } }),
    status: 'done', request_id: 'c-decide', chain_id: null, hops: 0, created_at: '2026-12-05T00:00:07.000Z',
    cmd: 'approval.decide', target: null, state: 'result', authorization: 'direct', outcome: 'succeeded', origin: 'user',
  });
  const waitingCall = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'daemon', kind: 'call', body: JSON.stringify({ arguments: {} }),
    status: 'done', request_id: 'c-wait', chain_id: null, hops: 0, created_at: '2026-12-05T00:00:08.000Z',
    cmd: 'shell.exec', target: 'local', state: 'waiting', authorization: null, outcome: null, origin: 'worker',
  });
  const m3 = z.object({ id: z.number() }).parse(ok(await user('channel.post', { channel: 'ch1', body: '消息 3' })));

  // after 与 before 互斥
  assert.equal(failed(await user('channel.read', { channel: 'ch1', after: 1, before: 10 })).code, 'INVALID_ARGUMENTS');

  const expectedIds = [m1.id, m2.id, report.id, onceCall.id, decidedRuleCall.id, releasedRuleCall.id, decideCall.id, waitingCall.id, m3.id];

  // view="chat" 按 limit=4 倒序分页，每页正序返回，翻完恰好等于全部聊天可见记录
  const p1 = chatPage.parse(ok(await user('channel.read', { channel: 'ch1', view: 'chat', limit: 4 })));
  assert.equal(p1.has_more, true);
  assert.equal(p1.next_before, p1.messages[0].id);
  assert.ok(p1.cursor >= m3.id);

  const p2 = chatPage.parse(ok(await user('channel.read', { channel: 'ch1', view: 'chat', before: p1.next_before!, limit: 4 })));
  assert.equal(p2.has_more, true);
  assert.equal(p2.next_before, p2.messages[0].id);

  const p3 = chatPage.parse(ok(await user('channel.read', { channel: 'ch1', view: 'chat', before: p2.next_before!, limit: 4 })));
  assert.equal(p3.has_more, false);
  assert.equal(p3.next_before, null);

  const allIds = [...p3.messages, ...p2.messages, ...p1.messages].map(m => m.id);
  assert.deepEqual(allIds, expectedIds);
  for (const excluded of [internalMsg.id, directCall.id, plainRuleCall.id]) {
    assert.ok(!allIds.includes(excluded), `不应包含 ${excluded}`);
  }

  // 用首屏返回的 cursor 衔接增量 after 读取，不重拉历史也不漏新消息
  const m4 = z.object({ id: z.number() }).parse(ok(await chat('channel.post', { channel: 'ch1', body: '最新回复 4' })));
  const inc = z.object({ messages: z.array(z.object({ id: z.number() })), next_after: z.number().nullable(), cursor: z.number() })
    .parse(ok(await user('channel.read', { channel: 'ch1', view: 'chat', after: p1.cursor, limit: 50 })));
  assert.deepEqual(inc.messages.map(m => m.id), [m4.id]);
  assert.equal(inc.next_after, null);
  assert.ok(inc.cursor >= m4.id);

  // 旧版不传 view/before 的 channel.read 保持完全兼容（仍返回内部调用等全部记录）
  const legacy = read.parse(ok(await user('channel.read', { channel: 'ch1', after: 0, limit: 100 })));
  assert.ok(legacy.messages.some(m => m.id === directCall.id));
  assert.equal(legacy.next_after, null);
});

test('history.search：view="activity" 与 before 服务端倒序游标分页过滤 hops=0 对话消息且与 offset 互斥', async t => {
  const w = world(t);
  const user = w.as('user:admin');
  const chat = w.as('chat.ch1.local');
  const activityPage = z.object({
    messages: z.array(z.object({ id: z.number(), kind: z.string(), hops: z.number() })),
    has_more: z.boolean(),
    next_before: z.number().nullable(),
  });

  // before 与 offset 互斥
  assert.equal(failed(await user('history.search', { project: 'p1', channel: 'ch1', before: 10, offset: 0 })).code, 'INVALID_ARGUMENTS');

  const uMsg = z.object({ id: z.number() }).parse(ok(await user('channel.post', { channel: 'ch1', body: '纯对话用户消息' })));
  const cMsg = z.object({ id: z.number() }).parse(ok(await chat('channel.post', { channel: 'ch1', body: '纯对话回复' })));
  const actIds: number[] = [];
  for (let i = 1; i <= 5; i++) {
    const row = w.store.insert({
      project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'main.ch1.local', kind: 'message', body: `活动 ${i}`,
      status: 'done', request_id: null, chain_id: null, hops: 1, created_at: `2026-12-05T00:01:0${i}.000Z`,
    });
    actIds.push(row.id);
  }

  const collected: number[] = [];
  let before: number | undefined;
  for (let i = 0; i < 10; i++) {
    const page = activityPage.parse(ok(await user('history.search', {
      project: 'p1', channel: 'ch1', view: 'activity', limit: 2, ...(before === undefined ? {} : { before }),
    })));
    for (const m of page.messages) {
      assert.ok(!(m.kind === 'message' && m.hops === 0), 'view=activity 应排除 hops=0 的对话消息');
      collected.push(m.id);
    }
    if (!page.has_more) {
      assert.equal(page.next_before, null);
      break;
    }
    assert.equal(page.next_before, page.messages.at(-1)?.id);
    before = page.next_before ?? undefined;
  }

  // 不含纯对话消息，且包含全部 5 条活动消息且无重复（按 id 倒序）
  assert.ok(!collected.includes(uMsg.id));
  assert.ok(!collected.includes(cMsg.id));
  for (const id of actIds) assert.ok(collected.includes(id));
  assert.equal(new Set(collected).size, collected.length);
  for (let i = 1; i < collected.length; i++) assert.ok(collected[i] < collected[i - 1]);
});

test('channel.read：chat Agent 的 cursor 严格遵循 recordScope，绝不暴露隐藏记录 ID', async t => {
  const w = world(t);
  const user = w.as('user:admin');
  const chat = w.as('chat.ch1.local');

  const visible = z.object({ id: z.number() }).parse(ok(await user('channel.post', { channel: 'ch1', body: '前台可见消息' })));
  const hiddenCall = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'daemon', kind: 'call', body: JSON.stringify({ arguments: {} }),
    status: 'done', request_id: 'hidden-call', chain_id: null, hops: 0, created_at: '2026-12-05T00:02:01.000Z',
    cmd: 'shell.exec', target: 'local', state: 'result', authorization: 'direct', outcome: 'succeeded', origin: 'worker',
  });
  const hiddenInternal = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'main.ch1.local', kind: 'message', body: '内部协作消息',
    status: 'done', request_id: null, chain_id: null, hops: 1, created_at: '2026-12-05T00:02:02.000Z', origin: 'worker',
  });
  assert.ok(hiddenInternal.id > hiddenCall.id && hiddenCall.id > visible.id);

  const chatRev = z.object({ cursor: z.number(), messages: z.array(z.object({ id: z.number() })) })
    .parse(ok(await chat('channel.read', { channel: 'ch1', view: 'chat', limit: 10 })));
  assert.equal(chatRev.cursor, visible.id);
  assert.deepEqual(chatRev.messages.map(m => m.id), [visible.id]);

  const chatInc = z.object({ cursor: z.number(), messages: z.array(z.object({ id: z.number() })) })
    .parse(ok(await chat('channel.read', { channel: 'ch1', view: 'chat', after: 0, limit: 10 })));
  assert.equal(chatInc.cursor, visible.id);

  const userRev = z.object({ cursor: z.number() })
    .parse(ok(await user('channel.read', { channel: 'ch1', view: 'chat', limit: 10 })));
  assert.ok(userRev.cursor >= hiddenInternal.id);
});

test('channel.read：跨频道 approval.decide 放行的 rule 审批卡在 view="chat" 下能被正确查出', async t => {
  const w = world(t);
  const user = w.as('user:admin');

  const crossRuleCall = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'w1.ch1.local', to: 'daemon', kind: 'call', body: JSON.stringify({ arguments: {} }),
    status: 'done', request_id: 'cross-rule-call', chain_id: null, hops: 0, created_at: '2026-12-05T00:03:01.000Z',
    cmd: 'shell.exec', target: 'local', state: 'result', authorization: 'rule', outcome: 'succeeded', origin: 'worker',
  });
  w.store.insert({
    project: 'p1', channel: 'ch2', from: 'user:admin', to: 'daemon', kind: 'call',
    body: JSON.stringify({ arguments: { id: 999999, decision: 'project' }, result: { released: [crossRuleCall.id] } }),
    status: 'done', request_id: 'cross-rule-decide', chain_id: null, hops: 0, created_at: '2026-12-05T00:03:02.000Z',
    cmd: 'approval.decide', target: null, state: 'result', authorization: 'direct', outcome: 'succeeded', origin: 'user',
  });

  const page = z.object({ messages: z.array(z.object({ id: z.number() })) })
    .parse(ok(await user('channel.read', { channel: 'ch1', view: 'chat', limit: 50 })));
  assert.ok(page.messages.some(m => m.id === crossRuleCall.id));
});

test('Gen UI：chat 发交互块、user 作答锁定防重放、跨频道拒绝与历史持久化', async t => {
  const w = world(t);
  const user = w.as('user:admin');
  const chat = w.as('chat.ch1.local');
  const updates: unknown[] = [];
  w.mailbox.onUpdate(msg => updates.push(msg));

  // user 不能在 channel.post 里附带 ui
  assert.equal(failed(await user('channel.post', { channel: 'ch1', body: 'hi', ui: { blocks: [{ type: 'text', content: 'x' }] } })).code, 'INVALID_ARGUMENTS');

  // 非法 spec 被拒绝
  assert.equal(failed(await chat('channel.post', { channel: 'ch1', ui: { blocks: [{ type: 'script', content: 'bad' }] } })).code, 'INVALID_ARGUMENTS');

  // chat 发布带 actions 的交互块（可省略 body）
  const posted = z.object({ id: z.number(), ui: z.object({ version: z.literal(1) }) }).parse(ok(await chat('channel.post', {
    channel: 'ch1',
    ui: {
      title: '发布方案',
      blocks: [
        { type: 'text', content: '请选择发布方式' },
        { type: 'actions', items: [{ id: 'canary', label: '灰度 20%', value: 'canary_20', style: 'primary' }, { id: 'full', label: '全量发布' }] },
      ],
    },
  })));

  // 跨频道作答被拒绝
  assert.equal(failed(await user('channel.ui_respond', { channel: 'ch2', message_id: posted.id, action_id: 'canary' })).code, 'INVALID_ARGUMENTS');

  // 非 user 角色无法调用 channel.ui_respond
  assert.equal(failed(await chat('channel.ui_respond', { channel: 'ch1', message_id: posted.id, action_id: 'canary' })).code, 'NOT_FOUND');

  // user 正常作答：落库回复消息并原子锁定原消息
  const responded = z.object({
    message: z.object({ id: z.number(), body: z.string(), reply_to: z.number(), ui_response: z.object({ kind: z.literal('action'), action_id: z.string(), label: z.string(), value: z.string().optional() }) }),
    target: z.object({ id: z.number(), ui_answer: z.object({ reply_id: z.number(), kind: z.literal('action'), action_id: z.string(), summary: z.string() }) }),
  }).parse(ok(await user('channel.ui_respond', { channel: 'ch1', message_id: posted.id, action_id: 'canary' })));
  assert.equal(responded.message.reply_to, posted.id);
  assert.equal(responded.message.body, '已选择：灰度 20%');
  assert.equal(responded.message.ui_response.action_id, 'canary');
  assert.equal(responded.target.ui_answer.reply_id, responded.message.id);
  assert.equal(updates.length, 1);

  // 防重放：再次作答返回 CONFLICT 且不新增回复消息
  assert.equal(failed(await user('channel.ui_respond', { channel: 'ch1', message_id: posted.id, action_id: 'full' })).code, 'CONFLICT');

  // 刷新后读历史仍保留 ui 与锁定态 ui_answer
  w.restart();
  const userAfter = w.as('user:admin');
  const history = z.object({
    messages: z.array(z.object({
      id: z.number(),
      ui: z.unknown().optional(),
      ui_answer: z.object({ action_id: z.string().optional(), summary: z.string() }).optional(),
      ui_response: z.object({ action_id: z.string().optional() }).optional(),
    })),
  }).parse(ok(await userAfter('channel.read', { channel: 'ch1', view: 'chat', limit: 20 })));
  const lockedRow = history.messages.find(m => m.id === posted.id);
  assert.equal(lockedRow?.ui_answer?.action_id, 'canary');
  const replyRows = history.messages.filter(m => m.ui_response?.action_id !== undefined);
  assert.equal(replyRows.length, 1);

  // 仅展示型 ui 不可作答
  const infoOnly = z.object({ id: z.number() }).parse(ok(await w.as('chat.ch1.local')('channel.post', {
    channel: 'ch1',
    ui: { blocks: [{ type: 'kv', items: [{ label: '状态', value: '正常' }] }] },
  })));
  assert.equal(failed(await userAfter('channel.ui_respond', { channel: 'ch1', message_id: infoOnly.id, action_id: 'x' })).code, 'INVALID_ARGUMENTS');
});

test('Gen UI：ui_response 超 16 KiB 拒绝不锁定、原型保留键拦截与 request_id 幂等/409 契约', async t => {
  const w = world(t);
  const user = w.as('user:admin');
  const chat = w.as('chat.ch1.local');

  // 10 个 textarea 字段，单字段上限 2000 字符，总序列化可超过 16 KiB
  const fields = Array.from({ length: 10 }, (_, i) => ({ name: `f${i}`, label: `字段${i}`, type: 'textarea' }));
  const formMsg = z.object({ id: z.number() }).parse(ok(await chat('channel.post', {
    channel: 'ch1',
    ui: { blocks: [{ type: 'form', id: 'big', fields }] },
  })));

  // 超 16 KiB 拒绝且不锁定原消息、不插入回复
  const hugeValues = Object.fromEntries(fields.map(f => [f.name, 'a'.repeat(1900)]));
  assert.equal(
    failed(await user('channel.ui_respond', { channel: 'ch1', message_id: formMsg.id, values: hugeValues })).code,
    'INVALID_ARGUMENTS',
  );
  const afterOversize = z.object({ id: z.number(), ui_answer: z.unknown().optional() }).parse(ok(await user('history.get', { id: formMsg.id })));
  assert.equal(afterOversize.ui_answer, undefined);

  // 原始 JSON 携带 __proto__ / constructor / prototype 时在 Zod 解析前被拦截，不锁定原消息
  const protoPayload = JSON.parse('{"__proto__":"polluted","f0":"ok"}') as Record<string, unknown>;
  assert.equal(
    failed(await user('channel.ui_respond', { channel: 'ch1', message_id: formMsg.id, values: protoPayload })).code,
    'INVALID_ARGUMENTS',
  );
  assert.equal(
    failed(await user('channel.ui_respond', { channel: 'ch1', message_id: formMsg.id, values: { constructor: 'bad', f0: 'ok' } })).code,
    'INVALID_ARGUMENTS',
  );
  const afterProto = z.object({ id: z.number(), ui_answer: z.unknown().optional() }).parse(ok(await user('history.get', { id: formMsg.id })));
  assert.equal(afterProto.ui_answer, undefined);

  // 同 request_id 重试幂等返回原结果；新 request_id 或不带 request_id 返回 CONFLICT
  const first = z.object({
    message: z.object({ id: z.number(), body: z.string() }),
    target: z.object({ id: z.number(), ui_answer: z.object({ reply_id: z.number() }) }),
  }).parse(ok(await user('channel.ui_respond', { channel: 'ch1', message_id: formMsg.id, values: { f0: '正常提交' } }, 'req-ui-1')));
  const retrySame = z.object({
    message: z.object({ id: z.number(), body: z.string() }),
    target: z.object({ id: z.number(), ui_answer: z.object({ reply_id: z.number() }) }),
  }).parse(ok(await user('channel.ui_respond', { channel: 'ch1', message_id: formMsg.id, values: { f0: '正常提交' } }, 'req-ui-1')));
  assert.equal(retrySame.message.id, first.message.id);
  assert.equal(retrySame.target.ui_answer.reply_id, first.message.id);

  assert.equal(
    failed(await user('channel.ui_respond', { channel: 'ch1', message_id: formMsg.id, values: { f0: '正常提交' } }, 'req-ui-2')).code,
    'CONFLICT',
  );
  assert.equal(
    failed(await user('channel.ui_respond', { channel: 'ch1', message_id: formMsg.id, values: { f0: '正常提交' } })).code,
    'CONFLICT',
  );
});

test('Slice A：outbox.send 支持 chat->main 附带 receipt 回执与 main->chat passthrough 脱敏直达频道', async t => {
  const postedCallers: string[] = [];
  const w = world(t, {
    turns: {
      chains: () => [],
      messageIds: () => undefined,
      trigger: () => undefined,
      channelPosted: caller => postedCallers.push(caller),
    },
  });
  const user = w.as('user:admin');
  const chat = w.as('chat.ch1.local');
  const main = w.as('main.ch1.local');
  const wakes: string[] = [];
  w.mailbox.onQueued(addr => wakes.push(addr));

  // 1) chat -> main 带 receipt：一步写频道回执并转发 main，且标记 channelPosted
  const fwd = z.object({ id: z.number(), chain_id: z.string(), receipt_id: z.number() }).parse(ok(await chat('outbox.send', {
    to: 'main.ch1.local', body: '请核查构建', receipt: '收到，马上处理。',
  })));
  assert.deepEqual(postedCallers, ['chat.ch1.local']);
  assert.deepEqual(wakes, ['main.ch1.local']);
  const receiptRow = w.store.get(fwd.receipt_id);
  assert.equal(receiptRow?.from, 'chat.ch1.local');
  assert.equal(receiptRow?.to, 'channel');
  assert.equal(receiptRow?.body, '收到，马上处理。');
  assert.equal(receiptRow?.chain_id, fwd.chain_id);
  assert.equal(w.store.get(fwd.id)?.receipt_id, fwd.receipt_id);
  const mainInbox = z.object({ messages: z.array(z.object({ id: z.number(), receipt_sent: z.boolean().optional() })) }).parse(ok(await main('inbox.claim', {})));
  assert.equal(mainInbox.messages.find(m => m.id === fwd.id)?.receipt_sent, true);

  // 非 chat->main 传 receipt 被拒
  assert.equal(failed(await main('outbox.send', { to: 'chat.ch1.local', body: 'x', receipt: 'y' })).code, 'FORBIDDEN');
  // receipt 与 passthrough 互斥（chat 传 passthrough 也受角色约束拒绝）
  assert.equal(failed(await chat('outbox.send', { to: 'main.ch1.local', body: 'x', receipt: 'y', passthrough: true })).code, 'FORBIDDEN');
  // 非 passthrough 不允许传 attachments
  assert.equal(failed(await main('outbox.send', { to: 'chat.ch1.local', body: 'x', attachments: ['a1'] })).code, 'INVALID_ARGUMENTS');

  // 2) main -> chat 带 passthrough：审计消息直接 done 不唤醒 chat，正文脱敏后以 chat 身份直达频道并可见于 channel.dialogue
  wakes.length = 0;
  const art = { ref: 'art-pass-1', file: 'art-pass-1', project: 'p1', channel: 'ch1', name: 'report.txt', size: 12, saved_by: 'main.ch1.local', saved_at: '2026-12-06T00:00:00.000Z', mime: 'text/plain' };
  w.store.addArtifact(art);
  const pass = z.object({ id: z.number(), delivered_id: z.number() }).parse(ok(await main('outbox.send', {
    to: 'chat.ch1.local',
    body: '已完成构建（w1.ch1.local，desktop w1.ch1，w2.ch1，容器 octopus-desktop-abc123，page_id=p_9）。',
    passthrough: true,
    attachments: ['art-pass-1'],
  })));
  assert.deepEqual(wakes, [], 'passthrough 不应唤醒 chat');
  assert.equal(w.store.get(pass.id)?.status, 'done');
  const delivered = w.store.get(pass.delivered_id);
  assert.equal(delivered?.from, 'chat.ch1.local');
  assert.equal(delivered?.to, 'channel');
  assert.equal(delivered?.origin, 'chat');
  assert.ok(delivered && !delivered.body.includes('w1.ch1.local'));
  assert.ok(delivered && !delivered.body.includes('octopus-desktop-abc123'));
  assert.ok(delivered && !delivered.body.includes('page_id=p_9'));
  assert.ok(delivered && !delivered.body.includes('desktop w1.ch1'));
  assert.ok(delivered && !delivered.body.includes('w2.ch1'));
  assert.ok(delivered && delivered.body.includes('已完成构建'));

  // channel.dialogue 能看到回执与 passthrough 直达消息
  const dialogue = z.object({ messages: z.array(z.object({ id: z.number() })) }).parse(ok(await chat('channel.dialogue', {})));
  assert.deepEqual(dialogue.messages.map(m => m.id), [fwd.receipt_id, pass.delivered_id]);

  // 非 main->chat 传 passthrough 被拒
  assert.equal(failed(await chat('outbox.send', { to: 'main.ch1.local', body: 'x', passthrough: true })).code, 'FORBIDDEN');
  // 普通 user 也能在频道时间线看到 passthrough 消息
  const timeline = z.object({ messages: z.array(z.object({ id: z.number() })) }).parse(ok(await user('channel.read', { channel: 'ch1', limit: 20 })));
  assert.ok(timeline.messages.some(m => m.id === pass.delivered_id));
});

test('禁用 schedules 后后台 tick 仅推进 next_run_at 不触发、run_now 返回 CMD_DISABLED 且 channel.ui_respond 拒绝绑定执行', async t => {
  const w = world(t);
  const user = w.as('user:admin');
  const chat = w.as('chat.ch1.local');
  const created = z.object({ schedule: z.object({ id: z.string(), next_run_at: z.number() }) }).parse(ok(await user('schedule.create', {
    project_id: 'p1',
    channel_id: 'ch1',
    name: '每分钟巡检',
    prompt: '执行巡检',
    trigger_kind: 'cron',
    cron_expr: '*/5 * * * *',
    timezone: 'UTC',
  })));
  const firstSlot = created.schedule.next_run_at;
  const nowIso = new Date().toISOString();

  // 全局禁用 schedules
  w.store.addApp({ name: 'schedules', kind: 'builtin', connector: null, credential: null, config: {}, enabled: false, created_at: nowIso, updated_at: nowIso });
  const listed = z.object({ schedules: z.array(z.object({ id: z.string(), last_status: z.string().nullable() })) }).parse(ok(await user('schedule.list', { project_id: 'p1' })));
  assert.equal(listed.schedules[0]?.last_status, 'paused_app_disabled');

  // schedule.run_now 返回 CMD_DISABLED + app_disabled
  const runGlobalOff = failed(await user('schedule.run_now', { project_id: 'p1', id: created.schedule.id }));
  assert.equal(runGlobalOff.code, 'CMD_DISABLED');
  assert.equal((runGlobalOff as { disabled_reason?: string }).disabled_reason, 'app_disabled');

  // tick 到期时仅推进 next_run_at，不产生 run 或事件，不唤醒 Agent
  w.tick(10 * 60_000);
  w.mailbox.schedules.tick();
  const afterTick = z.object({ schedule: z.object({ next_run_at: z.number() }), runs: z.array(z.unknown()) }).parse(ok(await user('schedule.get', { project_id: 'p1', id: created.schedule.id })));
  assert.ok(afterTick.schedule.next_run_at > firstSlot);
  assert.equal(afterTick.runs.length, 0);

  // channel.ui_respond 绑定 schedule.update 时在 schedules 禁用下返回 CMD_DISABLED + app_disabled，且不锁卡
  ok(await user('channel.post', { channel: 'ch1', body: '打开计划面板' }));
  const posted = z.object({ id: z.number() }).parse(ok(await chat('channel.post', {
    channel: 'ch1',
    body: '确认更新计划',
    ui: {
      blocks: [{
        type: 'actions',
        items: [{ id: 'toggle', label: '暂停计划', exec: { cmd: 'schedule.update', args: { id: created.schedule.id, enabled: false } } }],
      }],
    },
  })));
  const uiGlobalOff = failed(await user('channel.ui_respond', { channel: 'ch1', message_id: posted.id, action_id: 'toggle' }));
  assert.equal(uiGlobalOff.code, 'CMD_DISABLED');
  assert.equal((uiGlobalOff as { disabled_reason?: string }).disabled_reason, 'app_disabled');
  assert.equal(w.store.get(posted.id)?.ui_answer, null);

  // 恢复全局开关，改为项目级禁用 schedules：run_now 与 ui_respond 均返回 project_disabled
  w.store.updateApp('schedules', { enabled: true, updated_at: nowIso });
  w.store.setDisabledApps('p1', ['schedules']);
  const runProjOff = failed(await user('schedule.run_now', { project_id: 'p1', id: created.schedule.id }));
  assert.equal(runProjOff.code, 'CMD_DISABLED');
  assert.equal((runProjOff as { disabled_reason?: string }).disabled_reason, 'project_disabled');
  const uiProjOff = failed(await user('channel.ui_respond', { channel: 'ch1', message_id: posted.id, action_id: 'toggle' }));
  assert.equal(uiProjOff.code, 'CMD_DISABLED');
  assert.equal((uiProjOff as { disabled_reason?: string }).disabled_reason, 'project_disabled');

  // 重新开启 schedules 后，run_now 与 ui_respond 恢复执行；运行中再禁用 schedules，tick 会撤回该运行
  w.store.setDisabledApps('p1', []);
  ok(await user('schedule.run_now', { project_id: 'p1', id: created.schedule.id }));
  ok(await user('channel.ui_respond', { channel: 'ch1', message_id: posted.id, action_id: 'toggle' }));
  assert.notEqual(w.store.get(posted.id)?.ui_answer, null);
  w.store.updateApp('schedules', { enabled: false, updated_at: nowIso });
  w.mailbox.schedules.tick();
  const afterWithdraw = z.object({ runs: z.array(z.object({ status: z.string(), summary: z.string().nullable() })) }).parse(ok(await user('schedule.get', { project_id: 'p1', id: created.schedule.id })));
  assert.equal(afterWithdraw.runs[0]?.status, 'failed');
  assert.equal(afterWithdraw.runs[0]?.summary, '来源应用不可用');
});

test('channel.post 与 outbox.send passthrough/receipt 正确传递 chain_id 与 reply_to', async t => {
  let activeChains: string[] | undefined;
  const w = world(t, { turns: { chains: () => activeChains, trigger: () => undefined, messageIds: () => undefined } });
  const user = w.as('user:admin');
  const chat = w.as('chat.ch1.local');
  const main = w.as('main.ch1.local');

  // user 发两条不同链路的消息
  const u1 = z.object({ id: z.number(), chain_id: z.string() }).parse(ok(await user('channel.post', { channel: 'ch1', body: '任务一' })));
  const u2 = z.object({ id: z.number(), chain_id: z.string() }).parse(ok(await user('channel.post', { channel: 'ch1', body: '任务二' })));
  // user 不允许显式指定 chain_id
  assert.equal(failed(await user('channel.post', { channel: 'ch1', body: '非法', chain_id: u1.chain_id })).code, 'INVALID_ARGUMENTS');

  // 1) chat 显式指定有效 chain_id
  const explicit = z.object({ id: z.number(), chain_id: z.string().nullable() }).parse(ok(await chat('channel.post', { channel: 'ch1', body: '显式链回复', chain_id: u1.chain_id })));
  assert.equal(explicit.chain_id, u1.chain_id);
  // chat 指定不存在的 chain_id 被拒
  assert.equal(failed(await chat('channel.post', { channel: 'ch1', body: '坏链', chain_id: 'no-such-chain' })).code, 'INVALID_ARGUMENTS');

  // 2) chat 省略 chain_id 但传 reply_to：继承 reply_to 的 chain_id
  activeChains = [u1.chain_id, u2.chain_id];
  const byReply = z.object({ id: z.number(), chain_id: z.string().nullable(), reply_to: z.number().nullable() }).parse(ok(await chat('channel.post', { channel: 'ch1', body: '按引用继承', reply_to: u2.id })));
  assert.equal(byReply.chain_id, u2.chain_id);
  assert.equal(byReply.reply_to, u2.id);

  // 3) 混链且无 reply_to / chain_id：记 null
  const mixed = z.object({ id: z.number(), chain_id: z.string().nullable() }).parse(ok(await chat('channel.post', { channel: 'ch1', body: '混链回复' })));
  assert.equal(mixed.chain_id, null);

  // 4) 单链轮次省略 chain_id / reply_to：继承本轮单一非空 chain_id
  activeChains = [u1.chain_id];
  const single = z.object({ id: z.number(), chain_id: z.string().nullable() }).parse(ok(await chat('channel.post', { channel: 'ch1', body: '单链回复' })));
  assert.equal(single.chain_id, u1.chain_id);

  // 5) outbox.send receipt 与 passthrough 写入本链 chain_id 与 reply_to
  const fwd = z.object({ id: z.number(), chain_id: z.string(), receipt_id: z.number() }).parse(ok(await chat('outbox.send', {
    to: 'main.ch1.local', body: '转交任务一', receipt: '收到任务一',
  })));
  assert.equal(w.store.get(fwd.receipt_id)?.chain_id, u1.chain_id);
  assert.equal(w.store.get(fwd.receipt_id)?.reply_to, u1.id);

  const pass = z.object({ id: z.number(), delivered_id: z.number() }).parse(ok(await main('outbox.send', {
    to: 'chat.ch1.local', body: '任务一已完成', passthrough: true,
  })));
  assert.equal(w.store.get(pass.delivered_id)?.chain_id, u1.chain_id);
  assert.equal(w.store.get(pass.delivered_id)?.reply_to, u1.id);

  const passExplicit = z.object({ id: z.number(), delivered_id: z.number() }).parse(ok(await main('outbox.send', {
    to: 'chat.ch1.local', body: '带显式内部引用直通', passthrough: true, reply_to: fwd.id,
  })));
  assert.equal(w.store.get(passExplicit.delivered_id)?.chain_id, u1.chain_id);
  assert.equal(w.store.get(passExplicit.delivered_id)?.reply_to, u1.id);
  assert.equal(w.store.get(passExplicit.id)?.reply_to, fwd.id);

  const passTimelineReply = z.object({ id: z.number(), delivered_id: z.number() }).parse(ok(await main('outbox.send', {
    to: 'chat.ch1.local', body: '带频道时间线引用直通', passthrough: true, reply_to: explicit.id,
  })));
  assert.equal(w.store.get(passTimelineReply.delivered_id)?.chain_id, u1.chain_id);
  assert.equal(w.store.get(passTimelineReply.delivered_id)?.reply_to, explicit.id);
  assert.equal(w.store.get(passTimelineReply.id)?.reply_to, explicit.id);
});
