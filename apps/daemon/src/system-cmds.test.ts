import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_MAX_UPLOAD_BYTES } from './artifact.ts';
import type { Register } from './index.ts';
import { openStore } from './store.ts';
import { registerSystemCmds } from './system-cmds.ts';

test('system.health 只给 user，不收参数，返回 daemon 版本、启动时间和默认上传上限', () => {
  const names: string[] = [];
  const add: Register = command => {
    names.push(command.name);
    assert.deepEqual(command.roles, ['user']);
    assert.equal(command.risk, 'read');
    assert.equal(command.schema.safeParse({ extra: 1 }).success, false);
    assert.deepEqual(command.execute(command.schema.parse({}), { caller: 'user:admin' }), {
      daemon: { version: 'octopus:2', started_at: '2026-11-11T00:00:00.000Z' },
      max_upload_bytes: DEFAULT_MAX_UPLOAD_BYTES,
      upload_limit: { max_bytes: DEFAULT_MAX_UPLOAD_BYTES, min_mb: 1, max_mb: 1024, default_mb: 100 },
    });
  };
  registerSystemCmds(add, { version: 'octopus:2', started_at: '2026-11-11T00:00:00.000Z' });
  assert.deepEqual(names, ['system.health']);
});

test('system.config_update 仅 user 可用，校验 1–1024 MiB 范围并持久化到 store', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const cmds = new Map<string, Parameters<Register>[0]>();
  const changed: number[] = [];
  registerSystemCmds(
    cmd => { cmds.set(cmd.name, cmd); },
    { version: null, started_at: '2026-11-11T00:00:00.000Z' },
    { store, onConfigChanged: ({ max_upload_bytes }) => changed.push(max_upload_bytes) },
  );
  assert.deepEqual([...cmds.keys()], ['system.health', 'system.config_update']);
  const update = cmds.get('system.config_update')!;
  const health = cmds.get('system.health')!;
  assert.deepEqual(update.roles, ['user']);
  assert.equal(update.risk, 'internal');
  for (const bad of [{}, { max_upload_mb: 0 }, { max_upload_mb: 1025 }, { max_upload_mb: 12.5 }, { max_upload_mb: '50' }, { max_upload_mb: 50, extra: 1 }]) {
    assert.equal(update.schema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  const updated = update.execute(update.schema.parse({ max_upload_mb: 256 }), { caller: 'user:admin' });
  assert.deepEqual(updated, {
    max_upload_bytes: 256 * 1024 * 1024,
    upload_limit: { max_bytes: 256 * 1024 * 1024, min_mb: 1, max_mb: 1024, default_mb: 100 },
  });
  assert.deepEqual(changed, [256 * 1024 * 1024]);
  assert.deepEqual(health.execute(health.schema.parse({}), { caller: 'user:admin' }), {
    daemon: { version: null, started_at: '2026-11-11T00:00:00.000Z' },
    max_upload_bytes: 256 * 1024 * 1024,
    upload_limit: { max_bytes: 256 * 1024 * 1024, min_mb: 1, max_mb: 1024, default_mb: 100 },
  });
});
