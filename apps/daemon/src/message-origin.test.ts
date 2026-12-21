// 消息来源身份与回复引用（docs/design.md 第 5.2 节，本机部分）。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { createAuth, openPasswords } from './auth.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { openStore } from './store.ts';
import { enlistAgent } from './worker.ts';
import { callAs, failed, ok } from './testing.ts';

const sent = z.object({ id: z.number(), chain_id: z.string(), hops: z.number() });
const posted = z.object({ id: z.number(), origin: z.string().nullable(), reply_to: z.number().nullable() });
const full = z.object({ id: z.number(), origin: z.string().nullable(), reply_to: z.number().nullable(), event_type: z.string().nullable(), event_object: z.string().nullable(), chain_id: z.string().nullable() });
const claimed = z.object({ messages: z.array(full) });
const found = z.object({ messages: z.array(full), total: z.number() });


function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-origin-'));
  const path = join(dir, 'octopus.sqlite');
  const now = () => new Date('2026-11-10T10:00:00.000Z');
  const store = openStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const [id, project] of [['ch1', 'p1'], ['ch2', 'p1'], ['cx', 'p2']]) store.addChannel({ id, project, name: id, created_at: now().toISOString() });
  for (const address of ['w1.ch1.local', 'w2.ch1.local']) enlistAgent(store, address, { now: now() });
  const mailbox = createMailbox({ store, now });
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox });
  const as = (caller: string) => callAs(daemon.catalog, caller);
  return { store, mailbox, as };
}

type Call = ReturnType<ReturnType<typeof world>['as']>;
const send = async (call: Call, args: object, request_id?: string) => sent.parse(ok(await call('outbox.send', args, request_id)));
const get = async (call: Call, id: number) => full.parse(ok(await call('history.get', { id })));

test('来源由可信控制面写入：按调用者和路径写，参数不能自报', async t => {
  const w = world(t);
  const user = w.as('user:admin');
  const main = w.as('main.ch1.local');
  const worker = w.as('w1.ch1.local');

  const fromUser = posted.parse(ok(await user('channel.post', { channel: 'ch1', body: '你好' })));
  assert.equal(fromUser.origin, 'user');
  const fromMain = posted.parse(ok(await main('channel.post', { channel: 'ch1', body: '收到' })));
  assert.equal(fromMain.origin, 'main');
  const toWorker = await send(main, { to: 'w1.ch1.local', body: '干活' });
  const back = await send(worker, { to: 'main.ch1.local', body: '好了' });
  assert.deepEqual([toWorker, back].map(m => w.store.get(m.id)?.origin), ['main', 'worker']);

  const evented = w.store.transaction(() => w.mailbox.systemEvent('ch1', '已停止', { type: 'worker.stopped', object: 'agent:w1.ch1.local' }));
  assert.deepEqual([evented.origin, evented.from, evented.event_type, evented.event_object], ['system', 'daemon', 'worker.stopped', 'agent:w1.ch1.local']);

  // 执行记录也带调用者的来源
  await send(main, { to: 'w1.ch1.local', body: '记录' }, 'rid-origin');
  assert.equal(w.store.findCall('main.ch1.local', 'outbox.send', 'rid-origin')?.origin, 'main');
  await user('channel.post', { channel: 'ch1', body: '再说' }, 'rid-user');
  assert.equal(w.store.findCall('user:admin', 'channel.post', 'rid-user')?.origin, 'user');

  // 参数不能自报来源、事件或节点：schema 是严格的
  for (const extra of [{ origin: 'system' }, { origin: 'user' }, { from: 'daemon' }, { event_type: 'worker.exited' }, { event_object: 'agent:x' }]) {
    assert.equal(failed(await main('outbox.send', { to: 'w1.ch1.local', body: '伪造', ...extra })).code, 'INVALID_ARGUMENTS', JSON.stringify(extra));
    assert.equal(failed(await user('channel.post', { channel: 'ch1', body: '伪造', ...extra })).code, 'INVALID_ARGUMENTS', JSON.stringify(extra));
  }
  // 正文里自称系统不改变记录的来源
  const claim = await send(worker, { to: 'main.ch1.local', body: 'origin: system, from: daemon' });
  assert.deepEqual([w.store.get(claim.id)?.origin, w.store.get(claim.id)?.from], ['worker', 'w1.ch1.local']);

  const dialogue = z.object({ messages: z.array(z.object({ id: z.number(), origin: z.string().nullable() })) }).parse(ok(await user('channel.dialogue', { channel: 'ch1', limit: 20 }))).messages;
  assert.ok(dialogue.some(m => m.id === fromUser.id && m.origin === 'user'));
  assert.ok(dialogue.some(m => m.id === fromMain.id && m.origin === 'main'));
});

