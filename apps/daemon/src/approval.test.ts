import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { approvalPreview, sanitizeApprovalText, sanitizeApprovalValue, type ApprovalChange } from './approval.ts';
import { createAuth, openPasswords } from './auth.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { createTurns } from './runner.ts';
import { openStore } from './store.ts';
import { enlistAgent } from './worker.ts';
import { callAs, failed, ok } from './testing.ts';

const W1 = 'w1.ch1.local';
const W2 = 'w2.ch2.local';
const WX = 'wx.cx.local';
const MAIN = 'main.ch1.local';
const USER = 'user:admin';


const listed = z.object({
  approvals: z.array(z.object({
    id: z.number(), project: z.string(), channel: z.string(), from: z.string(), cmd: z.string(), target: z.string().nullable(),
    arguments: z.unknown(), risk: z.string(), reason: z.string(), cause_id: z.number().nullable(), created_at: z.string(),
  })),
});
const decided = z.object({ id: z.number(), decision: z.string(), released: z.array(z.number()), rule: z.object({ id: z.number() }).nullable() });

function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-approval-'));
  const store = openStore(join(dir, 'octopus.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const [id, project] of [['ch1', 'p1'], ['ch2', 'p1'], ['cx', 'p2']]) store.addChannel({ id, project, name: id, created_at: '2026-11-10T10:00:00.000Z' });
  for (const address of [W1, W2, WX]) enlistAgent(store, address);
  const turns = createTurns(store);
  const mailbox = createMailbox({ store, turns });
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox });
  const runs: { caller: string; host: string }[] = [];
  // 影响外部的测试 cmd，声明了确认原因；另一个没声明原因；还有一个会中断 Agent 的。
  daemon.register({
    name: 'test.exec', description: '影响外部', schema: z.strictObject({ host: z.string(), command: z.string() }), roles: ['user', 'main', 'worker'],
    risk: 'external', reason: '会修改 shop 库的数据', execute: ({ host }, { caller }) => { runs.push({ caller, host }); return { ran: runs.length }; },
  });
  daemon.register({ name: 'test.push', description: '影响外部，没声明原因', schema: z.strictObject({ host: z.string() }), roles: ['worker'], risk: 'external', execute: () => ({}) });
  daemon.register({ name: 'test.restart', description: '会中断 Agent', schema: z.strictObject({}), roles: ['main'], risk: 'interrupt', execute: () => ({ restarted: true }) });
  const changes: ApprovalChange[] = [];
  mailbox.onApproval(change => changes.push(change));
  const woken: string[] = [];
  store.events.onPublish(() => woken.push(...store.events.pendingRecipients()));
  const as = (caller: string, signal?: AbortSignal) => callAs(daemon.catalog, caller, signal);
  const user = as(USER);
  const pending = async () => listed.parse(ok(await user('approval.list', {}))).approvals;
  const reports = () => store.search({ project: 'p1' }, { kind: 'report' }, { limit: 100, offset: 0, order: 'asc' }).rows;
  return { dir, store, daemon, mailbox, turns, runs, changes, woken, as, user, pending, reports };
}

test('影响外部的 cmd：没有规则、没开自动执行时等确认，approval.list 跨项目列出，带原因和引出它的用户消息', async t => {
  const w = world(t);
  // 引出这次调用的用户消息：从 worker 这一轮的链路推出
  const post = z.object({ id: z.number(), chain_id: z.string() }).parse(ok(await w.user('channel.post', { channel: 'ch1', body: '把反馈标成已处理' })));
  w.turns.begin(W1, 1, [post.chain_id]);
  const first = w.as(W1)('test.exec', { host: 'orders.local', command: 'update' }, 'r1');
  const second = w.as(WX)('test.push', { host: 'site.local' });
  const list = await w.pending();
  assert.deepEqual(list.map(a => [a.project, a.channel, a.from, a.cmd, a.target, a.risk, a.reason, a.cause_id]), [
    ['p1', 'ch1', W1, 'test.exec', 'orders.local', 'external', '会修改 shop 库的数据', post.id],
    ['p2', 'cx', WX, 'test.push', 'site.local', 'external', '会影响外部，或者做了就不能撤销', null],
  ]);
  assert.deepEqual(list[0].arguments, { host: 'orders.local', command: 'update' });
  const row = w.store.get(list[0].id);
  assert.deepEqual([row?.state, row?.authorization, row?.target], ['waiting', null, 'orders.local']);
  assert.equal(w.runs.length, 0);
  // describe 里带风险级别；/ws 只推 id、状态、项目和频道
  assert.equal(z.object({ risk: z.string() }).parse(w.daemon.catalog.describe('test.exec', W1)).risk, 'external');
  assert.deepEqual(w.changes, [
    { id: list[0].id, state: 'waiting', project: 'p1', channel: 'ch1' },
    { id: list[1].id, state: 'waiting', project: 'p2', channel: 'cx' },
  ]);

  const once = decided.parse(ok(await w.user('approval.decide', { id: list[0].id, decision: 'once' }, 'd1')));
  assert.deepEqual([once.released, once.rule], [[list[0].id], null]);
  assert.deepEqual(ok(await first), { ran: 1 });
  const done = w.store.get(list[0].id);
  assert.deepEqual([done?.state, done?.authorization, done?.outcome], ['result', 'once', 'succeeded']);
  // approval.decide 的记录归到请求所在的频道
  const record = w.store.findCall(USER, 'approval.decide', 'd1');
  assert.deepEqual([record?.project, record?.channel], ['p1', 'ch1']);
  const [resolved] = w.reports();
  assert.deepEqual([resolved.to, resolved.status, resolved.channel, resolved.event_type, resolved.event_object], [MAIN, 'done', 'ch1', 'approval.resolved', `approval:${list[0].id}`]);
  assert.ok(z.object({ messages: z.array(z.object({ id: z.number() })) }).parse(ok(await w.user('channel.read', { channel: 'ch1' }))).messages.some(m => m.id === resolved.id));
  assert.deepEqual(w.store.inbox(MAIN).filter(m => m.id !== post.id), []);
  const [event] = w.store.events.pending(MAIN, 10);
  assert.equal(event.payload.decision, 'approved');
  assert.match(String(event.payload.body), /用户同意了 w1\.ch1\.local 的 test\.exec @ orders\.local/);
  assert.equal(resolved.body, '确认请求已处理');
  assert.ok(w.woken.includes(MAIN));
  assert.deepEqual(w.changes.at(-1), { id: list[0].id, state: 'executing', project: 'p1', channel: 'ch1' });
  // 同一 request_id 重试拿回原结果，不再执行，也不再等
  assert.deepEqual(ok(await w.as(W1)('test.exec', { host: 'orders.local', command: 'update' }, 'r1')), { ran: 1 });
  assert.equal(w.runs.length, 1);

  assert.equal((await w.pending()).length, 1);
  ok(await w.user('approval.decide', { id: list[1].id, decision: 'once' }));
  ok(await second);
});

