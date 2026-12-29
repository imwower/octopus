import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Provider } from './ai-provider.ts';
import { createHostClaudeRuntime, createTailBuffer } from './host-claude.ts';
import type { TurnRequest } from './runtime.ts';
import { classifyResult } from './turn-failure.ts';

const token = 'test-turn-bearer';
const common = { name: 'Claude', runtime: 'claude', api: 'anthropic', models: ['model'], default_model: 'model', status: 'available', checked_at: null, error: null } as const;
const oauth: Provider = { ...common, models: [...common.models], id: 'claude', auth: 'oauth' };
const api: Provider = { ...common, models: [...common.models], id: 'deepseek', auth: 'api_key', base_url: 'https://upstream.invalid' };

async function fixture(t: TestContext, provider: Provider, opts: { proxy?: boolean; timeoutMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-host-claude-'));
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(req.url ?? '');
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    res.writeHead(req.url === '/mcp' || opts.proxy ? 200 : 502).end();
  });
  t.after(() => {
    server.close();
    rmSync(dir, { force: true, recursive: true });
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const report = join(dir, 'report.json');
  const binary = join(dir, 'claude');
  writeFileSync(binary, `#!${process.execPath}
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const mcp = args[args.indexOf('--mcp-config') + 1];
const report = (prompt, workerPid) => fs.writeFileSync(__dirname + '/report.json', JSON.stringify({
  args, prompt, cwd: process.cwd(), cwdFiles: fs.readdirSync('.'), mcp, pid: process.pid, workerPid,
  mcpMode: fs.statSync(mcp).mode & 0o777, config: JSON.parse(fs.readFileSync(mcp)),
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(HOME$|CLAUDE_CONFIG_DIR$|ANTHROPIC_|OPENAI_API_KEY$|XDG_|NO_PROXY$)/.test(key))),
}));
(async () => {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  if (args.includes('hang')) {
    process.on('SIGTERM', () => {});
    if (prompt === 'hang-with-session') {
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'early-sid-123' }));
    }
    if (prompt === 'hang-with-usage') {
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 42 } } } }));
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 13 } } }));
    }
    const worker = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log("worker ready"); setInterval(() => {}, 1000)']);
    worker.stdout.once('data', () => { report(prompt, worker.pid); console.log('ready'); });
    setInterval(() => {}, 1000);
    return;
  }
  report(prompt);
  if (prompt === 'resume-missing-fallback' && args.includes('--resume')) {
    console.error('Error: No conversation found with session ID: ' + args[args.indexOf('--resume') + 1]);
    process.exitCode = 1;
    return;
  }
  if (prompt === 'progress-secret-test') {
    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'mcp__octopus__execute' } } }));
    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'curl -H "Authorization: Bearer TOPSECRET"' } } }));
    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Bearer SECRET_CLAUDE_TOKEN\\ntest-turn-bearer\\n{"secret":"x"}\\n核对完成' } } }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', terminal_reason: 'completed', is_error: false }));
    return;
  }
  if (prompt === 'stream-utf8-split') {
    const line1 = Buffer.from(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '你好🦑世界' } } }) + '\\n', 'utf8');
    const emojiIdx = line1.indexOf(Buffer.from('🦑', 'utf8'));
    const zhIdx = line1.indexOf(Buffer.from('你', 'utf8'));
    const parts = [line1.subarray(0, zhIdx + 1), line1.subarray(zhIdx + 1, emojiIdx + 2), line1.subarray(emojiIdx + 2)];
    for (const part of parts) {
      process.stdout.write(part);
      await new Promise(r => setTimeout(r, 10));
    }
    const line2 = Buffer.from(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '尾帧无换行' } } }), 'utf8');
    const tailIdx = line2.indexOf(Buffer.from('尾', 'utf8'));
    process.stdout.write(line2.subarray(0, tailIdx + 1));
    await new Promise(r => setTimeout(r, 10));
    process.stdout.write(line2.subarray(tailIdx + 1));
    return;
  }
  if (prompt === 'stream-demo') {
    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'secret thought' } } }));
    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '前导语' } } }));
    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'mcp_octopus_execute' } } }));
    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '你好' } } }));
    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '世界' } } }));
    console.log(JSON.stringify({ type: 'result', is_error: false, subtype: 'success', result: '你好世界', usage: { input_tokens: 5 } }));
    return;
  }
  if (prompt === 'stream-zero-final-usage') {
    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 80 } } } }));
    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 20 } } }));
    console.log(JSON.stringify({ type: 'result', is_error: false, subtype: 'success', result: 'OK', usage: { input_tokens: 0, output_tokens: 0 } }));
    return;
  }
  console.log('activity');
  if (process.env.ANTHROPIC_BASE_URL) {
    const result = await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
      method: 'POST', headers: { Authorization: 'Bearer ' + process.env.ANTHROPIC_AUTH_TOKEN },
    });
    if (!result.ok) {
      console.log(JSON.stringify({ is_error: true, result: 'UPSTREAM_UNAVAILABLE' }));
      process.exitCode = 1;
      return;
    }
  }
  console.log(JSON.stringify({ is_error: false, subtype: 'success', result: 'OK' }));
})();
`, { mode: 0o700 });
  const home = join(dir, 'host-home');
  const stateDir = join(dir, 'state');
  const runtime = createHostClaudeRuntime({
    stateDir, providers: { get: () => provider }, binary, timeoutMs: opts.timeoutMs, killGraceMs: 30,
    env: { PATH: process.env.PATH, HOME: home, OPENAI_API_KEY: 'should-not-leak', CLAUDE_CONFIG_DIR: join(home, 'host-config'),
      ANTHROPIC_API_KEY: 'host-api-key', ANTHROPIC_AUTH_TOKEN: 'host-auth-token', ANTHROPIC_MODEL: 'host-model', ANTHROPIC_BASE_URL: 'https://host.invalid' },
  });
  function turn(overrides: Partial<TurnRequest> = {}): TurnRequest {
    return { agent: { name: 'main', channel: 'test' }, provider_id: provider.id, session_id: 'record-session', model: 'model', url, token, system: 'system', prompt: 'prompt', ...overrides };
  }
  return { runtime, turn, home, stateDir, calls, read: () => JSON.parse(readFileSync(report, 'utf8')) };
}

test('OAuth 保留 HOME，启用内置工具并接 MCP，按角色和提供商续接或重置会话', async t => {
  const f = await fixture(t, oauth);
  const activity: string[] = [];
  const exit = await f.runtime.start(f.turn({ effort: 'high', onOutput: line => activity.push(line) }));
  const first = f.read();
  const arg = (flag: string) => first.args[first.args.indexOf(flag) + 1];
  assert.equal(exit.code, 0);
  assert.equal(JSON.parse(exit.stdout.split('\n').at(-1) ?? '').terminal_reason, 'completed');
  assert.deepEqual(activity, ['activity']);
  assert.equal(first.env.HOME, f.home);
  assert.equal(first.env.CLAUDE_CONFIG_DIR, join(f.home, 'host-config'));
  assert.equal(first.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(first.prompt, 'prompt');
  assert.deepEqual(first.cwdFiles, []);
  assert.equal(first.mcpMode, 0o600);
  assert.deepEqual(first.config.mcpServers.octopus, { type: 'http', url: f.turn().url, headers: { Authorization: `Bearer ${token}` } });
  assert.equal(existsSync(first.mcp), false);
  assert.deepEqual(first.args.slice(0, 5), ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages']);
  assert.match(arg('--session-id'), /^[0-9a-f-]{36}$/);
  assert.equal(arg('--model'), 'model');
  assert.equal(arg('--effort'), 'high');
  assert.equal(arg('--append-system-prompt'), 'system');
  assert.equal(arg('--permission-mode'), 'bypassPermissions');
  assert.ok(first.args.includes('--disable-slash-commands'));
  assert.equal(arg('--system-prompt-snapshot'), 'off');
  for (const flag of ['--bare', '--tools', '--strict-mcp-config', '--setting-sources', '--resume']) assert.ok(!first.args.includes(flag));
  await f.runtime.start(f.turn());
  const second = f.read();
  assert.equal(second.cwd, first.cwd);
  assert.equal(second.mcp, first.mcp);
  assert.deepEqual(f.calls, ['/mcp']);
  assert.equal(second.args[second.args.indexOf('--resume') + 1], arg('--session-id'));
  assert.equal(second.args[second.args.indexOf('--system-prompt-snapshot') + 1], 'off');
  await f.runtime.start(f.turn({ agent: { name: 'chat', channel: 'test' }, disableBuiltinTools: true }));
  assert.notEqual(f.read().cwd, first.cwd);
  const chatArgs = f.read().args;
  assert.ok(chatArgs.includes('--session-id'));
  assert.equal(chatArgs[chatArgs.indexOf('--tools') + 1], '');
  assert.ok(chatArgs.includes('--strict-mcp-config'));
  assert.ok(!chatArgs.includes('--disallowedTools'));
  await f.runtime.start(f.turn({ agent: { name: 'w1', channel: 'test' }, disableBuiltinTools: false, capabilities: { web_search: false } }));
  const noWebArgs = f.read().args;
  assert.ok(!noWebArgs.includes('--tools'));
  assert.equal(noWebArgs[noWebArgs.indexOf('--disallowedTools') + 1], 'WebSearch,WebFetch');
  await f.runtime.start(f.turn({ agent: { name: 'w2', channel: 'test' }, disableBuiltinTools: false, capabilities: { web_search: true } }));
  assert.ok(!f.read().args.includes('--disallowedTools'));
  await f.runtime.resetSession('main.test', 'claude');
  await f.runtime.start(f.turn());
  const reset = f.read();
  assert.notEqual(reset.args[reset.args.indexOf('--session-id') + 1], arg('--session-id'));
});

test('API Key 模式隔离 HOME 与配置目录，只通过 loopback 代理使用本轮令牌', async t => {
  const f = await fixture(t, api, { proxy: true });
  assert.equal((await f.runtime.start(f.turn())).code, 0);
  const { args, env } = f.read();
  assert.notEqual(env.HOME, f.home);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.NO_PROXY, '127.0.0.1,localhost');
  for (const path of [env.HOME, env.CLAUDE_CONFIG_DIR, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME]) {
    assert.ok(path.startsWith(f.stateDir + '/'));
    assert.equal(statSync(path).mode & 0o777, 0o700);
  }
  assert.deepEqual(Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('ANTHROPIC_'))), {
    ANTHROPIC_API_KEY: '', ANTHROPIC_BASE_URL: new URL('/ai/deepseek', f.turn().url).href, ANTHROPIC_AUTH_TOKEN: token,
  });
  assert.equal(args[args.indexOf('--setting-sources') + 1], '');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'bypassPermissions');
  assert.ok(args.includes('--disable-slash-commands'));
  assert.equal(args[args.indexOf('--system-prompt-snapshot') + 1], 'off');
  assert.ok(!args.includes('--tools'));
  assert.ok(!args.includes('--strict-mcp-config'));
  assert.ok(!args.includes(token));
  const settings = args[args.indexOf('--settings') + 1];
  const firstStat = statSync(settings);
  assert.equal((await f.runtime.start(f.turn())).code, 0);
  assert.equal(f.read().args[f.read().args.indexOf('--settings') + 1], settings);
  assert.equal(statSync(settings).ino, firstStat.ino);
  assert.deepEqual(f.calls, ['/mcp', '/ai/deepseek/v1/messages', '/ai/deepseek/v1/messages']);
  assert.ok(existsSync(dirname(settings)));
  await f.runtime.removeVolume('main.test');
  assert.equal(existsSync(dirname(settings)), false);
});

