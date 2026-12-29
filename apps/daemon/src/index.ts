import type { Peer } from './peer.ts';
import { constants, createWriteStream, lstatSync, rmSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { artifactPath, attachmentView, formatUploadLimit, getMaxUploadBytes, registerAssetList, resourceChannel, saveStreamedUpload } from './artifact.ts';
import type { Store } from './store.ts';
import { ensurePrivateDir } from './state.ts';
import { toolSummary } from './agent-activity.ts';
import type { BrowserEngineEvent } from './browser.ts';
import { z } from 'zod';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex, Readable, Writable } from 'node:stream';
import { CmdError, createCatalog, type Cmd, type DisabledReason, type Dynamic, type ExecuteResult, type Failure } from '@octopus/catalog';
import { cardCaller, roleOf, userAccountOf, type Role } from './address.ts';
import { ADMIN, createAgentTokens, type Auth } from './auth.ts';
import type { GrantCommandPolicy, Risk } from './approval.ts';
import type { RevealedCredential } from './credential.ts';
import type { Mailbox } from './mailbox.ts';
import type { Log } from './log.ts';
import { MODEL_PROXY_PREFIX, type ModelProxy } from './model-proxy.ts';
import { READ_ONLY, type Turns } from './runner.ts';
import { findSandboxBlock, renderSandboxDocument, resolveEffectiveSystemUiSpec, scopeCustomCss, synthesizeSandboxCsp, type SystemUiSpec, type UiBridge } from './ui-copilot.ts';
import { CANVAS_BATCH_MAX, CANVAS_SANDBOX_CSP, canvasDownloadDisposition, createCanvasDirect, renderCanvasSandboxDocument, type CanvasUpdatedEvent } from './canvas.ts';
import { serveWebFile } from './web.ts';
import { createSockets, refuseUpgrade, type BinarySocket } from './ws.ts';

export type StreamUploadResult =
  | { status: 'ok'; tempPath: string; sha256: string; size: number }
  | { status: 'too_large' }
  | { status: 'aborted' };

function destroyWriteStream(ws: Writable, cleanup: () => void): Promise<void> {
  return new Promise(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    if (ws.closed) { done(); return; }
    ws.once('close', done);
    ws.once('error', done);
    ws.destroy();
  });
}

export async function streamUploadToTemp(
  request: Readable & { headers: IncomingMessage['headers']; complete?: boolean },
  root: string,
  maxBytes: number,
  openWriteStream: (tempPath: string) => Writable = tempPath => createWriteStream(tempPath, { flags: 'wx', mode: 0o600 }),
): Promise<StreamUploadResult> {
  const declared = request.headers['content-length'];
  if (declared !== undefined && Number(declared) > maxBytes) {
    return { status: 'too_large' };
  }
  ensurePrivateDir(root);
  const tempPath = join(root, `.upload-${randomBytes(12).toString('hex')}`);
  const hash = createHash('sha256');
  let receivedBytes = 0;
  let settled = false;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { rmSync(tempPath, { force: true }); } catch {}
  };
  let ws: Writable;
  try {
    ws = openWriteStream(tempPath);
  } catch (err) {
    cleanup();
    throw err;
  }

  return new Promise<StreamUploadResult>((resolve, reject) => {
    let ending = false;
    let aborting = false;
    let writeError: Error | null = null;
    const detachRequest = () => {
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('aborted', onAbort);
      request.off('close', onClose);
      request.off('error', onReqError);
    };

    const finish = (outcome: StreamUploadResult | Error) => {
      if (settled) return;
      settled = true;
      aborting = true;
      detachRequest();
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };

    const onWsFinish = () => {
      if (aborting || settled) return;
      if (writeError) { abortAndCleanup(writeError); return; }
      finish({ status: 'ok', tempPath, sha256: hash.digest('hex'), size: receivedBytes });
    };

    const abortAndCleanup = (outcome: StreamUploadResult | Error) => {
      if (aborting || settled) return;
      aborting = true;
      detachRequest();
      request.pause();
      ws.off('finish', onWsFinish);
      void destroyWriteStream(ws, cleanup).then(() => finish(outcome));
    };

    const onData = (chunk: Buffer) => {
      if (aborting || ending || settled) return;
      receivedBytes += chunk.length;
      if (receivedBytes > maxBytes) {
        abortAndCleanup({ status: 'too_large' });
        return;
      }
      hash.update(chunk);
      if (!ws.write(chunk)) {
        request.pause();
        ws.once('drain', () => { if (!aborting && !ending && !settled) request.resume(); });
      }
    };

    const onEnd = () => {
      if (aborting || ending || settled) return;
      if (writeError) { abortAndCleanup(writeError); return; }
      ending = true;
      detachRequest();
      ws.once('finish', onWsFinish);
      ws.end();
    };

    const onAbort = () => abortAndCleanup({ status: 'aborted' });
    const onClose = () => {
      if (!aborting && !ending && !settled && !request.complete) abortAndCleanup({ status: 'aborted' });
    };
    const onReqError = (err: Error) => abortAndCleanup(err);

    ws.on('error', (err: Error) => {
      writeError = err;
      if (!aborting && !settled) abortAndCleanup(err);
    });

    request.on('data', onData);
    request.once('end', onEnd);
    request.once('aborted', onAbort);
    request.once('close', onClose);
    request.once('error', onReqError);
  });
}

// roles 为能看到、能执行这个 cmd 的角色（第 7 节的权限表）；表里“本项目”“本频道”这类范围由 cmd 自己按调用者收窄。
// grantable 的 cmd 只给派生时被授予了它的前缀的 worker（第 8.2 节）。
// hostOnly 的 cmd 只在 octopus 项目可见（第 7 节“宿主权限”）：别的项目的 Agent 和 user 看不到，授予了前缀也用不了。
// risk 是决策表的风险级别，reason 是需要确认时写给用户的原因（可选，第 7 节）；describe 里带 risk。
// details 是 describe 按调用者另带的内容（如 worker.spawn 的可选模型和属性，第 8.2 节）。
export type DaemonCmd<S extends Cmd['schema']> = Cmd<S> & {
  roles: readonly Role[]; ownerOnly?: boolean; grantable?: boolean; hostOnly?: boolean; risk: Risk; reason?: string; canvasReadable?: boolean; details?: (caller: string) => Record<string, unknown>;
};

const statusByCode: Record<Failure['error']['code'], number> = {
  NOT_FOUND: 404,
  INVALID_ARGUMENTS: 400,
  FORBIDDEN: 403,
  PERMISSION_DENIED: 403,
  CMD_DISABLED: 403,
  CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
  EXECUTION_FAILED: 500,
  CURRENT_PASSWORD_INCORRECT: 400,
  TOO_MANY_ATTEMPTS: 429,
};

// daemon 里的 cmd（daemon、artifact、browser、fs）的版本，随 daemon 发布（第 4.3 节）。
export const BUILTIN_VERSION = '1.0.0';