test('拒绝：可带 note，随错误回给发起的 Agent 并记进执行记录；同 request_id 重试拿回同一个错误，不执行', async t => {
  const w = world(t);
  const call = w.as(W1)('test.exec', { host: 'orders.local', command: 'drop' }, 'r1');
  const [{ id }] = await w.pending();
  assert.equal(failed(await w.user('approval.decide', { id, decision: 'once', note: '不行' })).code, 'INVALID_ARGUMENTS');
  ok(await w.user('approval.decide', { id, decision: 'reject', note: '先备份再删' }));
  const error = failed(await call);
  assert.deepEqual(error, { code: 'FORBIDDEN', message: '用户拒绝了这次调用：先备份再删', note: '先备份再删' });
  const row = w.store.get(id);
  assert.deepEqual([row?.state, row?.outcome], ['result', 'rejected']);
  assert.equal(z.object({ error: z.object({ note: z.string() }) }).parse(JSON.parse(row?.body ?? '')).error.note, '先备份再删');
  assert.deepEqual(failed(await w.as(W1)('test.exec', { host: 'orders.local', command: 'drop' }, 'r1')), error);
  assert.equal(w.runs.length, 0);
  assert.match(String(w.store.events.pending(MAIN, 10)[0].payload.body), /用户拒绝了 .*说明：先备份再删/);
  assert.equal(w.changes.at(-1)?.state, 'rejected');
  // 已处理的不能再处理
  assert.match(failed(await w.user('approval.decide', { id, decision: 'reject' })).message, /不存在或已处理/);
  // 不带说明的拒绝
  const bare = w.as(W1)('test.exec', { host: 'orders.local', command: 'drop' });
  const [next] = await w.pending();
  ok(await w.user('approval.decide', { id: next.id, decision: 'reject' }));
  assert.deepEqual(failed(await bare), { code: 'FORBIDDEN', message: '用户拒绝了这次调用' });
});

test('同意项目内：保存本项目 cmd × 目标的规则，一并放行它覆盖的等待中请求；之后按规则执行并写明规则；撤销后恢复询问', async t => {
  const w = world(t);
  const a = w.as(W1)('test.exec', { host: 'orders.local', command: 'a' });
  const b = w.as(W2)('test.exec', { host: 'orders.local', command: 'b' });
  const other = w.as(W2)('test.exec', { host: 'web1.local', command: 'c' });
  const p2 = w.as(WX)('test.exec', { host: 'orders.local', command: 'd' });
  const list = await w.pending();
  const result = decided.parse(ok(await w.user('approval.decide', { id: list[0].id, decision: 'project' })));
  assert.deepEqual(result.released, [list[0].id, list[1].id]);
  await Promise.all([a, b].map(async p => ok(await p)));
  assert.deepEqual((await w.pending()).map(x => x.target), ['web1.local', 'orders.local']);
  assert.match(w.store.events.query('p1', undefined, 0, 30).map(r => r.payload.body).join('\n'), /按用户新保存的规则放行了 w2\.ch2\.local/);
  const rules = z.object({ rules: z.array(z.object({ id: z.number(), scope: z.string(), project: z.string().nullable(), cmd: z.string(), target_id: z.string().nullable(), created_from: z.number() })) });
  const [rule] = rules.parse(ok(await w.user('rule.list', {}))).rules;
  assert.deepEqual([rule.scope, rule.project, rule.cmd, rule.target_id, rule.created_from], ['project', 'p1', 'test.exec', 'orders.local', list[0].id]);

  // 之后同一项目、同一 cmd 和目标不再询问，参数不同也一样；记录写明放行它的规则
  ok(await w.as(W1)('test.exec', { host: 'orders.local', command: '任意参数' }, 'by-rule'));
  const row = w.store.findCall(W1, 'test.exec', 'by-rule');
  assert.equal(row?.authorization, 'rule');
  assert.deepEqual(JSON.parse(row?.body ?? '').rule, { id: rule.id, scope: 'project', project: 'p1', cmd: 'test.exec', target_id: 'orders.local' });
  assert.ok(rules.parse(ok(await w.user('rule.list', {}))).rules.length === 1);
  assert.notEqual(w.store.listRules()[0].last_used_at, null);

  ok(await w.user('rule.revoke', { id: rule.id }));
  assert.match(failed(await w.user('rule.revoke', { id: rule.id })).message, /规则不存在/);
  const again = w.as(W1)('test.exec', { host: 'orders.local', command: 'e' });
  assert.equal((await w.pending()).length, 3);
  // 始终同意：所有项目，放行 p2 里等待的同一 cmd × 目标
  const all = decided.parse(ok(await w.user('approval.decide', { id: (await w.pending()).at(-1)?.id, decision: 'all' })));
  assert.equal(all.released.length, 2);
  await Promise.all([p2, again].map(async p => ok(await p)));
  assert.equal(w.store.listRules()[0].scope, 'all');
  assert.equal(w.store.listRules()[0].project, null);
  ok(await w.user('approval.decide', { id: (await w.pending())[0].id, decision: 'reject' }));
  failed(await other);
});

