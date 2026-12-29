import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { activityChunks, createActivitySnippet, safeActivityLine, safeToolName } from './agent-activity.ts';
import type { ProviderRepository } from './ai-provider.ts';
import { agentId, ensureIsolatedWorkDir, hostTurnRegistry, resolveHostBinary, signalGroup } from './host-cli.ts';
import { MODEL_PROXY_PREFIX } from './model-proxy.ts';
import { isPositiveUsage, type ProviderSessionMap, type RunnerContainers, type TurnExit, type TurnRequest } from './runtime.ts';
import { ensurePrivateDir, writePrivate } from './state.ts';

export interface HostClaudeOptions {
  stateDir: string;
  providers: Pick<ProviderRepository, 'get'>;
  sessions?: Pick<ProviderSessionMap, 'get' | 'set' | 'delete'>;
  binary?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  killGraceMs?: number;
}

const MAX_OUTPUT = 1024 * 1024;
const EXIT_MCP_UNREACHABLE = 20;
const EMPTY_BUF = Buffer.alloc(0);

export function createTailBuffer(maxBytes = MAX_OUTPUT) {
  let chunks: Buffer[] = [];
  let head = 0;
  let total = 0;
  return {
    add(chunk: Buffer) {
      if (!chunk.length) return;
      if (chunk.length >= maxBytes) {
        chunks = [chunk.subarray(chunk.length - maxBytes)];
        head = 0;
        total = maxBytes;
        return;
      }
      chunks.push(chunk);
      total += chunk.length;
      while (total > maxBytes) {
        const excess = total - maxBytes;
        const first = chunks[head];
        if (first.length <= excess) {
          total -= first.length;
          chunks[head] = EMPTY_BUF;
          head++;
        } else {
          chunks[head] = first.subarray(excess);
          total -= excess;
          break;
        }
      }
      if (head > 64 && head * 2 >= chunks.length) {
        chunks = chunks.slice(head);
        head = 0;
      }
    },
    text: () => {
      if (total === 0) return '';
      const active = head === 0 ? chunks : chunks.slice(head);
      return (active.length === 1 ? active[0] : Buffer.concat(active, total)).toString('utf8');
    },
  };
}

function tail() {
  return createTailBuffer(MAX_OUTPUT);
}

function mcpConfig(url: string, token: string) {
  return JSON.stringify({ mcpServers: { octopus: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } });
}

interface LiveTurn {
  abort: AbortController;
  finished: Promise<TurnExit>;
}

const resultSchema = z.looseObject({ type: z.string().optional(), is_error: z.boolean(), session_id: z.string().optional(), terminal_reason: z.string().optional() });
const stopped = (stderr: string, code: number | null = null): TurnExit => ({ code, stdout: '', stderr });
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const MISSING_SESSION_RE = /no conversation found|session(?:\s+id)?\s+not\s+found|cannot\s+find\s+session|could\s+not\s+find\s+session|session\s+does\s+not\s+exist|invalid\s+session(?:\s+id)?|找不到会话|会话不存在/i;

function isMissingSessionError(exit: TurnExit, resultData?: z.output<typeof resultSchema>) {
  if (exit.code === 0 && !resultData?.is_error) return false;
  return MISSING_SESSION_RE.test(`${exit.stderr}\n${exit.stdout}`);
}

interface ClaudeUsageTracker {
  steps: Map<string, Record<string, number>>;
  activeKey: string;
  anonymousSeq: number;
  hasAuthoritative: boolean;
  hasPositiveStep: boolean;
}

function createClaudeUsageTracker(): ClaudeUsageTracker {
  return { steps: new Map(), activeKey: '', anonymousSeq: 0, hasAuthoritative: false, hasPositiveStep: false };
}

function recordClaudeStepUsage(tracker: ClaudeUsageTracker, key: string, raw: Record<string, unknown>): Record<string, number> | undefined {
  if (tracker.hasAuthoritative) return undefined;
  const step = tracker.steps.get(key) ?? {};
  let changed = false;
  for (const field of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'] as const) {
    const value = raw[field];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      step[field] = value;
      changed = true;
    }
  }
  if (!changed) return undefined;
  tracker.steps.set(key, step);
  const total: Record<string, number> = {};
  for (const item of tracker.steps.values()) {
    for (const [k, v] of Object.entries(item)) total[k] = (total[k] ?? 0) + v;
  }
  if (!Object.keys(total).length) return undefined;
  if (isPositiveUsage(total)) tracker.hasPositiveStep = true;
  return total;
}

