import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { z } from 'zod';
import { createAuth, openPasswords } from './auth.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { NODE_ACCESS_GET, nodeTokenViewSchema, registerNodeTokenCmds, TOKEN_ISSUE } from './node-tokens.ts';
import { openStore } from './store.ts';
import { callAs, failed, ok } from './testing.ts';

test('账号令牌只向用户签发原值，授权范围可修改和撤销，删除服务后同名重建不继承', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-node-tokens-'));
  const path = join(dir, 'state.sqlite');
  const store = openStore(path);
  const db = new DatabaseSync(path, { readOnly: true });
  t.after(() => { db.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });

  const created_at = '2026-11-21T00:00:00.000Z';
  store.addProject({ id: 'octopus', name: 'Octopus', kind: 'internal', auto_run: true, created_at });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'default', created_at });
  const service = { name: 'test', credential: null, kind: 'connector' as const, connector: 'http', config: {}, created_at, updated_at: created_at };
  store.addApp(service);

  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox: createMailbox({ store }) });
  registerNodeTokenCmds(daemon.register, store);
  const user = callAs(daemon.catalog, 'user:admin');
  const main = callAs(daemon.catalog, 'main.ch1.local');
  const tokenResult = z.strictObject({ token: nodeTokenViewSchema });
  const listResult = z.strictObject({ tokens: z.array(nodeTokenViewSchema) });
  const scope = { projects: ['p1'], connectors: ['browser'], apps: ['test'] };
  const args = { label: '本地测试', scope };

  assert.equal(failed(await main(TOKEN_ISSUE, args)).code, 'NOT_FOUND');
  assert.equal(failed(await user(TOKEN_ISSUE, { ...args, scope: { ...scope, projects: ['octopus'] } })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user(TOKEN_ISSUE, { ...args, scope: { projects: [], connectors: [], apps: [] } })).code, 'INVALID_ARGUMENTS');
  const { token, key } = tokenResult.extend({ key: z.string() }).parse(ok(await user(TOKEN_ISSUE, args, 'issue-1')));
  assert.deepEqual(store.nodeTokens.verify(key), token);
  assert.deepEqual(tokenResult.parse(ok(await user(TOKEN_ISSUE, args, 'issue-1'))), { token });
  assert.deepEqual(listResult.parse(ok(await user('account.token_list', {}))).tokens, [token]);
  const row = db.prepare('SELECT key_hash FROM node_tokens WHERE id = ?').get(token.id);
  assert.equal(row?.key_hash, createHash('sha256').update(key).digest('hex'));
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM messages').all()).includes(key), false);

  const newScope = { ...scope, projects: [] };
  assert.deepEqual(tokenResult.parse(ok(await user('account.token_update', { id: token.id, scope: newScope }))).token.scope, newScope);
  store.deleteApp(service.name);
  store.addApp(service);
  assert.deepEqual(store.nodeTokens.verify(key)?.scope, { ...newScope, apps: [] });
  assert.equal(failed(await user('account.token_update', { id: token.id, scope: { ...newScope, apps: ['missing'] } })).code, 'INVALID_ARGUMENTS');

  const revoked = tokenResult.parse(ok(await user('account.token_revoke', { id: token.id }))).token;
  assert.ok(revoked.revoked_at);
  assert.equal(store.nodeTokens.verify(key), null);
  assert.equal(failed(await user('account.token_update', { id: token.id, scope: newScope })).code, 'INVALID_ARGUMENTS');

  let accessChanges = 0;
  store.nodeTokens.onAccessChange(() => { accessChanges++; });
  assert.deepEqual(ok(await user(NODE_ACCESS_GET, {})), { enabled: false });
  assert.equal(failed(await main(NODE_ACCESS_GET, {})).code, 'NOT_FOUND');
  assert.equal(failed(await main('account.node_access_update', { enabled: true })).code, 'NOT_FOUND');
  assert.equal(failed(await user(NODE_ACCESS_GET, { extra: true })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await user('account.node_access_update', { enabled: true, extra: true })).code, 'INVALID_ARGUMENTS');
  assert.deepEqual(ok(await user('account.node_access_update', { enabled: true })), { enabled: true });
  assert.deepEqual(ok(await user(NODE_ACCESS_GET, {})), { enabled: true });
  assert.equal(accessChanges, 1);
  assert.deepEqual(ok(await user('account.node_access_update', { enabled: false })), { enabled: false });
  assert.deepEqual(ok(await user(NODE_ACCESS_GET, {})), { enabled: false });
  assert.equal(accessChanges, 2);
});