test('代理报不可用时直接失败，保留末行 JSON 的错误分类', async t => {
  const f = await fixture(t, api);
  const exit = await f.runtime.start(f.turn());
  assert.equal(exit.code, 1);
  assert.equal(classifyResult(exit.stdout), 'proxy_unreachable');
  assert.deepEqual(f.calls, ['/mcp', '/ai/deepseek/v1/messages']);
  assert.equal(existsSync(f.read().mcp), false);
  assert.equal((await f.runtime.start(f.turn())).code, 1);
  assert.deepEqual(f.calls, ['/mcp', '/ai/deepseek/v1/messages', '/mcp', '/ai/deepseek/v1/messages']);
});

test('kill 停止进程组，撤销令牌并清理 MCP 配置', async t => {
  const f = await fixture(t, oauth, { timeoutMs: 2500 });
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  let revoked = false;
  const finished = f.runtime.start(f.turn({ model: 'hang', onOutput: line => { if (line === 'ready') ready(); }, revoke: () => { revoked = true; } }));
  assert.equal(await Promise.race([started.then(() => true), finished.then(() => false)]), true);
  const { mcp, pid, workerPid } = f.read();
  assert.ok(existsSync(mcp));
  await f.runtime.kill('main.test');
  const exit = await finished;
  assert.equal(exit.code, null);
  assert.match(exit.stderr, /已要求停止/);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.throws(() => process.kill(workerPid, 0), { code: 'ESRCH' });
  assert.ok(revoked);
  assert.equal(existsSync(mcp), false);
  assert.ok(!readdirSync(join(f.stateDir, 'host-claude')).some(name => name.startsWith('turn-')));
});

