import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AGY_PROBE_TIMEOUT_MS, hostTurnRegistry, PROBE_TIMEOUT_MS, probeHostCli, signalGroup, VERSION_TIMEOUT_MS } from './host-cli.ts';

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

test('probeHostCli：agy 手动探测用 20s 超时、启动跳过远端 models、错误脱敏区分超时与失败', async t => {
  const binDir = mkdtempSync(join(tmpdir(), 'octopus-host-probe-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  for (const name of ['claude', 'codex', 'agy']) {
    writeFileSync(join(binDir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  const secret = 'sk-secret-user@example.com-token';
  const calls: Array<{ bin: string; args: string[]; timeout: number }> = [];

  // 1) agy 启动阶段仅查 --version，不调用 agy models
  const startup = await probeHostCli('agy', {
    path: binDir, fallbackDirs: [], trigger: 'startup',
    run: async (bin, args, timeout) => {
      calls.push({ bin, args, timeout });
      return { code: 0, stdout: 'agy 1.5.28\n', stderr: '' };
    },
  });
  assert.deepEqual(startup, { cli_path: join(binDir, 'agy'), cli_version: '1.5.28', status: 'unchecked', skippedRemote: true });
  assert.deepEqual(calls.map(c => [c.args, c.timeout]), [[['--version'], VERSION_TIMEOUT_MS]]);

  // 2) 手动探测超时：agy 为 20s，claude/codex 为 8s；返回 probe_timeout 且不泄露原始输出
  calls.length = 0;
  const agyTimeout = await probeHostCli('agy', {
    path: binDir, fallbackDirs: [], trigger: 'manual',
    run: async (bin, args, timeout) => {
      calls.push({ bin, args, timeout });
      if (args[0] === '--version') return { code: 0, stdout: '1.5.28', stderr: '' };
      return { code: null, stdout: secret, stderr: `timeout ${secret}`, timedOut: true };
    },
  });
  assert.deepEqual(agyTimeout, { cli_path: join(binDir, 'agy'), cli_version: '1.5.28', status: 'unavailable', error: 'probe_timeout' });
  assert.equal(calls[1].timeout, AGY_PROBE_TIMEOUT_MS);
  assert.ok(!JSON.stringify(agyTimeout).includes(secret));

  const codexTimeout = await probeHostCli('codex', {
    path: binDir, fallbackDirs: [],
    run: async (bin, args, timeout) => {
      calls.push({ bin, args, timeout });
      if (args[0] === '--version') return { code: 0, stdout: '0.100.0', stderr: '' };
      return { code: null, stdout: '', stderr: secret, timedOut: true };
    },
  });
  assert.equal(codexTimeout.status, 'unavailable');
  assert.equal(codexTimeout.error, 'probe_timeout');
  assert.equal(calls.at(-1)?.timeout, PROBE_TIMEOUT_MS);

  // 3) 非超时失败返回 probe_failed 且不泄露 stdout/stderr
  const failedProbe = await probeHostCli('agy', {
    path: binDir, fallbackDirs: [],
    run: async (_bin, args) => args[0] === '--version'
      ? { code: 0, stdout: '1.5.28', stderr: '' }
      : { code: 1, stdout: secret, stderr: `internal error ${secret}` },
  });
  assert.deepEqual(failedProbe, { cli_path: join(binDir, 'agy'), cli_version: '1.5.28', status: 'unavailable', error: 'probe_failed' });
  assert.ok(!JSON.stringify(failedProbe).includes(secret));

  const spawnErr = await probeHostCli('claude', {
    path: binDir, fallbackDirs: [],
    run: async (_bin, args) => {
      if (args[0] === '--version') return { code: 0, stdout: '2.0.0', stderr: '' };
      throw new Error(`boom ${secret}`);
    },
  });
  assert.deepEqual(spawnErr, { cli_path: join(binDir, 'claude'), cli_version: '2.0.0', status: 'unavailable', error: 'probe_failed' });
  assert.ok(!JSON.stringify(spawnErr).includes(secret));
});
