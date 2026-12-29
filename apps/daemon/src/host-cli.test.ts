import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AGY_PROBE_TIMEOUT_MS, hostTurnRegistry, parseCodexFeaturesCapabilities, PROBE_TIMEOUT_MS, probeCodexModelsViaAppServer, probeHostCli, readCodexModelsCache, signalGroup, VERSION_TIMEOUT_MS } from './host-cli.ts';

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

test('Codex 模型探测：app-server model/list 分页与隐藏过滤、models_cache 回退及启动免子进程探测', { timeout: 10_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'octopus-codex-models-'));
  const binDir = join(root, 'bin');
  const codexHome = join(root, 'codex-home');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1) 真实子进程模拟 codex app-server --listen stdio://（含分页、hidden/visibility 过滤、去重、CODEX_HOME 透传）
  const fakeCodex = join(binDir, 'codex');
  const fakeScript = `#!/usr/bin/env node
const readline = require('node:readline');
if (process.argv[2] !== 'app-server') process.exit(0);
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'fake-codex' } }) + '\\n');
  } else if (msg.method === 'model/list') {
    if (!msg.params || !msg.params.cursor) {
      process.stdout.write(JSON.stringify({
        id: msg.id,
        result: {
          data: [
            { id: 'gpt-6.3-astra', model: 'gpt-6.3-astra', hidden: false, isDefault: true },
            { id: 'gpt-hidden-1', model: 'gpt-hidden-1', hidden: true },
            { id: 'gpt-hidden-2', model: 'gpt-hidden-2', visibility: 'hide' },
            { slug: 'gpt-6.2-sol' },
            { id: 'gpt-6.3-astra', model: 'gpt-6.3-astra' },
          ],
          nextCursor: 'page-2',
        },
      }) + '\\n');
    } else if (msg.params.cursor === 'page-2') {
      const envTag = process.env.CODEX_HOME === ${JSON.stringify(codexHome)} ? 'gpt-6.2-astra' : 'gpt-wrong-env';
      process.stdout.write(JSON.stringify({
        id: msg.id,
        result: {
          data: [{ id: envTag, model: envTag, hidden: false }],
          nextCursor: null,
        },
      }) + '\\n');
    }
  }
});
`;
  writeFileSync(fakeCodex, fakeScript, { mode: 0o755 });
  const rpcModels = await probeCodexModelsViaAppServer(fakeCodex, { timeout: 5_000, codexHome });
  assert.deepEqual(rpcModels, ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra']);

  // 2) readCodexModelsCache：按 priority 升序排序、过滤 hide/非 list、去重，以及缺失/损坏安全返回 null
  assert.equal(readCodexModelsCache(codexHome), null);
  writeFileSync(join(codexHome, 'models_cache.json'), '{not-valid-json');
  assert.equal(readCodexModelsCache(codexHome), null);
  writeFileSync(join(codexHome, 'models_cache.json'), JSON.stringify({
    models: [
      { slug: 'gpt-6.1-sol', priority: 10, visibility: 'list' },
      { slug: 'gpt-hidden', priority: 0, visibility: 'hide' },
      { slug: 'gpt-6.3-astra', priority: 1, visibility: 'list' },
      { slug: 'gpt-6.2-sol', priority: 5, visibility: 'list' },
      { slug: 'gpt-6.3-astra', priority: 2, visibility: 'list' },
      { slug: 'gpt-unlisted', priority: 3, visibility: 'none' },
      { slug: 'bad id with spaces', priority: 0, visibility: 'list' },
    ],
  }));
  assert.deepEqual(readCodexModelsCache(codexHome), ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-sol']);

  // 3) probeHostCli('codex')：手动刷新优先走 RPC 并刷新 cli_version；RPC 失败回退 models_cache；启动跳过 RPC 直接读本地 cache
  let ver = '0.119.0';
  let rpcCalls = 0;
  const run = async (_bin: string, args: string[]) => args[0] === '--version'
    ? { code: 0, stdout: `codex-cli ${ver}\n`, stderr: '' }
    : { code: 0, stdout: 'Logged in', stderr: '' };

  const manualRpc = await probeHostCli('codex', {
    path: binDir, fallbackDirs: [], codexHome, trigger: 'manual', run,
    probeCodexModels: async () => { rpcCalls++; return ['gpt-6.3-astra', 'gpt-6.2-sol']; },
  });
  assert.equal(rpcCalls, 1);
  assert.equal(manualRpc.cli_version, '0.119.0');
  assert.equal(manualRpc.status, 'available');
  assert.equal(manualRpc.models_origin, 'rpc');
  assert.deepEqual(manualRpc.models, ['gpt-6.3-astra', 'gpt-6.2-sol']);

  ver = '0.120.0';
  const manualFallback = await probeHostCli('codex', {
    path: binDir, fallbackDirs: [], codexHome, trigger: 'manual', run,
    probeCodexModels: async () => { rpcCalls++; return null; },
  });
  assert.equal(rpcCalls, 2);
  assert.equal(manualFallback.cli_version, '0.120.0');
  assert.equal(manualFallback.models_origin, 'cache');
  assert.deepEqual(manualFallback.models, ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-sol']);

  const startupProbe = await probeHostCli('codex', {
    path: binDir, fallbackDirs: [], codexHome, trigger: 'startup', run,
    probeCodexModels: async () => { rpcCalls++; return ['should-not-run']; },
  });
  assert.equal(rpcCalls, 2);
  assert.equal(startupProbe.cli_version, '0.120.0');
  assert.equal(startupProbe.models_origin, 'cache');
  assert.deepEqual(startupProbe.models, ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-sol']);

  // 无 cache 且无 RPC 时返回 static 来源且不带 models
  const emptyCodexHome = join(root, 'empty-codex-home');
  mkdirSync(emptyCodexHome, { recursive: true });
  const staticProbe = await probeHostCli('codex', {
    path: binDir, fallbackDirs: [], codexHome: emptyCodexHome, trigger: 'startup', run,
  });
  assert.equal(staticProbe.status, 'available');
  assert.equal(staticProbe.models, undefined);
  assert.equal(staticProbe.models_origin, 'static');
});

test('宿主机 CLI 能力探测：Claude 报 web_search，Codex 优先走 app-server 并回退 features list，Agy 保持保守未声明', { timeout: 10_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'octopus-host-cli-caps-'));
  const binDir = join(root, 'bin');
  const codexHome = join(root, 'codex-home');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.deepEqual(parseCodexFeaturesCapabilities('other_flag\tstable\ttrue\nimage_generation\texperimental\ttrue\n'), { image_generation: true });
  assert.deepEqual(parseCodexFeaturesCapabilities('image_generation\texperimental\tfalse\n'), { image_generation: false });
  assert.equal(parseCodexFeaturesCapabilities('other_flag\tstable\ttrue\n'), null);

  for (const name of ['claude', 'agy']) {
    writeFileSync(join(binDir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }

  // Claude 可用时自动声明 web_search: true；不可用时不声明能力
  const claudeOk = await probeHostCli('claude', {
    path: binDir, fallbackDirs: [],
    run: async (_bin, args) => args[0] === '--version'
      ? { code: 0, stdout: '2.1.0 (Claude Code)\n', stderr: '' }
      : { code: 0, stdout: '{"loggedIn":true}', stderr: '' },
  });
  assert.equal(claudeOk.status, 'available');
  assert.deepEqual(claudeOk.capabilities, { web_search: true });

  const claudeUnauth = await probeHostCli('claude', {
    path: binDir, fallbackDirs: [],
    run: async (_bin, args) => args[0] === '--version'
      ? { code: 0, stdout: '2.1.0 (Claude Code)\n', stderr: '' }
      : { code: 0, stdout: '{"loggedIn":false}', stderr: '' },
  });
  assert.equal(claudeUnauth.status, 'login_required');
  assert.equal(claudeUnauth.capabilities, undefined);

  // Agy 保持保守：不虚报未核实的内置能力
  const agyOk = await probeHostCli('agy', {
    path: binDir, fallbackDirs: [],
    run: async (_bin, args) => args[0] === '--version'
      ? { code: 0, stdout: '1.5.28\n', stderr: '' }
      : { code: 0, stdout: 'Signed in', stderr: '' },
  });
  assert.equal(agyOk.status, 'available');
  assert.equal(agyOk.capabilities, undefined);

  // Codex 手动刷新：真实子进程 app-server 返回 model/list + modelProvider/capabilities/read
  const fakeCodex = join(binDir, 'codex');
  writeFileSync(fakeCodex, `#!/usr/bin/env node
const readline = require('node:readline');
if (process.argv[2] === '--version') { console.log('codex-cli 0.121.0'); process.exit(0); }
if (process.argv[2] === 'login') { console.log('Logged in'); process.exit(0); }
if (process.argv[2] === 'features' && process.argv[3] === 'list') { console.log('image_generation\\texperimental\\tfalse'); process.exit(0); }
if (process.argv[2] !== 'app-server') process.exit(0);
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'fake-codex' } }) + '\\n');
  } else if (msg.method === 'model/list') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ id: 'gpt-6.3-astra', hidden: false }], nextCursor: null } }) + '\\n');
  } else if (msg.method === 'modelProvider/capabilities/read') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { imageGeneration: true, webSearch: true } }) + '\\n');
  }
});
`, { mode: 0o755 });

  const codexRpc = await probeHostCli('codex', {
    path: binDir, fallbackDirs: [], codexHome, trigger: 'manual',
  });
  assert.equal(codexRpc.status, 'available');
  assert.deepEqual(codexRpc.models, ['gpt-6.3-astra']);
  assert.deepEqual(codexRpc.capabilities, { image_generation: true, web_search: true });

  // Codex 启动探测不跑 app-server，回退 codex features list 读取 image_generation
  const codexStartup = await probeHostCli('codex', {
    path: binDir, fallbackDirs: [], codexHome, trigger: 'startup',
    run: async (_bin, args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'codex-cli 0.121.0\n', stderr: '' };
      if (args[0] === 'login') return { code: 0, stdout: 'Logged in', stderr: '' };
      if (args[0] === 'features' && args[1] === 'list') {
        return { code: 0, stdout: 'skip_host_skill_discovery\texperimental\tfalse\nimage_generation\texperimental\ttrue\n', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(codexStartup.status, 'available');
  assert.deepEqual(codexStartup.capabilities, { image_generation: true });
});
