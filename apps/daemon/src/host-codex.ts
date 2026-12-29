import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { mkdir, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { activityChunks, createActivitySnippet, safeActivityLine, safeToolName } from './agent-activity.ts';
import { hostTurnRegistry, signalGroup } from './host-cli.ts';
import { createJsonRpc, JsonRpcError, type JsonRpc } from './jsonrpc-stdio.ts';
import { protocolFailure, type PauseCode } from './turn-failure.ts';
import type { ProviderSessionMap, RunnerContainers, TurnExit, TurnRequest } from './runtime.ts';

export interface HostCliOptions {
  binary: string | ((providerId: string) => string);
  stateDir: string;
  mcpUrl?: string;
  sessions?: ProviderSessionMap;
  idleTtlMs?: number;
}

const codexSkillSuppressionSupport = new Map<string, Promise<boolean>>();

function probeCodexSkipHostSkills(binary: string): Promise<boolean> {
  const cached = codexSkillSuppressionSupport.get(binary);
  if (cached) return cached;
  const probe = new Promise<boolean>(resolveProbe => {
    let settled = false;
    let out = '';
    const finish = (supported: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveProbe(supported);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(binary, ['features', 'list'], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      finish(false);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(false);
    }, 2_000).unref();
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      if (out.length < 64 * 1024) out += chunk;
    });
    child.once('error', () => finish(false));
    child.once('close', code => {
      finish(code === 0 && /\bskip_host_skill_discovery\b/.test(out));
    });
  });
  codexSkillSuppressionSupport.set(binary, probe);
  return probe;
}