test('超时终止 Claude 并清理配置目录', async t => {
  const f = await fixture(t, oauth, { timeoutMs: 400 });
  const result = await f.runtime.start(f.turn({ model: 'hang' }));
  assert.equal(result.code, null);
  assert.match(result.stderr, /超时/);
  assert.ok(!readdirSync(join(f.stateDir, 'host-claude')).some(name => name.startsWith('turn-')));
});

test('stream-json 解析 text_delta、过滤 thinking_delta 并在 tool_use 时触发工具边界', async t => {
  const f = await fixture(t, oauth);
  const events: string[] = [];
  const exit = await f.runtime.start(f.turn({
    prompt: 'stream-demo',
    onTextDelta: delta => events.push(`delta:${delta}`),
    onToolBoundary: () => events.push('tool'),
  }));
  assert.equal(exit.code, 0);
  assert.deepEqual(events, ['delta:前导语', 'tool', 'delta:你好', 'delta:世界']);
  const last = JSON.parse(exit.stdout.trimEnd().split('\n').at(-1) ?? '');
  assert.equal(last.terminal_reason, 'completed');
  assert.deepEqual(last.usage, { input_tokens: 5 });
});

test('超时切轮前已收到首帧 session_id 时提前持久化，下一轮自动带 --resume 续接', async t => {
  const f = await fixture(t, oauth, { timeoutMs: 800 });
  const timedOut = await f.runtime.start(f.turn({ model: 'hang', prompt: 'hang-with-session' }));
  assert.equal(timedOut.code, null);
  assert.match(timedOut.stderr, /超时/);
  const next = await f.runtime.start(f.turn({ prompt: 'continue' }));
  assert.equal(next.code, 0);
  const { args } = f.read();
  const idx = args.indexOf('--resume');
  assert.ok(idx >= 0, '下一轮应传入 --resume');
  assert.equal(args[idx + 1], 'early-sid-123');
});