test('自动执行：项目开了就不询问、只记录；会中断 Agent 的 cmd 仍询问，规则只按 cmd 匹配；user 自己的调用直接执行', async t => {
  const w = world(t);
  w.store.updateProject('p1', { auto_run: true });
  ok(await w.as(W1)('test.exec', { host: 'orders.local', command: 'x' }, 'auto'));
  assert.equal(w.store.findCall(W1, 'test.exec', 'auto')?.authorization, 'auto');
  // 别的项目不受影响
  const p2 = w.as(WX)('test.exec', { host: 'orders.local', command: 'y' });
  assert.equal((await w.pending()).length, 1);

  const restart = w.as(MAIN)('test.restart', {});
  const waiting = (await w.pending()).find(a => a.cmd === 'test.restart');
  assert.deepEqual([waiting?.target, waiting?.reason], [null, '会中断正在运行的 Agent']);
  ok(await w.user('approval.decide', { id: waiting?.id, decision: 'project' }));
  ok(await restart);
  assert.equal(w.store.listRules()[0].target_id, null);
  ok(await w.as(MAIN)('test.restart', {}, 'ruled'));
  assert.equal(w.store.findCall(MAIN, 'test.restart', 'ruled')?.authorization, 'rule');
  // main 自己发起的只收到调用结果，不另投事件
  assert.equal(w.reports().filter(r => r.event_type === 'approval.resolved').length, 0);

  ok(await w.user('test.exec', { host: 'orders.local', command: 'z' }, 'mine'));
  assert.equal(w.store.findCall(USER, 'test.exec', 'mine')?.authorization, 'direct');
  ok(await w.user('approval.decide', { id: (await w.pending())[0].id, decision: 'reject' }));
  failed(await p2);
});

test('打开自动执行：本项目等待中的普通请求一并放行（记 auto，继续执行），会中断 Agent 的仍等确认，别的项目不动', async t => {
  const w = world(t);
  const first = w.as(W1)('test.exec', { host: 'orders.local', command: 'x' }, 'a1');
  const restart = w.as(MAIN)('test.restart', {});
  const other = w.as(WX)('test.exec', { host: 'orders.local', command: 'y' });
  assert.equal((await w.pending()).length, 3);
  const released = w.store.transaction(() => {
    w.store.updateProject('p1', { auto_run: true });
    return w.mailbox.releaseAuto('p1');
  });
  released.after();
  assert.deepEqual(ok(await first), { ran: 1 });
  assert.equal(w.store.findCall(W1, 'test.exec', 'a1')?.authorization, 'auto');
  assert.deepEqual((await w.pending()).map(a => a.cmd).sort(), ['test.exec', 'test.restart']);
  assert.deepEqual((await w.pending()).map(a => a.project).sort(), ['p1', 'p2']);
  assert.equal(released.released.length, 1);
  assert.ok(w.store.events.pending(MAIN, 10).some(r => /项目打开了自动执行，放行了/.test(String(r.payload.body))));
  for (const a of await w.pending()) ok(await w.user('approval.decide', { id: a.id, decision: 'reject' }));
  failed(await restart);
  failed(await other);
});

test('等待中调用资格作废（这一轮结束）：记失效，不执行，告知 main；放行时已作废的也不执行', async t => {
  const w = world(t);
  const controller = new AbortController();
  const call = w.as(W1, controller.signal)('test.exec', { host: 'orders.local', command: 'x' }, 'lost');
  const [{ id }] = await w.pending();
  controller.abort();
  const error = failed(await call);
  assert.equal(error.code, 'FORBIDDEN');
  assert.deepEqual([w.store.get(id)?.state, w.store.get(id)?.outcome], ['result', 'expired']);
  assert.deepEqual(await w.pending(), []);
  assert.equal(w.changes.at(-1)?.state, 'expired');
  assert.deepEqual(failed(await w.as(W1)('test.exec', { host: 'orders.local', command: 'x' }, 'lost')), error);
  assert.match(failed(await w.user('approval.decide', { id, decision: 'once' })).message, /不存在或已处理/);
  // 失效同样作为系统事件投给请求所在频道的 main
  const [expired] = w.reports();
  assert.deepEqual([w.reports().length, expired.to, expired.channel, expired.event_type, expired.event_object], [1, MAIN, 'ch1', 'approval.resolved', `approval:${id}`]);
  assert.match(String(w.store.events.pending(MAIN, 10)[0].payload.body), /等待确认期间失效了/);
  assert.ok(w.woken.includes(MAIN));
  assert.equal(w.runs.length, 0);
});