export function createHostCodexRuntime(options: HostCliOptions): RunnerContainers {
  return createHostCliRuntime('Codex', options, false, async (_turn, binary) => {
    const args = ['app-server', '--listen', 'stdio://'];
    if (await probeCodexSkipHostSkills(binary)) {
      args.push('--enable', 'skip_host_skill_discovery');
    }
    return args;
  }, async ({ fresh, rpc, request, cwd, mcp, turn, resume, interrupt, isRevoked, session, retryLostSession, setSession }) => {
    let threadId: string | undefined;
    let activeTurnId: string | undefined;
    const priorTurnId = session?.lastTurnId;
    const startedTurn = Promise.withResolvers<string | undefined>();
    let turnStarted = false;
    let completed = false;
    rpc.onRequest(async (method, params) => {
      const turnId = turnStarted && isRecord(params) && params.threadId === threadId ? await startedTurn.promise : undefined;
      const active = turnStarted && !completed && !isRevoked() && isRecord(params);
      const approve = active && turnId !== undefined && params.turnId === turnId;
      switch (method) {
        case 'item/commandExecution/requestApproval':
        case 'item/fileChange/requestApproval':
          return { decision: approve && !turn.disableBuiltinTools ? 'accept' : 'decline' };
        case 'item/permissions/requestApproval':
          return { scope: 'turn', permissions: approve && !turn.disableBuiltinTools && isRecord(params.permissions) ? params.permissions : {} };
        case 'execCommandApproval':
        case 'applyPatchApproval':
          return { decision: !turn.disableBuiltinTools && active && params.conversationId === threadId ? 'approved' : 'abort' };
        case 'mcpServer/elicitation/request':
          return approve && params.serverName === 'octopus' && params.mode === 'form'
            ? { action: 'accept', content: {} }
            : { action: 'decline' };
        default:
          throw Object.assign(new Error('Method not found'), { code: -32601 });
      }
    });
    if (fresh) {
      await request('initialize', { clientInfo: { name: 'octopus', version: '0.1.0' }, capabilities: { experimentalApi: true } });
      rpc.notify('initialized', {});
    }
    const thread = {
      cwd, model: turn.model, developerInstructions: turn.system,
      ...(turn.disableBuiltinTools ? { sandbox: 'read-only', approvalPolicy: 'never' } : {}),
      config: {
        ...(turn.disableBuiltinTools ? {
          'features.shell_tool': false,
          'features.unified_exec': false,
          'features.image_generation': false,
          'features.view_image': false,
          'sandbox_workspace_write.network_access': false,
          web_search: 'disabled',
        } : {
          ...(turn.capabilities?.web_search !== undefined ? { web_search: turn.capabilities.web_search ? 'live' : 'disabled' } : {}),
          ...(turn.capabilities?.image_generation !== undefined ? { 'features.image_generation': turn.capabilities.image_generation } : {}),
        }),
        ...(turn.effort ? { model_reasoning_effort: turn.effort === 'max' ? 'xhigh' : turn.effort } : {}),
        mcp_servers: {
          octopus: {
            url: mcp.url, required: true, startup_timeout_sec: 10, tool_timeout_sec: 660,
            default_tools_approval_mode: 'approve', http_headers: { Authorization: mcp.authorization },
          },
        },
      },
    };
    threadId = session?.id;
    if (!threadId) {
      const startedThread = await resume(
        threadId => request<{ thread: { id: string } }>('thread/resume', { ...thread, threadId }),
        () => request<{ thread: { id: string } }>('thread/start', thread),
        result => result.thread.id,
      );
      threadId = startedThread.thread.id;
      setSession({ id: threadId });
    }
    let usage: Record<string, unknown> | undefined;
    rpc.on('thread/tokenUsage/updated', params => {
      if (turnStarted && !completed && isRecord(params) && params.threadId === threadId && (activeTurnId ? params.turnId === activeTurnId : priorTurnId === undefined || params.turnId !== priorTurnId)
        && isRecord(params.tokenUsage) && isRecord(params.tokenUsage.last)) {
        usage = params.tokenUsage.last;
        turn.onUsage?.(usage);
      }
    });
    const itemPhases = new Map<string, string>();
    const snippet = createActivitySnippet(96, turn.token);
    let activeMessageId: string | undefined;
    let activeMessageText = '';
    let hasFinalAnswer = false;
    const isCurrentTurn = (params: Record<string, unknown>) =>
      turnStarted && !completed && params.threadId === threadId && (activeTurnId ? typeof params.turnId !== 'string' || params.turnId === activeTurnId
      : priorTurnId === undefined || params.turnId !== priorTurnId);
    const resetActiveMessage = () => {
      const hadText = activeMessageText.length > 0;
      activeMessageId = undefined;
      activeMessageText = '';
      if (hadText) turn.onToolBoundary?.();
    };
    const itemActivityLabel = (item: Record<string, unknown>): string => {
      const type = typeof item.type === 'string' ? item.type : '';
      if (type === 'mcpToolCall') {
        const tool = safeToolName(item.tool) ?? safeToolName(item.name);
        return tool ? `调用 ${tool}` : '调用工具';
      }
      if (type === 'commandExecution') return '执行命令';
      if (type === 'fileChange') return '编辑文件';
      if (type === 'webSearch') return '搜索网页';
      if (type === 'imageGeneration') return '生成图片';
      if (type === 'reasoning') return '思考中…';
      if (type === 'agentMessage') return '正在回复…';
      const safeType = safeToolName(type);
      return safeType ? `Codex · ${safeType}` : 'Codex · 处理中';
    };
    rpc.on('item/started', params => {
      if (!isRecord(params) || !isCurrentTurn(params) || !isRecord(params.item) || typeof params.item.type !== 'string') return;
      snippet.reset();
      reportActivity(turn, itemActivityLabel(params.item));
      if (params.item.type === 'agentMessage') {
        const itemId = typeof params.item.id === 'string' ? params.item.id : undefined;
        const phase = typeof params.item.phase === 'string' ? params.item.phase : undefined;
        if (itemId && phase) itemPhases.set(itemId, phase);
        if (phase === 'commentary') return;
        if (phase === 'final_answer') hasFinalAnswer = true;
        if (itemId && activeMessageId !== undefined && activeMessageId !== itemId) resetActiveMessage();
        if (itemId) activeMessageId = itemId;
        return;
      }
      if (params.item.type !== 'reasoning' && params.item.type !== 'userMessage') {
        activeMessageId = undefined;
        activeMessageText = '';
        hasFinalAnswer = false;
        turn.onToolBoundary?.();
      }
    });
    const pushReasoningActivity = (params: unknown) => {
      if (!isRecord(params) || !isCurrentTurn(params)) return;
      if (typeof params.delta !== 'string' || !params.delta) return;
      const next = snippet.push(params.delta);
      if (next) reportActivity(turn, next);
    };
    rpc.on('item/reasoning/summaryTextDelta', pushReasoningActivity);
    rpc.on('item/reasoning/textDelta', pushReasoningActivity);
    rpc.on('item/agentMessage/delta', params => {
      if (!isRecord(params) || !isCurrentTurn(params)) return;
      if (typeof params.delta !== 'string' || !params.delta) return;
      const next = snippet.push(params.delta);
      if (next) reportActivity(turn, next);
      const itemId = typeof params.itemId === 'string' ? params.itemId : undefined;
      const phase = itemId ? itemPhases.get(itemId) : undefined;
      if (phase === 'commentary') return;
      if (hasFinalAnswer && phase !== 'final_answer') return;
      if (itemId && activeMessageId !== undefined && activeMessageId !== itemId) resetActiveMessage();
      if (itemId) activeMessageId = itemId;
      activeMessageText += params.delta;
      turn.onTextDelta?.(params.delta);
    });
    rpc.on('item/completed', params => {
      if (!isRecord(params) || !isCurrentTurn(params) || !isRecord(params.item) || params.item.type !== 'agentMessage') return;
      const itemId = typeof params.item.id === 'string' ? params.item.id : undefined;
      const phase = typeof params.item.phase === 'string' ? params.item.phase : (itemId ? itemPhases.get(itemId) : undefined);
      if (itemId && phase) itemPhases.set(itemId, phase);
      if (phase === 'commentary') {
        if (itemId && activeMessageId === itemId) resetActiveMessage();
        return;
      }
      if (phase === 'final_answer') hasFinalAnswer = true;
      const text = typeof params.item.text === 'string' ? params.item.text : undefined;
      if (text === undefined) return;
      if (itemId && activeMessageId !== undefined && activeMessageId !== itemId) {
        if (hasFinalAnswer && phase !== 'final_answer') return;
        resetActiveMessage();
      }
      if (itemId) activeMessageId = itemId;
      if (text !== activeMessageText) {
        if (text.startsWith(activeMessageText)) {
          const missing = text.slice(activeMessageText.length);
          activeMessageText = text;
          if (missing) turn.onTextDelta?.(missing);
        } else {
          if (activeMessageText) turn.onToolBoundary?.();
          activeMessageText = text;
          if (text) turn.onTextDelta?.(text);
        }
      }
    });
    type Completion = { status: string; error?: PauseCode };
    const completions = new Map<string, Completion>();
    const completion = Promise.withResolvers<Completion>();
    rpc.on('turn/completed', params => {
      if (!isRecord(params) || params.threadId !== threadId || !isRecord(params.turn)
        || typeof params.turn.id !== 'string' || typeof params.turn.status !== 'string') return;
      const result = { status: params.turn.status, error: protocolFailure(params.turn.error) };
      if (params.turn.id === activeTurnId) completion.resolve(result);
      else if (!activeTurnId && params.turn.id !== priorTurnId) completions.set(params.turn.id, result);
    });
    const disconnect = () => completion.reject(new Error('Codex app-server disconnected'));
    rpc.closedSignal.addEventListener('abort', disconnect, { once: true });
    void completion.promise.catch(() => {});
    try {
      // Cancellation during turn/start waits for the turn ID, with the shared force-stop deadline.
      interrupt(() => {});
      turn.onReady?.();
      turnStarted = true;
      const started = await request<{ turn: { id: string } }>('turn/start', {
        ...(turn.disableBuiltinTools ? { sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' } : {}),
        threadId, cwd, input: [{ type: 'text', text: turn.prompt }],
      });
      activeTurnId = started.turn.id;
      setSession({ id: threadId, lastTurnId: activeTurnId });
      startedTurn.resolve(activeTurnId);
      interrupt(() => {
        if (!completed) void rpc.request('turn/interrupt', { threadId, turnId: activeTurnId }).catch(() => {});
      });
      const { status, error } = completions.get(activeTurnId) ?? await completion.promise;
      completed = true;
      const reason = status === 'completed' || status === 'interrupted' ? status : 'failed';
      return hostTurnResult('Codex', reason, 1, usage, reason === 'failed' ? error : undefined);
    } catch (error) {
      // Only retry rejection of turn/start, never a turn that already started.
      if (!activeTurnId) retryLostSession(error);
      throw error;
    } finally {
      rpc.closedSignal.removeEventListener('abort', disconnect);
      startedTurn.resolve(undefined);
    }
  });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function reportActivity(turn: TurnRequest, line: string): void {
  const safe = safeActivityLine(line, turn.token);
  if (safe) turn.onOutput?.(safe);
}

export function hostTurnResult(cli: string, reason: 'completed' | 'interrupted' | 'failed' | 'timeout' | 'session_mismatch', turns: number, usage?: Record<string, unknown>, error?: PauseCode): TurnExit {
  const ok = reason === 'completed';
  return {
    code: ok ? 0 : 1,
    stdout: JSON.stringify({ is_error: !ok, terminal_reason: reason, num_turns: turns, ...(error ? { error } : {}), ...(usage ? { usage } : {}) }),
    stderr: ok ? '' : `${cli} turn ${reason.replaceAll('_', ' ')}`,
  };
}

const PROCESS_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'XDG_CACHE_HOME', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_ORGANIZATION', 'OPENAI_PROJECT'];
const MCP_HEADERS = ['accept', 'content-type', 'content-length', 'mcp-protocol-version', 'mcp-session-id', 'last-event-id', 'origin'];
const MCP_REPLY_HEADERS = ['content-type', 'content-length', 'content-encoding', 'mcp-session-id', 'www-authenticate', 'cache-control', 'allow', 'retry-after'];

function pickHeaders(headers: IncomingHttpHeaders, names: string[]): IncomingHttpHeaders {
  return Object.fromEntries(names.flatMap(name => headers[name] === undefined ? [] : [[name, headers[name]]]));
}

async function createTurnMcp() {
  const authorization = `Bearer ${randomBytes(32).toString('hex')}`;
  const expected = Buffer.from(authorization);
  let active: { url: URL; token: string; abort: AbortController } | undefined;
  let listed = false;
  const server = createServer((req, res) => {
    const turn = active;
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (req.url !== '/mcp' || !turn || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.writeHead(401).end();
      return;
    }
    // Bind requests already received to this turn, even if the next turn starts while they are in flight.
    const send = turn.url.protocol === 'https:' ? httpsRequest : httpRequest;
    const upstream = send(turn.url, {
      method: req.method, signal: turn.abort.signal,
      headers: { ...pickHeaders(req.headers, MCP_HEADERS), authorization: `Bearer ${turn.token}` },
    }, reply => {
      if (active === turn && !listed && reply.statusCode === 200 && sampleLength <= 4096) {
        try {
          const rpc: unknown = JSON.parse(Buffer.concat(sample).toString());
          listed = isRecord(rpc) && rpc.jsonrpc === '2.0' && rpc.method === 'tools/list'
            && (typeof rpc.id === 'number' || typeof rpc.id === 'string');
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
      }
      reply.on('error', () => res.destroy());
      res.writeHead(reply.statusCode ?? 502, pickHeaders(reply.headers, MCP_REPLY_HEADERS));
      reply.pipe(res);
    });
    const sample: Buffer[] = [];
    let sampleLength = 0;
    if (!listed && req.method === 'POST') req.on('data', (chunk: Buffer) => {
      sampleLength += chunk.length;
      if (sampleLength <= 4096) sample.push(chunk);
    });
    res.once('close', () => { if (!res.writableFinished) upstream.destroy(); });
    upstream.on('error', error => {
      if (turn.abort.signal.aborted || res.destroyed || res.headersSent) res.destroy();
      else {
        console.error(`宿主机 MCP 转发失败：${error.name}`);
        res.writeHead(502).end();
      }
    });
    req.pipe(upstream);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  server.unref();
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('宿主机 MCP 转发未获得端口');
  const deactivate = () => {
    const turn = active;
    active = undefined;
    turn?.abort.abort();
  };
  return {
    url: `http://127.0.0.1:${address.port}/mcp`, authorization,
    activate(url: URL, token: string) { active = { url, token, abort: new AbortController() }; },
    async confirmListing() {
      // The native client can cache tools/list, but runner requires authenticated readiness each turn.
      if (!listed || !active) return;
      const { url, token, abort } = active;
      const response = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5_000)]),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      await response.body?.cancel();
      if (response.status !== 200) throw new Error('宿主机 MCP 工具清单校验失败');
    },
    deactivate,
    close() {
      deactivate();
      server.close();
      server.closeAllConnections();
    },
  };
}

type TurnMcp = Awaited<ReturnType<typeof createTurnMcp>>;
interface NativeSession {
  id: string;
  lastTurnId?: string;
  configOptions?: unknown;
  model?: string;
  effort?: TurnRequest['effort'];
}

interface HostTurn {
  rpc: JsonRpc;
  fresh: boolean;
  request<T>(method: string, params: unknown): Promise<T>;
  turn: TurnRequest;
  cwd: string;
  mcp: Pick<TurnMcp, 'url' | 'authorization'>;
  session?: NativeSession;
  setSession(session: NativeSession): void;
  retryLostSession(error: unknown): void;
  resume<T>(load: (id: string) => Promise<T>, start: () => Promise<T>, id: (result: T) => string): Promise<T>;
  interrupt(send: () => void): void;
  isRevoked(): boolean;
}

interface ActiveTurn {
  done: Promise<TurnExit>;
  cancel(): void;
}

interface HostProcess {
  fingerprint: string;
  child: ChildProcessWithoutNullStreams;
  rpc: JsonRpc;
  connected: boolean;
  mcp: TurnMcp;
  session?: NativeSession;
  logicalSessionId: string;
  idleUntil?: number;
  idleTimer?: NodeJS.Timeout;
  dispose(): Promise<void>;
}

// Native session IDs survive process replacement. MCP authorization does not survive a turn.
export function createHostCliRuntime(
  cli: string,
  options: HostCliOptions,
  jsonrpcField: boolean,
  args: string[] | ((turn: TurnRequest, binary: string) => string[] | Promise<string[]>),
  run: (context: HostTurn) => Promise<TurnExit>,
): RunnerContainers {
  const registry = hostTurnRegistry(options.stateDir, jsonrpcField ? 'agy' : 'codex');
  const directory = (id: string) => resolve(options.stateDir, cli.toLowerCase(), createHash('sha256').update(id).digest('hex'));
  const sessions = new Map<string, Map<string, { session_id: string; external_id: string }>>();
  const active = new Map<string, ActiveTurn>();
  const resetting = new Set<string>();
  const processes = new Map<string, HostProcess>();
  const idleTtlMs = options.idleTtlMs ?? 10 * 60_000;
  let stopped = false;

  async function kill(id: string) {
    const running = active.get(id);
    running?.cancel();
    await running?.done;
    await processes.get(id)?.dispose();
  }

  return {
    start(turn) {
      const id = `${turn.agent.name}.${turn.agent.channel}`;
      if (stopped || resetting.has(id) || active.has(id)) throw new Error(`${cli} runtime unavailable for this agent`);
      let revoked = false;
      let proc: HostProcess | undefined;
      function revoke() {
        if (revoked) return;
        revoked = true;
        proc?.mcp.deactivate();
        turn.revoke?.();
      }
      const abort = new AbortController();
      const signal = turn.signal ? AbortSignal.any([abort.signal, turn.signal]) : abort.signal;
      let cancelled = false;
      let timedOut = false;
      let sendInterrupt: (() => void) | undefined;
      let cancelTimer: NodeJS.Timeout | undefined;
      let idleTimer: NodeJS.Timeout | undefined;
      const resetIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          timedOut = true;
          revoke();
          abort.abort();
        }, 15 * 60_000).unref();
      };
      const done = execute().finally(() => active.delete(id));
      active.set(id, { done, cancel() {
        if (cancelled) return;
        cancelled = true;
        revoke();
        if (sendInterrupt) {
          sendInterrupt();
          cancelTimer = setTimeout(() => abort.abort(), 10_000).unref();
        } else abort.abort();
      } });
      return done;

      async function execute() {
        let keep = false;
        const listeners: (() => void)[] = [];
        try {
          const mcp = URL.parse(options.mcpUrl ?? turn.url);
          if (!mcp || !['http:', 'https:'].includes(mcp.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(mcp.hostname)
            || mcp.pathname !== '/mcp' || mcp.username || mcp.password || mcp.search || mcp.hash) throw new Error('INVALID_MCP_URL');
          let mapping = options.sessions ? options.sessions.get(id, turn.provider_id) : sessions.get(id)?.get(turn.provider_id);
          if (mapping && mapping.session_id !== turn.session_id) {
            options.sessions?.delete(id, turn.provider_id);
            sessions.get(id)?.delete(turn.provider_id);
            await processes.get(id)?.dispose();
            mapping = undefined;
          }
          const work = join(directory(id), 'work');
          await mkdir(work, { recursive: true, mode: 0o700 });
          const cwd = await realpath(work);
          signal.throwIfAborted();
          const binary = typeof options.binary === 'string' ? options.binary : options.binary(turn.provider_id);
          const argv = typeof args === 'function' ? await args(turn, binary) : args;
          const fingerprint = createHash('sha256').update(JSON.stringify([
            binary, argv, cwd, PROCESS_ENV.map(key => process.env[key]), turn.provider_id,
            ...(jsonrpcField ? [turn.effort === undefined] : [turn.model, turn.effort]), turn.disableBuiltinTools,
            turn.disableBuiltinTools ? null : (turn.capabilities ?? null), turn.system,
          ])).digest('hex');
          proc = processes.get(id);
          if (proc && (proc.fingerprint !== fingerprint || proc.logicalSessionId !== turn.session_id
            || proc.session?.id !== mapping?.external_id || (proc.idleUntil ?? 0) <= Date.now() || proc.rpc.closedSignal.aborted)) {
            await proc.dispose();
            proc = undefined;
          }
          const retrySession = Symbol('retry on a fresh process');
          let retried = false;
          for (;;) {
            signal.throwIfAborted();
            const fresh = !proc;
            if (!proc) {
              const bridge = await createTurnMcp();
              let child: ChildProcessWithoutNullStreams;
              try {
                signal.throwIfAborted();
                child = spawn(binary, argv, { cwd, detached: true });
              } catch (error) {
                bridge.close();
                throw error;
              }
              const rpc = createJsonRpc(child, { jsonrpcField });
              child.stderr.resume();
              const exited = new Promise<void>(resolveExit => child.once('close', resolveExit));
              let disposing: Promise<void> | undefined;
              const entry: HostProcess = {
                fingerprint, child, rpc, mcp: bridge, logicalSessionId: turn.session_id, connected: false,
                dispose() {
                  disposing ??= (async () => {
                    entry.idleUntil = 0;
                    clearTimeout(entry.idleTimer);
                    bridge.close();
                    if (entry.session && !rpc.closedSignal.aborted) {
                      try {
                        await rpc.request(jsonrpcField ? 'session/close' : 'thread/unsubscribe',
                          jsonrpcField ? { sessionId: entry.session.id } : { threadId: entry.session.id }, AbortSignal.timeout(1_000));
                      } catch (error) {
                        console.error(`宿主机 ${cli} 会话清理失败：${error instanceof Error ? error.name : typeof error}`);
                      }
                    }
                    rpc.close();
                    signalGroup(child.pid, 'SIGKILL');
                    await exited;
                    if (processes.get(id) === entry) processes.delete(id);
                  })();
                  return disposing;
                },
              };
              child.once('spawn', () => { entry.connected = true; });
              child.once('error', () => { void entry.dispose(); });
              child.once('exit', () => { void entry.dispose(); });
              void rpc.closed.then(() => { if (entry.idleUntil !== undefined) void entry.dispose(); });

              processes.set(id, entry);
              proc = entry;
              const registered = registry.register(child.pid);
              void exited.then(() => registered.then(unregister => unregister(), () => {}));
              await registered;
            }
            signal.throwIfAborted();
            const entry = proc;
            const { child, rpc, mcp: bridge } = entry;
            clearTimeout(proc.idleTimer);
            proc.idleUntil = undefined;
            const stopRpc = () => {
              revoke();
              rpc.close();
            };
            const output = activityChunks(line => reportActivity(turn, line.replaceAll(bridge.authorization.slice(7), '***')));
            signal.addEventListener('abort', stopRpc, { once: true });
            child.stderr.on('data', output);
            child.stdout.on('data', resetIdle);
            listeners.push(() => {
              signal.removeEventListener('abort', stopRpc);
              child.stderr.off('data', output);
              child.stdout.off('data', resetIdle);
              rpc.onRequest(async () => { throw Object.assign(new Error('Method not found'), { code: -32601 }); });
            });
            resetIdle();
            bridge.activate(mcp, turn.token);
            if (entry.session) await bridge.confirmListing();
            const result = await run({
              fresh, rpc: { ...rpc, on(method, handler) {
                const off = rpc.on(method, handler);
                listeners.push(off);
                return off;
              } }, turn, cwd, mcp: bridge, isRevoked: () => revoked, session: entry.session,
              setSession(session) { entry.session = session; },
              retryLostSession(error) {
                if (!fresh && !retried && !signal.aborted && !revoked && error instanceof JsonRpcError
                  && [-32001, -32002, -32004].includes(error.code) && !protocolFailure(error)) throw retrySession;
              },
              async request<T>(method: string, params: unknown) {
                const deadline = AbortSignal.timeout(60_000);
                try {
                  return await rpc.request<T>(method, params, AbortSignal.any([signal, deadline]));
                } catch (error) {
                  if (deadline.aborted && !signal.aborted) timedOut = true;
                  throw error;
                }
              },
              async resume(load, start, externalId) {
                if (mapping) {
                  try {
                    return await load(mapping.external_id);
                  } catch (error) {
                    if (cancelled || !(error instanceof JsonRpcError) || ![-32600, -32602, -32001, -32002, -32004].includes(error.code)) throw error;
                    options.sessions?.delete(id, turn.provider_id);
                    sessions.get(id)?.delete(turn.provider_id);
                  }
                }
                const result = await start();
                const external = externalId(result);
                if (typeof external !== 'string' || !external) throw new Error(`${cli} returned no session ID`);
                if (options.sessions) options.sessions.set(id, turn.provider_id, turn.session_id, external);
                else {
                  const providers = sessions.get(id) ?? new Map();
                  providers.set(turn.provider_id, { session_id: turn.session_id, external_id: external });
                  sessions.set(id, providers);
                }
                return result;
              },
              interrupt(send) {
                sendInterrupt = send;
                if (cancelled) send();
              },
            }).catch(async error => {
              if (error !== retrySession) throw error;
              retried = true;
              sendInterrupt = undefined;
              clearTimeout(idleTimer);
              for (const remove of listeners.splice(0)) remove();
              await proc?.dispose();
              proc = undefined;
              return undefined;
            });
            if (!result) continue;
            revoke();
            if (timedOut) return hostTurnResult(cli, 'timeout', 0);
            if (cancelled && result.code === 0) return hostTurnResult(cli, 'interrupted', 1);
            keep = result.code === 0 && !rpc.closedSignal.aborted && !signal.aborted && !cancelled;
            return result;
          }
        } catch (error) {
          if (!signal.aborted && !cancelled) console.error(`宿主机 ${cli} 轮次失败：${error instanceof Error ? error.name : typeof error}`);
          const diagnostic = !cancelled && !timedOut ? protocolFailure(error) : undefined;
          const failure = hostTurnResult(cli, cancelled ? 'interrupted' : timedOut ? 'timeout' : 'failed', 0, undefined, diagnostic);
          return proc?.connected || cancelled || timedOut ? failure : { ...failure, code: null };
        } finally {
          revoke();
          clearTimeout(idleTimer);
          clearTimeout(cancelTimer);
          for (const remove of listeners) remove();
          if (proc) {
            if (keep && processes.get(id) === proc) {
              const entry = proc;
              entry.idleUntil = Date.now() + idleTtlMs;
              entry.idleTimer = setTimeout(() => { void entry.dispose(); }, idleTtlMs).unref();
            } else await proc.dispose();
          }
        }
      }
    },
    kill,
    async evictIdle(id) {
      if (!active.has(id)) await processes.get(id)?.dispose();
    },
    async removeVolume(id) {
      if (resetting.has(id)) throw new Error(`${cli} reset already in progress`);
      resetting.add(id);
      try {
        await kill(id);
        await rm(directory(id), { recursive: true, force: true });
        options.sessions?.delete(id);
        sessions.delete(id);
      } finally {
        resetting.delete(id);
      }
    },
    async sweep() {
      await registry.sweep();
      await Promise.all([...processes.values()].filter(entry => entry.idleUntil !== undefined && entry.idleUntil <= Date.now()).map(entry => entry.dispose()));
    },
    async stop() {
      stopped = true;
      await Promise.all([...new Set([...active.keys(), ...processes.keys()])].map(kill));
    },
  };
}
