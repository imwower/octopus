import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hostTurnRegistry, signalGroup } from './host-cli.ts';

for (const matching of [true, false]) {
  test(`启动回收按进程身份判断归属（${matching ? '相符' : '已复用'}）`, { timeout: 10_000 }, async t => {
    const state = mkdtempSync(join(tmpdir(), 'octopus-host-sweep-'));
    const tempRoot = join(state, 'host-claude');
    const temp = join(tempRoot, 'turn-registered');
    const orphan = join(state, 'turn-orphan');
    const files = join(state, 'host-turns');
    for (const dir of [temp, orphan]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'mcp.json'), '{}');
    }
    const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000)'], { detached: true });
    const closed = once(child, 'close');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) signalGroup(child.pid, 'SIGKILL');
      await closed;
      rmSync(state, { recursive: true, force: true });
    });
    await once(child.stdout, 'data');
    const beforeRestart = hostTurnRegistry(state, 'claude', tempRoot);
    const registration = beforeRestart.register(child.pid, temp);
    assert.deepEqual(readdirSync(files), []);
    await registration;
    const [name] = readdirSync(files);
    const record = join(files, name);
    assert.equal(statSync(files).mode & 0o777, 0o700);
    assert.equal(statSync(record).mode & 0o777, 0o600);
    if (!matching) {
      const old = JSON.parse(readFileSync(record, 'utf8'));
      writeFileSync(record, JSON.stringify({ ...old, startedAt: 'earlier process' }));
    }
    await hostTurnRegistry(state, 'claude', tempRoot).sweep();
    if (matching) {
      assert.deepEqual(await closed, [null, 'SIGKILL']);
      const pid = child.pid;
      assert.ok(pid);
      assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
    } else {
      assert.ok(child.pid);
      assert.equal(process.kill(child.pid, 0), true);
    }
    assert.deepEqual(readdirSync(files), []);
    assert.equal(existsSync(temp), false);
    assert.equal(existsSync(orphan), false);
  });
}