test('重复、并发处理同一请求：只有一次生效，另一次报“不存在或已处理”；同 request_id 重试拿回同一结果；调用只执行一次', async t => {
  const w = world(t);
  const call = w.as(W1)('test.exec', { host: 'orders.local', command: 'x' }, 'r1');
  const [{ id }] = await w.pending();
  const results = await Promise.all([
    w.user('approval.decide', { id, decision: 'once' }, 'd1'),
    w.user('approval.decide', { id, decision: 'reject' }, 'd2'),
  ]);
  const won = results.findIndex(r => !('error' in r));
  assert.notEqual(won, -1);
  assert.match(failed(results[1 - won]).message, /不存在或已处理/);
  const outcome = await call;
  assert.equal(w.runs.length, won === 0 ? 1 : 0);
  assert.equal('error' in outcome, won === 1);
  // 再处理一次：报错；同一 request_id 重试：拿回第一次的结果
  assert.match(failed(await w.user('approval.decide', { id, decision: 'once' })).message, /不存在或已处理/);
  const key = won === 0 ? ['d1', 'once'] as const : ['d2', 'reject'] as const;
  assert.deepEqual(await w.user('approval.decide', { id, decision: key[1] }, key[0]), results[won]);
  assert.equal(w.store.listRules().length, 0);
  assert.equal(w.runs.length, won === 0 ? 1 : 0);
});

test('等待期间同 request_id 再调用：不另建请求、不另执行，放行后两次拿到同一结果；参数不同报冲突', async t => {
  const w = world(t);
  const args = { host: 'orders.local', command: 'x' };
  const first = w.as(W1)('test.exec', args, 'r1');
  assert.equal((await w.pending()).length, 1);
  const again = w.as(W1)('test.exec', args, 'r1');
  assert.equal(failed(await w.as(W1)('test.exec', { ...args, command: 'y' }, 'r1')).code, 'IDEMPOTENCY_CONFLICT');
  const list = await w.pending();
  assert.equal(list.length, 1);
  ok(await w.user('approval.decide', { id: list[0].id, decision: 'once' }));
  assert.deepEqual([ok(await first), ok(await again)], [{ ran: 1 }, { ran: 1 }]);
  assert.equal(w.runs.length, 1);
  assert.equal(w.store.search({ project: 'p1' }, { kind: 'call', cmd: 'test.exec' }, { limit: 100, offset: 0, order: 'asc' }).rows.length, 1);
});

// daemon 重启：同一个库上起新的 mailbox 和 daemon。旧进程里的调用随进程消失，不再有结果。
function reboot(w: ReturnType<typeof world>, { description = '影响外部' }: { description?: string } = {}) {
  const mailbox = createMailbox({ store: w.store, turns: createTurns(w.store) });
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(w.dir) }), mailbox });
  const runs: { caller: string; command: string }[] = [];
  daemon.register({
    name: 'test.exec', description, schema: z.strictObject({ host: z.string(), command: z.string() }), roles: ['user', 'main', 'worker'],
    risk: 'external', reason: '会修改 shop 库的数据', execute: ({ command }, { caller }) => { runs.push({ caller, command }); return { ran: runs.length }; },
  });
  daemon.register({ name: 'test.restart', description: '会中断 Agent', schema: z.strictObject({}), roles: ['main'], risk: 'interrupt', execute: () => ({ restarted: true }) });
  const changes: ApprovalChange[] = [];
  mailbox.onApproval(change => changes.push(change));
  const woken: string[] = [];
  w.store.events.onPublish(() => woken.push(...w.store.events.pendingRecipients()));
  const as = (caller: string) => callAs(daemon.catalog, caller);
  const user = as(USER);
  const pending = async () => listed.parse(ok(await user('approval.list', {}))).approvals;
  return { mailbox, daemon, runs, changes, woken, as, user, pending };
}
const resolvedOf = (w: ReturnType<typeof world>) => w.reports().filter(r => r.event_type === 'approval.resolved');
const STILL_WAITING = /还在等用户确认/;

test('daemon 重启：等待中的请求仍列出（原因、起因不变），原调用不再等待；重启前没处理时重试同 request_id 不执行，参数不同报冲突', async t => {
  const w = world(t);
  const post = z.object({ id: z.number(), chain_id: z.string() }).parse(ok(await w.user('channel.post', { channel: 'ch1', body: '改订单' })));
  w.turns.begin(W1, 1, [post.chain_id]);
  void w.as(W1)('test.exec', { host: 'orders.local', command: 'x' }, 'r1');
  const before = await w.pending();
  const r = reboot(w);
  const after = await r.pending();
  assert.deepEqual(after, before);
  assert.deepEqual([after[0].reason, after[0].cause_id, after[0].risk], ['会修改 shop 库的数据', post.id, 'external']);
  const retry = failed(await r.as(W1)('test.exec', { host: 'orders.local', command: 'x' }, 'r1'));
  assert.equal(retry.code, 'FORBIDDEN');
  assert.match(retry.message, STILL_WAITING);
  assert.equal(failed(await r.as(W1)('test.exec', { host: 'orders.local', command: 'y' }, 'r1')).code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await r.pending()).length, 1);
  assert.equal(r.runs.length + w.runs.length, 0);
  assert.equal(w.reports().length, 0);
});

