import assert from 'node:assert/strict';
import test from 'node:test';
import type { Register } from './index.ts';
import { registerSystemCmds } from './system-cmds.ts';

test('system.health 只给 user，不收参数，返回 daemon 的版本和启动时间', () => {
  const names: string[] = [];
  const add: Register = command => {
    names.push(command.name);
    assert.deepEqual(command.roles, ['user']);
    assert.equal(command.risk, 'read');
    assert.equal(command.schema.safeParse({ extra: 1 }).success, false);
    assert.deepEqual(command.execute(command.schema.parse({}), { caller: 'user:admin' }), { daemon: { version: 'octopus:2', started_at: '2026-11-11T00:00:00.000Z' } });
  };
  registerSystemCmds(add, { version: 'octopus:2', started_at: '2026-11-11T00:00:00.000Z' });
  assert.deepEqual(names, ['system.health']);
});
