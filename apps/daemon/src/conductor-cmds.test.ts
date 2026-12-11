import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { type ExecuteResult } from '@octopus/catalog';
import { createAuth, openPasswords } from './auth.ts';
import { openConductorAuth } from './conductor-auth.ts';
import { registerGrantTokenCmds } from './conductor-cmds.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from './store.ts';
import { callAs, failed, ok } from './testing.ts';

const grantSchema = z.object({ id: z.string(), node_id: z.string(), name: z.string(), created_at: z.string(), last_used_at: z.string().nullable(), revoked_at: z.string().nullable() });
const issuedSchema = z.object({ grant: grantSchema, token: z.string() });
const revokedSchema = z.object({ grant: grantSchema });
const listedSchema = z.object({ grants: z.array(grantSchema) });


// 角色过滤按 daemon 的真实判断；不建频道，调用者在 cmd 资格之外不涉及频道范围。
function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-conductor-cmds-'));
  const db = join(dir, 'octopus.sqlite');
  const store = openStore(db);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'default', created_at: '2026-11-10T00:00:00.000Z' });
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox: createMailbox({ store }) });
  const auth = openConductorAuth(join(dir, 'grants'));
  registerGrantTokenCmds(daemon.register, auth);
  const as = (caller: string) => callAs(daemon.catalog, caller);
  return { dir, daemon, auth, store, db, as, user: as('user:admin') };
}

test('user 签发、列出、撤销；token 原值只在签发这次出现，list 和撤销结果都不含 token 和哈希', async t => {
  const w = world(t);
  const issued = issuedSchema.parse(ok(await w.user('token.grant_issue', { node_id: 'node-a', name: '甲节点' })));
  const grant = issued.grant;
  assert.match(issued.token, /^ocn_/);
  assert.deepEqual([grant.node_id, grant.name, grant.revoked_at, grant.last_used_at], ['node-a', '甲节点', null, null]);
  assert.ok(w.auth.verify(issued.token, 'node-a'));
  const list = listedSchema.parse(ok(await w.user('token.grant_list', {})));
  assert.equal(list.grants.length, 1);
  assert.equal(JSON.stringify(list).includes(issued.token), false);
  assert.equal(JSON.stringify(list).includes('token_hash'), false);
  const revoked = revokedSchema.parse(ok(await w.user('token.grant_revoke', { id: grant.id }))).grant;
  assert.ok(revoked.revoked_at);
  assert.equal(w.auth.verify(issued.token, 'node-a'), null);
  assert.equal(listedSchema.parse(ok(await w.user('token.grant_list', {}))).grants[0]?.node_id, 'node-a');
});

test('撤销不存在的授权报 INVALID_ARGUMENTS', async t => {
  const w = world(t);
  assert.equal(failed(await w.user('token.grant_revoke', { id: 'grant_missing' })).code, 'INVALID_ARGUMENTS');
});

test('输入严格校验，未知字段和非法取值都报 INVALID_ARGUMENTS', async t => {
  const w = world(t);
  assert.equal(failed(await w.user('token.grant_issue', { node_id: 'node-a', name: '甲', extra: 1 })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.user('token.grant_issue', { node_id: 'node a', name: '甲' })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.user('token.grant_issue', { node_id: 'node-a', name: '' })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.user('token.grant_revoke', { id: 'grant_1', token: 'x' })).code, 'INVALID_ARGUMENTS');
});

test('Agent 角色看不到这三条 cmd：discover 不列、describe 与 execute 都返回 404', async t => {
  const w = world(t);
  for (const caller of ['main.ch1.local', 'w1.ch1.local', 'chat.ch1.local']) {
    assert.deepEqual(w.daemon.catalog.discover({ query: 'token.grant_' }, caller).cmds, []);
    const described = w.daemon.catalog.describe('token.grant_list', caller);
    assert.ok('error' in described);
    assert.equal(described.error.code, 'NOT_FOUND');
    for (const [name, args] of [['token.grant_issue', {}], ['token.grant_list', {}], ['token.grant_revoke', { id: 'grant_1' }]] as const) {
      assert.equal(failed(await w.daemon.catalog.execute({ name, arguments: args }, caller)).code, 'NOT_FOUND');
    }
  }
  const user = w.daemon.catalog.discover({ query: 'token.grant_' }, 'user:admin');
  assert.deepEqual(user.cmds.map(item => item.name).sort(), ['token.grant_issue', 'token.grant_list', 'token.grant_revoke']);
});

test('token 原值不落库：执行记录的 body 和 replay 列都没有，Agent 查记录也查不到；同 request_id 重试不再签发，也拿不回原值', async t => {
  const w = world(t);
  const args = { node_id: 'node-a', name: '甲节点' };
  const first = w.user('token.grant_issue', args, 'rid-issue');
  const duplicate = w.user('token.grant_issue', args, 'rid-issue');
  const issued = issuedSchema.parse(ok(await first));
  const tokenLess = z.strictObject({ grant: z.strictObject({ id: z.string(), node_id: z.string(), name: z.string() }) });
  assert.equal(tokenLess.parse(ok(await duplicate)).grant.id, issued.grant.id);

  // 执行记录只有授权摘要
  const record = w.store.findCall('user:admin', 'token.grant_issue', 'rid-issue');
  assert.ok(record);
  assert.equal(record.replay, null);
  assert.equal(record.outcome, 'succeeded');
  assert.deepEqual(z.object({ result: tokenLess }).parse(JSON.parse(record.body)).result, { grant: { id: issued.grant.id, node_id: 'node-a', name: '甲节点' } });
  // 直接查库：messages 表的任何列都没有原值
  const raw = new DatabaseSync(w.db, { readOnly: true });
  t.after(() => raw.close());
  const rows = raw.prepare('SELECT * FROM messages').all();
  assert.ok(rows.length > 0);
  assert.equal(JSON.stringify(rows).includes(issued.token), false);
  // 也不按哈希以外的形式存进授权文件
  assert.equal(readFileSync(join(w.dir, 'grants', 'conductor-grants.json'), 'utf8').includes(issued.token), false);

  // Agent 经 history.search/get 读不到这条记录（不归属任何项目），更读不到原值
  const main = w.as('main.ch1.local');
  const searched = z.object({ messages: z.array(z.object({ id: z.number() })), total: z.number() }).parse(ok(await main('history.search', { cmd: 'token.grant_issue' })));
  assert.equal(searched.total, 0);
  assert.equal(failed(await main('history.get', { id: record.id })).code, 'INVALID_ARGUMENTS');

  // 同 request_id 重试：同一条授权，不含 token，不签发第二枚
  const retried = tokenLess.parse(ok(await w.user('token.grant_issue', { node_id: 'node-a', name: '甲节点' }, 'rid-issue')));
  assert.equal(retried.grant.id, issued.grant.id);
  assert.equal(w.auth.list().length, 1);
  assert.ok(w.auth.verify(issued.token, 'node-a'), '原 token 仍有效');
  // 换参数仍是幂等冲突
  assert.equal(failed(await w.user('token.grant_issue', { node_id: 'node-b', name: '乙' }, 'rid-issue')).code, 'IDEMPOTENCY_CONFLICT');
  // 不带 request_id 每次都是新的一枚
  ok(await w.user('token.grant_issue', { node_id: 'node-a', name: '甲节点' }));
  assert.equal(w.auth.list().length, 2);
  const after = raw.prepare('SELECT * FROM messages').all();
  assert.equal(JSON.stringify(after).includes('ocn_'), false);
});