test('P1-3：stream-json 使用 StringDecoder 跨 chunk 解码多字节 UTF-8 与无换行尾帧不乱码', async t => {
  const f = await fixture(t, oauth);
  const deltas: string[] = [];
  const exit = await f.runtime.start(f.turn({
    prompt: 'stream-utf8-split',
    onTextDelta: delta => deltas.push(delta),
  }));
  assert.equal(exit.code, 0);
  assert.deepEqual(deltas, ['你好🦑世界', '尾帧无换行']);
  assert.ok(deltas.every(d => !d.includes('�')));
});

test('P1-5：--resume 报会话不存在时自动清映射并用新 --session-id 重试，且 sessions 存储损坏不崩溃', async t => {
  const f = await fixture(t, oauth);
  const first = await f.runtime.start(f.turn({ prompt: 'seed-session' }));
  assert.equal(first.code, 0);
  const firstSid = f.read().args[f.read().args.indexOf('--session-id') + 1];
  assert.ok(firstSid);

  // 下一轮命中 --resume 但 CLI 报 No conversation found：应清旧映射并以新 --session-id 重试成功
  const recovered = await f.runtime.start(f.turn({ prompt: 'resume-missing-fallback' }));
  assert.equal(recovered.code, 0);
  const recoveredArgs = f.read().args;
  assert.equal(recoveredArgs.includes('--resume'), false, '重试应改用新 --session-id');
  const newSid = recoveredArgs[recoveredArgs.indexOf('--session-id') + 1];
  assert.ok(newSid && newSid !== firstSid);

  // 后续轮次继续沿用新会话 ID
  const next = await f.runtime.start(f.turn({ prompt: 'after-recovery' }));
  assert.equal(next.code, 0);
  const nextArgs = f.read().args;
  assert.equal(nextArgs[nextArgs.indexOf('--resume') + 1], newSid);

  // 破坏 session 持久化文件：runtime 不崩溃且降级用新会话跑完
  const sessionsFile = join(f.stateDir, 'host-claude', 'sessions.json');
  rmSync(sessionsFile, { force: true });
  writeFileSync(sessionsFile, '{bad json');
  const degraded = await f.runtime.start(f.turn({ prompt: 'corrupt-sessions-file' }));
  assert.equal(degraded.code, 0);
});

