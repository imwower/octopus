import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dirname, 'main.ts');
const ADMIN = join(import.meta.dirname, 'admin-cli.ts');

// 连按两次 Ctrl-C（或连收两次 SIGTERM）：只关一次，正常退出，不报库已关闭。
test('退出信号：连收两次只关一次', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-main-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, OCTOPUS_STATE_DIR: dir, OCTOPUS_DB: join(dir, 'octopus.sqlite'), PORT: '0', OCTOPUS_HOST: '127.0.0.1' };
  assert.equal(spawnSync(process.execPath, [ADMIN, 'set-password'], { env, input: 'main-test-password\n' }).status, 0);
  const child = spawn(process.execPath, [MAIN], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let out = '';
  child.stderr.on('data', chunk => { out += chunk; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { out += chunk; if (/Octopus daemon http/.test(out)) resolve(undefined); });
    child.once('exit', code => reject(new Error(`daemon 退出 ${code}：${out}`)));
  });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve([code, signal])));
  child.kill('SIGTERM');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null], out);
  assert.doesNotMatch(out, /database is not open|Error/);
});

test('宿主机 CLI 发现尚未结束时 /healthz 仍立即返回 200', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-main-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const entered = join(dir, 'entered');
  const release = join(dir, 'release');
  const fakeScript = join(dir, 'fake-claude.mjs');
  writeFileSync(fakeScript, `import fs from 'node:fs';
if (process.argv[2] === '--version') console.log('2.1.306');
else if (process.argv[2] === 'auth') {
  fs.writeFileSync(${JSON.stringify(entered)}, '1');
  while (!fs.existsSync(${JSON.stringify(release)})) {
    if (!fs.existsSync(${JSON.stringify(dir)})) process.exit(1);
    await new Promise(r => setTimeout(r, 20));
  }
  console.log('{"loggedIn":false}');
}
`);
  const fakeBin = join(bin, 'claude');
  writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`);

  chmodSync(fakeBin, 0o755);

  let child: ReturnType<typeof spawn> | undefined;
  t.after(() => {
    try { if (existsSync(dir)) writeFileSync(release, '1'); } catch {}
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });

  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    OCTOPUS_STATE_DIR: dir,
    OCTOPUS_DB: join(dir, 'octopus.sqlite'),
    PORT: '0',
    OCTOPUS_HOST: '127.0.0.1',
  };
  assert.equal(spawnSync(process.execPath, [ADMIN, 'set-password'], { env, input: 'main-test-password\n' }).status, 0);
  child = spawn(process.execPath, [MAIN], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stderr?.on('data', chunk => { out += chunk; });
  const listeningPort = await new Promise<number>((resolve, reject) => {
    child!.stdout?.on('data', chunk => {
      out += chunk;
      const match = /Octopus daemon http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
      if (match) resolve(Number(match[1]));
    });
    child!.once('exit', code => reject(new Error(`daemon 退出 ${code}：${out}`)));
  });

  while (!existsSync(entered)) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`等待 CLI 探测前 daemon 已退出：${out}`);
    await new Promise(r => setTimeout(r, 20));
  }

  const res = await fetch(`http://127.0.0.1:${listeningPort}/healthz`, { headers: { connection: 'close' } });
  await res.text();
  assert.equal(res.status, 200);

  const exited = new Promise(resolve => child!.once('exit', (code, signal) => resolve([code, signal])));
  writeFileSync(release, '1');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null], out);
  assert.doesNotMatch(out, /database is not open|Error/);
});