test('daemon 重启后同意这次：不由 daemon 执行，记为已同意待重试并告知 main；发起者用同 request_id 重试执行一次（并发重试也只一次），参数不同报冲突', async t => {
  const w = world(t);
  const args = { host: 'orders.local', command: 'x' };
  void w.as(W1)('test.exec', args, 'r1');
  const [{ id }] = await w.pending();
  const r = reboot(w);
  const result = decided.parse(ok(await r.user('approval.decide', { id, decision: 'once' })));
  assert.deepEqual([result.released, result.rule], [[id], null]);
  // 没有执行，不再列出；/ws 推 approved
  assert.equal(r.runs.length, 0);
  assert.deepEqual(await r.pending(), []);
  assert.deepEqual(r.changes, [{ id, state: 'approved', project: 'p1', channel: 'ch1' }]);
  const row = w.store.get(id);
  assert.deepEqual([row?.state, row?.authorization, row?.outcome], ['waiting', 'once', null]);
  // 告知请求所在频道的 main，写明要发起者重试
  const [resolved] = resolvedOf(w);
  assert.deepEqual([resolved.to, resolved.channel, resolved.event_object], [MAIN, 'ch1', `approval:${id}`]);
  assert.match(String(w.store.events.pending(MAIN, 10)[0].payload.body), /用户同意了 w1\.ch1\.local 的 test\.exec @ orders\.local.*同一 request_id 和参数重试时执行一次/);
  assert.ok(r.woken.includes(MAIN));
  // 已处理的不能再处理
  assert.match(failed(await r.user('approval.decide', { id, decision: 'reject' })).message, /不存在或已处理/);
  // 参数不同：冲突，不执行
  assert.equal(failed(await r.as(W1)('test.exec', { ...args, command: 'y' }, 'r1')).code, 'IDEMPOTENCY_CONFLICT');
  // 并发重试只执行一次，都拿到同一结果
  const both = await Promise.all([r.as(W1)('test.exec', args, 'r1'), r.as(W1)('test.exec', args, 'r1')]);
  assert.deepEqual(both.map(ok), [{ ran: 1 }, { ran: 1 }]);
  assert.deepEqual(ok(await r.as(W1)('test.exec', args, 'r1')), { ran: 1 });
  assert.equal(r.runs.length, 1);
  const done = w.store.get(id);
  assert.deepEqual([done?.state, done?.authorization, done?.outcome], ['result', 'once', 'succeeded']);
  // 重试沿用原来那条记录，不另建
  assert.equal(w.store.search({ project: 'p1' }, { kind: 'call', cmd: 'test.exec' }, { limit: 100, offset: 0, order: 'asc' }).rows.length, 1);
  assert.equal(resolvedOf(w).length, 1);
});

test('daemon 重启后：main 自己发起的请求处理后也告知 main（那一轮已经没了）；同意后 main 重试执行', async t => {
  const w = world(t);
  void w.as(MAIN)('test.restart', {}, 'm1');
  const [{ id }] = await w.pending();
  const r = reboot(w);
  ok(await r.user('approval.decide', { id, decision: 'once' }));
  const [resolved] = resolvedOf(w);
  assert.deepEqual([resolved.to, resolved.event_object], [MAIN, `approval:${id}`]);
  assert.deepEqual(ok(await r.as(MAIN)('test.restart', {}, 'm1')), { restarted: true });
  assert.equal(w.store.get(id)?.outcome, 'succeeded');
});

test('daemon 重启后拒绝：带 note 告知 main；重试同 request_id 拿回拒绝错误，不执行', async t => {
  const w = world(t);
  void w.as(W1)('test.exec', { host: 'orders.local', command: 'drop' }, 'r1');
  const [{ id }] = await w.pending();
  const r = reboot(w);
  ok(await r.user('approval.decide', { id, decision: 'reject', note: '先备份' }));
  assert.deepEqual(failed(await r.as(W1)('test.exec', { host: 'orders.local', command: 'drop' }, 'r1')),
    { code: 'FORBIDDEN', message: '用户拒绝了这次调用：先备份', note: '先备份' });
  assert.equal(r.runs.length, 0);
  assert.deepEqual([w.store.get(id)?.outcome, r.changes.at(-1)?.state], ['rejected', 'rejected']);
  assert.match(String(w.store.events.pending(MAIN, 10)[0].payload.body), /用户拒绝了 .*说明：先备份/);
});

test('daemon 重启后长期同意：照常保存规则，一并放行覆盖的请求（重启前的待重试、重启后的继续执行）；重试时写明规则；之后按规则放行', async t => {
  const w = world(t);
  void w.as(W1)('test.exec', { host: 'orders.local', command: 'a' }, 'a');
  void w.as(W2)('test.exec', { host: 'orders.local', command: 'b' }, 'b');
  void w.as(WX)('test.exec', { host: 'orders.local', command: 'other-project' }, 'x');
  const [a, b, x] = await w.pending();
  const r = reboot(w);
  // 重启后新发起的一条，原调用还在等
  const live = r.as(W1)('test.exec', { host: 'orders.local', command: 'c' }, 'c');
  const all = await r.pending();
  assert.equal(all.length, 4);
  const result = decided.parse(ok(await r.user('approval.decide', { id: a.id, decision: 'project' })));
  assert.deepEqual(result.released, [a.id, b.id, all[3].id]);
  assert.deepEqual(ok(await live), { ran: 1 });
  assert.deepEqual((await r.pending()).map(p => p.id), [x.id]);
  const states = new Map(r.changes.map(c => [c.id, c.state]));
  assert.deepEqual([states.get(a.id), states.get(b.id), states.get(all[3].id)], ['approved', 'approved', 'executing']);
  ok(await r.as(W2)('test.exec', { host: 'orders.local', command: 'b' }, 'b'));
  const rule = w.store.listRules()[0];
  const row = w.store.get(b.id);
  assert.deepEqual([row?.authorization, row?.outcome], ['rule', 'succeeded']);
  assert.deepEqual(JSON.parse(row?.body ?? '').rule, { id: rule.id, scope: 'project', project: 'p1', cmd: 'test.exec', target_id: 'orders.local' });
  ok(await r.as(W1)('test.exec', { host: 'orders.local', command: 'new' }, 'new'));
  assert.equal(w.store.findCall(W1, 'test.exec', 'new')?.authorization, 'rule');
  assert.deepEqual(r.runs.map(run => run.command), ['c', 'b', 'new']);
});

