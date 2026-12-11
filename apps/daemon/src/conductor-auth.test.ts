import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConductorAuth } from './conductor-auth.ts';

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-conductor-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'state');
}

test('token 原值只在签发时返回，list、文件、错误里都没有', t => {
  const dir = tempDir(t);
  const auth = openConductorAuth(dir);
  const { grant, token } = auth.issue({ nodeId: 'node-a', name: '甲节点' });
  assert.match(token, /^ocn_/);
  assert.ok(!JSON.stringify(auth.list()).includes(token));
  assert.ok(!JSON.stringify(grant).includes('token_hash'));
  const raw = readFileSync(join(dir, 'conductor-grants.json'), 'utf8');
  assert.ok(!raw.includes(token));
  assert.ok(raw.includes('token_hash'));
  assert.throws(() => auth.issue({ nodeId: `bad ${token}`, name: 'x' }), error => !String(error).includes(token));
  assert.throws(() => auth.revoke(token), error => !String(error).includes(token));
});

test('验证绑定 nodeId，随机 token 与不匹配的节点被拒绝', t => {
  const auth = openConductorAuth(tempDir(t));
  const a = auth.issue({ nodeId: 'node-a', name: 'A' });
  const b = auth.issue({ nodeId: 'node-b', name: 'B' });
  assert.equal(auth.verify(a.token, 'node-a')?.id, a.grant.id);
  assert.equal(auth.verify(a.token, 'node-b'), null);
  assert.equal(auth.verify(b.token, 'node-a'), null);
  assert.equal(auth.verify('ocn_random', 'node-a'), null);
  assert.equal(auth.verify('', 'node-a'), null);
});

test('撤销立即失效，同节点的新授权不受影响，记录保留撤销时间', t => {
  const auth = openConductorAuth(tempDir(t));
  const old = auth.issue({ nodeId: 'node-a', name: '旧' });
  const next = auth.issue({ nodeId: 'node-a', name: '新' });
  assert.ok(auth.revoke(old.grant.id).revoked_at);
  assert.equal(auth.verify(old.token, 'node-a'), null);
  assert.equal(auth.verify(next.token, 'node-a')?.id, next.grant.id);
  assert.notEqual(old.grant.id, next.grant.id);
  assert.equal(auth.list().find(g => g.id === old.grant.id)?.node_id, 'node-a');
  assert.throws(() => auth.revoke('grant_missing'));
});

test('验证成功记录最近使用，失败不记录', t => {
  const auth = openConductorAuth(tempDir(t));
  const { grant, token } = auth.issue({ nodeId: 'node-a', name: 'A' });
  assert.equal(grant.last_used_at, null);
  auth.verify(token, 'node-b');
  assert.equal(auth.list()[0]?.last_used_at, null);
  auth.verify(token, 'node-a');
  assert.ok(auth.list()[0]?.last_used_at);
});

test('重建后仍可验证，目录 700、文件 600', t => {
  const dir = tempDir(t);
  const { token } = openConductorAuth(dir).issue({ nodeId: 'node-a', name: 'A' });
  const reopened = openConductorAuth(dir);
  assert.ok(reopened.verify(token, 'node-a'));
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, 'conductor-grants.json')).mode & 0o777, 0o600);
});

test('连续签发和撤销不丢记录', t => {
  const auth = openConductorAuth(tempDir(t));
  const issued = Array.from({ length: 30 }, (_, i) => auth.issue({ nodeId: `node-${i % 3}`, name: `n${i}` }));
  assert.equal(auth.list().length, 30);
  issued.filter((_, i) => i % 2 === 0).forEach(item => auth.revoke(item.grant.id));
  const list = auth.list();
  assert.equal(list.length, 30);
  assert.equal(list.filter(g => g.revoked_at).length, 15);
  issued.forEach((item, i) => assert.equal(Boolean(auth.verify(item.token, `node-${i % 3}`)), i % 2 === 1));
});

test('nodeId 与名称在边界校验', t => {
  const auth = openConductorAuth(tempDir(t));
  assert.throws(() => auth.issue({ nodeId: '', name: 'A' }));
  assert.throws(() => auth.issue({ nodeId: 'a b', name: 'A' }));
  assert.throws(() => auth.issue({ nodeId: 'node-a', name: '  ' }));
  assert.equal(auth.list().length, 0);
});