const MAX_BODY = 1024 * 1024;
const BATCH_MAX = 10;
const BATCH_ID_MAX = 128;
const REQUEST_ID_MAX = 200;
const ONE_TIME_RESULT_CMDS = new Set(['event.ingest_key_issue', 'account.token_issue', 'token.grant_issue']);
export const BATCH_MAX_BYTES = 256 * 1024;
const SESSION_COOKIE = 'octopus_session';
const ENTRIES = new Set(['/discover', '/describe', '/execute', '/execute_batch', '/login', '/logout', '/mcp']);
const PUSH_PATH = '/ws';
const NODE_SOCKET = '/node/v1/ws';
const VNC_PATH = /^\/browser\/vnc\/([^/?#]+)(?:\?.*)?$/;
const VNC_ID = /^[A-Za-z0-9._:-]+$/;
const CREDENTIAL_REVEAL_PATH = /^\/api\/credentials\/([^/?#]+)\/reveal$/;
const CANVAS_CALL_PATH = '/api/canvas/call';
const CANVAS_GRANTS_PATH = /^\/api\/canvas\/grants(?:\/([^/?#]+?)(?:\/revoke)?)?(?:\?.*)?$/;
const PROJECT_DELETE_PATH = /^\/api\/projects\/([^/?#]+)$/;
const CHANNEL_DELETE_PATH = /^\/api\/channels\/([^/?#]+)$/;
// 浏览器会话的 VNC 转发：vnc(id) 只查有没有这个会话，没有返回 null；连上游放在返回的 attach 里，握手成功后才调用，放弃时调 cancel 释放预占租期。
export type VncAttach = ((ws: BinarySocket) => void) & { cancel?: () => void };
const CMD_ENTRIES = ['discover', 'describe', 'execute', 'execute_batch'] as const;
type Entry = typeof CMD_ENTRIES[number];
const isEntry = (name: unknown): name is Entry => CMD_ENTRIES.some(entry => entry === name);
type Identity = { caller: string; signal?: AbortSignal };
type BatchItemResult = {
  index: number;
  name: string;
  request_id?: string;
  ok: boolean;
  state?: 'waiting' | 'uncertain';
  data?: unknown;
  error?: Failure['error'];
  uncertain?: true;
  skipped?: true;
  reason?: 'stopped_after_previous';
  truncated?: true;
};
// /mcp 的一次工具调用，只有元数据（第 4.2.1 节）。args 是参数的短哈希，用来看出重复；execute 只算 arguments，换 request_id 重试也相同。
// cmd 只记已注册的名称，模型写的其他文字不记；工具名不是已注册入口之一时 tool 记 invalid。
export type McpCall = { caller: string; tool: Entry | 'invalid'; cmd?: string; args: string; ok: boolean; code?: string; ms: number };
const shortHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 8);

// 结果超过 CLI 的阈值时，模型只看到前 2 KB 的预览，又没有读文件的工具（第 8.2 节，实测 50,000 字符完整送达）。
export const MCP_MAX_TEXT = 48_000;
const MCP_PROTOCOL = '2025-06-18';
const MCP_TOOLS = [
  {
    name: 'discover',
    description: '按关键字查找你能用的 cmd，返回名称、摘要、所属程序的版本和是否启用（停用的不能执行）。',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1 }, offset: { type: 'integer', minimum: 0 } }, additionalProperties: false },
  },
  {
    name: 'describe',
    description: '查看一个或多个（最多 10 个）cmd 的说明、输入 schema、所属程序的版本和是否启用。传 name 查单个，或传 names 批量查；带 host 时按这个目标看是否启用。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        names: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: BATCH_MAX },
        host: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'execute',
    description: '执行一个 cmd。有副作用的调用带 request_id，超时或结果不明时用同一个 request_id 重试。',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, arguments: { type: 'object' }, request_id: { type: 'string' } },
      required: ['name', 'arguments'],
      additionalProperties: false,
    },
  },
  {
    name: 'execute_batch',
    description: '批量执行多个（1～10 个）cmd。默认 parallel 并发执行；sequential 按顺序执行，遇到失败、等待确认或结果不明时立即停止并跳过剩余项。每项独立鉴权、审批和审计。',
    inputSchema: {
      type: 'object',
      properties: {
        calls: {
          type: 'array',
          minItems: 1,
          maxItems: BATCH_MAX,
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              arguments: { type: 'object' },
              request_id: { type: 'string' },
            },
            required: ['name'],
            additionalProperties: false,
          },
        },
        mode: { type: 'string', enum: ['parallel', 'sequential'] },
        batch_id: { type: 'string' },
      },
      required: ['calls'],
      additionalProperties: false,
    },
  },
];

function capBatchPayload(
  payload: { mode: 'parallel' | 'sequential'; batch_id: string; results: BatchItemResult[]; truncated?: true },
  fits: (json: string) => boolean,
) {
  if (fits(JSON.stringify(payload))) return payload;
  const results = payload.results.map(item => ({ ...item }));
  const capped = { ...payload, results, truncated: true as const };
  for (let i = results.length - 1; i >= 0 && !fits(JSON.stringify(capped)); i--) {
    if (results[i].data !== undefined) {
      const { data: _, ...rest } = results[i];
      results[i] = { ...rest, truncated: true };
    }
  }
  for (let i = results.length - 1; i >= 0 && !fits(JSON.stringify(capped)); i--) {
    const err = results[i].error;
    if (err) {
      const nextErr: Failure['error'] = {
        code: err.code,
        message: err.message.length > 200 ? `${err.message.slice(0, 199)}…` : err.message,
        ...(err.uncertain ? { uncertain: true } : {}),
        ...(err.note ? { note: err.note.length > 100 ? `${err.note.slice(0, 99)}…` : err.note } : {}),
      };
      results[i] = { ...results[i], error: nextErr, truncated: true };
    }
  }
  return capped;
}

function capDescribePayload<T extends { name: string; ok: boolean; command?: unknown; error?: Failure['error']; truncated?: true }>(
  payload: { items: T[]; truncated?: true },
  fits: (json: string) => boolean,
) {
  if (fits(JSON.stringify(payload))) return payload;
  const items = payload.items.map(item => ({ ...item }));
  const capped = { items, truncated: true as const };
  for (let i = items.length - 1; i >= 0 && !fits(JSON.stringify(capped)); i--) {
    if (items[i].command !== undefined) {
      const { command: _, ...rest } = items[i];
      items[i] = { ...rest, truncated: true } as T;
    }
  }
  return capped;
}

function clip(text: string) {
  if (text.length <= MCP_MAX_TEXT) return text;
  const suffix = `\n[结果共 ${text.length} 字符，超过 ${MCP_MAX_TEXT} 的部分已截断]`;
  const limit = MCP_MAX_TEXT - suffix.length;
  const end = /[\uDC00-\uDFFF]/.test(text[limit]) ? limit - 1 : limit;
  return text.slice(0, end) + suffix;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sessionToken(request: IncomingMessage) {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === SESSION_COOKIE && value.length) return value.join('=');
  }
  return undefined;
}

// 本机 http 不加 Secure；经反向代理走 HTTPS 时由代理带上 X-Forwarded-Proto。
function sessionCookie(request: IncomingMessage, value: string, maxAge: number) {
  const https = String(request.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https';
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${https ? '; Secure' : ''}`;
}

// WebSocket 不受 CORS 约束，SameSite 也拦不住同站的其他端口：浏览器带了 Origin 就要和 Host 一致。
function sameOrigin(request: IncomingMessage) {
  const { origin, host } = request.headers;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function decodeSafeParam(raw: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes('/') || decoded.includes('\\') || decoded === '.' || decoded === '..') return null;
  return decoded;
}

// 带 mailbox 时注册信箱与频道 cmd，执行记录和幂等记录写进消息表，worker 须已登记、没停止才能用 cmd；不带时幂等记录留在内存。带 web 时在同一端口提供这个目录里的界面文件。
// 带 turns 时轮内藏起 inbox.claim（discover、describe、execute 同一个判断），/mcp 记下这一轮有没有收到 tools/list 和第一个 tools/call（第 8.2 节）。
// 带 onMcpCall 时，/mcp 的每次工具调用结束后交给它。
// 带 dynamic 时目录里另有扩展程序的命令（第 6.1.1 节）：只给 worker，按授予的程序名前缀过滤，风险级别由它给出。
// visible 按项目所选服务收窄要凭证的程序命令（第 6.2.4 节），enabled 是命令开关（第 6.2 节），version 是所属程序的版本（第 4.3 节）。
// 一个实例服务所有调用者：用户凭登录会话，Agent 凭 daemon 签发的令牌，都由服务端认定，不从请求内容读取。
// 带 vnc 时 /browser/vnc/<id> 升级为二进制 WebSocket，和 /ws 一样只认同源的用户会话。
export function createDaemon({ auth, mailbox, web, pingMs, turns, onMcpCall, onAgentTool, onSocketOpen, uiBridge, uiStore, log, peer, dynamic, enabled, disabledReason, visible = () => true, discoverScope, version = () => BUILTIN_VERSION, modelProxy, vnc, assets, maxUploadBytes, revealCredential }: {
  auth: Auth; mailbox?: Mailbox; web?: string; pingMs?: number; turns?: Pick<Turns, 'allows' | 'listed' | 'called' | 'handled'> & Partial<Pick<Turns, 'channelPosted' | 'markPostChannelWork' | 'markPeerCompleted' | 'markDispatchedWork' | 'settle' | 'settleChannelPost' | 'settleOutbox' | 'markProgressed' | 'markWaitingApproval' | 'newQueued' | 'isSleeping' | 'triggeredBy'>>; onMcpCall?: (call: McpCall) => void; log?: Pick<Log, 'write'>; modelProxy?: ModelProxy;
  assets?: { store: Store; root: string };
  maxUploadBytes?: () => number;
  revealCredential?: (id: string) => RevealedCredential | null;
  onAgentTool?: (address: string, summary: string) => void;
  onSocketOpen?: (caller: string, send: (text: string) => boolean) => void;
  uiBridge?: UiBridge;
  uiStore?: Store;
  peer?: Peer; vnc?: (id: string) => Promise<VncAttach | null> | VncAttach | null;
  dynamic?: Dynamic & { risk(name: string): { risk: Risk; reason?: string } | undefined; canvasReadable?(name: string): boolean };
  enabled?: (name: string, caller: string, host?: string) => boolean;
  disabledReason?: (name: string, caller: string, host?: string) => DisabledReason | undefined;
  visible?: (caller: string, name: string) => boolean;
  discoverScope?: (caller: string) => { visible(name: string): boolean; enabled(name: string): boolean; disabledReason(name: string): DisabledReason | undefined };
  version?: (name: string) => string;
}) {
  const permitted = new Map<string, { roles: readonly Role[]; ownerOnly: boolean; grantable: boolean; hostOnly: boolean; risk: Risk; reason?: string; canvasReadable: boolean; summary: string; details?: (caller: string) => Record<string, unknown> }>();
  const policyOf = (name: string) => permitted.get(name) ?? dynamic?.risk(name);
  const resolvedStore = uiStore ?? assets?.store;
  const isOwner = (caller: string) =>
    mailbox ? mailbox.isOwner(caller) : (resolvedStore ? resolvedStore.isOwner(caller) : roleOf(caller) === 'user');
  const isOwnerTurn = (caller: string) => {
    const triggeredBy = turns?.triggeredBy?.(caller)
      ?? mailbox?.openTurnTriggeredBy?.(caller)
      ?? resolvedStore?.openTurn(caller)?.triggered_by
      ?? null;
    if (triggeredBy === null) return true;
    if (mailbox?.isOwnerId) return mailbox.isOwnerId(triggeredBy);
    if (resolvedStore) return resolvedStore.isOwnerId(triggeredBy);
    return false;
  };
  const isActiveUser = (caller: string) =>
    mailbox ? mailbox.isActiveUser(caller) : (resolvedStore ? resolvedStore.isActiveUser(caller) : roleOf(caller) === 'user');
  const commandPolicy: GrantCommandPolicy = (name: string) => {
    const staticEntry = permitted.get(name);
    if (staticEntry) return { exists: true, ownerOnly: staticEntry.ownerOnly || staticEntry.hostOnly };
    const dynRisk = dynamic?.risk(name);
    if (dynRisk) return { exists: true, ownerOnly: false };
    return { exists: false, ownerOnly: false };
  };
  const base = createCatalog({
    journal: mailbox?.journal(name => {
      const cmd = policyOf(name);
      if (!cmd) throw new Error(`cmd 没有登记：${name}`);
      return { risk: cmd.risk, reason: cmd.reason, ownerOnly: 'ownerOnly' in cmd ? Boolean(cmd.ownerOnly) : false };
    }),
    allows(caller, name) {
      const role = roleOf(caller);
      const cmd = permitted.get(name);
      const turnAllows = turns?.allows(caller, name) ?? true;
      // 不是注册的 cmd 就可能是扩展程序的命令：只给授予了程序名前缀的 worker（第 7 节）。
      if (!cmd) return role === 'worker' && (mailbox?.admits(caller, name, true) ?? true) && turnAllows && visible(caller, name);
      if (role === undefined || !cmd.roles.includes(role)) return false;
      if (cmd.ownerOnly) {
        if (role === 'user' && !isOwner(caller)) return false;
        if (role !== 'user' && !isOwnerTurn(caller)) return false;
      }
      if (cmd.hostOnly && !(mailbox?.inHostProject(caller) ?? false)) return false;
      return (mailbox?.admits(caller, name, cmd.grantable) ?? true) && turnAllows && visible(caller, name);
    },
    dynamic,
    enabled,
    disabledReason,
    version,
  });
  // 按调用者记下实际在途的调用，和执行记录的状态分开：记录落成 uncertain 时调用可能还卡在半路（第 8.2 节）。
  const running = new Map<string, Set<Promise<unknown>>>();
  function callerScope(caller: string) {
    const role = roleOf(caller);
    const callerIsOwner = role === 'user' ? isOwner(caller) : isOwnerTurn(caller);
    const admits = mailbox ? mailbox.admitsFor(caller) : () => true;
    let hostChecked = false;
    let inHost = false;
    const checkHost = () => {
      if (!hostChecked) {
        hostChecked = true;
        inHost = mailbox?.inHostProject(caller) ?? false;
      }
      return inHost;
    };
    const resolved = discoverScope?.(caller);
    const isVisible = resolved ? resolved.visible : (name: string) => visible(caller, name);
    const isEnabled = resolved ? resolved.enabled : (name: string) => (enabled ? enabled(name, caller) : true);
    const reasonOf = resolved ? resolved.disabledReason : disabledReason ? (name: string) => disabledReason(name, caller) : undefined;
    return {
      allows(name: string) {
        const cmd = permitted.get(name);
        if (!cmd) return role === 'worker' && admits(name, true) && (turns?.allows(caller, name) ?? true) && isVisible(name);
        if (role === undefined || !cmd.roles.includes(role)) return false;
        if (cmd.ownerOnly && !callerIsOwner) return false;
        if (cmd.hostOnly && !checkHost()) return false;
        return admits(name, cmd.grantable) && (turns?.allows(caller, name) ?? true) && isVisible(name);
      },
      enabled: isEnabled,
      disabledReason: reasonOf,
    };
  }
  const catalog: typeof base = {
    ...base,
    discover(request, caller, scope) {
      return base.discover(request, caller, scope ?? callerScope(caller));
    },
    describe(name, caller, host) {
      const described = base.describe(name, caller, host);
      return 'error' in described ? described : { ...described, risk: policyOf(name)?.risk, ...permitted.get(name)?.details?.(caller) };
    },
    execute(request, caller, signal) {
      const call = base.execute(request.name === 'inbox.read' ? { ...request, request_id: undefined } : request, caller, signal);
      const calls = running.get(caller) ?? new Set();
      running.set(caller, calls);
      calls.add(call);
      void call.finally(() => {
        calls.delete(call);
        if (!calls.size && running.get(caller) === calls) running.delete(caller);
      });
      return call;
    },
  };
  // 等这个调用者在途的调用都结束，最多 ms 毫秒；返回是否都结束了。
  async function settled(caller: string, ms: number) {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms); });
    try {
      for (;;) {
        const calls = running.get(caller);
        if (!calls?.size) return true;
        if (await Promise.race([Promise.allSettled(calls).then(() => true), expired]) === false) return false;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  const agents = createAgentTokens();
  function register<S extends Cmd['schema']>(cmd: DaemonCmd<S>) {
    // 重启时按只读谓词收尾（mailbox 启动时，还没注册），两处不一致会把只读调用记成结果不明或反过来。
    if ((cmd.risk === 'read') !== (mailbox?.readOnly ?? (name => READ_ONLY.includes(name)))(cmd.name)) throw new Error(`${cmd.name} 的风险级别和只读清单不一致`);
    base.register(cmd);
    permitted.set(cmd.name, { roles: cmd.roles, ownerOnly: cmd.ownerOnly ?? false, grantable: cmd.grantable ?? false, hostOnly: cmd.hostOnly ?? false, risk: cmd.risk, reason: cmd.reason, canvasReadable: cmd.canvasReadable ?? false, summary: cmd.description.split('\n')[0], details: cmd.details });
  }
  // 注册的全部 cmd：app.list 按前缀归到各内置服务名下，connector.list 按程序名前缀取程序的命令。
  const cmds = () => [...permitted].map(([name, { summary, risk, ownerOnly, hostOnly, roles }]) => ({
    name,
    summary,
    risk,
    ownerOnly: ownerOnly || hostOnly,
    userOnly: !roles.some(r => r !== 'user'),
  }));
  function hasEnabledCmd(prefix: string, caller: string): boolean {
    if (roleOf(caller) === undefined) return false;
    const scope = callerScope(caller);
    for (const name of permitted.keys()) {
      if (name.startsWith(prefix) && scope.allows(name) && scope.enabled(name)) return true;
    }
    return false;
  }
  mailbox?.register(register, {
    executeUi: base.executeInTransaction,
    uiError: (message, project, channel) => log?.write('error', 'ui', message, project, channel),
    commandPolicy,
    cards: {
      execute: (request, caller) => catalog.execute(request, caller),
      executeInChannel: (request, project, channel, cardActionId) => {
        const caller = cardCaller(cardActionId, project, channel);
        return base.execute(request, caller, undefined, {
          allows: () => true,
          enabled: name => (enabled ? enabled(name, caller) : true),
        });
      },
      classifyCommand(name) {
        const staticEntry = permitted.get(name);
        if (staticEntry) {
          return {
            kind: 'static',
            userAllowed: staticEntry.roles.includes('user'),
            ownerOnly: staticEntry.ownerOnly || staticEntry.hostOnly,
            risk: staticEntry.risk,
          };
        }
        const dynRisk = dynamic?.risk(name);
        if (dynRisk) {
          return { kind: 'dynamic', readOnly: dynRisk.risk === 'read', risk: dynRisk.risk };
        }
        return undefined;
      },
      isOwnerTurn,
      log: (level, message, project, channel) => log?.write(level, 'card', message, project, channel),
    },
  });
  mailbox?.recoverStaleCards();
  const canvasDirectStore = uiStore ?? assets?.store;
  const canvasDirect = canvasDirectStore && mailbox ? createCanvasDirect({
    store: canvasDirectStore,
    mailbox,
    policyOf(name) {
      const staticEntry = permitted.get(name);
      if (staticEntry) {
        return {
          exists: true,
          risk: staticEntry.risk,
          ownerOnly: staticEntry.ownerOnly,
          hostOnly: staticEntry.hostOnly,
          canvasReadable: staticEntry.canvasReadable,
          enabled: (caller, host) => (enabled ? enabled(name, caller, host) : true),
        };
      }
      const dynRisk = dynamic?.risk(name);
      if (dynRisk) {
        return {
          exists: true,
          risk: dynRisk.risk,
          ownerOnly: false,
          hostOnly: false,
          canvasReadable: dynamic?.canvasReadable?.(name) ?? false,
          enabled: (caller, host) => (enabled ? enabled(name, caller, host) : true),
        };
      }
      return { exists: false, enabled: () => false };
    },
    executeCmd: (req, caller, signal, scope) => base.execute(req, caller, signal, scope),
  }) : undefined;
  canvasDirect?.registerApprovalCmd(register);
  if (assets) registerAssetList(register, assets.store, mailbox);
  function registerSettingsCatalog() {
    register({
      name: 'connector.command_info', description: '查看命令声明的角色和输入结构。',
      schema: z.strictObject({ name: z.string().min(1) }), roles: ['user'], ownerOnly: true, risk: 'read',
      execute({ name }, { caller }) {
        const entry = permitted.get(name);
        if (entry?.hostOnly) return { roles: [], input_schema: null };
        const details = base.describe(name, caller, undefined, { allows: () => true, enabled: () => true });
        if ('error' in details) throw new CmdError('NOT_FOUND', '命令不存在');
        return { roles: entry?.roles ?? ['worker'], input_schema: details.input_schema };
      },
    });
  }
  const sockets = createSockets({ pingMs });
  auth.onRevoke?.(() => sockets.sweep());
  mailbox?.subscribe(message => {
    const { channel } = message;
    if (channel !== null) sockets.push(JSON.stringify({ type: 'message', message }), caller => mailbox.canRead(caller, channel));
  });
  mailbox?.onUpdate(message => {
    const { channel } = message;
    if (channel !== null) sockets.push(JSON.stringify({ type: 'message.update', message }), caller => mailbox.canRead(caller, channel));
  });
  // 确认状态变化只推给管理员（owner）及发起申请的本人，不泄露给无关成员。
  mailbox?.onApproval(approval => sockets.push(
    JSON.stringify({ type: 'approval', approval }),
    caller => isOwner(caller) || (approval.requested_by != null && userAccountOf(caller) === approval.requested_by && isActiveUser(caller)),
  ));
  // 授权规则变更：管理员收完整事件，受影响活跃成员/频道成员仅收脱敏刷新信号且校验项目/频道可见性。
  mailbox?.onRuleUpdated(change => {
    sockets.push(JSON.stringify({ type: 'rule.updated', ...change }), caller => isOwner(caller));
    sockets.push(
      JSON.stringify({ type: 'rule.updated' }),
      caller => !isOwner(caller) && isActiveUser(caller) && (
        (change.grantee_type === 'user' && change.grantee_id !== null
          && (mailbox?.matchesUser(caller, change.grantee_id) ?? false)
          && (change.scope === 'all' || (change.project !== null && (mailbox?.canSeeProject(caller, change.project) ?? false))))
        || (change.grantee_type === 'channel' && change.grantee_id !== null
          && (mailbox?.canRead(caller, change.grantee_id) ?? false))
      ),
    );
  });
  // 非只读执行有结果时通知管理员及该频道可见成员。
  mailbox?.onFinished((project, channel) => sockets.push(
    JSON.stringify({ type: 'record', project, channel }),
    caller => isOwner(caller) || (channel !== null && (mailbox?.canRead(caller, channel) ?? false)),
  ));
  const emitAsset = (channel: string) => sockets.push(JSON.stringify({ type: 'asset', channel }), caller => mailbox?.canRead(caller, channel) ?? isOwner(caller));
  const emitConn = (channel: string) => sockets.push(JSON.stringify({ type: 'conn', channel }), caller => mailbox?.canRead(caller, channel) ?? isOwner(caller));
  const emitCanvas = (event: CanvasUpdatedEvent) => sockets.push(
    JSON.stringify({ type: 'canvas.updated', ...event }),
    caller => mailbox?.canRead(caller, event.channel) ?? isOwner(caller),
  );
  const emitAlert = () => sockets.push(JSON.stringify({ type: 'system.alert' }), caller => isOwner(caller));
  const emitChannelUpdated = (channel: unknown) => {
    const channelId = isObject(channel) && typeof channel.id === 'string' ? channel.id : null;
    sockets.push(
      JSON.stringify({ type: 'channel.updated', channel }),
      caller => isOwner(caller) || (channelId !== null && (mailbox?.canRead(caller, channelId) ?? false)),
    );
  };
  const emitConnectorStatus = (connector: unknown) => sockets.push(JSON.stringify({ type: 'connector.status', connector }), caller => isOwner(caller));
  const emitSkillsUpdated = () => sockets.push(JSON.stringify({ type: 'skills.updated' }), caller => isOwner(caller));
  const emitProjectSkillsUpdated = (project: string) => sockets.push(
    JSON.stringify({ type: 'project.skills_updated', project }),
    caller => isOwner(caller) || (resolvedStore?.canUserSeeProject(caller, project) ?? false),
  );

  // 带 Authorization 头时只认 Agent 令牌，否则看会话 cookie。Agent 的调用带上令牌的 signal，令牌作废即中止。
  function identify(request: IncomingMessage): { caller: string; signal?: AbortSignal } | undefined {
    const authorization = request.headers.authorization;
    if (authorization !== undefined) {
      const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(authorization);
      const caller = match ? agents.caller(match[1]) : undefined;
      return match && caller !== undefined ? { caller, signal: agents.signal(match[1]) } : undefined;
    }
    const token = sessionToken(request);
    const caller = token === undefined ? undefined : auth.caller(token);
    return caller === undefined ? undefined : { caller };
  }

  function send(response: ServerResponse, status: number, body: unknown) {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(body));
  }
  const error = (response: ServerResponse, status: number, code: string, message: string) => send(response, status, { error: { code, message } });
  const invalid = (response: ServerResponse, message: string) => error(response, 400, 'INVALID_ARGUMENTS', message);

  // 回复后关闭连接，不再读剩下的请求体。
  function tooLarge(response: ServerResponse, maxBytes: number) {
    response.setHeader('connection', 'close');
    error(response, 413, 'PAYLOAD_TOO_LARGE', `请求体不能超过 ${formatUploadLimit(maxBytes)}`);
  }

  async function readBytes(request: IncomingMessage, response: ServerResponse, maxBytes: number) {
    if (Number(request.headers['content-length']) > maxBytes) {
      tooLarge(response, maxBytes);
      return undefined;
    }
    // 不用 for await：中途退出会立即销毁 socket，413 可能来不及送达。没有或谎报 content-length 时按实际字节数截断。
    const chunks: Buffer[] = [];
    let size = 0;
    const complete = await new Promise<boolean>((resolve, reject) => {
      request.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= maxBytes) {
          chunks.push(chunk);
          return;
        }
        request.pause();
        resolve(false);
      });
      request.once('end', () => resolve(true));
      request.once('error', reject);
    });
    if (!complete) {
      tooLarge(response, maxBytes);
      return undefined;
    }
    return Buffer.concat(chunks, size);
  }

  // 读 JSON 对象请求体；不合格时已回复错误，返回 undefined。
  async function readBody(request: IncomingMessage, response: ServerResponse) {
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      error(response, 415, 'UNSUPPORTED_MEDIA_TYPE', '请使用 application/json');
      return undefined;
    }
    const bytes = await readBytes(request, response, MAX_BODY);
    if (!bytes) return undefined;
    let body: unknown;
    try {
      body = JSON.parse(bytes.toString('utf8'));
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
      invalid(response, '请求体须为合法 JSON');
      return undefined;
    }
    if (!isObject(body)) {
      invalid(response, '请求体须为 JSON 对象');
      return undefined;
    }
    return body;
  }

  async function login(request: IncomingMessage, response: ServerResponse) {
    const body = await readBody(request, response);
    if (!body) return;
    const { account, password } = body;
    if (typeof account !== 'string' || typeof password !== 'string') {
      invalid(response, '须提供 account 和 password');
      return;
    }
    const result = await auth.login(account, password);
    // 只记已有的账号：输入框里的原文可能是误填的密码。
    const normAccount = account.trim().toLowerCase();
    const knownAccount = normAccount === ADMIN || resolvedStore?.getUserByAccount(normAccount) !== undefined;
    const who = knownAccount ? `账号 ${normAccount}` : '未知账号';
    if ('locked_ms' in result) {
      log?.write('warn', 'auth', `登录被暂时锁定：${who}`);
      response.setHeader('retry-after', String(Math.ceil(result.locked_ms / 1000)));
      error(response, 429, 'TOO_MANY_ATTEMPTS', '登录失败次数过多，请稍后再试');
    } else if ('default_password' in result) {
      error(response, 403, 'FORBIDDEN', '管理员密码还是默认值，请先运行 pnpm admin set-password');
    } else if ('failed' in result) {
      log?.write('warn', 'auth', `登录失败：${who}`);
      error(response, 401, 'LOGIN_FAILED', '账号或密码错误');
    } else {
      response.setHeader('set-cookie', sessionCookie(request, result.session, result.max_age));
      send(response, 200, {
        account: result.account,
        user_id: result.user_id,
        display_name: result.display_name,
        role: result.role,
        expires_at: result.expires_at,
      });
    }
  }

  // 三个 cmd 入口共用：HTTP 的 /discover 等和 /mcp 的工具（第 8.2 节）输入和结果都一样。
  function isSettlementAction(name: string, role: ReturnType<typeof roleOf>) {
    return name === 'outbox.send'
      || (role === 'main' && (name === 'channel.post' || name === 'agent.sleep' || name === 'peer.complete'));
  }

  // 信箱读取/领取只是接单动作，不视作业务推进；inbox.ack 只在真把 claimed 改成 done 时由信箱记推进，重复 ack 不算。
  const NON_PROGRESS_CMDS = new Set(['inbox.read', 'inbox.claim', 'inbox.ack']);
  // channel.post 之后仅做收尾/结单类的调用不恢复流式与自动落库，其余实质调用则恢复。
  const POST_CHANNEL_HOUSEKEEPING = new Set(['channel.post', 'inbox.ack', 'agent.sleep', 'peer.complete']);

  function recordAction(name: string, caller: string, signal: AbortSignal | undefined, result?: unknown, args?: unknown) {
    if (signal?.aborted) return;
    const role = roleOf(caller);
    if (isSettlementAction(name, role)) {
      if (name === 'outbox.send' && isObject(result) && typeof result.id === 'number' && turns?.settleOutbox) {
        turns.settleOutbox(caller, result.id);
      } else if (role === 'main' && name === 'channel.post' && turns?.settleChannelPost) {
        turns.settleChannelPost(caller);
      } else if (turns?.settle) {
        turns.settle(caller);
      } else {
        turns?.handled(caller)();
      }
    } else if (!NON_PROGRESS_CMDS.has(name) && (name !== 'agent.resume' || (isObject(result) && result.resumed === true))) {
      turns?.markProgressed?.(caller);
    }
    if (role === 'main' && name === 'channel.post') {
      const postedBody = isObject(args) && typeof args.body === 'string' ? args.body : undefined;
      turns?.channelPosted?.(caller, postedBody);
    } else if (role === 'main' && !POST_CHANNEL_HOUSEKEEPING.has(name)) {
      turns?.markPostChannelWork?.(caller);
    }
    if (role === 'main' && name === 'peer.complete') turns?.markPeerCompleted?.(caller);
    if (role === 'main' && (name === 'worker.spawn' || name === 'peer.delegate')) turns?.markDispatchedWork?.(caller);
  }

  async function executeWithWaitingDetach(
    name: string,
    args: unknown,
    requestId: string | undefined,
    caller: string,
    signal: AbortSignal | undefined,
    allowDetach: boolean,
  ): Promise<{ waiting: true; id: number; requestId: string } | { waiting: false; res: ExecuteResult }> {
    const outcome = catalog.execute({ name, arguments: args, request_id: requestId }, caller, signal);
    if (allowDetach && requestId !== undefined) {
      const waitingId = mailbox?.waiting(caller, name, requestId);
      if (waitingId !== undefined) {
        const raced = await Promise.race([
          outcome.then(r => ({ done: true as const, r })),
          new Promise<{ done: false }>(resolve => setImmediate(() => resolve({ done: false }))),
        ]);
        if (!raced.done && mailbox?.waiting(caller, name, requestId) !== undefined) {
          // 解绑本轮 signal，保留待确认记录供批准后按原 request_id 认领，避免本轮结束撤销令牌导致审批作废。
          mailbox.detachWaiting(waitingId);
          await outcome;
          if (!signal?.aborted) turns?.markWaitingApproval?.(caller, waitingId);
          return { waiting: true, id: waitingId, requestId };
        }
        return { waiting: false, res: raced.done ? raced.r : await outcome };
      }
    }
    return { waiting: false, res: await outcome };
  }

  async function dispatch(entry: Entry, body: Record<string, unknown>, { caller, signal }: Identity, transport: 'http' | 'mcp' = 'http') {
    const invalidArgs = (message: string) => ({ status: 400, waiting: false, body: { error: { code: 'INVALID_ARGUMENTS', message } } });
    const fits = transport === 'mcp'
      ? (json: string) => json.length <= MCP_MAX_TEXT
      : (json: string) => Buffer.byteLength(json, 'utf8') <= BATCH_MAX_BYTES;
    let result;
    let waiting = false;
    if (entry === 'discover') {
      const { query, limit, offset } = body;
      if ((query !== undefined && typeof query !== 'string') ||
          (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)) ||
          (offset !== undefined && (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0))) {
        return invalidArgs('query 须为字符串，limit 须为正整数，offset 须为非负整数');
      }
      result = catalog.discover({ query, limit, offset }, caller);
      if (!signal?.aborted && roleOf(caller) === 'main') turns?.markPostChannelWork?.(caller);
    } else if (entry === 'describe') {
      if (body.host !== undefined && (typeof body.host !== 'string' || !body.host)) return invalidArgs('host 须为非空字符串');
      const host = body.host;
      const hasName = body.name !== undefined;
      const hasNames = body.names !== undefined;
      if (hasName === hasNames) return invalidArgs('name 和 names 须二选一');
      let hasSubstantiveDescribe = false;
      if (hasName) {
        if (typeof body.name !== 'string' || !body.name.trim()) return invalidArgs('name 须为非空字符串');
        result = catalog.describe(body.name, caller, host);
        hasSubstantiveDescribe = !('error' in result) && !POST_CHANNEL_HOUSEKEEPING.has(body.name);
      } else {
        if (!Array.isArray(body.names) || body.names.length < 1 || body.names.length > BATCH_MAX ||
            body.names.some(item => typeof item !== 'string' || !item.trim())) {
          return invalidArgs(`names 须为 1～${BATCH_MAX} 个非空字符串`);
        }
        result = capDescribePayload({
          items: body.names.map(itemName => {
            const described = catalog.describe(itemName, caller, host);
            return 'error' in described
              ? { name: itemName, ok: false as const, error: described.error }
              : { name: itemName, ok: true as const, command: described };
          }),
        }, fits);
        hasSubstantiveDescribe = body.names.some(itemName => !POST_CHANNEL_HOUSEKEEPING.has(itemName));
      }
      if (!signal?.aborted && hasSubstantiveDescribe && roleOf(caller) === 'main') turns?.markPostChannelWork?.(caller);
    } else if (entry === 'execute_batch') {
      const { calls, mode = 'parallel', batch_id } = body;
      if (mode !== 'parallel' && mode !== 'sequential') return invalidArgs('mode 须为 parallel 或 sequential');
      if (batch_id !== undefined && (typeof batch_id !== 'string' || !batch_id.trim() || batch_id.length > BATCH_ID_MAX)) {
        return invalidArgs(`batch_id 须为不超过 ${BATCH_ID_MAX} 字符的非空字符串`);
      }
      if (!Array.isArray(calls) || calls.length < 1 || calls.length > BATCH_MAX) {
        return invalidArgs(`calls 须为 1～${BATCH_MAX} 项数组`);
      }
      const parsedCalls: { name: string; arguments: Record<string, unknown>; request_id?: string }[] = [];
      for (const item of calls) {
        if (!isObject(item) || typeof item.name !== 'string' || !item.name.trim()) {
          return invalidArgs('calls 每项须为对象且包含非空字符串 name');
        }
        if (item.name === 'execute_batch') return invalidArgs('execute_batch 不允许嵌套调用');
        if (ONE_TIME_RESULT_CMDS.has(item.name) || mailbox?.isOneTimeResult(item.name)) {
          return invalidArgs(`${item.name} 返回一次性明文凭证，不支持批量执行，请改用单条 execute 调用`);
        }
        if (item.arguments !== undefined && !isObject(item.arguments)) {
          return invalidArgs('calls 每项的 arguments 须为对象');
        }
        if (item.request_id !== undefined && (typeof item.request_id !== 'string' || !item.request_id || item.request_id.length > REQUEST_ID_MAX)) {
          return invalidArgs(`calls 每项的 request_id 须为不超过 ${REQUEST_ID_MAX} 字符的非空字符串`);
        }
        parsedCalls.push({ name: item.name, arguments: item.arguments ?? {}, request_id: item.request_id });
      }
      const batchId = batch_id ?? randomUUID();
      const runOne = async (callItem: typeof parsedCalls[number], index: number): Promise<BatchItemResult> => {
        const requestId = callItem.request_id ?? `${batchId}:${index}`;
        const executed = await executeWithWaitingDetach(callItem.name, callItem.arguments, requestId, caller, signal, true);
        if (executed.waiting) {
          waiting = true;
          return { index, name: callItem.name, request_id: executed.requestId, ok: false, state: 'waiting', data: { id: executed.id, request_id: executed.requestId } };
        }
        const { res } = executed;
        if ('error' in res) {
          const uncertain = res.error.uncertain === true;
          return { index, name: callItem.name, request_id: requestId, ok: false, ...(uncertain ? { state: 'uncertain' as const, uncertain: true as const } : {}), error: res.error };
        }
        recordAction(callItem.name, caller, signal, res.result, callItem.arguments);
        return { index, name: callItem.name, request_id: requestId, ok: true, data: res.result };
      };
      let results: BatchItemResult[];
      if (mode === 'parallel') {
        results = await Promise.all(parsedCalls.map((callItem, index) => runOne(callItem, index)));
      } else {
        results = [];
        for (let i = 0; i < parsedCalls.length; i++) {
          const itemResult = await runOne(parsedCalls[i], i);
          results.push(itemResult);
          if (!itemResult.ok) {
            for (let j = i + 1; j < parsedCalls.length; j++) {
              results.push({ index: j, name: parsedCalls[j].name, ok: false, skipped: true, reason: 'stopped_after_previous' });
            }
            break;
          }
        }
      }
      result = capBatchPayload({ mode, batch_id: batchId, results }, fits);
    } else {
      const { name, arguments: args, request_id } = body;
      if (typeof name !== 'string' || !name.trim() || !Object.hasOwn(body, 'arguments') ||
          (request_id !== undefined && (typeof request_id !== 'string' || !request_id))) {
        return invalidArgs('须提供 name、arguments；request_id 须为非空字符串');
      }
      const effectiveRequestId = transport === 'mcp' ? (request_id ?? randomUUID()) : request_id;
      const executed = await executeWithWaitingDetach(name, args, effectiveRequestId, caller, signal, transport === 'mcp');
      if (executed.waiting) {
        waiting = true;
        result = { result: { state: 'waiting', id: executed.id, request_id: executed.requestId } };
      } else {
        result = executed.res;
        if (!('error' in result)) {
          recordAction(name, caller, signal, result.result, args);
        }
      }
    }
    return { status: 'error' in result ? statusByCode[result.error.code] : 200, body: result, waiting };
  }

  // 认证在读请求体之前：读的途中令牌可能已作废（这一轮结束或被停止），读完再看一次。
  function revoked(identity: Identity, response: ServerResponse) {
    if (!identity.signal?.aborted) return false;
    error(response, 401, 'UNAUTHENTICATED', '令牌已失效');
    return true;
  }

  async function call(entry: Entry, identity: Identity, request: IncomingMessage, response: ServerResponse) {
    const body = await readBody(request, response);
    if (!body || revoked(identity, response)) return;
    const { status, body: result } = await dispatch(entry, body, identity);
    send(response, status, result);
  }

  function listMcpTools(identity: Identity) {
    turns?.listed(identity.caller);
    return MCP_TOOLS;
  }

  async function callMcpTool(identity: Identity, name: unknown, input: unknown) {
    const started = Date.now();
    if (!isEntry(name) || !isObject(input)) {
      onMcpCall?.({ caller: identity.caller, tool: isEntry(name) ? name : 'invalid', args: shortHash(input), ok: false, code: 'INVALID_ARGUMENTS', ms: Date.now() - started });
      return { error: { code: -32602, message: '工具只有 discover、describe、execute、execute_batch，arguments 须为对象' } };
    }
    turns?.called(identity.caller);
    const cmd = (name === 'describe' || name === 'execute') && typeof input.name === 'string' && policyOf(input.name) ? input.name : undefined;
    if (cmd === undefined || /^[a-z][a-z0-9_.-]{0,79}$/i.test(cmd)) onAgentTool?.(identity.caller, toolSummary(name, cmd, input.arguments));
    const { status, body: result, waiting } = await dispatch(name, input, identity, 'mcp');
    const isSecretUserCmd = (cmdName: unknown) => cmdName === 'user.set_password' || cmdName === 'user.reset_password' || cmdName === 'user.create';
    const hashInput = isSecretUserCmd(input.name)
      ? null
      : name === 'execute'
        ? input.arguments ?? null
        : name === 'execute_batch' && Array.isArray(input.calls)
          ? input.calls.map(c => isObject(c) ? { name: c.name, arguments: isSecretUserCmd(c.name) ? null : c.arguments ?? null } : null)
          : input;
    onMcpCall?.({
      caller: identity.caller,
      tool: name,
      cmd,
      // 缺 arguments 的 execute 也要走到这里，JSON.stringify(undefined) 不是字符串。
      args: shortHash(hashInput),
      ok: status === 200,
      code: 'error' in result ? result.error.code : undefined,
      ms: Date.now() - started,
    });
    const rawText = JSON.stringify(result);
    const isStructuredBatch = name === 'execute_batch' || (name === 'describe' && Array.isArray(input.names));
    const content: { type: 'text'; text: string }[] = [{ type: 'text', text: isStructuredBatch ? rawText : clip(rawText) }];
    if (status === 200 && turns?.newQueued) {
      const queued = turns.newQueued(identity.caller);
      if (queued.length) {
        const items = queued.map(m => `#${m.id}（来自 ${m.from}）`).join('、');
        content.push({ type: 'text', text: `[信箱提示] 收到 ${queued.length} 封新信件：${items}。可调用 inbox.read 查收并一并处理。` });
      }
    }
    return { result: { content, isError: status !== 200 }, waiting: waiting === true, sleeping: turns?.isSleeping?.(identity.caller) === true };
  }

  function nativeToolIdentity(token: string, signal?: AbortSignal): Identity {
    const caller = agents.caller(token);
    const issued = agents.signal(token);
    if (!caller || !issued) throw new Error('令牌已失效');
    const combined = signal ? AbortSignal.any([issued, signal]) : issued;
    combined.throwIfAborted();
    return { caller, signal: combined };
  }

  const agentTools = {
    list: (token: string) => listMcpTools(nativeToolIdentity(token)),
    async call(token: string, signal: AbortSignal, name: string, input: Record<string, unknown>) {
      const called = await callMcpTool(nativeToolIdentity(token, signal), name, input);
      if (called.error) return { content: JSON.stringify(called.error), waiting: false, sleeping: false };
      return { content: called.result.content.map(item => item.text).join('\n'), waiting: called.waiting, sleeping: called.sleeping };
    },
  };

  // Agent 的 CLI 经 HTTP 方式的 MCP 连进来：JSON-RPC 的最小子集，工具就是三个入口（第 8.2 节）。
  async function mcp(identity: Identity, request: IncomingMessage, response: ServerResponse) {
    const body = await readBody(request, response);
    if (!body || revoked(identity, response)) return;
    const { id, method, params } = body;
    // 通知和客户端回给服务端的响应都没有要回的内容。
    if (!Object.hasOwn(body, 'id') || method === undefined) {
      response.writeHead(202);
      response.end();
      return;
    }
    const reply = (payload: { result: unknown } | { error: { code: number; message: string } }) => send(response, 200, { jsonrpc: '2.0', id, ...payload });
    if (body.jsonrpc !== '2.0' || typeof method !== 'string' || (typeof id !== 'string' && typeof id !== 'number')) {
      reply({ error: { code: -32600, message: '不是合法的 JSON-RPC 请求' } });
      return;
    }
    const args = isObject(params) ? params : {};
    if (method === 'initialize') {
      const protocolVersion = typeof args.protocolVersion === 'string' ? args.protocolVersion : MCP_PROTOCOL;
      reply({ result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'octopus', version: '1' } } });
    } else if (method === 'ping') {
      reply({ result: {} });
    } else if (method === 'tools/list') {
      reply({ result: { tools: listMcpTools(identity) } });
    } else if (method === 'tools/call') {
      const { name, arguments: input = {} } = args;
      const called = await callMcpTool(identity, name, input);
      reply(called.error ? { error: called.error } : { result: called.result });
    } else {
      reply({ error: { code: -32601, message: `不支持的方法：${method}` } });
    }
  }

  // 来访节点只用给 worker 的、非宿主权限的 cmd，以及扩展程序的命令（第 6.8 节）。
  async function serveAsset({ store, root }: NonNullable<typeof assets>, url: URL, request: IncomingMessage, response: ServerResponse) {
    const identity = identify(request);
    if (!identity || roleOf(identity.caller) !== 'user' || !store.isActiveUser(identity.caller)) return error(response, 401, 'UNAUTHENTICATED', '请先登录');
    const upload = url.pathname === '/assets';
    const method = upload ? 'POST' : 'GET';
    if (request.method !== method) {
      response.setHeader('allow', method);
      return error(response, 405, 'METHOD_NOT_ALLOWED', `请使用 ${method}`);
    }
    if (upload) {
      if (!sameOrigin(request)) return error(response, 403, 'FORBIDDEN', '来源不允许');
      const channel = resourceChannel(store, url.searchParams.get('channel') ?? '');
      if (!channel || !(mailbox ? mailbox.canRead(identity.caller, channel.id) : store.canUserReadChannel(identity.caller, channel.id))) return invalid(response, '频道不存在');
      const name = url.searchParams.get('name') ?? '';
      const limit = maxUploadBytes ? maxUploadBytes() : getMaxUploadBytes(store);
      const streamed = await streamUploadToTemp(request, root, limit);
      if (streamed.status === 'too_large') {
        tooLarge(response, limit);
        return;
      }
      if (streamed.status === 'aborted') {
        if (!response.writableEnded) response.destroy();
        return;
      }
      const asset = saveStreamedUpload(store, root, channel, name, streamed.tempPath, streamed.sha256, streamed.size, request.headers['content-type']);
      emitAsset(channel.id);
      return send(response, 201, asset);
    }
    let ref: string;
    try {
      ref = decodeURIComponent(url.pathname.slice('/assets/'.length));
    } catch (e) {
      if (!(e instanceof URIError)) throw e;
      return invalid(response, '附件引用无效');
    }
    const artifact = store.getArtifact(ref);
    const channel = artifact && resourceChannel(store, artifact.channel);
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('cache-control', 'private, max-age=3600');
    const missing = () => error(response, 404, 'NOT_FOUND', '附件不存在');
    if (!artifact || !channel || channel.project !== artifact.project || !(mailbox ? mailbox.canRead(identity.caller, channel.id) : store.canUserReadChannel(identity.caller, channel.id))) return missing();
    const path = artifactPath(root, artifact.file);
    let handle;
    try {
      if (!lstatSync(root).isDirectory()) return missing();
      handle = await openFile(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (e) {
      if (e instanceof Error && 'code' in e && (e.code === 'ENOENT' || e.code === 'ELOOP' || e.code === 'ENOTDIR')) return missing();
      throw e;
    }
    let size: number;
    try {
      const st = await handle.stat();
      if (!st.isFile()) {
        await handle.close();
        return missing();
      }
      size = st.size;
    } catch (e) {
      await handle.close().catch(() => {});
      throw e;
    }
    const { kind, mime } = attachmentView(artifact);
    const disposition = kind !== 'file' && url.searchParams.get('download') !== '1' ? 'inline' : 'attachment';
    const filename = encodeURIComponent(artifact.name.toWellFormed()).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    response.writeHead(200, { 'content-type': mime, 'content-disposition': `${disposition}; filename*=UTF-8''${filename}`, 'content-length': size });
    if (size === 0) {
      await handle.close();
      response.end();
      return;
    }
    const stream = handle.createReadStream({ start: 0, end: size - 1 });
    const onClose = () => { stream.destroy(); };
    response.once('close', onClose);
    try {
      await pipeline(stream, response);
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && (e.code === 'ERR_STREAM_PREMATURE_CLOSE' || e.code === 'ECONNRESET' || e.code === 'EPIPE'))) {
        if (!response.headersSent) throw e;
        response.destroy();
      }
    } finally {
      response.off('close', onClose);
      await handle.close().catch(() => {});
    }
  }

  function requireSameOriginUser(
    req: IncomingMessage,
    res: ServerResponse,
    opts: {
      methods?: readonly string[];
      allowHeader?: string;
      methodMessage?: string;
      checkSameOrigin?: boolean;
      rejectAuthHeader?: 'always' | 'if_valid';
      forbiddenMessage: string;
      ownerOnly?: boolean;
    },
  ) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    if (opts.methods && !opts.methods.includes(req.method ?? '')) {
      res.setHeader('allow', opts.allowHeader ?? opts.methods.join(', '));
      error(res, 405, 'METHOD_NOT_ALLOWED', opts.methodMessage ?? `请使用 ${opts.methods[0]}`);
      return undefined;
    }
    if (opts.checkSameOrigin && !sameOrigin(req)) {
      error(res, 403, 'FORBIDDEN', '禁止跨源访问');
      return undefined;
    }
    if (opts.rejectAuthHeader && req.headers.authorization !== undefined) {
      if (opts.rejectAuthHeader === 'always' || identify(req) !== undefined || peer?.authorized(req.headers.authorization)) {
        error(res, 403, 'FORBIDDEN', opts.forbiddenMessage);
      } else {
        error(res, 401, 'UNAUTHENTICATED', '请先登录');
      }
      return undefined;
    }
    const identity = identify(req);
    if (identity === undefined) {
      error(res, 401, 'UNAUTHENTICATED', '请先登录');
      return undefined;
    }
    if (roleOf(identity.caller) !== 'user' || !isActiveUser(identity.caller)) {
      error(res, 403, 'FORBIDDEN', opts.forbiddenMessage);
      return undefined;
    }
    if (opts.ownerOnly && !isOwner(identity.caller)) {
      error(res, 403, 'FORBIDDEN', opts.forbiddenMessage);
      return undefined;
    }
    return identity;
  }

  function requireSameOriginAdmin(
    req: IncomingMessage,
    res: ServerResponse,
    opts: {
      methods?: readonly string[];
      allowHeader?: string;
      methodMessage?: string;
      checkSameOrigin?: boolean;
      rejectAuthHeader?: 'always' | 'if_valid';
      forbiddenMessage: string;
    },
  ) {
    return requireSameOriginUser(req, res, { ...opts, ownerOnly: true });
  }

  const server = createServer(async (request, response) => {
    try {
      const path = request.url ?? '';
      if (peer && path.startsWith('/node/v1/')) {
        if (request.method !== 'POST') return error(response, 405, 'METHOD_NOT_ALLOWED', '请使用 POST');
        if (!peer.authorized(request.headers.authorization)) return error(response, 401, 'UNAUTHENTICATED', '节点接入未开启或令牌无效');
        const body = await readBody(request, response);
        if (body) await peer.http(path.slice('/node/v1/'.length), request.headers.authorization, body, response);
        return;
      }
      if (peer && path.startsWith('/api/peers/')) {
        if (request.method !== 'GET') return error(response, 405, 'METHOD_NOT_ALLOWED', '请使用 GET');
        const token = sessionToken(request);
        const caller = request.headers.authorization === undefined && token ? auth.caller(token) : undefined;
        if (!caller || roleOf(caller) !== 'user' || !isActiveUser(caller)) return error(response, 401, 'UNAUTHENTICATED', '请先登录');
        const url = new URL(path, 'http://localhost');
        const match = /^\/api\/peers\/([a-z][a-z0-9-]*)\/artifacts\/([^/]+)$/.exec(url.pathname);
        let ref: string | undefined;
        try { if (match) ref = decodeURIComponent(match[2]); } catch { return invalid(response, '制品编号无效'); }
        if (!match || !ref) return error(response, 404, 'NOT_FOUND', '制品不存在');
        await peer.proxy(match[1], ref, url.searchParams.get('run') ?? '', caller, response);
        return;
      }
      // 模型代理和 /mcp 一样只认 Agent 令牌，不看 cookie（第 6.7.3 节）。
      if (modelProxy && path.startsWith(MODEL_PROXY_PREFIX)) {
        const identity = request.headers.authorization === undefined ? undefined : identify(request);
        if (identity === undefined) error(response, 401, 'UNAUTHENTICATED', '须带 Agent 令牌');
        else await modelProxy(identity.caller, path, request, response, identity.signal);
        return;
      }
      if (path === '/events/ingest' && mailbox) {
        if (request.method !== 'POST') {
          response.setHeader('allow', 'POST');
          error(response, 405, 'METHOD_NOT_ALLOWED', '请使用 POST');
          return;
        }
        const token = /^Bearer ([a-zA-Z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
        if (!token || !mailbox.eventAppForToken(token)) {
          error(response, 401, 'UNAUTHENTICATED', '须带事件入站令牌');
          return;
        }
        const body = await readBody(request, response);
        if (!body) return;
        const app = mailbox.eventAppForToken(token);
        if (!app) {
          error(response, 401, 'UNAUTHENTICATED', '事件入站令牌无效');
          return;
        }
        try {
          send(response, 200, mailbox.ingestEvent(app, body));
        } catch (e) {
          if (!(e instanceof CmdError)) {
            if (log) log.write('error', 'events', '事件入站写入失败');
            else console.error('事件入站写入失败');
            error(response, 500, 'EXECUTION_FAILED', '事件入站写入失败');
            return;
          }
          error(response, e.code === 'FORBIDDEN' ? 403 : 400, e.code, e.message);
        }
        return;
      }
      const revealMatch = revealCredential && CREDENTIAL_REVEAL_PATH.exec(path);
      if (revealMatch) {
        if (!requireSameOriginAdmin(request, response, {
          methods: ['POST'], checkSameOrigin: true, rejectAuthHeader: 'if_valid', forbiddenMessage: '只有管理员可以查看凭证内容',
        })) return;
        const id = decodeSafeParam(revealMatch[1]);
        if (!id) {
          invalid(response, '凭证 ID 格式错误');
          return;
        }
        const revealed = revealCredential(id);
        if (!revealed) {
          error(response, 404, 'NOT_FOUND', '凭证不存在');
          return;
        }
        send(response, 200, revealed);
        return;
      }
      const deleteProjectMatch = PROJECT_DELETE_PATH.exec(path);
      const deleteChannelMatch = deleteProjectMatch ? null : CHANNEL_DELETE_PATH.exec(path);
      if (deleteProjectMatch || deleteChannelMatch) {
        const identity = deleteProjectMatch
          ? requireSameOriginAdmin(request, response, {
              methods: ['DELETE'], checkSameOrigin: true, forbiddenMessage: '仅限管理员执行删除操作',
            })
          : requireSameOriginUser(request, response, {
              methods: ['DELETE'], checkSameOrigin: true, forbiddenMessage: '仅限管理员或项目创建者执行删除操作',
            });
        if (!identity) return;
        const id = decodeSafeParam((deleteProjectMatch ?? deleteChannelMatch)![1]);
        if (!id) {
          invalid(response, 'ID 格式错误');
          return;
        }
        const cmdName = deleteProjectMatch ? 'project.delete' : 'channel.delete';
        const result = await catalog.execute({ name: cmdName, arguments: { id } }, identity.caller);
        if ('error' in result) {
          send(response, statusByCode[result.error.code] ?? 500, result);
          return;
        }
        send(response, 200, result);
        return;
      }
      if (assets && /^\/assets(?:[/?]|$)/.test(path)) {
        const url = new URL(path, 'http://localhost');
        const artifact = /^\/assets\/artifact(?::|%3a)/i.test(url.pathname);
        if (!artifact && web && (request.method === 'GET' || request.method === 'HEAD') && await serveWebFile(web, path, response)) return;
        await serveAsset(assets, url, request, response);
        return;
      }
      const activeUiStore = uiStore ?? assets?.store;
      if (activeUiStore && /^\/ui\/(?:custom\.css|sandbox)(?:[?]|$)/.test(path)) {
        const url = new URL(path, 'http://localhost');
        const identity = requireSameOriginUser(request, response, {
          methods: ['GET', 'HEAD'], forbiddenMessage: '仅限已登录用户访问个人界面资源',
        });
        if (!identity) return;
        const uiState = activeUiStore.getUiState(identity.caller);
        const requestedVersion = url.searchParams.get('v');
        const targetRecord = requestedVersion
          ? ([uiState.draft, uiState.active, ...uiState.versions].find(item => item?.id === requestedVersion) ?? null)
          : (uiState.draft ?? uiState.active ?? null);
        const spec = (targetRecord?.spec ?? null) as SystemUiSpec | null;
        if (url.pathname === '/ui/custom.css') {
          let css = '';
          const requestedPreset = url.searchParams.get('preset');
          const currentRecord = uiState.draft ?? uiState.active ?? null;
          const isCurrentVersion = Boolean(targetRecord && currentRecord && targetRecord.id === currentRecord.id);
          const effectivePresetId = requestedPreset !== null
            ? (requestedPreset || null)
            : (isCurrentVersion ? uiState.active_preset_id : null);
          const effectiveSpec = resolveEffectiveSystemUiSpec(spec, effectivePresetId);
          const rawCss = effectiveSpec?.theme?.custom_css;
          if (typeof rawCss === 'string' && rawCss.trim()) {
            try {
              css = scopeCustomCss(rawCss);
            } catch {
              css = '';
            }
          }
          const bytes = Buffer.from(css, 'utf8');
          response.writeHead(200, {
            'content-type': 'text/css; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'content-length': bytes.length,
          });
          response.end(request.method === 'HEAD' ? undefined : bytes);
          return;
        }
        if (!requestedVersion || !targetRecord || !spec) {
          error(response, 404, 'NOT_FOUND', '沙盒版本已失效');
          return;
        }
        const viewId = url.searchParams.get('view_id') ?? undefined;
        const widgetId = url.searchParams.get('widget_id') ?? undefined;
        const blockId = url.searchParams.get('block_id') ?? '';
        const block = findSandboxBlock(spec, { viewId, widgetId, blockId });
        if (!block) {
          error(response, 404, 'NOT_FOUND', '沙盒视图不存在');
          return;
        }
        const approvedCaps = activeUiStore.resolveActiveUiCapabilities(targetRecord);
        const html = renderSandboxDocument(block.html);
        const bytes = Buffer.from(html, 'utf8');
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': synthesizeSandboxCsp(approvedCaps),
          'content-length': bytes.length,
        });
        response.end(request.method === 'HEAD' ? undefined : bytes);
        return;
      }
      if (activeUiStore && /^\/canvas\/(?:sandbox|download)(?:[?]|$)/.test(path)) {
        const url = new URL(path, 'http://localhost');
        response.setHeader('referrer-policy', 'no-referrer');
        const identity = requireSameOriginUser(request, response, {
          methods: ['GET', 'HEAD'], forbiddenMessage: '仅限已登录用户访问画布资源',
        });
        if (!identity) return;
        const id = (url.searchParams.get('id') ?? '').trim();
        if (!id) {
          invalid(response, '缺少画布 id');
          return;
        }
        const vRaw = url.searchParams.get('v');
        let version: number | undefined;
        if (vRaw !== null && vRaw !== '') {
          if (!/^[1-9]\d*$/.test(vRaw)) {
            invalid(response, '画布版本号无效');
            return;
          }
          version = Number(vRaw);
        }
        const base = activeUiStore.getCanvas(id);
        if (!base) {
          error(response, 404, 'NOT_FOUND', '画布不存在');
          return;
        }
        const channel = resourceChannel(activeUiStore, base.channel);
        if (!channel || channel.project !== base.project || (mailbox && !mailbox.canRead(identity.caller, channel.id))) {
          error(response, 403, 'FORBIDDEN', '无权访问该画布');
          return;
        }
        const canvas = version === undefined ? base : activeUiStore.getCanvas(id, version);
        if (!canvas) {
          error(response, 404, 'NOT_FOUND', '画布版本不存在');
          return;
        }
        if (url.pathname === '/canvas/download') {
          const bytes = Buffer.from(canvas.html, 'utf8');
          const contentType = canvas.kind === 'svg' ? 'image/svg+xml; charset=utf-8' : 'text/html; charset=utf-8';
          response.writeHead(200, {
            'content-type': contentType,
            'content-disposition': canvasDownloadDisposition(canvas.title, canvas.id, canvas.kind, canvas.version),
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
            'content-length': bytes.length,
          });
          response.end(request.method === 'HEAD' ? undefined : bytes);
          return;
        }
        const modeParam = url.searchParams.get('mode');
        const mode: 'inline' | 'full' = modeParam === 'inline' ? 'inline' : 'full';
        const doc = renderCanvasSandboxDocument({
          canvasId: canvas.id,
          version: canvas.version,
          title: canvas.title,
          kind: canvas.kind,
          html: canvas.html,
          mode,
        });
        const bytes = Buffer.from(doc, 'utf8');
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'content-security-policy': CANVAS_SANDBOX_CSP,
          'content-length': bytes.length,
        });
        response.end(request.method === 'HEAD' ? undefined : bytes);
        return;
      }
      if (canvasDirect && path === CANVAS_CALL_PATH) {
        const identity = requireSameOriginUser(request, response, {
          methods: ['POST'], checkSameOrigin: true, rejectAuthHeader: 'always', forbiddenMessage: '画布直调仅限已登录用户会话',
        });
        if (!identity) return;
        const body = await readBody(request, response);
        if (body === undefined) return;
        const batchItemSchema = z.strictObject({
          id: z.string().trim().min(1).max(80),
          cmd: z.string().trim().min(1).max(120),
          args: z.record(z.string(), z.unknown()).optional(),
        });
        const callSchema = z.strictObject({
          canvas_id: z.string().trim().min(1).max(80),
          version: z.int().positive().optional(),
          request_id: z.string().trim().min(1).max(REQUEST_ID_MAX).optional(),
          cmd: z.string().trim().min(1).max(120).optional(),
          args: z.record(z.string(), z.unknown()).optional(),
          items: z.array(batchItemSchema).min(1).max(CANVAS_BATCH_MAX).optional(),
          wait_for_approval: z.boolean().optional(),
        });
        const parsed = callSchema.safeParse(body);
        if (!parsed.success || (parsed.data.cmd !== undefined && parsed.data.items !== undefined) || (parsed.data.cmd === undefined && parsed.data.items === undefined)) {
          invalid(response, '画布直调参数无效（须提供 canvas_id 与 cmd 或 1 至 5 项 items）');
          return;
        }
        const ac = new AbortController();
        response.on('close', () => { if (!response.writableEnded) ac.abort(); });
        const result = await canvasDirect.call({
          userId: identity.caller,
          canvasId: parsed.data.canvas_id,
          version: parsed.data.version,
          requestId: parsed.data.request_id,
          mode: parsed.data.items ? 'batch' : 'single',
          cmd: parsed.data.cmd,
          args: parsed.data.args,
          items: parsed.data.items,
          waitForApproval: parsed.data.wait_for_approval,
          signal: ac.signal,
        });
        send(response, result.status, result.body);
        return;
      }
      const grantsMatch = canvasDirect && CANVAS_GRANTS_PATH.exec(path);
      if (grantsMatch && canvasDirect) {
        const grantIdRaw = grantsMatch[1];
        const identity = requireSameOriginUser(request, response, {
          rejectAuthHeader: 'always', forbiddenMessage: '画布授权管理仅限已登录用户会话',
        });
        if (!identity) return;
        try {
          if (!grantIdRaw) {
            if (request.method !== 'GET') {
              response.setHeader('allow', 'GET');
              error(response, 405, 'METHOD_NOT_ALLOWED', '请使用 GET');
              return;
            }
            const url = new URL(path, 'http://localhost');
            const canvasId = (url.searchParams.get('canvas_id') ?? '').trim();
            if (!canvasId) {
              invalid(response, '缺少 canvas_id');
              return;
            }
            const activeOnly = url.searchParams.get('active_only') !== 'false';
            const versionParam = url.searchParams.get('version');
            let version: number | undefined;
            if (versionParam !== null && versionParam !== '') {
              if (!/^[1-9]\d*$/.test(versionParam)) {
                invalid(response, 'version 须为正整数');
                return;
              }
              version = Number(versionParam);
            }
            const grants = canvasDirect.listGrants(identity.caller, canvasId, activeOnly, version);
            send(response, 200, { canvas_id: canvasId, grants });
            return;
          }
          if (request.method !== 'DELETE' && request.method !== 'POST') {
            response.setHeader('allow', 'DELETE, POST');
            error(response, 405, 'METHOD_NOT_ALLOWED', '请使用 DELETE 或 POST');
            return;
          }
          if (!sameOrigin(request)) {
            error(response, 403, 'FORBIDDEN', '禁止跨源访问');
            return;
          }
          let grantId: string;
          try {
            grantId = decodeURIComponent(grantIdRaw);
          } catch {
            invalid(response, '授权 ID 格式错误');
            return;
          }
          const grant = canvasDirect.revokeGrant(identity.caller, grantId);
          send(response, 200, { grant });
          return;
        } catch (e) {
          if (e instanceof CmdError) {
            error(response, statusByCode[e.code], e.code, e.message);
            return;
          }
          throw e;
        }
      }
      if (path === '/healthz' && request.method === 'GET') {
        send(response, 200, { status: 'ok' });
        return;
      }
      if (!ENTRIES.has(path)) {
        const readable = request.method === 'GET' || request.method === 'HEAD';
        if (!web || !readable || !await serveWebFile(web, path, response)) error(response, 404, 'NOT_FOUND', '入口不存在');
        return;
      }
      if (request.method !== 'POST') {
        response.setHeader('allow', 'POST');
        error(response, 405, 'METHOD_NOT_ALLOWED', '请使用 POST');
        return;
      }
      if (path === '/login') {
        await login(request, response);
        return;
      }
      if (path === '/logout') {
        const token = sessionToken(request);
        if (token !== undefined) auth.logout(token);
        sockets.sweep();
        response.setHeader('set-cookie', sessionCookie(request, '', 0));
        send(response, 200, { logged_out: true });
        return;
      }
      // /mcp 只认 Agent 令牌，不看 cookie。
      const identity = path === '/mcp' && request.headers.authorization === undefined ? undefined : identify(request);
      if (identity === undefined) {
        error(response, 401, 'UNAUTHENTICATED', path === '/mcp' ? '须带 Agent 令牌' : '请先登录');
        return;
      }
      const entry = path.slice(1);
      if (isEntry(entry)) await call(entry, identity, request, response);
      else await mcp(identity, request, response);
    } catch (e) {
      // 不记请求内容。JSON.parse 的错误信息带输入片段（如损坏的密码文件），SyntaxError 只记类型。
      console.error(`请求处理失败：${e instanceof SyntaxError ? e.name : e instanceof Error ? `${e.name}: ${e.message}` : typeof e}`);
      error(response, 500, 'EXECUTION_FAILED', '请求处理失败');
    }
  });

  // 推送只给登录的用户，只认会话 cookie；Agent 没有界面，消息由运行器放进提示。
  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const url = new URL(request.url ?? '', 'http://localhost');
    // 节点的连接只认节点令牌（Bearer），不看 cookie，所以不查 Origin。
    if (url.pathname === NODE_SOCKET) {
      if (!peer) refuseUpgrade(socket, 404, 'Not Found');
      else peer.upgrade(request, socket, head);
      return;
    }
    const token = sessionToken(request);
    const caller = request.headers.authorization === undefined && token !== undefined ? auth.caller(token) : undefined;
    const vncPath = VNC_PATH.exec(request.url ?? '');
    if (request.url !== PUSH_PATH && !(vnc && vncPath)) refuseUpgrade(socket, 404, 'Not Found');
    else if (!sameOrigin(request)) refuseUpgrade(socket, 403, 'Forbidden');
    else if (caller === undefined || token === undefined) refuseUpgrade(socket, 401, 'Unauthorized');
    else if (vnc && vncPath) {
      if (!isOwner(caller)) refuseUpgrade(socket, 403, 'Forbidden');
      else void openVnc(vnc, vncPath[1], request, socket, head, { caller, valid: () => auth.caller(token) === caller && isOwner(caller) });
    } else {
      const connectionId = randomUUID();
      const send = sockets.accept(
        request,
        socket,
        head,
        { caller, valid: () => auth.caller(token) === caller },
        uiBridge
          ? {
            maxFrame: 64 * 1024,
            onMessage: text => uiBridge.onMessage(connectionId, text),
            onClose: () => uiBridge.onDisconnect(connectionId),
          }
          : undefined,
      );
      if (send) {
        uiBridge?.onConnect(connectionId, caller, send);
        onSocketOpen?.(caller, send);
      }
    }
  });

  // 查会话要等 vnc(id)；期间客户端可能断开、会话可能登出，回来再看一次。
  async function openVnc(find: NonNullable<typeof vnc>, encoded: string, request: IncomingMessage, socket: Duplex, head: Buffer, identity: { caller: string; valid(): boolean }) {
    let id: string;
    try {
      id = decodeURIComponent(encoded);
    } catch {
      return refuseUpgrade(socket, 400, 'Bad Request');
    }
    if (!VNC_ID.test(id) || id === '.' || id === '..') return refuseUpgrade(socket, 400, 'Bad Request');
    let attach: VncAttach | null;
    try {
      attach = await find(id);
    } catch (e) {
      console.error(`VNC 会话查找失败：${e instanceof Error ? `${e.name}: ${e.message}` : typeof e}`);
      if (!socket.destroyed) refuseUpgrade(socket, 502, 'Bad Gateway');
      return;
    }
    // 客户端已断开：http server 交出连接前可能已读到对端的结束，readableEnded 为真。
    if (socket.destroyed || socket.readableEnded) {
      attach?.cancel?.();
      return void socket.destroy();
    }
    if (!identity.valid()) {
      attach?.cancel?.();
      return refuseUpgrade(socket, 401, 'Unauthorized');
    }
    if (!attach) return refuseUpgrade(socket, 404, 'Not Found');
    let ws: BinarySocket | undefined;
    try {
      ws = sockets.acceptBinary(request, socket, head, identity);
    } catch (e) {
      attach.cancel?.();
      console.error(`VNC 握手失败：${e instanceof Error ? `${e.name}: ${e.message}` : typeof e}`);
      if (!socket.destroyed) socket.destroy();
      return;
    }
    if (!ws) {
      attach.cancel?.();
      return;
    }
    // 这里在 void 掉的 promise 里，抛出会成为未处理的拒绝。
    try {
      attach(ws);
    } catch (e) {
      attach.cancel?.();
      console.error(`VNC 连接失败：${e instanceof Error ? `${e.name}: ${e.message}` : typeof e}`);
      ws.close(1011);
    }
  }

  const emitBrowserEngine = (event: BrowserEngineEvent) => sockets.push(JSON.stringify(event), caller => isOwner(caller));
  return { server, register, catalog, agents, agentTools, sockets, settled, cmds, hasEnabledCmd, commandPolicy, registerSettingsCatalog, emitBrowserEngine, emitAsset, emitConn, emitCanvas, emitAlert, emitChannelUpdated, emitConnectorStatus, emitSkillsUpdated, emitProjectSkillsUpdated };
}

export type Daemon = ReturnType<typeof createDaemon>;
export type Register = Daemon['register'];