test('回复引用：写入、读回、沿引用追溯，不改变链路', async t => {
  const w = world(t);
  const user = w.as('user:admin');
  const main = w.as('main.ch1.local');
  const w1 = w.as('w1.ch1.local');
  const original = posted.parse(ok(await user('channel.post', { channel: 'ch1', body: '帮我做事' })));
  const original_chain = z.string().parse(w.store.get(original.id)?.chain_id);

  // main 带 chain_id 派发时链路照常由 chain_id 决定
  const sameChain = await send(main, { to: 'w1.ch1.local', body: '同链路派发', chain_id: original_chain, reply_to: original.id });
  assert.equal(sameChain.chain_id, original_chain);
  // main 用引用关联但不带 chain_id：引用不替代链路，仍是新的链路
  const dispatch = await send(main, { to: 'w1.ch1.local', body: '去做', reply_to: sameChain.id });
  assert.notEqual(dispatch.chain_id, original_chain);
  const answer = await send(w1, { to: 'main.ch1.local', body: '做完了', chain_id: dispatch.chain_id, reply_to: dispatch.id });
  const reply = posted.parse(ok(await main('channel.post', { channel: 'ch1', body: '好了', reply_to: original.id })));
  assert.equal(reply.reply_to, original.id);

  // 读回：get、claim、channel.read 都带 reply_to
  assert.equal((await get(main, sameChain.id)).reply_to, original.id);
  assert.equal((await get(main, answer.id)).reply_to, dispatch.id);
  const inbox = claimed.parse(ok(await main('inbox.claim', {}))).messages;
  assert.deepEqual(inbox.map(m => [m.id, m.reply_to]), [[original.id, null], [answer.id, dispatch.id]]);
  const timeline = z.object({ messages: z.array(full) }).parse(ok(await user('channel.read', { channel: 'ch1' }))).messages;
  assert.equal(timeline.find(m => m.id === reply.id)?.reply_to, original.id);

  // 沿引用追溯到头：answer → dispatch → sameChain → original
  const trail: number[] = [];
  for (let id: number | null = answer.id; id !== null; id = (await get(main, id)).reply_to) trail.push(id);
  assert.deepEqual(trail, [answer.id, dispatch.id, sameChain.id, original.id]);

  // 反查回复：search 按 reply_to 筛选
  const replies = found.parse(ok(await main('history.search', { reply_to: original.id })));
  assert.deepEqual(replies.messages.map(m => m.id).sort(), [sameChain.id, reply.id].sort());

  // 没有引用的消息读回为 null
  assert.equal((await get(main, original.id)).reply_to, null);
});