function handleClaudeStreamLine(line: string, turn: Pick<TurnRequest, 'onTextDelta' | 'onToolBoundary' | 'onUsage' | 'onOutput' | 'token'>, onSession?: (sessionId: string) => void, usageTracker?: ClaudeUsageTracker, snippet?: ReturnType<typeof createActivitySnippet>) {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return;
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch { return; }
  if (!isObject(parsed)) return;
  if (parsed.is_error !== true && typeof parsed.session_id === 'string' && parsed.session_id.trim()) {
    try {
      onSession?.(parsed.session_id.trim());
    } catch (e) {
      console.error(`保存 Claude 会话映射失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (parsed.type === 'result' && isObject(parsed.usage) && Object.keys(parsed.usage).length > 0) {
    if (isPositiveUsage(parsed.usage) || !usageTracker?.hasPositiveStep) {
      if (usageTracker) usageTracker.hasAuthoritative = true;
      turn.onUsage?.(parsed.usage);
    }
    return;
  }
  if (usageTracker && parsed.type === 'assistant' && isObject(parsed.message) && isObject(parsed.message.usage)) {
    const key = typeof parsed.message.id === 'string' && parsed.message.id ? parsed.message.id : (usageTracker.activeKey || `anon:${++usageTracker.anonymousSeq}`);
    const total = recordClaudeStepUsage(usageTracker, key, parsed.message.usage);
    if (total) turn.onUsage?.(total);
    return;
  }
  if (parsed.type !== 'stream_event' || !isObject(parsed.event)) return;
  const { event } = parsed;
  if (usageTracker && event.type === 'message_start' && isObject(event.message)) {
    const key = typeof event.message.id === 'string' && event.message.id ? event.message.id : `anon:${++usageTracker.anonymousSeq}`;
    usageTracker.activeKey = key;
    if (isObject(event.message.usage)) {
      const total = recordClaudeStepUsage(usageTracker, key, event.message.usage);
      if (total) turn.onUsage?.(total);
    }
  } else if (usageTracker && event.type === 'message_delta' && isObject(event.usage)) {
    const key = usageTracker.activeKey || `anon:${++usageTracker.anonymousSeq}`;
    usageTracker.activeKey = key;
    const total = recordClaudeStepUsage(usageTracker, key, event.usage);
    if (total) turn.onUsage?.(total);
  }
  if (event.type === 'content_block_start' && isObject(event.content_block) && event.content_block.type === 'tool_use') {
    turn.onToolBoundary?.();
    snippet?.reset();
    if (turn.onOutput) {
      const toolName = safeToolName(event.content_block.name);
      const safe = safeActivityLine(toolName ? `调用 ${toolName}` : '调用工具', turn.token);
      if (safe) turn.onOutput(safe);
    }
  } else if (event.type === 'content_block_delta' && isObject(event.delta)) {
    if (event.delta.type === 'text_delta' && typeof event.delta.text === 'string' && event.delta.text) {
      turn.onTextDelta?.(event.delta.text);
      const next = snippet?.push(event.delta.text);
      if (next) {
        const safe = safeActivityLine(next, turn.token);
        if (safe) turn.onOutput?.(safe);
      }
    } else if (event.delta.type === 'thinking_delta' && typeof event.delta.thinking === 'string' && event.delta.thinking) {
      const next = snippet?.push(event.delta.thinking);
      if (next) {
        const safe = safeActivityLine(next, turn.token);
        if (safe) turn.onOutput?.(safe);
      }
    }
  }
}

function runClaude(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, turn: TurnRequest, signal: AbortSignal, killGraceMs: number, register: (pid: number | undefined) => Promise<void>, onSession?: (sessionId: string) => void) {
  const child = spawn(bin, args, { cwd, env, detached: true, stdio: 'pipe' });
  child.once('spawn', () => { if (child.pid) process.send?.({ type: 'host-cli-start', pid: child.pid }); });
  const stdout = tail();
  const stderr = tail();
  const redact = (text: string) => turn.token ? text.replaceAll(turn.token, '***') : text;
  child.stdout.on('data', stdout.add);
  child.stderr.on('data', stderr.add);
  let streamBuf = '';
  const streamDecoder = new StringDecoder('utf8');
  const usageTracker = createClaudeUsageTracker();
  const snippet = turn.onOutput ? createActivitySnippet(96, turn.token) : undefined;
  child.stdout.on('data', (chunk: Buffer) => {
    streamBuf += streamDecoder.write(chunk);
    let nl: number;
    while ((nl = streamBuf.indexOf('\n')) !== -1) {
      handleClaudeStreamLine(streamBuf.slice(0, nl), turn, onSession, usageTracker, snippet);
      streamBuf = streamBuf.slice(nl + 1);
    }
  });
  if (turn.onOutput) {
    const activity = () => activityChunks(raw => {
      const line = safeActivityLine(raw, turn.token);
      if (line) turn.onOutput?.(line);
    });
    child.stdout.on('data', activity());
    child.stderr.on('data', activity());
  }
  let escalation: Promise<void> | undefined;
  const terminate = () => {
    turn.revoke?.();
    escalation = Promise.resolve().then(async () => {
      if (signalGroup(child.pid, 'SIGTERM')) {
        await new Promise(resolve => setTimeout(resolve, killGraceMs));
        signalGroup(child.pid, 'SIGKILL');
      }
    });
    void escalation.catch(() => {});
  };
  signal.addEventListener('abort', terminate, { once: true });
  return new Promise<TurnExit>((resolve, reject) => {
    let spawnError = false;
    child.once('error', () => { spawnError = true; });
    child.once('close', async code => {
      signal.removeEventListener('abort', terminate);
      await registration;
      streamBuf += streamDecoder.end();
      let nl: number;
      while ((nl = streamBuf.indexOf('\n')) !== -1) {
        handleClaudeStreamLine(streamBuf.slice(0, nl), turn, onSession, usageTracker, snippet);
        streamBuf = streamBuf.slice(nl + 1);
      }
      if (streamBuf) {
        handleClaudeStreamLine(streamBuf, turn, onSession, usageTracker, snippet);
        streamBuf = '';
      }
      try {
        if (escalation) await escalation;
        else signalGroup(child.pid, 'SIGKILL');
      } catch (error) {
        reject(error);
        return;
      }
      if (child.pid) process.send?.({ type: 'host-cli-exit', pid: child.pid });
      const diagnostic = signal.aborted ? String(signal.reason.message) : spawnError ? '无法启动宿主机 Claude CLI' : '';
      resolve({ code: signal.aborted || spawnError ? null : code, stdout: redact(stdout.text()), stderr: redact([diagnostic, stderr.text()].filter(Boolean).join('\n')) });
    });
    // 提前退出的 CLI 可能还没有读 stdin。
    child.stdin.on('error', () => {});
    const registration = register(child.pid).then(() => {
      if (!signal.aborted && !spawnError && child.exitCode === null && child.signalCode === null) {
        turn.onReady?.();
        child.stdin.end(turn.prompt);
      }
    }).catch(error => {
      spawnError = true;
      console.error(`登记 Claude CLI 进程失败：${error instanceof Error ? error.name : typeof error}`);
      signalGroup(child.pid, 'SIGKILL');
    });
  });
}

export function createHostClaudeRuntime({ stateDir, providers, sessions, binary, env = process.env, timeoutMs = 30 * 60_000, killGraceMs = 1_000 }: HostClaudeOptions): RunnerContainers & {
  resetSession(id: string, providerId?: string): Promise<void>;
} {
  const live = new Map<string, LiveTurn>();
  const localSessions = new Map<string, Map<string, { session_id: string; external_id: string }>>();
  const root = resolve(stateDir, 'host-claude');
  const agentDir = (id: string) => ensureIsolatedWorkDir(root, id);
  const configDir = (id: string) => join(root, `turn-${createHash('sha256').update(id).digest('hex')}`);
  const checkedMcp = new Map<string, string>();
  ensurePrivateDir(root);
  const registry = hostTurnRegistry(stateDir, 'claude', root);

  async function run(turn: TurnRequest, id: string, signal: AbortSignal): Promise<TurnExit> {
    const provider = providers.get(turn.provider_id);
    if (provider?.runtime !== 'claude') return stopped('不是 Claude Code 提供商');
    const bin = binary ?? (provider.auth === 'oauth' ? provider.cli_path : undefined) ?? resolveHostBinary('claude', { path: env.PATH, home: env.HOME });
    if (!bin) return stopped('宿主机未安装 Claude CLI');
    const port = URL.parse(turn.url)?.port;
    if (!port) return stopped('缺少宿主机 daemon 端口');
    const base = `http://127.0.0.1:${port}`;
    const url = `${base}/mcp`;
    if (checkedMcp.get(id) !== url) {
      checkedMcp.delete(id);
      try {
        const reply = await fetch(url, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${turn.token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]), redirect: 'error',
        });
        await reply.body?.cancel();
        if (reply.status !== 200) return stopped('无法连接 Octopus MCP', EXIT_MCP_UNREACHABLE);
        checkedMcp.set(id, url);
      } catch {
        return signal.aborted ? stopped(signal.reason.message) : stopped('无法连接 Octopus MCP', EXIT_MCP_UNREACHABLE);
      }
    }
    if (signal.aborted) return stopped(signal.reason.message);

    const profile = ensureIsolatedWorkDir(agentDir(id), provider.id);
    const cwd = join(profile, 'work');
    ensurePrivateDir(cwd);
    let previous: { session_id: string; external_id: string } | null | undefined;
    try {
      previous = sessions ? sessions.get(id, provider.id) : localSessions.get(id)?.get(provider.id);
    } catch (e) {
      console.error(`读取 Claude 会话映射失败：${e instanceof Error ? e.message : String(e)}`);
    }
    const resume = previous?.session_id === turn.session_id ? previous.external_id : undefined;
    let uuid = resume ?? randomUUID();
    const childEnv: NodeJS.ProcessEnv = {};
    let unregister: (() => void) | undefined;
    const dir = configDir(id);
    const mcp = join(dir, 'mcp.json');
    ensurePrivateDir(dir);
    const register = async (pid: number | undefined) => { unregister = await registry.register(pid, dir); };
    let keepConfig = false;
    try {
      writePrivate(mcp, mcpConfig(url, turn.token));
      const buildArgs = (mode: '--resume' | '--session-id', sessionUuid: string) => {
        const list = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', mode, sessionUuid,
          '--model', turn.model, '--append-system-prompt', turn.system, '--mcp-config', mcp, '--permission-mode', 'bypassPermissions',
          '--disable-slash-commands', '--system-prompt-snapshot', 'off'];
        if (turn.disableBuiltinTools) list.push('--tools', '', '--strict-mcp-config');
        else if (turn.capabilities?.web_search === false) list.push('--disallowedTools', 'WebSearch,WebFetch');
        if (turn.effort) list.push('--effort', turn.effort);
        if (provider.auth === 'api_key') list.push('--settings', join(dir, 'settings.json'), '--setting-sources', '');
        return list;
      };
      if (provider.auth === 'api_key') {
        for (const key of ['PATH', 'LANG', 'LC_ALL', 'TERM', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR']) {
          if (env[key] !== undefined) childEnv[key] = env[key];
        }
        const home = join(profile, 'home');
        const config = join(profile, 'config');
        const data = join(profile, 'data');
        const cache = join(profile, 'cache');
        for (const path of [home, config, data, cache]) ensurePrivateDir(path);
        const settings = join(dir, 'settings.json');
        if (!existsSync(settings) || readFileSync(settings, 'utf8') !== '{}') writePrivate(settings, '{}');
        Object.assign(childEnv, {
          HOME: home, CLAUDE_CONFIG_DIR: config, XDG_CONFIG_HOME: config, XDG_DATA_HOME: data, XDG_CACHE_HOME: cache,
          ANTHROPIC_BASE_URL: `${base}${MODEL_PROXY_PREFIX}${provider.id}`, ANTHROPIC_AUTH_TOKEN: turn.token, ANTHROPIC_API_KEY: '',
          NO_PROXY: '127.0.0.1,localhost',
        });
      } else {
        for (const [key, value] of Object.entries(env)) {
          if (!key.startsWith('ANTHROPIC_') && key !== 'CLAUDECODE') childEnv[key] = value;
        }
        childEnv.HOME = env.HOME ?? homedir();
      }
      let savedSessionId: string | undefined;
      const saveSession = (externalId: string) => {
        if (!externalId || savedSessionId === externalId) return;
        try {
          if (sessions) sessions.set(id, provider.id, turn.session_id, externalId);
          else {
            const stored = localSessions.get(id) ?? new Map();
            stored.set(provider.id, { session_id: turn.session_id, external_id: externalId });
            localSessions.set(id, stored);
          }
          savedSessionId = externalId;
        } catch (e) {
          console.error(`保存 Claude 会话映射失败：${e instanceof Error ? e.message : String(e)}`);
        }
      };
      const clearSession = () => {
        savedSessionId = undefined;
        try {
          sessions?.delete(id, provider.id);
          localSessions.get(id)?.delete(provider.id);
        } catch (e) {
          console.error(`清理失效 Claude 会话映射失败：${e instanceof Error ? e.message : String(e)}`);
        }
      };
      const parseResult = (stdout: string) => {
        const lines = stdout.trimEnd().split('\n');
        let resultIndex = -1;
        let resultData: z.output<typeof resultSchema> | undefined;
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const raw: unknown = JSON.parse(lines[i]);
            const parsed = resultSchema.safeParse(raw);
            if (parsed.success && (parsed.data.type === 'result' || i === lines.length - 1)) {
              resultIndex = i;
              resultData = parsed.data;
              break;
            }
          } catch { /* skip non-JSON lines */ }
        }
        return { lines, resultIndex, resultData };
      };
      let exit = await runClaude(bin, buildArgs(resume ? '--resume' : '--session-id', uuid), childEnv, cwd, turn, signal, killGraceMs, register, saveSession);
      let parsed = parseResult(exit.stdout);
      // --resume 命中不存在的旧会话时自动清除失效映射，退回新会话重试一次，避免永久卡死。
      if (resume && !signal.aborted && isMissingSessionError(exit, parsed.resultData)) {
        unregister?.();
        unregister = undefined;
        clearSession();
        uuid = randomUUID();
        exit = await runClaude(bin, buildArgs('--session-id', uuid), childEnv, cwd, turn, signal, killGraceMs, register, saveSession);
        parsed = parseResult(exit.stdout);
      }
      const { lines, resultIndex, resultData } = parsed;
      if (exit.code !== 0 || resultData?.is_error) checkedMcp.delete(id);
      if (!resultData || resultIndex < 0) return exit;
      if (exit.code === 0 && !resultData.is_error) {
        saveSession(resultData.session_id || uuid);
        const normalized = JSON.stringify({ ...resultData, terminal_reason: resultData.terminal_reason ?? 'completed' });
        if (resultIndex === lines.length - 1) lines[resultIndex] = normalized;
        else lines.push(normalized);
        exit.stdout = lines.join('\n');
        keepConfig = true;
      } else if (resultIndex !== lines.length - 1) {
        lines.push(JSON.stringify(resultData));
        exit.stdout = lines.join('\n');
      }
      return exit;
    } catch (error) {
      checkedMcp.delete(id);
      throw error;
    } finally {
      turn.revoke?.();
      try {
        if (!keepConfig || signal.aborted) rmSync(dir, { recursive: true, force: true });
        else rmSync(mcp, { force: true });
      } finally {
        unregister?.();
      }
    }
  }

  async function kill(id: string) {
    const entry = live.get(id);
    if (!entry) return;
    entry.abort.abort(new Error('已要求停止'));
    await entry.finished;
  }

  async function resetSession(id: string, providerId?: string) {
    await kill(id);
    sessions?.delete(id, providerId);
    if (providerId === undefined) localSessions.delete(id);
    else localSessions.get(id)?.delete(providerId);
  }

  return {
    async start(turn) {
      const id = agentId(turn.agent);
      if (live.has(id)) return stopped('这个 Agent 已有正在运行的轮次');
      const abort = new AbortController();
      const timeout = turn.signal ? undefined : setTimeout(() => abort.abort(new Error('Claude CLI 运行超时')), timeoutMs);
      const signal = turn.signal ? AbortSignal.any([abort.signal, turn.signal]) : abort.signal;
      const finished = run(turn, id, signal).finally(() => {
        clearTimeout(timeout);
        live.delete(id);
      });
      live.set(id, { abort, finished });
      return finished;
    },
    kill,
    resetSession,
    async removeVolume(id) {
      await resetSession(id);
      rmSync(agentDir(id), { recursive: true, force: true });
      rmSync(configDir(id), { recursive: true, force: true });
      checkedMcp.delete(id);
    },
    sweep: registry.sweep,
    async stop() { await Promise.all([...live.keys()].map(kill)); },
  };
}