test('createTailBuffer 按累计字节数裁剪尾部，兼容小块队列压缩与超大单块', () => {
  const buf = createTailBuffer(10);
  assert.equal(buf.text(), '');
  for (let i = 0; i < 100; i++) {
    buf.add(Buffer.from(String(i % 10)));
  }
  assert.equal(buf.text(), '0123456789');
  buf.add(Buffer.alloc(0));
  assert.equal(buf.text(), '0123456789');
  buf.add(Buffer.from('abcdefghijklmno'));
  assert.equal(buf.text(), 'fghijklmno');
  buf.add(Buffer.from('XYZ'));
  assert.equal(buf.text(), 'ijklmnoXYZ');
});

test('Claude 运行器触发 onReady 并在中途终止前捕获 stream_event 用量', async t => {
  const f = await fixture(t, oauth);
  let readyCalls = 0;
  const usages: Record<string, unknown>[] = [];
  const abort = new AbortController();
  const running = f.runtime.start(f.turn({
    model: 'hang',
    prompt: 'hang-with-usage',
    signal: abort.signal,
    onReady: () => { readyCalls++; },
    onUsage: u => {
      usages.push(u);
      if (u.output_tokens === 13) abort.abort(new Error('mid-turn stop'));
    },
  }));
  const exit = await running;
  assert.equal(readyCalls, 1);
  assert.equal(exit.code, null);
  assert.deepEqual(usages.at(-1), { input_tokens: 42, output_tokens: 13 });
});

test('终态 result.usage 全为 0 时不覆盖此前已上报的正数步骤用量', async t => {
  const f = await fixture(t, oauth);
  const usages: Record<string, unknown>[] = [];
  const exit = await f.runtime.start(f.turn({
    prompt: 'stream-zero-final-usage',
    onUsage: u => usages.push(u),
  }));
  assert.equal(exit.code, 0);
  assert.deepEqual(usages.at(-1), { input_tokens: 80, output_tokens: 20 });
});

test('P1-1：Claude 实时进度不泄露非法工具名、轮次令牌与正文凭据', async t => {
  const f = await fixture(t, oauth);
  const lines: string[] = [];
  const exit = await f.runtime.start(f.turn({
    prompt: 'progress-secret-test',
    onOutput: line => lines.push(line),
  }));
  assert.equal(exit.code, 0);
  const joined = lines.join('\n');
  assert.doesNotMatch(joined, /TOPSECRET|SECRET_CLAUDE_TOKEN|test-turn-bearer|curl|"secret"/);
  assert.ok(lines.includes('调用 execute'));
  assert.ok(lines.includes('调用工具'));
  assert.ok(lines.includes('核对完成'));
});