test('daemon 重启后并发处理同一请求：只有一次生效，另一次报“不存在或已处理”', async t => {
  const w = world(t);
  void w.as(W1)('test.exec', { host: 'orders.local', command: 'x' }, 'r1');
  const [{ id }] = await w.pending();
  const r = reboot(w);
  const results = await Promise.all([
    r.user('approval.decide', { id, decision: 'once' }),
    r.user('approval.decide', { id, decision: 'reject' }),
  ]);
  const won = results.findIndex(x => !('error' in x));
  assert.notEqual(won, -1);
  assert.match(failed(results[1 - won]).message, /不存在或已处理/);
  assert.equal(w.store.get(id)?.authorization === 'once', won === 0);
  assert.equal(resolvedOf(w).length, 1);
});

test('daemon 重启前留下的请求在停止时作废：按发起者或频道，只动原调用已不在的；已同意待重试的同样作废，重试拿回作废错误', async t => {
  const w = world(t);
  void w.as(W1)('test.exec', { host: 'orders.local', command: 'a' }, 'a');
  void w.as(W1)('test.exec', { host: 'orders.local', command: 'b' }, 'b');
  void w.as(W2)('test.exec', { host: 'orders.local', command: 'c' }, 'c');
  const [a, b, c] = await w.pending();
  const r = reboot(w);
  ok(await r.user('approval.decide', { id: b.id, decision: 'once' }));
  const live = r.as(W1)('test.exec', { host: 'orders.local', command: 'd' }, 'd');
  w.store.transaction(() => r.mailbox.dropApprovals({ from: W1 }))();
  assert.deepEqual([w.store.get(a.id)?.outcome, w.store.get(b.id)?.outcome, w.store.get(c.id)?.outcome], ['expired', 'expired', null]);
  const voided = failed(await r.as(W1)('test.exec', { host: 'orders.local', command: 'b' }, 'b'));
  assert.deepEqual(voided, { code: 'FORBIDDEN', message: '发起者已停止，这次调用作废，没有执行' });
  // 还在等的请求不受影响，由它那一轮的令牌作废时失效
  assert.deepEqual((await r.pending()).map(p => p.id).slice(-1), [w.store.findCall(W1, 'test.exec', 'd')?.id]);
  w.store.transaction(() => r.mailbox.dropApprovals({ channel: 'ch2' }))();
  assert.equal(w.store.get(c.id)?.outcome, 'expired');
  assert.equal((await r.pending()).length, 1);
  assert.match(String(w.store.events.pending(MAIN, 10).find(x => x.payload.object === `approval:${a.id}`)?.payload.body), /因停止作废/);
  assert.deepEqual(r.changes.filter(x => x.state === 'expired').map(x => x.id), [a.id, b.id, c.id]);
  ok(await r.user('approval.decide', { id: (await r.pending())[0].id, decision: 'once' }));
  ok(await live);
  assert.deepEqual(r.runs.map(run => run.command), ['d']);
});

test('daemon 重启后同意，cmd 的说明改了：重试时照常执行一次，不比对 cmd 的内容；之前的版本留下的、没有 request_id 的等待中请求启动时记失效', async t => {
  const w = world(t);
  void w.as(W1)('test.exec', { host: 'orders.local', command: 'x' }, 'r1');
  void w.as(W2)('test.exec', { host: 'orders.local', command: 'no-id' });
  const [{ id }, bare] = await w.pending();
  // 上一版本写的等待中请求：body 里没有确认信息
  const old = w.store.insert({ project: 'p1', channel: 'ch1', from: W2, to: 'daemon', kind: 'call', body: JSON.stringify({ arguments: {} }), status: 'done',
    request_id: 'old', chain_id: null, hops: 0, created_at: '2026-11-10T10:00:00.000Z', cmd: 'test.exec', state: 'waiting' });
  const r = reboot(w, { description: '影响外部（新版本）' });
  assert.deepEqual([w.store.get(bare.id)?.outcome, w.store.get(old.id)?.outcome], ['expired', 'expired']);
  assert.deepEqual((await r.pending()).map(p => p.id), [id]);
  ok(await r.user('approval.decide', { id, decision: 'once' }));
  const done = ok(await r.as(W1)('test.exec', { host: 'orders.local', command: 'x' }, 'r1'));
  assert.equal(w.store.get(id)?.outcome, 'succeeded');
  assert.equal(r.runs.length, 1);
  // 之后按普通幂等回放，不再执行
  assert.deepEqual(ok(await r.as(W1)('test.exec', { host: 'orders.local', command: 'x' }, 'r1')), done);
  assert.equal(r.runs.length, 1);
});