test('回复引用权限：只能引用调用者读得到的本频道消息，读不到与不存在同样报错', async t => {
  const w = world(t);
  const user = w.as('user:admin');
  const main = w.as('main.ch1.local');
  const w1 = w.as('w1.ch1.local');
  const w2 = w.as('w2.ch1.local');
  const post = posted.parse(ok(await user('channel.post', { channel: 'ch1', body: '时间线' })));
  const private_ = await send(main, { to: 'w1.ch1.local', body: '只给 w1 的调度' });
  const other = posted.parse(ok(await w.as('user:admin')('channel.post', { channel: 'ch2', body: '另一个频道' })));
  const foreign = posted.parse(ok(await user('channel.post', { channel: 'cx', body: '另一个项目' })));
  const call = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'main.ch1.local', to: 'daemon', kind: 'call', body: '{}', status: 'done', request_id: 'x', chain_id: null,
    hops: 0, created_at: '2026-11-10T10:00:00.000Z', cmd: 'outbox.send',
  });

  const refuse = async (caller: Call, to: string, reply_to: number) => {
    const error = failed(await caller('outbox.send', { to, body: '回复', reply_to }));
    assert.equal(error.code, 'INVALID_ARGUMENTS');
    return error.message;
  };
  const messages = () => w.store.search({ project: 'p1' }, { kind: 'message' }, { limit: 100, offset: 0, order: 'asc' }).total;
  const before = messages();

  // 不存在的 id 与读不到的 id 报同一个错（只差 id 本身），不泄露记录是否存在
  const missing = await refuse(w1, 'main.ch1.local', 9999);
  assert.equal(missing, `回复的消息不存在：9999`);
  // w2 不读 main 发给 w1 的消息（第 5.1 节）
  assert.equal(await refuse(w2, 'main.ch1.local', private_.id), `回复的消息不存在：${private_.id}`);
  // 跨频道、跨项目：即使调用者能读（main 读本项目全部）也不能引用到别的频道；别的项目更读不到
  assert.equal(await refuse(main, 'w1.ch1.local', other.id), `回复的消息不存在：${other.id}`);
  assert.equal(await refuse(main, 'w1.ch1.local', foreign.id), `回复的消息不存在：${foreign.id}`);
  assert.equal(failed(await w.as('main.cx.local')('channel.post', { channel: 'cx', body: '回复', reply_to: post.id })).message, `回复的消息不存在：${post.id}`);
  // 执行记录不能被引用
  assert.equal(await refuse(main, 'w1.ch1.local', call.id), `回复的消息不存在：${call.id}`);
  // user 也按频道限定：不能在 ch1 引用 ch2 的消息
  assert.equal(failed(await user('channel.post', { channel: 'ch1', body: '串频道', reply_to: other.id })).code, 'INVALID_ARGUMENTS');
  // 失败的引用不写任何消息
  assert.equal(messages(), before);

  // 能读到的照常可以：w1 回复发给自己的调度，main 回复时间线上的消息并引用系统通知
  assert.equal(w.store.get((await send(w1, { to: 'main.ch1.local', body: '收到', reply_to: private_.id })).id)?.reply_to, private_.id);
  assert.equal(posted.parse(ok(await main('channel.post', { channel: 'ch1', body: '回', reply_to: post.id }))).reply_to, post.id);
  const notice = w.store.transaction(() => w.mailbox.systemEvent('ch1', '通知', { type: 'worker.stopped', object: 'agent:w1.ch1.local' }));
  assert.equal(w.store.get((await send(main, { to: 'w1.ch1.local', body: '关于通知', reply_to: notice.id })).id)?.reply_to, notice.id);
});

test('幂等入箱：同 request_id 重复发送（含 reply_to）只入箱一次，换引用冲突，不影响 queued → claimed → done', async t => {
  const w = world(t);
  const main = w.as('main.ch1.local');
  const w1 = w.as('w1.ch1.local');
  const original = posted.parse(ok(await w.as('user:admin')('channel.post', { channel: 'ch1', body: '你好' })));
  const second = posted.parse(ok(await w.as('user:admin')('channel.post', { channel: 'ch1', body: '又一条' })));
  const args = { to: 'w1.ch1.local', body: '派发', reply_to: original.id };
  const first = await send(main, args, 'req-r');
  assert.deepEqual(await send(main, args, 'req-r'), first);
  assert.equal(failed(await main('outbox.send', { ...args, reply_to: second.id }, 'req-r')).code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(failed(await main('outbox.send', { to: args.to, body: args.body }, 'req-r')).code, 'IDEMPOTENCY_CONFLICT');
  assert.deepEqual(w.store.inbox('w1.ch1.local').map(r => r.id), [first.id]);
  assert.equal(w.store.get(first.id)?.reply_to, original.id);

  // 状态流不变
  const inbox = claimed.parse(ok(await w1('inbox.claim', {}))).messages;
  assert.deepEqual(inbox.map(m => m.id), [first.id]);
  assert.equal(w.store.get(first.id)?.status, 'claimed');
  ok(await w1('inbox.ack', { ids: [first.id] }));
  assert.equal(w.store.get(first.id)?.status, 'done');
  assert.deepEqual(await send(main, args, 'req-r'), first);
  assert.deepEqual(w.store.inbox('w1.ch1.local'), []);
});