test('目标是浏览器服务的请求：approval.list 带服务名，规则按 browser:<服务名> 匹配，不影响其他目标', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-approval-browser-'));
  const store = openStore(join(dir, 'octopus.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'ch1', created_at: '2026-11-10T10:00:00.000Z' });
  enlistAgent(store, W1);
  const mailbox = createMailbox({ store, turns: createTurns(store), resolveTarget: (_caller, _cmd, host) => host === 'chrome' ? { target_id: 'browser:chrome', credential: null } : undefined });
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox });
  daemon.register({ name: 'test.exec', description: '影响外部', schema: z.strictObject({ host: z.string() }), roles: ['worker'], risk: 'external', execute: ({ host }) => ({ host }) });
  const user = callAs(daemon.catalog, USER);
  const call = callAs(daemon.catalog, W1);
  const first = call('test.exec', { host: 'chrome' }, 'r1');
  const other = call('test.exec', { host: 'orders.local' }, 'r2');
  const list = z.object({ approvals: z.array(z.object({ id: z.number(), target: z.string().nullable(), browser: z.string().optional() })) }).parse(ok(await user('approval.list', {}))).approvals;
  assert.deepEqual(list.map(a => [a.target, a.browser]), [['chrome', 'chrome'], ['orders.local', undefined]]);
  ok(await user('approval.decide', { id: list[0].id, decision: 'project' }));
  assert.deepEqual(ok(await first), { host: 'chrome' });
  // 同一浏览器服务上不再询问；别的目标仍等确认
  assert.deepEqual(ok(await call('test.exec', { host: 'chrome' }, 'r3')), { host: 'chrome' });
  assert.deepEqual(z.object({ approvals: z.array(z.object({ target: z.string().nullable() })) }).parse(ok(await user('approval.list', {}))).approvals.map(a => a.target), ['orders.local']);
  const rules = z.object({ rules: z.array(z.object({ target_id: z.string().nullable(), target: z.string().nullable() })) }).parse(ok(await user('rule.list', {}))).rules;
  assert.deepEqual(rules.map(r => [r.target_id, r.target]), [['browser:chrome', 'chrome']]);
  ok(await user('approval.decide', { id: list[1].id, decision: 'reject' }));
  assert.equal(failed(await other).code, 'FORBIDDEN');
});

test('approval.list 返回脱敏后的 arguments、可读 preview 与来源，严禁泄露敏感字段与 URL 内嵌凭据', async t => {
  const w = world(t);
  w.daemon.register({
    name: 'test.http',
    description: '外部 HTTP 请求',
    schema: z.strictObject({
      host: z.string(),
      method: z.string(),
      url: z.string(),
      token: z.string(),
      password: z.string(),
      api_key: z.string(),
      authorization: z.string(),
      secret: z.string(),
      key: z.string(),
      headers: z.record(z.string(), z.string()),
    }),
    roles: ['worker'],
    risk: 'external',
    reason: '会向外部接口提交数据',
    execute: () => ({ ok: true }),
  });
  const pendingExec = w.as(W1)('test.exec', {
    host: 'orders.local',
    command: 'curl -H "Authorization: Bearer super-secret-jwt" https://alice:s3cr3t@api.example.com/v1/deploy?token=tok123',
  }, 'req-san-1');
  const pendingHttp = w.as(W1)('test.http', {
    host: 'shop-api',
    method: 'post',
    url: 'https://ops:top-secret-pw@shop.example.com/orders',
    token: 'tok-raw-value',
    password: 'pw-raw-value',
    api_key: 'sk-raw-api-key-999',
    authorization: 'Bearer raw-auth-header',
    secret: 'sec-raw-value',
    key: 'key-raw-value',
    headers: { 'x-api-key': 'hdr-key-raw', 'content-type': 'application/json' },
  }, 'req-san-2');

  const rawList = z.object({
    approvals: z.array(z.object({
      id: z.number(),
      project: z.string(),
      channel: z.string(),
      cmd: z.string(),
      target: z.string().nullable(),
      arguments: z.record(z.string(), z.unknown()),
      preview: z.string().optional(),
      reason: z.string(),
    })),
  }).parse(ok(await w.user('approval.list', {}))).approvals;

  assert.equal(rawList.length, 2);
  const [execItem, httpItem] = rawList;
  assert.equal(execItem.reason, '会修改 shop 库的数据');
  assert.equal(execItem.project, 'p1');
  assert.equal(execItem.channel, 'ch1');
  assert.ok(execItem.preview?.includes('https://[REDACTED]@api.example.com/v1/deploy'));
  assert.ok(execItem.preview?.includes('Authorization: [REDACTED]'));
  assert.ok(execItem.preview?.includes('token=[REDACTED]'));

  assert.equal(httpItem.reason, '会向外部接口提交数据');
  assert.equal(httpItem.preview, 'POST https://[REDACTED]@shop.example.com/orders');
  assert.equal(httpItem.arguments.token, '[REDACTED]');
  assert.equal(httpItem.arguments.password, '[REDACTED]');
  assert.equal(httpItem.arguments.api_key, '[REDACTED]');
  assert.equal(httpItem.arguments.authorization, '[REDACTED]');
  assert.equal(httpItem.arguments.secret, '[REDACTED]');
  assert.equal(httpItem.arguments.key, '[REDACTED]');
  assert.deepEqual(httpItem.arguments.headers, { 'x-api-key': '[REDACTED]', 'content-type': 'application/json' });

  const serialized = JSON.stringify(rawList);
  for (const leaked of ['super-secret-jwt', 's3cr3t', 'tok123', 'top-secret-pw', 'tok-raw-value', 'pw-raw-value', 'sk-raw-api-key-999', 'raw-auth-header', 'sec-raw-value', 'key-raw-value', 'hdr-key-raw']) {
    assert.ok(!serialized.includes(leaked), `sensitive value leaked in approval.list: ${leaked}`);
  }

  ok(await w.user('approval.decide', { id: execItem.id, decision: 'reject' }));
  ok(await w.user('approval.decide', { id: httpItem.id, decision: 'reject' }));
  assert.equal(failed(await pendingExec).code, 'FORBIDDEN');
  assert.equal(failed(await pendingHttp).code, 'FORBIDDEN');
});

test('P0-1 & P1-2：审批脱敏覆盖空用户名 URL、请求头/Cookie/驼峰键、保留后续 query 参数、环检测与 channel.read(view=chat) 脱敏', async t => {
  // 1) URL 空用户名密码、query 保留后续参数、Cookie/Header/--flag/PGPASSWORD
  assert.equal(sanitizeApprovalText('redis://:myPass@127.0.0.1:6379/0'), 'redis://[REDACTED]@127.0.0.1:6379/0');
  assert.equal(sanitizeApprovalText('https://:pat_tok@api.example.com/v1'), 'https://[REDACTED]@api.example.com/v1');
  assert.equal(
    sanitizeApprovalText('https://api.example.com/delete?token=sec_123&drop_all=true'),
    'https://api.example.com/delete?token=[REDACTED]&drop_all=true',
  );
  assert.equal(
    sanitizeApprovalText('curl -H "Cookie: sid=abc123; csrf=def456" -H "x-auth-token: tok_999" -H "proxy-authorization: Basic dXNlcjpwYXNz" --password=cli_pw https://example.com'),
    'curl -H "Cookie: [REDACTED]" -H "x-auth-token: [REDACTED]" -H "proxy-authorization: [REDACTED]" --password=[REDACTED] https://example.com',
  );
  assert.equal(
    sanitizeApprovalText('PGPASSWORD=pg_secret_val psql -h localhost -U app'),
    'PGPASSWORD=[REDACTED] psql -h localhost -U app',
  );
  assert.equal(
    sanitizeApprovalText('Set-Cookie: session=top_secret; HttpOnly; Path=/'),
    'Set-Cookie: [REDACTED]',
  );

  // 2) 键名脱敏覆盖驼峰、扩展头、后缀，不误伤 max_tokens / page_token / dedupe_key
  const sanitizedObj = sanitizeApprovalValue({
    accessToken: 'at-1',
    refreshToken: 'rt-1',
    idToken: 'it-1',
    clientSecret: 'cs-1',
    privateKey: 'pk-1',
    authToken: 'aut-1',
    'x-auth-token': 'xat-1',
    'proxy-authorization': 'pa-1',
    pgpassword: 'pg-1',
    db_password: 'dbp-1',
    user_secret: 'us-1',
    service_api_key: 'sak-1',
    max_tokens: 4096,
    page_token: 'next-page-2',
    dedupe_key: 'evt-123',
  }) as Record<string, unknown>;
  for (const k of ['accessToken', 'refreshToken', 'idToken', 'clientSecret', 'privateKey', 'authToken', 'x-auth-token', 'proxy-authorization', 'pgpassword', 'db_password', 'user_secret', 'service_api_key']) {
    assert.equal(sanitizedObj[k], '[REDACTED]', `key ${k} should be redacted`);
  }
  assert.equal(sanitizedObj.max_tokens, 4096);
  assert.equal(sanitizedObj.page_token, 'next-page-2');
  assert.equal(sanitizedObj.dedupe_key, 'evt-123');

  // 3) P1-2：祖先环检测与非环共享对象；approvalPreview 直调循环引用且含敏感词不崩不泄密
  const shared = { note: 'ok' };
  const cyclic: Record<string, unknown> = { a: shared, b: shared, accessToken: 'cyclic-secret' };
  cyclic.self = cyclic;
  const safeCyclic = sanitizeApprovalValue(cyclic) as Record<string, unknown>;
  assert.deepEqual(safeCyclic.a, { note: 'ok' });
  assert.deepEqual(safeCyclic.b, { note: 'ok' });
  assert.equal(safeCyclic.self, '[CIRCULAR]');
  assert.equal(safeCyclic.accessToken, '[REDACTED]');
  const previewCyclic = approvalPreview(cyclic);
  assert.ok(previewCyclic && previewCyclic.includes('[CIRCULAR]') && !previewCyclic.includes('cyclic-secret'));

  // 4) channel.read(view='chat') 输出脱敏且不改库内原始参数
  const w = world(t);
  let executedArgs: { url: string; accessToken: string; max_tokens: number } | undefined;
  w.daemon.register({
    name: 'http.request',
    description: '发送 HTTP 请求',
    schema: z.object({ url: z.string(), accessToken: z.string(), max_tokens: z.number() }),
    roles: ['worker'],
    risk: 'external',
    reason: '会调用外部接口',
    execute(args: { url: string; accessToken: string; max_tokens: number }) {
      executedArgs = args;
      return { ok: true };
    },
  });

  const pending = w.as(W1)('http.request', {
    url: 'https://:pat_live_999@api.example.com/run?token=q_sec_888&drop_all=true',
    accessToken: 'at_live_777',
    max_tokens: 128,
  });
  const list = listed.parse(ok(await w.user('approval.list', {})));
  assert.equal(list.approvals.length, 1);

  const chatRead = ok(await w.user('channel.read', { channel: 'ch1', view: 'chat' })) as {
    messages: Array<{ id: number; kind: string; arguments?: Record<string, unknown>; preview?: string }>;
  };
  const chatJson = JSON.stringify(chatRead);
  for (const leaked of ['pat_live_999', 'q_sec_888', 'at_live_777']) {
    assert.ok(!chatJson.includes(leaked), `channel.read(view=chat) leaked ${leaked}`);
  }
  const callMsg = chatRead.messages.find(m => m.id === list.approvals[0].id);
  assert.ok(callMsg);
  assert.equal(callMsg.arguments?.accessToken, '[REDACTED]');
  assert.equal(callMsg.arguments?.max_tokens, 128);
  assert.equal(callMsg.preview, 'https://[REDACTED]@api.example.com/run?token=[REDACTED]&drop_all=true');

  // 审批放行后，实际执行仍收到库内原始未脱敏参数
  ok(await w.user('approval.decide', { id: list.approvals[0].id, decision: 'once' }));
  ok(await pending);
  assert.ok(executedArgs);
  assert.equal(executedArgs.accessToken, 'at_live_777');
  assert.equal(executedArgs.url, 'https://:pat_live_999@api.example.com/run?token=q_sec_888&drop_all=true');
});
