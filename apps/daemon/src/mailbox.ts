import { messageAttachments } from './artifact.ts';
// 信箱与频道：outbox.send、inbox.read/claim/ack、history.search/get、channel.list/read/post，以及写进消息表的执行记录。见 docs/design.md 第 4.6、5 节。
import { connectorEvent, distributeEvent, emitConnectorEvent, EVENT_INGEST_KEY_ISSUE, type SystemEventType } from './events.ts';
import { createCardActions } from './card-actions.ts';
import { createSchedules, scheduleSummary, type PeerDiscover, type PeerSeedEventCursor, type PeerSummary } from './schedules.ts';
import type { PauseNotice } from './store.ts';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CmdError, disabledReasons, errorCodes, type Call, type ExecuteResult, type Failure, type Journal } from '@octopus/catalog';
import { agentAddress, agentOf, callerOf, LOCAL, locateAgent, originOf, parseAgent, parseCanvas, parseCard, roleOf, rowTriggerer, sanitizeChannelBody, userAccountOf, userCaller, type Agent } from './address.ts';
export { rowTriggerer, sanitizeChannelBody };
import { appOfCmd, approvalPreview, createApprovals, ruleRef, sanitizeApprovalValue, verdict, type ApprovalChange, type GrantCommandPolicy, type Policy, type RuleChange, type RuleRef } from './approval.ts';
import { isBrowserTargetId, staticAppOf, type ResolvedTarget } from './apps.ts';
import { browserDomainPolicy, checkBrowserUrl, isBrowserUrlWhitelisted } from './browser.ts';
import { MCP_MAX_TEXT, type Register } from './index.ts';
import { GRANT_ISSUE } from './conductor-cmds.ts';
import { nodeTokenViewSchema, TOKEN_ISSUE } from './node-tokens.ts';
import { OCTOPUS } from './manage.ts';
import { READ_ONLY, type Turns } from './runner.ts';
import { outcomes, type Channel, type MessageCanvasRef, type Row, type Scope, type Store } from './store.ts';
import { bindUiExec, checkUiResponseSize, hasInteractiveUi, uiExec, uiForDisplay, validateUiResponse, validateUiSpec, type UiAnswer, type UiExec, type UiExecution, type UiResponse, type UiSpec } from './gen-ui.ts';

const uiScheduleArgs = z.strictObject({ id: z.string().min(1), project_id: z.string().min(1).optional(), enabled: z.boolean().optional() });
const uiVersionArgs = z.strictObject({
  draft_id: z.string().trim().min(1).max(80).optional(),
  expected_draft_rev: z.number().int().positive().nullable().optional(),
  version_id: z.string().trim().min(1).max(80).optional(),
});
const uiCanvasRollbackArgs = z.strictObject({ canvas_id: z.string().trim().min(1).max(80), version: z.int().positive() });
const uiCanvasApproveArgs = z.strictObject({ approval_id: z.string().trim().min(1).max(80), decision: z.enum(['once', 'canvas_version', 'reject']) });
const uiCapabilityDecideArgs = z.strictObject({ approval_id: z.string().trim().min(1).max(80), decision: z.enum(['once', 'project', 'deny']) });
const executedSummary = (execution: Extract<UiExecution, { mode: 'executed' }>) => `已执行：${execution.summary}`;

export interface MailboxOptions {
  store: Store;
  approvalRoute?: (channel: string, peerRunId?: string | null) => 'local' | 'delegate' | 'auto' | undefined;
  scheduleError?: (message: string, project: string) => void;
  peerSummary?: PeerSummary;
  peerDiscover?: PeerDiscover;
  peerSeedEventCursor?: PeerSeedEventCursor;
  // 运行器记着每一轮消息的链路，轮内的 outbox.send 按它取 chain_id（第 8.2 节）。不经运行器的测试不传。
  turns?: Pick<Turns, 'chains' | 'messageIds' | 'trigger'> & Partial<Pick<Turns, 'markRead' | 'absorb' | 'settle' | 'lockOutboxSettlement' | 'markProgressed' | 'channelPosted' | 'peerRunForChain' | 'unambiguousPeerRun' | 'recordWorkerDispatch' | 'isRemoteOnlyPeerTurn' | 'triggeredBy'>>;
  maxWorkers?: number;
  claimTimeoutMs?: number;
  now?: () => Date;
  // 参数写进执行记录前换掉不能落库的内容（凭证，见 credential.ts）；其他 cmd 原样返回。
  redact?: (name: string, args: unknown) => unknown;
  // 第 7 节决策表的只读：重启收尾时只读的记失败、其余记 uncertain。默认 daemon 的只读清单，有服务和程序时由它们给出。
  readOnly?: (cmd: string) => boolean;
  // 参数里的 host 解析成目标 ID（app:<服务名> 或 browser:<浏览器名>）及当前绑定的凭证版本（apps 的 resolveTarget）；执行记录、规则和失效按目标 ID 锚定（第 7 节）。不传时都按目标名。
  // 要目标的程序命令目标不对时它抛 CmdError：这次调用不进确认，直接失败。
  resolveTarget?: (caller: string, cmd: string, host: string) => ResolvedTarget | undefined;
  // 按连接 ID 查所属频道，供 conn.close 的执行记录归属到连接所在频道。
  resolveConnectionChannel?: (id: string) => string | undefined;
}

const PREVIEW = 200;
const DIALOGUE_MAX_TEXT = 36_000;
const ERROR_SUMMARY_MAX = 160;
const ERROR_INPUT_BOUND = 512;
const REPLY_PREVIEW_USER_MAX = 160;
const REPLY_PREVIEW_AGENT_MAX = 600;

export type ReplyPreview = {
  id: number;
  sender_name: string;
  origin: Row['origin'];
  body: string;
  recalled_at: string | null;
  has_attachments?: true;
};

const ASCII_BOT_MENTION_RE = /(?:^|[^a-zA-Z0-9_.-])@(?:main|octopus|bot)(?=$|[^a-zA-Z0-9_.-])/i;
const CJK_BOT_MENTION_RE = /(?:^|[^a-zA-Z0-9_.-])@(?:主控|机器人)/;

export function mentionsBot(body: string, explicitMentions?: readonly string[] | null): boolean {
  if (explicitMentions?.some(m => {
    const norm = m.trim().toLowerCase();
    return norm === 'main' || norm === 'bot' || norm === 'octopus' || norm === '主控' || norm === '机器人';
  })) return true;
  return ASCII_BOT_MENTION_RE.test(body) || CJK_BOT_MENTION_RE.test(body);
}

const ERROR_CODE_LABELS: Record<string, string> = {
  DENIED: '无权执行此操作',
  FORBIDDEN: '无权执行此操作',
  PERMISSION_DENIED: '需要管理员授权',
  TIMEOUT: '执行超时',
  INVALID_ARGUMENTS: '参数无效',
  UNAUTHORIZED: '身份验证失败',
  CURRENT_PASSWORD_INCORRECT: '密码错误',
  NOT_FOUND: '目标或资源不存在',
  UNAVAILABLE: '服务暂不可用',
  CONFLICT: '请求冲突，请重试',
  IDEMPOTENCY_CONFLICT: '请求冲突，请重试',
  CMD_DISABLED: '该命令已停用',
  TOO_MANY_ATTEMPTS: '操作过于频繁，请稍后再试',
  UNCERTAIN: '执行结果不明',
  EXECUTION_FAILED: '执行失败',
};

function cleanSafeNote(raw: string): string | null {
  const bounded = raw.slice(0, ERROR_INPUT_BOUND);
  let firstLine = '';
  for (const part of bounded.split('\n')) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.startsWith('at ')) continue;
    firstLine = trimmed;
    break;
  }
  if (!firstLine) return null;
  let collapsed = firstLine.split(/\s+/).filter(Boolean).join(' ');
  const stackAt = collapsed.indexOf(' at ');
  if (stackAt > 0 && collapsed.includes('(', stackAt)) collapsed = collapsed.slice(0, stackAt);
  const cleaned = collapsed
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
    .replace(/\b(Bearer|Basic|Token) \S+/gi, '$1 ***')
    .replace(/\b(?:sk-|gh[pousr]_|ntk_|oct_|eyJ)\S+/g, '***')
    .replace(/\b(password|passwd|secret|token|api[_-]?key|authorization) ?([:=]) ?\S+/gi, '$1$2***')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > ERROR_SUMMARY_MAX ? `${cleaned.slice(0, ERROR_SUMMARY_MAX - 1)}…` : cleaned;
}

function formatErrorSummary(error: { code: string; message: string; note?: string } | undefined, outcome: Row['outcome']): string | null {
  if (outcome === 'rejected') {
    const note = error?.note ? cleanSafeNote(error.note) : null;
    return note ? `用户拒绝了这次调用：${note}` : '用户拒绝了这次调用';
  }
  if (outcome === 'expired') return '等待确认已失效';
  if (outcome === 'uncertain') return '执行结果不明';
  if (outcome !== 'failed' || !error) return null;
  if (error.code === 'INVALID_ARGUMENTS') {
    return cleanSafeNote(error.message) ?? ERROR_CODE_LABELS.INVALID_ARGUMENTS;
  }
  if (error.code === 'FORBIDDEN' && error.note) {
    const note = cleanSafeNote(error.note);
    if (note) return `用户拒绝了这次调用：${note}`;
  }
  return ERROR_CODE_LABELS[error.code] ?? '执行失败';
}
const errorSchema = z.object({ code: z.enum(errorCodes), message: z.string(), note: z.string().optional(), disabled_reason: z.enum(disabledReasons).optional() });
const callBody = z.object({
  arguments: z.unknown(),
  schedule_summary: scheduleSummary.optional(),
  rule: ruleRef.optional(),
  approval: z.object({
    app: z.string().nullable().optional(),
    request_kind: z.enum(['tool', 'grant']).optional(),
    requested_by: z.string().nullable().optional(),
    reason: z.string().optional(),
  }).optional(),
  result: z.unknown().optional(),
  error: errorSchema.optional(),
});
const roleCall = (name: string) => name === 'role.get' || name === 'role.update';
const roleReplay = z.object({
  arguments: z.unknown(),
  outcome: z.union([z.object({ result: z.unknown() }), z.object({ error: errorSchema.extend({ uncertain: z.literal(true).optional() }) })]).optional(),
});
const roleArguments = (args: unknown) => {
  const input = z.object({ project: z.string().optional(), channel: z.string().optional(), role: z.string().optional(), model: z.unknown().optional(), models: z.unknown().optional(), prompt: z.unknown().optional(), effort: z.unknown().optional() }).parse(args);
  return { scope: input.project === undefined ? 'system' : input.channel === undefined ? 'project' : 'channel', ...(input.project === undefined ? {} : { project: input.project }),
    ...(input.channel === undefined ? {} : { channel: input.channel }),
    ...(input.role === undefined ? {} : { role: input.role }), fields: ['model', 'models', 'prompt', 'effort'].filter(field => Object.hasOwn(input, field)) };
};
// project.create 可带各角色的职责，和 role.update 一样不进执行记录：只记名称、所选服务和每个角色填了哪些字段，完整参数只在 replay。
const projectCreate = (name: string) => name === 'project.create';
const projectArguments = (args: unknown) => {
  const input = z.object({ name: z.string(), apps: z.unknown().optional(), roles: z.array(z.looseObject({ role: z.string() })).optional() }).parse(args);
  return { name: input.name, ...(input.apps === undefined ? {} : { apps: input.apps }), ...(input.roles === undefined ? {} : {
    roles: input.roles.map(item => ({ role: item.role, fields: ['model', 'models', 'prompt', 'effort'].filter(field => Object.hasOwn(item, field)) })),
  }) };
};

const text = z.string().trim().min(1);
const withId = z.object({ id: z.number() });
const ids = (rows: { id: number }[]) => rows.map(r => r.id);
// 查询类调用的执行记录只存摘要：结果里是别的频道、别的信箱的内容，原样存下会让能读这条记录的人看到更多，反复读取还会层层嵌套。
// 摘要不超出记录读者本来能看到的范围：worker、chat 能读本频道 main 的记录，所以别的频道的 Agent 地址、项目的频道数都不进摘要。
// 禁止回放的实时只读命令：不从 journal.find 回放，也不写入 replay 列。
const noReplayCmds = new Set<string>([
  'skill.read',
  'event.summary',
  'project.apps_summary',
  'approval.summary',
  'system.alerts_summary',
  'provider.status_summary',
]);
// 原值只给签发的首次响应，执行记录和并发重试只用授权摘要。
const oneTimeResults = new Map<string, (result: unknown) => unknown>([
  [EVENT_INGEST_KEY_ISSUE, r => z.object({ app: z.string() }).parse(r)],
  [TOKEN_ISSUE, r => z.object({ token: nodeTokenViewSchema }).parse(r)],
  [GRANT_ISSUE, r => z.object({ grant: z.object({ id: z.string(), node_id: z.string(), name: z.string() }) }).parse(r)],
]);
const digests: Partial<Record<string, (result: unknown) => unknown>> = {
  'inbox.read': r => {
    const { messages } = z.object({ messages: z.array(withId) }).parse(r);
    return { count: messages.length, ids: messages.map(row => row.id) };
  },
  'inbox.claim': r => {
    const x = z.object({ messages: z.array(withId) }).parse(r);
    return { count: x.messages.length, ids: ids(x.messages) };
  },
  'history.search': r => {
    const x = z.object({
      messages: z.array(withId),
      total: z.number().optional(),
      next_offset: z.number().nullable().optional(),
      has_more: z.boolean().optional(),
      next_before: z.number().nullable().optional(),
    }).parse(r);
    return {
      count: x.messages.length,
      ids: ids(x.messages),
      ...(x.total !== undefined ? { total: x.total } : {}),
      ...(x.next_offset !== undefined ? { next_offset: x.next_offset } : {}),
      ...(x.has_more !== undefined ? { has_more: x.has_more } : {}),
      ...(x.next_before !== undefined ? { next_before: x.next_before } : {}),
    };
  },
  'history.get': r => ({ id: withId.parse(r).id }),
  'channel.list': r => {
    const x = z.object({ channels: z.array(z.object({ id: z.string() })) }).parse(r);
    return { count: x.channels.length, ids: x.channels.map(c => c.id) };
  },
  'channel.read': r => {
    const x = z.object({
      messages: z.array(withId),
      next_after: z.number().nullable().optional(),
      has_more: z.boolean().optional(),
      next_before: z.number().nullable().optional(),
      cursor: z.number().optional(),
    }).parse(r);
    return {
      count: x.messages.length,
      ids: ids(x.messages),
      ...(x.next_after !== undefined ? { next_after: x.next_after } : {}),
      ...(x.has_more !== undefined ? { has_more: x.has_more } : {}),
      ...(x.next_before !== undefined ? { next_before: x.next_before } : {}),
      ...(x.cursor !== undefined ? { cursor: x.cursor } : {}),
    };
  },
  'agent.list': r => ({ count: z.object({ agents: z.array(z.unknown()) }).parse(r).agents.length }),
  'agent.get': r => ({ address: z.object({ address: z.string() }).parse(r).address }),
  'project.list': r => {
    const x = z.object({ projects: z.array(z.object({ id: z.string() })) }).parse(r);
    return { count: x.projects.length, ids: x.projects.map(p => p.id) };
  },
  'project.get': r => ({ id: z.object({ id: z.string() }).parse(r).id }),
  'project.members': r => {
    const x = z.object({ project: z.object({ id: z.string() }), members: z.array(z.unknown()) }).parse(r);
    return { project: x.project.id, count: x.members.length };
  },
  'channel.members': r => {
    const x = z.object({ channel: z.string(), members: z.array(z.unknown()) }).parse(r);
    return { channel: x.channel, count: x.members.length };
  },
  'channel.apps_status': r => {
    const x = z.object({ channel: z.string(), items: z.array(z.unknown()) }).parse(r);
    return { channel: x.channel, count: x.items.length };
  },
  'channel.recall': r => {
    const x = z.object({ ok: z.boolean(), message: withId }).parse(r);
    return { ok: x.ok, id: x.message.id };
  },
  'approval.list': r => {
    const x = z.object({ approvals: z.array(withId) }).parse(r);
    return { count: x.approvals.length, ids: ids(x.approvals) };
  },
  'rule.list': r => {
    const x = z.object({ rules: z.array(withId) }).parse(r);
    return { count: x.rules.length, ids: ids(x.rules) };
  },
  'desktop.list': r => ({ count: z.object({ desktops: z.array(z.unknown()) }).parse(r).desktops.length }),
  'desktop.get': r => ({ id: z.object({ id: z.string() }).parse(r).id }),
  'target.list': r => ({ count: z.object({ targets: z.array(z.unknown()) }).parse(r).targets.length }),
  'conn.list': r => {
    const x = z.object({ connections: z.array(z.object({ id: z.string() })) }).parse(r);
    return { count: x.connections.length, ids: x.connections.map(c => c.id) };
  },
  'credential.list': r => {
    const x = z.object({ credentials: z.array(z.object({ id: z.string() })) }).parse(r);
    return { count: x.credentials.length, ids: x.credentials.map(c => c.id) };
  },
  // 技能正文按当前项目启用状态实时读取，记录里只留元信息摘要且不落 replay 缓存。
  'skill.read': r => {
    const x = z.object({
      id: z.string(),
      slug: z.string(),
      name: z.string(),
      revision: z.number(),
      truncated: z.boolean(),
    }).parse(r);
    return { id: x.id, slug: x.slug, name: x.name, revision: x.revision, truncated: x.truncated };
  },
  // 记录只保存摘要，读取内容和附件元数据走各自的接口。
  'artifact.get': r => {
    const x = z.object({ ref: z.string(), size: z.number() }).parse(r);
    return { ref: x.ref, size: x.size };
  },
  'asset.list': r => {
    const x = z.object({ items: z.array(z.unknown()), total: z.number(), next_offset: z.number().nullable() }).parse(r);
    return { count: x.items.length, total: x.total, next_offset: x.next_offset };
  },
  'artifact.list': r => {
    const x = z.object({ artifacts: z.array(z.unknown()), total: z.number(), next_offset: z.number().nullable() }).parse(r);
    return { count: x.artifacts.length, total: x.total, next_offset: x.next_offset };
  },
  // 命令的输出可能是任何内容，记录里只留退出状态和输出字节数。命令本身是参数，照常记录。
  'shell.exec': r => {
    const x = z.object({
      session_id: z.string(), exit_code: z.number().nullable(), signal: z.string().nullable(), timed_out: z.boolean(),
      stdout: z.string(), stderr: z.string(), truncated: z.boolean(),
    }).parse(r);
    return {
      session_id: x.session_id, exit_code: x.exit_code, signal: x.signal, timed_out: x.timed_out, truncated: x.truncated,
      stdout_bytes: Buffer.byteLength(x.stdout), stderr_bytes: Buffer.byteLength(x.stderr),
    };
  },
  // 页面内容和命令输出一样可能是任何内容，只留页面 ID、网址和快照字节数。
  'browser.new_page': r => {
    const x = z.object({ page_id: z.string(), url: z.string(), snapshot: z.string() }).parse(r);
    return { page_id: x.page_id, url: x.url, snapshot_bytes: Buffer.byteLength(x.snapshot) };
  },
  'browser.click': r => {
    const x = z.object({ page_id: z.string(), url: z.string() }).parse(r);
    return { page_id: x.page_id, url: x.url };
  },
  'browser.screenshot': r => {
    const x = z.object({ page_id: z.string(), ref: z.string(), size: z.number() }).parse(r);
    return { page_id: x.page_id, ref: x.ref, size: x.size };
  },
  // 文件名和内容都不进记录，只留条数和字节数；路径是参数，照常记录。
  'fs.list': r => {
    const x = z.object({ entries: z.array(z.unknown()), total: z.number(), truncated: z.boolean() }).parse(r);
    return { count: x.entries.length, total: x.total, truncated: x.truncated };
  },
  'log.read': r => {
    const x = z.object({ logs: z.array(z.unknown()), total: z.number(), next_offset: z.number().nullable() }).parse(r);
    return { count: x.logs.length, total: x.total, next_offset: x.next_offset };
  },
  'system.alerts': r => z.object({ count: z.number() }).parse(r),
  'fs.read': r => {
    const x = z.object({ size: z.number(), offset: z.number(), content: z.string(), truncated: z.boolean(), next_offset: z.number().nullable() }).parse(r);
    return { size: x.size, offset: x.offset, bytes: Buffer.byteLength(x.content), truncated: x.truncated, next_offset: x.next_offset };
  },
  // 私有 UI Spec 与页面快照不写入共享执行历史，只记录脱敏摘要。
  'ui.version_list': r => {
    const x = z.object({
      active: z.object({ id: z.string(), version: z.number() }).nullable().optional(),
      draft: z.object({ id: z.string(), title: z.string().optional() }).nullable().optional(),
      versions: z.array(z.unknown()).optional(),
      recent_discarded: z.array(z.unknown()).optional(),
    }).parse(r);
    return {
      active_id: x.active?.id ?? null,
      active_version: x.active?.version ?? null,
      draft_id: x.draft?.id ?? null,
      version_count: x.versions?.length ?? 0,
      discarded_count: x.recent_discarded?.length ?? 0,
    };
  },
  'ui.draft_save': r => {
    const x = z.object({
      draft: z.object({ id: z.string(), title: z.string().optional() }),
      state: z.object({ versions: z.array(z.unknown()).optional() }).optional(),
    }).parse(r);
    return {
      draft_id: x.draft.id,
      ...(x.draft.title ? { title: x.draft.title } : {}),
      version_count: x.state?.versions?.length ?? 0,
    };
  },
  'ui.version_publish': r => {
    const x = z.object({
      version: z.object({ id: z.string(), version: z.number(), title: z.string().optional() }),
      state: z.object({ versions: z.array(z.unknown()).optional() }).optional(),
    }).parse(r);
    return {
      version_id: x.version.id,
      version: x.version.version,
      ...(x.version.title ? { title: x.version.title } : {}),
      version_count: x.state?.versions?.length ?? 0,
    };
  },
  'ui.version_discard': r => {
    const x = z.object({
      discarded: z.boolean(),
      state: z.object({ versions: z.array(z.unknown()).optional() }).optional(),
    }).parse(r);
    return { discarded: x.discarded, version_count: x.state?.versions?.length ?? 0 };
  },
  'ui.version_rollback': r => {
    const x = z.object({
      version: z.object({ id: z.string(), version: z.number() }),
      state: z.object({ versions: z.array(z.unknown()).optional() }).optional(),
    }).parse(r);
    return { version_id: x.version.id, version: x.version.version, version_count: x.state?.versions?.length ?? 0 };
  },
  'ui.version_reset': r => {
    const x = z.object({
      hadActive: z.boolean().optional(),
      hadDraft: z.boolean().optional(),
    }).parse(r);
    return { hadActive: Boolean(x.hadActive), hadDraft: Boolean(x.hadDraft) };
  },
  'ui.preset_apply': r => {
    const x = z.object({
      active_preset_id: z.string().nullable().optional(),
    }).parse(r);
    return { active_preset_id: x.active_preset_id ?? null };
  },
  'canvas.create': r => {
    const x = z.object({ canvas: z.object({ id: z.string(), version: z.number(), title: z.string(), kind: z.string() }) }).parse(r);
    return { canvas_id: x.canvas.id, version: x.canvas.version, title: x.canvas.title, kind: x.canvas.kind };
  },
  'canvas.update': r => {
    const x = z.object({ canvas: z.object({ id: z.string(), version: z.number(), title: z.string(), kind: z.string() }) }).parse(r);
    return { canvas_id: x.canvas.id, version: x.canvas.version, title: x.canvas.title, kind: x.canvas.kind };
  },
  'canvas.list': r => {
    const x = z.object({ canvases: z.array(z.object({ id: z.string() })) }).parse(r);
    return { count: x.canvases.length, ids: x.canvases.map(c => c.id) };
  },
  'canvas.get': r => {
    const x = z.object({ canvas: z.object({ id: z.string(), version: z.number(), current_version: z.number(), title: z.string() }) }).parse(r);
    return { canvas_id: x.canvas.id, version: x.canvas.version, current_version: x.canvas.current_version, title: x.canvas.title };
  },
  'canvas.rollback': r => {
    const x = z.object({ canvas: z.object({ id: z.string(), current_version: z.number(), title: z.string() }), changed: z.boolean() }).parse(r);
    return { canvas_id: x.canvas.id, version: x.canvas.current_version, title: x.canvas.title, changed: x.changed };
  },
  'ui.snapshot': r => {
    const x = z.object({
      route: z.string().optional(),
      rev: z.number().optional(),
      title: z.string().optional(),
      copilot_active: z.boolean().optional(),
      controls: z.array(z.unknown()).optional(),
      total_controls: z.number().optional(),
      truncated: z.boolean().optional(),
    }).parse(r);
    return {
      route: x.route ?? null,
      rev: x.rev ?? null,
      copilot_active: Boolean(x.copilot_active),
      control_count: x.controls?.length ?? 0,
      ...(x.total_controls !== undefined ? { total_controls: x.total_controls } : {}),
      ...(x.truncated ? { truncated: true } : {}),
    };
  },
  'ui.navigate': r => {
    const x = z.object({
      route: z.string().optional(),
      rev: z.number().optional(),
      controls: z.array(z.unknown()).optional(),
    }).parse(r);
    return {
      route: x.route ?? null,
      rev: x.rev ?? null,
      control_count: x.controls?.length ?? 0,
    };
  },
  'event.summary': r => {
    const x = z.object({ project: z.string(), count: z.number(), next_cursor: z.number() }).parse(r);
    return { project: x.project, count: x.count, next_cursor: x.next_cursor };
  },
  'project.apps_summary': r => {
    const x = z.object({ project: z.string(), channel: z.string(), items: z.array(z.unknown()) }).parse(r);
    return { project: x.project, channel: x.channel, count: x.items.length };
  },
  'approval.summary': r => {
    const x = z.object({ project: z.string(), total: z.number(), count: z.number() }).parse(r);
    return { project: x.project, total: x.total, count: x.count };
  },
  'system.alerts_summary': r => {
    const x = z.object({ project: z.string(), count: z.number(), paused_count: z.number(), error_count: z.number() }).parse(r);
    return { project: x.project, count: x.count, paused_count: x.paused_count, error_count: x.error_count };
  },
  'provider.status_summary': r => {
    const x = z.object({
      total: z.number(),
      enabled_count: z.number(),
      available_count: z.number(),
      cooling_count: z.number().optional(),
    }).parse(r);
    return {
      total: x.total,
      enabled_count: x.enabled_count,
      available_count: x.available_count,
      ...(x.cooling_count !== undefined ? { cooling_count: x.cooling_count } : {}),
    };
  },
};

const SENSITIVE_UI_TARGET_RE = /(password|passwd|pw[A-Z_.-]|secret|token|passphrase|private[-_.]?key|api[-_.]?key|sensitive|credential|(?:^|[._-])key$)/i;

function sanitizeUiActStep(step: unknown): unknown {
  if (typeof step !== 'object' || step === null || Array.isArray(step)) return step;
  const rec = step as Record<string, unknown>;
  const target = typeof rec.target === 'string' ? rec.target : '';
  if (rec.value !== undefined && SENSITIVE_UI_TARGET_RE.test(target)) {
    return { ...rec, value: '[REDACTED]' };
  }
  return rec;
}

function sanitizeUiArgs(name: string, args: unknown): unknown {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return args;
  if (name === 'ui.act') {
    const record = args as Record<string, unknown>;
    const target = typeof record.target === 'string' ? record.target : '';
    const next: Record<string, unknown> = { ...record };
    if (next.value !== undefined && SENSITIVE_UI_TARGET_RE.test(target)) {
      next.value = '[REDACTED]';
    }
    if (Array.isArray(next.steps)) {
      next.steps = next.steps.map(sanitizeUiActStep);
    }
    return next;
  }
  if (name !== 'ui.draft_save') return args;
  const record = args as Record<string, unknown>;
  const spec = record.spec;
  const specSummary = typeof spec === 'object' && spec !== null && !Array.isArray(spec)
    ? {
        sections: Object.keys(spec as Record<string, unknown>).sort(),
        spec_sha256: createHash('sha256').update(JSON.stringify(spec)).digest('hex').slice(0, 16),
      }
    : { has_spec: spec !== undefined };
  return {
    ...(typeof record.title === 'string' ? { title: record.title } : {}),
    ...(typeof record.summary === 'string' ? { summary: record.summary } : {}),
    spec: specSummary,
  };
}
const page = { limit: z.int().min(1).max(100).optional(), offset: z.int().min(0).optional() };
// main 回复用户的消息没有收件的 Agent，to 写这个值，不进任何 inbox。
export const CHANNEL = 'channel';
// user 不属于某个项目，这些 cmd 的执行记录记到目标频道所在的项目和频道（第 5 节）。
const uiChannelSchema = z.object({ channel: text.optional(), channel_id: text.optional() });
function uiChannelOf({ channel, channel_id }: z.infer<typeof uiChannelSchema>) {
  const id = channel_id ?? channel;
  if (!id || (channel && channel_id && channel !== channel_id)) throw new CmdError('INVALID_ARGUMENTS', '请指定唯一的频道');
  return id;
}
const channelOf = (args: unknown) => z.object({ channel: text }).parse(args).channel;
const workerChannelOf = (args: unknown) => parseAgent(z.object({ address: text }).parse(args).address)?.channel ?? '';
const desktopChannelOf = (args: unknown, store: Store) => {
  const parsed = z.object({ id: text }).safeParse(args);
  if (!parsed.success) return '';
  const dot = parsed.data.id.indexOf('.');
  if (dot <= 0) return '';
  const ch = parsed.data.id.slice(dot + 1);
  return store.getChannel(ch) ? ch : '';
};
const scheduleChannelOf = (args: unknown, store: Store) => {
  const parsed = z.object({ id: text }).safeParse(args);
  return parsed.success ? (store.schedules.get(parsed.data.id)?.channel_id ?? '') : '';
};
const targetChannel: Partial<Record<string, (args: unknown, store: Store) => string>> = {
  'channel.post': channelOf,
  'channel.recall': channelOf,
  'channel.ui_respond': args => uiChannelOf(uiChannelSchema.parse(args)),
  'worker.update': workerChannelOf,
  'worker.stop': workerChannelOf,
  'agent.interrupt': channelOf,
  // 继续的是这条通知暂停的 Agent，记到通知所在的频道。
  'agent.resume': (args, store) => {
    const { channel, report } = z.object({ channel: z.string().optional(), report: z.number().optional() }).parse(args);
    return channel ?? (report === undefined ? '' : store.get(report)?.channel ?? '');
  },
  'approval.decide': (args, store) => store.get(z.object({ id: z.number() }).parse(args).id)?.channel ?? '',
  'conn.list': args => z.object({ channel_id: text }).parse(args).channel_id,
  'desktop.get': desktopChannelOf,
  'desktop.health': desktopChannelOf,
  'desktop.restart': desktopChannelOf,
  'desktop.recycle': desktopChannelOf,
  'schedule.get': scheduleChannelOf,
};
// 有目标的 cmd 参数里都叫 host（第 3 节的目标名），执行记录的 target 记它，方便显示和搜索；凭证记录 ID 另记。
const targetOf = (args: unknown) => {
  const parsed = z.object({ host: z.string() }).safeParse(args);
  return parsed.success ? parsed.data.host : null;
};

// 只属于项目、不属于频道的 user 调用，记到这个项目，频道为空（第 5 节）。
const scheduleProject = (args: unknown) => z.object({ project_id: text.optional() }).parse(args).project_id;
const targetProject: Partial<Record<string, (args: unknown) => string | undefined>> = {
  'schedule.list': scheduleProject,
  'schedule.get': scheduleProject,
  'schedule.create': scheduleProject,
  'schedule.update': scheduleProject,
  'schedule.delete': scheduleProject,
  'schedule.run_now': scheduleProject,
  'project.update': args => z.object({ id: text }).parse(args).id,
  'channel.create': args => z.object({ project: text }).parse(args).project,
};

export function createMailbox({ store, turns, maxWorkers = 5, claimTimeoutMs = 10 * 60_000, now = () => new Date(), redact = (_name, args) => args, readOnly = cmd => READ_ONLY.includes(cmd), resolveTarget, resolveConnectionChannel, scheduleError, peerSummary, peerDiscover, peerSeedEventCursor, approvalRoute }: MailboxOptions) {
  // 上次运行时没有结束的调用：执行中的非只读结果不明，不重放；只读的记失败（第 8.2 节）。等待确认的留着，见确认模块（第 7 节）。
  store.abandonCalls(now().toISOString(), readOnly);

  const locate = (address: string) => locateAgent(store, address);

  // 调用者能看到的频道：owner 全部，普通成员仅所属频道（不含内部项目），main 本项目，worker 本频道。
  const canSeeCaller = (caller: string, channel: Channel) => {
    if (roleOf(caller) === 'user') return store.canUserReadChannel(caller, channel.id);
    const agent = locate(caller);
    if (!agent) return false;
    return agent.role === 'main' ? channel.project === agent.project : channel.id === agent.channel;
  };

  // 频道时间线上新增的消息（用户消息、main 回复、历史 chat 回复、系统通知）。提交后才通知，回滚的不会推出去。
  const listeners = new Set<(message: ReturnType<typeof view>) => void>();
  // 原消息状态更新（如交互块已作答锁定态），推送给前端原地更新而不增加未读数。
  const updates = new Set<(message: ReturnType<typeof view>) => void>();
  // 有新的待处理消息时通知收件人（运行器据此唤醒），同样在提交后。
  const recipients = new Set<(to: string, fromUser: boolean) => void>();
  const queued = (row: Row) => { for (const listener of recipients) listener(row.to, row.origin === 'user'); };
  // 非只读的执行记录写完结果后通知（界面据此重读项目的记录）；只读的不通知，否则界面每次重读又产生一条。
  const finished = new Set<(project: string, channel: string | null) => void>();
  function publish(row: Row) {
    const message = view(row);
    for (const listener of listeners) listener(message);
    if (row.status === 'queued') queued(row);
  }
  function publishUpdate(row: Row) {
    const message = view(row);
    for (const listener of updates) listener(message);
  }

  function projectEvent(channel: string, body: string, type: string, object: string | null, pause?: PauseNotice, triggeredBy?: string | null) {
    const found = store.getChannel(channel);
    if (!found) throw new Error('事件频道不存在');
    return store.insert({ project: found.project, channel, from: 'daemon', to: agentAddress('main', channel), kind: 'report', body,
      status: 'done', request_id: null, chain_id: null, hops: 0, created_at: now().toISOString(),
      origin: 'system', event_type: type, event_object: object, pause, triggered_by: triggeredBy ?? null });
  }

  const schedules = createSchedules(store, (channel, body, type, object) => {
    const row = projectEvent(channel, body, type, object);
    queueMicrotask(() => { if (store.get(row.id)?.event_object === object) publish(row); });
    return row.id;
  }, now, scheduleError, project => queueMicrotask(() => { for (const listener of finished) listener(project, null); }), peerSummary, peerDiscover, peerSeedEventCursor,
  caller => turns?.triggeredBy?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null);

  type SystemNotice = {
    object: string; pause?: PauseNotice; deliver?: boolean; targets?: string[];
    payload?: Record<string, string | number | boolean | null>; caller?: string; request_id?: string | null;
    triggered_by?: string | null;
  };
  type ScheduleNotice = SystemNotice & { type: 'schedule.fired'; dedupe_key?: string };
  type CallbackNotice = SystemNotice & { type: Exclude<SystemEventType, 'connector.updated' | 'schedule.fired'> };
  function systemEvent(channel: string, body: string, event: ScheduleNotice): { id: string; duplicate: boolean };
  function systemEvent(channel: string, body: string, event: CallbackNotice): Row;
  function systemEvent(channel: string, body: string, event: ScheduleNotice | CallbackNotice) {
    const found = store.getChannel(channel);
    if (!found) throw new Error('事件频道不存在');
    const written = store.events.append(event.type, {
      ...event.payload,
      object: event.object,
      body,
      ...(event.pause ? { pause: event.pause } : {}),
      ...(event.triggered_by ? { triggered_by: event.triggered_by } : {}),
    }, {
      project: found.project, channel, at: now().toISOString(),
      triggered_by: event.triggered_by ?? null,
      origin: { caller: event.caller ?? 'daemon', request_id: event.request_id ?? null, cause_id: null },
      dedupe_key: event.type === 'schedule.fired' ? event.dedupe_key : undefined,
    });
    if (event.type === 'schedule.fired') {
      if (!written.duplicate) distributeEvent(store, written.event, target => {
        const projection = projectEvent(target, `定时任务：${body} 已触发`, event.type, event.object);
        queueMicrotask(() => { if (store.events.exists(written.id)) publish(projection); });
      });
      return { id: written.id, duplicate: written.duplicate };
    }
    if (written.duplicate) throw new Error('系统事件重复');
    if (event.deliver !== false) {
      const recipients = new Set([agentAddress('main', channel), ...(event.targets ?? [])]);
      for (const target of recipients) store.events.reserve(written.id, 'system', target, undefined, event.triggered_by ?? null);
    }
    schedules.receive(written.event);
    distributeEvent(store, written.event, () => {});
    const label = event.type === 'approval.resolved' ? '确认请求已处理' : body;
    return projectEvent(channel, label, event.type, event.object, event.pause, event.triggered_by ?? null);
  }

  function connectorUpdated(name: string, version: string, caller: string, request_id: string | null) {
    const written = store.events.append('connector.updated', { name, version }, {
      at: now().toISOString(), origin: { caller, request_id, cause_id: null },
    });
    if (written.duplicate) throw new Error('连接器事件重复');
    const projects = new Set(store.listApps().filter(app => app.enabled && app.connector === name)
      .flatMap(app => store.appProjects(app.name).filter(project => !store.disabledApps(project).includes(app.name))));
    schedules.receive(written.event, projects);
    distributeEvent(store, written.event, () => {}, projects);
    const rows = [...projects].flatMap(project => store.listChannels(project)).map(channel =>
      projectEvent(channel.id, `连接器 ${name} 已更新`, written.event.type, `connector:${name}`));
    return () => { for (const row of rows) publish(row); };
  }

  function credentialRefreshFailed(credential_id: string, credential_name: string, reason: string) {
    const after = store.transaction(() => {
      const written = store.events.append('credential.refresh_failed', { credential_id, credential_name, reason }, {
        at: now().toISOString(), origin: { caller: 'daemon', request_id: null, cause_id: null },
      });
      if (written.duplicate) return () => {};
      const projects = new Set(store.listApps().filter(app => app.enabled && app.credential === credential_id)
        .flatMap(app => store.appProjects(app.name).filter(project => !store.disabledApps(project).includes(app.name))));
      schedules.receive(written.event, projects);
      distributeEvent(store, written.event, () => {}, projects);
      const rows = [...projects].flatMap(project => store.listChannels(project)).map(channel =>
        projectEvent(channel.id, `凭证 ${credential_name} 刷新失败：${reason}`, written.event.type, `credential:${credential_id}`));
      return () => { for (const row of rows) publish(row); };
    });
    after();
  }

  const cards = createCardActions({
    store, now, canSee: canSeeCaller, resolveTarget,
    checkMemberAction({ risk, project, channel, cmd, targetKey, actorId, nowIso, commandPolicy }) {
      const decision = verdict(store, risk, project, cmd, targetKey, {
        allowAuto: false,
        triggeredBy: actorId,
        channel,
        app: appOfCmd(cmd, targetKey),
        isReadOnly: risk === 'read',
        nowIso,
        commandPolicy,
      });
      return decision !== 'ask';
    },
    resolvedEvent(channel, body, payload, triggeredBy) {
      const row = store.transaction(() => systemEvent(channel, body, {
        type: 'card.action_resolved', object: `card_action:${payload.card_action_id}`, payload, triggered_by: triggeredBy,
      }));
      publish(row);
    },
  });

  function ingestEvent(app: string, input: unknown) {
    const parsed = connectorEvent.safeParse(input);
    if (!parsed.success) throw new CmdError('INVALID_ARGUMENTS', '事件格式无效');
    const result = store.transaction(() => {
      const written = emitConnectorEvent(store, app, parsed.data, now().toISOString());
      if (written.duplicate) return { id: written.id, duplicate: true as const, rows: [] as Row[], card: undefined };
      const rows: Row[] = [];
      // 已绑定卡片的回调走确定性闭环，不进常规订阅分发，避免 Agent 再猜调工具。
      const card = cards.match(app, written.event);
      if (!card) {
        schedules.receive(written.event);
        distributeEvent(store, written.event, channel => rows.push(projectEvent(channel,
          `系统事件：${written.event.type} 已触发`, written.event.type, null)));
      }
      return { id: written.id, duplicate: false as const, rows, card: card ? { row: card, event: written.event } : undefined };
    });
    for (const row of result.rows) publish(row);
    if (result.card) cards.handle(result.card.row, result.card.event);
    return { id: result.id, duplicate: result.duplicate };
  }

  const approvals = createApprovals({
    store,
    now,
    report: (channel, body, event) => systemEvent(channel, body, event),
    publish,
    chains: caller => turns?.chains(caller),
    triggeredBy: caller => turns?.triggeredBy?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null,
  });
  approvals.subscribe(change => cards.syncApproval(change));

  // history.search/get 的范围（第 5.1 节）；哪些角色能调用由 roles 决定。
  function recordScope(agent: Agent): Scope {
    if (agent.role === 'main') return { project: agent.project };
    return { project: agent.project, channel: agent.channel, self: agent.address, calls: true };
  }

  // 回复引用（第 5.2 节）：只能指向调用者按 history.get 读得到的、收件频道里的消息或系统通知。
  // 不存在和读不到报同一个错，不泄露别处的记录；引用只做关联，不改变链路、权限和路由。
  function replyTarget(me: Agent | 'user', id: number, project: string, channel: string) {
    const scope = me === 'user' ? { project } : recordScope(me);
    const [row] = store.search(scope, { id }, { limit: 1, offset: 0, order: 'desc' }).rows;
    if (!row || row.kind === 'call' || row.channel !== channel) throw new CmdError('INVALID_ARGUMENTS', `回复的消息不存在：${id}`);
    return row.id;
  }

  // outbox.send 的执行记录带着正文，只给 user 和 main；读取时去掉，同一 request_id 换参数时还要靠它返回 409（第 5.1 节）。
  const hidesBody = (reader: Agent | 'user', row: Row) => reader !== 'user' && reader.role !== 'main' && row.kind === 'call' && (row.cmd === 'outbox.send' || row.cmd === 'message.send');

  type UiBindingHandler = {
    bind(exec: UiExec, channel: Channel, userId: string): UiExec;
    run(cmd: UiExec['cmd'], input: Record<string, unknown>, channel: Channel, call: Call, execute: (name: string, args: unknown, call: Call) => unknown, base: { mode: 'executed'; cmd: UiExec['cmd']; status: 'ok' }): Extract<UiExecution, { mode: 'executed' }>;
  };

  const uiVersionHandler: UiBindingHandler = {
    bind(exec, _channel, userId) {
      if (exec.include_values) throw new CmdError('INVALID_ARGUMENTS', '界面版本动作必须绑定固定参数');
      const parsed = uiVersionArgs.safeParse(exec.args ?? {});
      if (!parsed.success) throw new CmdError('INVALID_ARGUMENTS', '界面版本动作参数不正确');
      let { draft_id, expected_draft_rev, version_id } = parsed.data;
      if (exec.cmd === 'ui.version_publish' || exec.cmd === 'ui.version_discard') {
        const curDraft = store.getUiState(userId).draft;
        draft_id ??= curDraft?.id;
        if (!draft_id) throw new CmdError('CONFLICT', '没有可确认的界面草稿，请先保存草稿。');
        if (expected_draft_rev === undefined && curDraft && curDraft.id === draft_id) {
          expected_draft_rev = curDraft.rev;
        }
      }
      if (exec.cmd === 'ui.version_rollback' && !version_id) throw new CmdError('INVALID_ARGUMENTS', '回滚按钮必须绑定目标版本。');
      return {
        cmd: exec.cmd,
        args: {
          ...(draft_id ? { draft_id } : {}),
          ...(expected_draft_rev !== undefined && expected_draft_rev !== null ? { expected_draft_rev } : {}),
          ...(exec.cmd === 'ui.version_rollback' ? { version_id } : {}),
        },
      };
    },
    run(cmd, input, _channel, call, execute, base) {
      const { draft_id } = uiVersionArgs.parse(input);
      if ((cmd === 'ui.version_publish' || cmd === 'ui.version_discard') && !draft_id) throw new CmdError('CONFLICT', '草稿已变更，请刷新后重新确认。');
      const output = execute(cmd, input, call);
      if (cmd === 'ui.version_reset') return { ...base, summary: '恢复系统默认' };
      if (cmd === 'ui.version_discard') return { ...base, summary: '撤回草稿', draft_id };
      const { version } = z.object({ version: z.object({ id: z.string(), version: z.number() }) }).parse(output);
      const label = cmd === 'ui.version_publish' ? '发布' : '回滚到';
      return { ...base, summary: `${label} v${version.version}`, version: version.version, version_id: version.id, ...(draft_id ? { draft_id } : {}) };
    },
  };

  const uiBindings: Record<UiExec['cmd'], UiBindingHandler> = {
    'schedule.update': {
      bind(exec, channel) {
        const parsed = uiScheduleArgs.safeParse(exec.args ?? {});
        if (!parsed.success) throw new CmdError('INVALID_ARGUMENTS', '计划动作只支持指定计划及启停状态');
        const schedule = store.schedules.get(parsed.data.id);
        if (!schedule || schedule.project_id !== channel.project || schedule.channel_id !== channel.id || (parsed.data.project_id && parsed.data.project_id !== channel.project)) {
          throw new CmdError('FORBIDDEN', '只能操作当前频道的计划');
        }
        if (parsed.data.enabled === undefined && !exec.include_values) throw new CmdError('INVALID_ARGUMENTS', '请指定计划启停状态');
        return { ...exec, args: { ...parsed.data, project_id: channel.project } };
      },
      run(cmd, input, channel, call, execute, base) {
        const patch = uiScheduleArgs.required().safeParse(input);
        if (!patch.success) throw new CmdError('INVALID_ARGUMENTS', '请选择计划启停状态');
        const schedule = store.schedules.get(patch.data.id);
        if (!schedule || schedule.project_id !== channel.project || schedule.channel_id !== channel.id) throw new CmdError('NOT_FOUND', '当前频道的计划不存在，请刷新后重新确认。');
        const output = z.object({ schedule: z.object({ id: z.string(), enabled: z.boolean() }) }).parse(execute(cmd, patch.data, call));
        return { ...base, summary: output.schedule.enabled ? '启用计划' : '暂停计划', result: output.schedule };
      },
    },
    'canvas.rollback': {
      bind(exec, channel) {
        if (exec.include_values) throw new CmdError('INVALID_ARGUMENTS', '画布回滚动作必须绑定固定参数');
        const parsed = uiCanvasRollbackArgs.safeParse(exec.args ?? {});
        if (!parsed.success) throw new CmdError('INVALID_ARGUMENTS', '画布回滚动作参数不正确');
        const target = store.getCanvas(parsed.data.canvas_id, parsed.data.version);
        if (!target || target.project !== channel.project || target.channel !== channel.id) {
          throw new CmdError('FORBIDDEN', '只能回滚当前频道的画布版本');
        }
        return { cmd: exec.cmd, args: parsed.data };
      },
      run(cmd, input, channel, call, execute, base) {
        const parsedArgs = uiCanvasRollbackArgs.safeParse(input);
        if (!parsedArgs.success) throw new CmdError('INVALID_ARGUMENTS', '画布回滚动作参数不正确');
        const target = store.getCanvas(parsedArgs.data.canvas_id, parsedArgs.data.version);
        if (!target || target.project !== channel.project || target.channel !== channel.id) {
          throw new CmdError('NOT_FOUND', '当前频道的画布或版本不存在，请刷新后重新确认。');
        }
        const output = z.object({
          canvas: z.object({ id: z.string(), current_version: z.number(), title: z.string() }),
          changed: z.boolean(),
        }).parse(execute(cmd, parsedArgs.data, call));
        return {
          ...base,
          summary: output.changed
            ? `回滚画布「${output.canvas.title}」到 v${output.canvas.current_version}`
            : `画布「${output.canvas.title}」已处于 v${output.canvas.current_version}`,
          canvas_id: output.canvas.id,
          version: output.canvas.current_version,
        };
      },
    },
    'canvas.approve': {
      bind() { throw new CmdError('FORBIDDEN', '画布授权动作仅限系统生成'); },
      run(cmd, input, _channel, call, execute, base) {
        const parsedArgs = uiCanvasApproveArgs.safeParse(input);
        if (!parsedArgs.success) throw new CmdError('INVALID_ARGUMENTS', '画布授权动作参数不正确');
        const output = z.object({
          approval_id: z.string(),
          decision: z.enum(['once', 'canvas_version', 'reject']),
          summary: z.string(),
        }).parse(execute(cmd, parsedArgs.data, call));
        return { ...base, summary: output.summary };
      },
    },
    'ui.capability_decide': {
      bind() { throw new CmdError('FORBIDDEN', '界面能力授权动作仅限系统生成'); },
      run(cmd, input, _channel, call, execute, base) {
        const parsedArgs = uiCapabilityDecideArgs.safeParse(input);
        if (!parsedArgs.success) throw new CmdError('INVALID_ARGUMENTS', '界面能力授权动作参数不正确');
        const output = z.object({
          approval_id: z.string(),
          decision: z.enum(['once', 'project', 'deny']),
          summary: z.string(),
        }).parse(execute(cmd, parsedArgs.data, call));
        return { ...base, summary: output.summary };
      },
    },
    'ui.version_publish': uiVersionHandler,
    'ui.version_discard': uiVersionHandler,
    'ui.version_rollback': uiVersionHandler,
    'ui.version_reset': uiVersionHandler,
  };

  function bindUi(spec: UiSpec, channel: Channel, owner?: string) {
    return bindUiExec(spec, () => {
      const userId = owner ?? store.lastChannelUser(channel.id);
      if (!userId) throw new CmdError('FORBIDDEN', '频道没有发起会话的登录用户，不能绑定执行动作');
      return userId;
    }, (exec, userId) => uiBindings[exec.cmd].bind(exec, channel, userId));
  }

  function runUiBinding(
    exec: UiExec, response: UiResponse, channel: Channel, call: Call,
    execute: (name: string, args: unknown, call: Call) => unknown,
  ): Extract<UiExecution, { mode: 'executed' }> {
    const parsed = uiExec.safeParse(exec);
    if (!parsed.success) throw new CmdError('INVALID_ARGUMENTS', '不支持的交互动作');
    const { cmd, args, include_values } = parsed.data;
    const input = { ...(include_values && response.kind === 'form' ? response.values : {}), ...args };
    return uiBindings[cmd].run(cmd, input, channel, call, execute, { mode: 'executed', cmd, status: 'ok' });
  }

  function canReadReplyTarget(target: Row, row: Row, reader: Agent | 'user'): boolean {
    if (target.kind === 'call') return false;
    if (row.channel === null || target.channel !== row.channel) return false;
    if (reader !== 'user' && reader.role === 'worker') {
      return target.kind === 'report'
        || (target.kind === 'message' && (target.hops === 0 || target.from === reader.address || target.to === reader.address));
    }
    return true;
  }

  function replyPreviewOf(row: Row, reader: Agent | 'user'): ReplyPreview | undefined {
    if (row.recalled_at !== null || row.reply_to === null || row.event_type === 'ui_answer') return undefined;
    const target = store.get(row.reply_to);
    if (!target || !canReadReplyTarget(target, row, reader)) return undefined;
    const targetUser = (target.origin === 'user' || target.from.startsWith('user:')) ? store.getUserByCaller(target.from) : undefined;
    const targetSenderName = (target.origin === 'user' || target.from.startsWith('user:'))
      ? (targetUser?.display_name ?? userAccountOf(target.from) ?? target.from)
      : (target.from.split('.')[0] || target.origin || '');
    if (target.recalled_at !== null) {
      return { id: target.id, sender_name: targetSenderName, origin: target.origin, body: '', recalled_at: target.recalled_at };
    }
    const maxChars = reader === 'user' ? REPLY_PREVIEW_USER_MAX : REPLY_PREVIEW_AGENT_MAX;
    const rawSnippet = (target.body || '').replace(/\s+/g, ' ').trim();
    const end = rawSnippet.length > maxChars && /[\uDC00-\uDFFF]/.test(rawSnippet.charAt(maxChars)) ? maxChars - 1 : maxChars;
    const snippet = rawSnippet.length > maxChars ? `${rawSnippet.slice(0, end)}…` : rawSnippet;
    const hasAtt = target.kind === 'message' && messageAttachments(store, target).length > 0;
    return {
      id: target.id,
      sender_name: targetSenderName,
      origin: target.origin,
      body: snippet,
      recalled_at: null,
      ...(hasAtt ? { has_attachments: true } : {}),
    };
  }

  function view(row: Row, reader: Agent | 'user' = 'user', opts?: { sanitizeCall?: boolean }) {
    const base = {
      id: row.id, kind: row.kind, from: row.from, to: row.to, status: row.status, channel: row.channel,
      chain_id: row.chain_id, hops: row.hops, request_id: row.request_id, created_at: row.created_at, claimed_at: row.claimed_at,
      origin: row.origin, reply_to: row.reply_to, event_type: row.event_type, event_object: row.event_object,
      ...(row.triggered_by ? { triggered_by: row.triggered_by } : {}),
    };
    if (row.kind !== 'call') {
      const senderUser = (row.origin === 'user' || row.from.startsWith('user:')) ? store.getUserByCaller(row.from) : undefined;
      const senderMeta = (row.origin === 'user' || row.from.startsWith('user:'))
        ? {
            sender_name: senderUser?.display_name ?? userAccountOf(row.from) ?? row.from,
            sender_role: senderUser?.role ?? 'member',
          }
        : {};
      if (row.recalled_at !== null) {
        const recalledByUser = row.recalled_by ? store.getUserByCaller(row.recalled_by) : undefined;
        const recalledByName = row.recalled_by
          ? (recalledByUser?.display_name ?? userAccountOf(row.recalled_by) ?? row.recalled_by)
          : undefined;
        return {
          ...base,
          ...senderMeta,
          body: '',
          recalled_at: row.recalled_at,
          recalled_by: row.recalled_by,
          ...(recalledByName !== undefined ? { recalled_by_name: recalledByName } : {}),
        };
      }
      const replyPreview = replyPreviewOf(row, reader);
      return {
        ...base,
        ...senderMeta,
        ...(replyPreview ? { reply_preview: replyPreview } : {}),
        ...(row.mentions && row.mentions.length ? { mentions: row.mentions } : {}),
        body: reader !== 'user' && row.ui_response?.execution?.mode === 'executed'
          ? `${row.body}。系统已直接执行完成（executed），无需再次调用 ${row.ui_response.execution.cmd}。` : row.body,
        ...(row.kind === 'message' ? { attachments: messageAttachments(store, row) } : {}),
        ...(row.receipt_id !== null && reader !== 'user' ? { receipt_sent: true } : {}),
        ...(row.pause ? { pause: row.pause } : {}),
        ...(row.ui ? { ui: uiForDisplay(row.ui) } : {}),
        ...(row.ui_answer ? { ui_answer: row.ui_answer } : {}),
        ...(row.ui_response ? { ui_response: row.ui_response } : {}),
        ...(row.canvas ? { canvas: row.canvas } : {}),
      };
    }
    const body = callBody.parse(JSON.parse(row.body));
    const call = {
      ...base, cmd: row.cmd, target: row.target, state: row.state, authorization: row.authorization,
      credential_id: row.credential_id, credential_version: row.credential_version, outcome: row.outcome, finished_at: row.finished_at,
      ...(row.decided_by ? { decided_by: row.decided_by } : {}),
      ...(row.reject_reason ? { reject_reason: row.reject_reason } : {}),
      ...(body.approval?.app ? { app: body.approval.app } : {}),
      ...(body.approval?.request_kind ? { request_kind: body.approval.request_kind } : {}),
      ...(body.approval?.requested_by ? { requested_by: body.approval.requested_by } : {}),
      ...(body.approval?.reason ? { reason: body.approval.reason } : {}),
      ...(body.rule ? { rule: body.rule } : {}), ...(body.schedule_summary ? { schedule_summary: body.schedule_summary } : {}), result: body.result, error: body.error,
    };
    if (hidesBody(reader, row)) return call;
    if (!opts?.sanitizeCall) return { ...call, arguments: body.arguments };
    const sanitizedArgs = sanitizeApprovalValue(body.arguments);
    const preview = body.schedule_summary ? null : approvalPreview(sanitizedArgs, row.target);
    return { ...call, arguments: sanitizedArgs, ...(preview ? { preview } : {}) };
  }

  function inboxRow(id: number, caller: string, active: readonly number[] | undefined) {
    const row = store.get(id);
    if (!row || row.kind === 'call' || row.to !== caller || (active && !active.includes(id))) {
      throw new CmdError('INVALID_ARGUMENTS', `消息不存在或不属于本轮：${id}`);
    }
    return row;
  }

  function truncateBodyToFit(target: { body: string }, fullBody: string, maxChars: number, fits: () => boolean) {
    let low = 0;
    let high = Math.min(fullBody.length, maxChars);
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      target.body = fullBody.slice(0, mid);
      if (fits()) low = mid;
      else high = mid - 1;
    }
    const end = /[\uDC00-\uDFFF]/.test(fullBody.charAt(low)) ? low - 1 : low;
    target.body = fullBody.slice(0, end);
  }

  function inboxPage(rows: Row[], reader: Agent) {
    const messages: (ReturnType<typeof view> & { truncated?: true })[] = [];
    const remaining_ids = rows.map(row => row.id);
    const result = { messages, remaining_ids };
    const fits = () => JSON.stringify({ result }).length <= MCP_MAX_TEXT;
    for (const row of rows) {
      const message = view(row, reader);
      remaining_ids.shift();
      messages.push(message);
      if (fits()) continue;
      if (messages.length > 1) {
        messages.pop();
        remaining_ids.unshift(row.id);
        break;
      }
      const first: typeof message & { body: string; truncated: true } = { ...message, body: '', truncated: true };
      messages[0] = first;
      if (!fits()) throw new CmdError('INVALID_ARGUMENTS', `信件 ${row.id} 的附件元数据超出返回限制`);
      truncateBodyToFit(first, row.body, MCP_MAX_TEXT, fits);
      break;
    }
    return result;
  }

  function dialoguePage(found: Channel, rows: Row[], dbHasMore: boolean, reader: Agent | 'user') {
    const messages: (ReturnType<typeof view> & { truncated?: true })[] = [];
    const result = { channel: found.id, name: found.name, messages, has_more: dbHasMore, next_before: null as number | null };
    const fits = () => JSON.stringify({ result }).length <= DIALOGUE_MAX_TEXT;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      const message = view(row, reader);
      messages.unshift(message);
      result.has_more = dbHasMore || i > 0;
      result.next_before = result.has_more ? messages[0].id : null;
      if (fits()) continue;
      if (messages.length > 1) {
        messages.shift();
        result.has_more = true;
        result.next_before = messages[0].id;
        break;
      }
      const single: typeof message & { body: string; truncated: true } = { ...message, body: '', truncated: true };
      messages[0] = single;
      if (fits()) truncateBodyToFit(single, row.body, DIALOGUE_MAX_TEXT, fits);
      result.has_more = dbHasMore || i > 0;
      result.next_before = result.has_more ? single.id : null;
      break;
    }
    return result;
  }

  function summary(row: Row, reader: Agent | 'user') {
    const base = {
      id: row.id, kind: row.kind, from: row.from, to: row.to, status: row.status, channel: row.channel, chain_id: row.chain_id,
      hops: row.hops, created_at: row.created_at, cmd: row.cmd, target: row.target, outcome: row.outcome,
      origin: row.origin, reply_to: row.reply_to, event_type: row.event_type, event_object: row.event_object,
    };
    if (hidesBody(reader, row)) return base;
    if (row.kind !== 'call') return { ...base, preview: row.body.slice(0, PREVIEW) };
    const parsed = callBody.parse(JSON.parse(row.body));
    const rule_scope: 'project' | 'global' | null = parsed.rule ? (parsed.rule.scope === 'all' ? 'global' : 'project') : null;
    const error_summary = formatErrorSummary(parsed.error, row.outcome);
    const { error: _error, schedule_summary, ...previewObj } = parsed;
    return {
      ...base,
      rule_scope,
      ...(schedule_summary ? { schedule_summary: { ...schedule_summary, prompt: schedule_summary.prompt.length > PREVIEW ? `${schedule_summary.prompt.slice(0, PREVIEW)}…` : schedule_summary.prompt } } : {}),
      ...(error_summary ? { error_summary } : {}),
      preview: JSON.stringify(previewObj).slice(0, PREVIEW),
    };
  }

  const iso = (value: string | undefined) => value === undefined ? undefined : new Date(value).toISOString();

  interface SendOutboxInput {
    to: string;
    body: string;
    chain_id?: string;
    reply_to?: number;
  }

  function sendOutbox(
    { to, body, chain_id: given, reply_to }: SendOutboxInput,
    { caller, request_id }: { caller: string; request_id?: string },
    options?: { deferNotify?: boolean },
  ) {
    const from = agentOf(store, caller);
    const recipient = locate(to);
    if (!recipient || recipient.project !== from.project) throw new CmdError('INVALID_ARGUMENTS', `收件人不存在：${to}`);
    if (recipient.channel !== from.channel) throw new CmdError('FORBIDDEN', '不能发到别的频道');
    if (from.role === 'main') {
      if (recipient.role !== 'worker') throw new CmdError('FORBIDDEN', 'main 只能发给本频道的 worker');
      const record = store.getAgent(to);
      if (!record) throw new CmdError('INVALID_ARGUMENTS', `收件人不存在：${to}`);
      if (record.stopped_at !== null) throw new CmdError('FORBIDDEN', `${to} 已停止`);
    } else {
      const main = agentAddress('main', from.channel, from.host);
      if (to !== main) throw new CmdError('FORBIDDEN', `${from.role} 只能发给 ${main}`);
    }
    // 轮内的链路规则（第 8.2 节）：漏填 chain_id 不能变成开新链路，绕过 worker 数的上限。
    const chains = turns?.chains(caller);
    if (chains && given === undefined && chains.length > 1) throw new CmdError('INVALID_ARGUMENTS', `这一轮的消息有多条链路，须填 chain_id：${chains.join('、')}`);
    if (chains && given !== undefined && !chains.includes(given)) throw new CmdError('INVALID_ARGUMENTS', `chain_id 不是这一轮消息的链路：${given}`);
    const chain_id = given ?? chains?.[0];
    const trigger = turns?.trigger(caller);
    // 同一来源事件可能触发多个计划；为每个计划运行分配独立链路，供多轮 worker 派单准确关联结单。
    const scheduleRun = trigger && schedules.isDelivery(trigger.subscription_id)
      ? schedules.activeForEvent(trigger.id, trigger.subscription_id)
      : undefined;
    const scheduleChain = scheduleRun?.dispatched != null ? (store.get(scheduleRun.dispatched)?.chain_id ?? undefined) : undefined;
    const chain = scheduleRun ? (scheduleChain ?? randomUUID()) : (chain_id ?? randomUUID());
    const turnPeerRun = scheduleRun ? null : turns?.peerRunForChain?.(caller, chain_id);
    const { sent } = store.transaction(() => {
      const replied = reply_to === undefined ? null : replyTarget(from, reply_to, from.project, recipient.channel);
      const rows = scheduleRun
        ? (scheduleChain ? store.chain(scheduleChain).filter(row => row.project === from.project) : [])
        : (chain_id === undefined ? [] : store.chain(chain_id).filter(row => row.project === from.project));
      if (!scheduleRun && chain_id !== undefined && !rows.some(r => r.kind === 'message' && r.project === from.project) &&
          !(chains?.includes(chain_id) && store.events.deliveredChain(from.address, chain_id))) throw new CmdError('INVALID_ARGUMENTS', `链路不存在：${chain_id}`);
      // hops 只用来区分对话（0）和显示顺序，不做拦截（第 5 节）。只有 outbox.send 算一跳。
      const earlier = rows.filter(r => r.kind === 'message' && r.hops > 0);
      const hops = earlier.length + 1;
      const workers = new Set(
        [...earlier.flatMap(r => [r.from, r.to]), from.address, to]
          .filter(a => parseAgent(a)?.role === 'worker' && (store.getAgent(a)?.stopped_at ?? null) === null),
      );
      if (workers.size > maxWorkers) throw new CmdError('FORBIDDEN', `链路 ${chain} 参与的 worker 超出上限 ${maxWorkers}`);
      const peerRunId = scheduleRun
        ? null
        : turnPeerRun !== undefined
          ? turnPeerRun
          : chain_id !== undefined
            ? ([...rows].reverse().find(r => r.kind === 'message' && r.peer_run_id !== null)?.peer_run_id ?? null)
            : null;
      const at = now().toISOString();
      const activeTriggeredBy = turns?.triggeredBy?.(caller);
      const chainTriggeredBy = activeTriggeredBy !== undefined
        ? activeTriggeredBy
        : (store.openTurn(caller)?.triggered_by
          ?? [...rows].reverse().find(r => r.triggered_by !== null)?.triggered_by
          ?? [...rows].reverse().find(r => r.origin === 'user')?.from.replace(/^user:/, '')
          ?? null);
      const sent = store.insert({
        project: from.project, channel: recipient.channel, from: from.address, to, kind: 'message', body, status: 'queued',
        request_id: request_id ?? null, chain_id: chain, peer_run_id: peerRunId, hops, created_at: at,
        origin: from.role, reply_to: replied, receipt_id: null, attachments: null,
        triggered_by: chainTriggeredBy,
      });
      if (scheduleRun && scheduleRun.dispatched === null) {
        schedules.dispatched(trigger!.id, trigger!.subscription_id, sent.id);
      }
      return { sent };
    });
    turns?.lockOutboxSettlement?.(caller, sent.id, reply_to ?? null);
    if (from.role === 'main' && recipient.role === 'worker') {
      turns?.recordWorkerDispatch?.(caller, sent.chain_id, sent.peer_run_id);
    }
    const notify = () => {
      queued(sent);
    };
    if (!options?.deferNotify) notify();
    return {
      result: {
        id: sent.id,
        chain_id: sent.chain_id,
        hops: sent.hops,
      },
      peer_run_id: sent.peer_run_id,
      notify,
    };
  }

  return {
    send: sendOutbox,
    replyPreview: replyPreviewOf,
    subscribe(listener: (message: ReturnType<typeof view>) => void) {
      listeners.add(listener);
    },
    onUpdate(listener: (message: ReturnType<typeof view>) => void) {
      updates.add(listener);
    },
    onQueued(listener: (to: string, fromUser: boolean) => void) {
      recipients.add(listener);
    },
    publish,
    recordMainReply(caller: string, channel: string, body: string, at: string, chain_id: string | null = null) {
      const sanitized = sanitizeChannelBody(body);
      if (!sanitized) return undefined;
      const found = store.getChannel(channel);
      if (!found || found.source?.kind === 'peer') return undefined;
      const message = store.insert({
        project: found.project, channel, from: caller, to: CHANNEL, kind: 'message', body: sanitized,
        status: 'done', request_id: null, chain_id, hops: 0, created_at: at,
        origin: 'main', reply_to: null, attachments: null,
      });
      return { row: message, fresh: true };
    },
    schedules,
    systemEvent,
    publishMessage: publish,
    systemReport(channel: string, body: string, type: string) {
      publish(projectEvent(channel, body, type, null));
    },
    connectorUpdated,
    credentialRefreshFailed,
    ingestEvent,
    recoverStaleCards: () => cards.recoverStaleExecuting(),
    eventAppForToken: store.events.appForKey,
    currentChain(caller: string, supplied?: string) {
      const chains = turns?.chains(caller);
      if (chains && supplied !== undefined && !chains.includes(supplied)) throw new CmdError('INVALID_ARGUMENTS', '链路不属于当前轮次');
      if (chains && supplied === undefined && chains.length > 1) throw new CmdError('INVALID_ARGUMENTS', '须指定当前处理的链路');
      return supplied ?? chains?.[0];
    },
    resolveExternalApproval: approvals.resolveExternal,
    externalApproval(input: { channel: string; from: string; peer: string; id: string; cmd: string; reason: string }): 'approve' | 'reject' | undefined {
      const channel = store.getChannel(input.channel);
      if (!channel) return 'reject';
      const from = `peer:${input.peer}:${input.from}`;
      const prior = store.findCall(from, input.cmd, input.id);
      if (prior) return prior.outcome === 'rejected' || prior.outcome === 'expired' ? 'reject' : prior.authorization === 'once' ? 'approve' : undefined;
      const row = store.insert({ project: channel.project, channel: channel.id, from, to: 'daemon', kind: 'call', status: 'done',
        body: JSON.stringify({ arguments: {}, approval: { risk: 'external', reason: input.reason, cause_id: null, source: { kind: 'peer', peer: input.peer } } }),
        request_id: input.id, chain_id: null, hops: 0, cmd: input.cmd, state: 'waiting', authorization: null,
        origin: 'node', created_at: now().toISOString() });
      void approvals.wait(row, undefined);
      return undefined;
    },
    onApproval(listener: (change: ApprovalChange) => void) {
      approvals.subscribe(listener);
    },
    onRuleUpdated(listener: (change: RuleChange) => void) {
      approvals.onRuleChange(listener);
    },
    matchesUser(caller: string, userId: string) {
      const account = userAccountOf(caller);
      if (!account) return false;
      if (account === userId) return true;
      return store.getUserByCaller(caller)?.id === userId;
    },
    onFinished(listener: (project: string, channel: string | null) => void) {
      finished.add(listener);
    },
    // 发起者或频道停止时，作废 daemon 重启前留下的确认请求（第 7 节）：在停止的事务里调用，提交后调用它返回的函数推送。
    dropApprovals: approvals.drop,
    // 目标被删除或改了目标字段时，这个目标上等待中的请求失效（第 6 节）：在同一事务里调用，提交后调用它返回的函数。
    expireTarget: approvals.expireTarget,
    // 按条件让等待中的请求失效（服务、项目所选服务变了，第 6.2.4 节）：同上。
    expireWhere: approvals.expireWhere,
    // 打开项目的自动执行时放行本项目等待中的普通请求：同上。
    releaseAuto: approvals.releaseAuto,
    // 执行记录里参数的写法；注册凭证 cmd 时据此确认凭证内容不会落进记录。
    redact,
    // 停用、移除一条 cmd 或改了它的操作时作废它上面等待确认的请求：在同一事务里调用，提交后调用它返回的函数。
    retireApprovals: approvals.retire,
    readOnly,
    // 没有登记或已停止的 worker 什么都不能用；grantable 的 cmd 只给被授予了它的前缀或 *（全部前缀）的 worker（第 8.2 节）。
    admits(caller: string, name: string, grantable: boolean) {
      if (roleOf(caller) !== 'worker') return true;
      const record = store.getAgent(caller);
      return record !== undefined && record.stopped_at === null && (!grantable || record.grants.includes('*') || record.grants.includes(name.split('.')[0]));
    },
    admitsFor(caller: string): (name: string, grantable: boolean) => boolean {
      if (roleOf(caller) !== 'worker') return () => true;
      const record = store.getAgent(caller);
      if (record === undefined || record.stopped_at !== null) return () => false;
      const all = record.grants.includes('*');
      if (all) return () => true;
      const grants = new Set(record.grants);
      return (name: string, grantable: boolean) => !grantable || grants.has(name.split('.')[0]);
    },
    // 宿主权限只给内部项目 octopus 里的 Agent；user 不属于项目。
    inHostProject(caller: string) {
      const agent = locate(caller);
      return agent?.project === OCTOPUS && store.getProject(OCTOPUS)?.kind === 'internal';
    },
    canRead(caller: string, channel: string) {
      const found = store.getChannel(channel);
      return found !== undefined && canSeeCaller(caller, found);
    },
    isOwner(caller: string) {
      return store.isOwner(caller);
    },
    isOwnerId(userId: string) {
      return store.isOwnerId(userId);
    },
    openTurnTriggeredBy(caller: string) {
      return store.openTurn(caller)?.triggered_by ?? null;
    },
    triggeredBy(caller: string) {
      return turns?.triggeredBy?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null;
    },
    isActiveUser(caller: string) {
      return store.isActiveUser(caller);
    },
    canSeeProject(caller: string, project: string) {
      return store.canUserSeeProject(caller, project);
    },
    postUiConfirm(caller: string, channel: string, body: string, ui: UiSpec, userId: string) {
      const found = store.getChannel(channel);
      if (!found || !canSeeCaller(caller, found)) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${channel}`);
      const validated = bindUi(validateUiSpec(ui), found, userId);
      const row = store.insert({
        project: found.project,
        channel: found.id,
        from: caller,
        to: CHANNEL,
        kind: 'message',
        body,
        status: 'done',
        request_id: null,
        chain_id: null,
        hops: 0,
        created_at: now().toISOString(),
        origin: originOf(caller) ?? 'main',
        reply_to: null,
        attachments: null,
        ui: validated,
      });
      publish(row);
      return view(row);
    },
    waiting(caller: string, name: string, request_id: string) {
      const row = store.findCall(caller, name, request_id);
      return row?.state === 'waiting' && row.authorization === null ? row.id : undefined;
    },
    detachWaiting: approvals.detach,
    isOneTimeResult: (name: string) => oneTimeResults.has(name),

    // 每次 execute 都在消息表上记一跳，Agent 的调用按 policy 给出的风险级别判定是否等用户确认（第 7 节）。
    // 用到凭证的记下记录 ID 和执行时的版本，不记内容；成功后更新凭证的最近使用时间。
    // 幂等键为 (caller, cmd, request_id)。查询类调用的 body 只存摘要，完整结果放 replay 列，只在这里回放。
    journal(policy: Policy): Journal {
      const redactArgs = (name: string, args: unknown) => sanitizeUiArgs(name, redact(name, args));
      return {
        recorded: (name, args) => redactArgs(name, args),
        replayInFlight(name, outcome) {
          const summarize = oneTimeResults.get(name);
          return summarize && !('error' in outcome) ? { result: summarize(outcome.result) } : outcome;
        },
        find(caller, name, request_id) {
          if (noReplayCmds.has(name)) return undefined;
          const row = store.findCall(caller, name, request_id);
          if (!row) return undefined;
          const body = callBody.parse(JSON.parse(row.body));
          if (roleCall(name) || projectCreate(name)) {
            if (roleOf(caller) !== 'user' || row.from !== caller || row.replay === null) return undefined;
            const replay = roleReplay.parse(JSON.parse(row.replay));
            return { args: replay.arguments, outcome: replay.outcome ?? { error: { code: 'EXECUTION_FAILED', message: '上次调用结果不明，不会重放，请先核对状态' } } };
          }
          // daemon 重启前发起的请求：还没处理的不执行，同意了的返回没有 outcome 的记录，catalog 照常校验后执行一次，begin 沿用这条记录（第 7 节）。
          if (row.state === 'waiting') {
            if (row.authorization !== null) return { args: body.arguments };
            return { args: body.arguments, outcome: { error: { code: 'FORBIDDEN', message: '这次调用还在等用户确认，原调用已结束；用户处理后 main 会收到通知，同意后用同一 request_id 和参数重试才会执行' } } };
          }
          if (row.outcome === 'succeeded') {
            const result: unknown = row.replay === null ? body.result : JSON.parse(row.replay);
            return { args: body.arguments, outcome: { result } };
          }
          // 被拒绝、等待中失效的没有执行，原样返回当时的错误；daemon 重启时失效的没有写错误。
          if (row.outcome === 'expired' && !body.error) return { args: body.arguments, outcome: { error: { code: 'FORBIDDEN', message: '等待确认期间这次调用已失效，没有执行' } } };
          const error = (row.outcome === 'failed' || row.outcome === 'rejected' || row.outcome === 'expired') && body.error
            ? body.error : { code: 'EXECUTION_FAILED' as const, message: '上次调用结果不明，不会重放，请先用 history.search 查询' };
          return { args: body.arguments, outcome: { error } };
        },
        begin({ caller, name, request_id, arguments: args, signal }) {
          const privateRole = roleCall(name) || projectCreate(name);
          const roleArgs = roleCall(name) ? roleArguments(args) : undefined;
          const publicArgs = projectCreate(name) ? projectArguments(args) : roleArgs ?? redactArgs(name, args);
          const publicResult = (result: unknown) => projectCreate(name) ? result : { scope: roleArgs?.scope, ...(roleArgs?.project === undefined ? {} : { project: roleArgs.project }), ...(roleArgs?.channel === undefined ? {} : { channel: roleArgs.channel }), status: 'succeeded' };
          const publicError = ({ code, message }: { code: string; message: string }) => projectCreate(name) ? code === 'INVALID_ARGUMENTS' ? message : '建项目失败' : '角色配置操作失败';
          let rule: RuleRef | undefined;
          let plan: z.output<typeof scheduleSummary> | undefined;
          const scheduleFields = () => plan ? { schedule_summary: plan } : {};
          let activeCredentialId: string | null = null;
          const authorizedBy = () => rule && { rule: { id: rule.id, scope: rule.scope, project: rule.project, cmd: rule.cmd, target_id: rule.target_id } };
          const finisher = (row: Row) => (outcome: ExecuteResult) => {
            write(row, outcome);
            if (row.project !== null && !readOnly(name)) for (const listener of finished) listener(row.project, row.channel);
          };
          const write = (row: Row, outcome: ExecuteResult) => {
            if (privateRole) {
              const body = 'error' in outcome
                ? { arguments: publicArgs, error: { code: outcome.error.code, message: publicError(outcome.error) } }
                : { arguments: publicArgs, result: publicResult(outcome.result) };
              store.finishCall(row.id, {
                body: JSON.stringify(body), replay: request_id === undefined ? null : JSON.stringify({ arguments: args, outcome }),
                state: 'result', outcome: 'error' in outcome ? outcome.error.uncertain ? 'uncertain' : 'failed' : 'succeeded', finished_at: now().toISOString(),
              });
              return;
            }
            const oneTime = oneTimeResults.get(name);
            const digest = oneTime ?? digests[name];
            const body = 'error' in outcome
              ? { arguments: publicArgs, ...scheduleFields(), ...authorizedBy(), error: outcome.error }
              : { arguments: publicArgs, ...scheduleFields(), ...authorizedBy(), result: digest ? digest(outcome.result) : outcome.result };
            const replay = digest && request_id !== undefined && !('error' in outcome) && !oneTime && !noReplayCmds.has(name) ? JSON.stringify(outcome.result) : null;
            const at = now().toISOString();
            store.finishCall(row.id, { body: JSON.stringify(body), replay, state: 'result', outcome: 'error' in outcome ? outcome.error.uncertain ? 'uncertain' : 'failed' : 'succeeded', finished_at: at });
            if (activeCredentialId && !('error' in outcome)) store.updateCredential(activeCredentialId, { last_used_at: at });
          };
          // 等确认期间服务绑定的凭证版本或节点地址可能变化：放行后按执行时解析到的同步（和程序拿到的 credential_ref 一致）。
          const refresh = (row: Row) => {
            let current: ResolvedTarget | undefined;
            try {
              current = row.target === null ? undefined : resolveTarget?.(caller, name, row.target);
            } catch (e) {
              // 等确认期间目标不能用了：执行时按同一个判断报错，这里不改记录。
              if (e instanceof CmdError) return;
              throw e;
            }
            if (!current || current.target_id !== row.credential_id) return;
            activeCredentialId = current.credential?.id ?? null;
            const nextVersion = current.credential?.version ?? null;
            if (nextVersion !== row.credential_version) store.update(row.id, { credential_version: nextVersion });
          };
          // 同一 request_id 已有记录、走到这里的，只有 daemon 重启前发起、之后已同意的请求（见 find）：沿用这条记录执行。
          const prior = request_id === undefined ? undefined : store.findCall(caller, name, request_id);
          if (prior) {
            plan = callBody.parse(JSON.parse(prior.body)).schedule_summary;
            rule = approvals.take(prior).rule;
            refresh(prior);
            return { finish: finisher(prior) };
          }
          const agent = locate(caller);
          const canvasOrigin = parseCanvas(caller);
          const cardOrigin = parseCard(caller);
          const cmdPolicy = policy(name);
          const { risk } = cmdPolicy;
          let { reason } = cmdPolicy;
          let allowAuto = true;
          let host = (name === 'user.set_password' || name === 'user.reset_password' || name === 'user.create') ? null : targetOf(args);
          // 先定目标再找规则、等确认：目标不对的不进确认，这一跳直接记失败（第 7 节）。
          let resolved: ResolvedTarget | undefined;
          let refused: Failure | undefined;
          try {
            plan = schedules.mutationSummary(name, args, agent, caller);
            if (plan) host = LOCAL;
            else if (host !== null) resolved = resolveTarget?.(caller, name, host);
          } catch (e) {
            if (!(e instanceof CmdError)) throw e;
            refused = { error: { code: e.code, message: e.message, ...(e.disabled_reason ? { disabled_reason: e.disabled_reason } : {}) } };
          }
          activeCredentialId = resolved?.credential?.id ?? null;
          if (!refused && isBrowserTargetId(resolved?.target_id) && ['browser.new_page', 'browser.click', 'browser.type', 'browser.press', 'browser.navigate'].includes(name)) {
            const urlArg = typeof args === 'object' && args !== null && 'url' in args ? (args as { url?: unknown }).url : undefined;
            if (name === 'browser.new_page' && typeof urlArg === 'string') {
              try {
                const { allow_domains, deny_domains } = browserDomainPolicy(store);
                checkBrowserUrl(urlArg, allow_domains, deny_domains);
              } catch (e) {
                if (!(e instanceof CmdError)) throw e;
                refused = { error: { code: e.code, message: e.message } };
              }
            }
            if (!refused) {
              if (name === 'browser.new_page' && isBrowserUrlWhitelisted(store, urlArg)) {
                allowAuto = true;
              } else {
                allowAuto = false;
                if (name === 'browser.new_page') reason = '使用浏览器（含已保存的登录态）';
              }
            }
          }
          const judged = agent?.project;
          const turnPeerRun = agent ? turns?.unambiguousPeerRun?.(caller) : undefined;
          const externalApproval = agent && approvalRoute?.(agent.channel, turnPeerRun);
          const turnTriggeredBy = agent
            ? (turns?.triggeredBy?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null)
            : (roleOf(caller) === 'user' ? (userAccountOf(caller) ?? null) : null);
          const isMemberTriggered = turnTriggeredBy !== null && !store.isOwnerId(turnTriggeredBy);
          if (!refused && cmdPolicy.ownerOnly && agent && isMemberTriggered) {
            refused = { error: { code: 'FORBIDDEN', message: '该命令仅限管理员或管理员触发的轮次执行' } };
          }
          const targetKey = resolved?.target_id ?? host;
          const callApp = appOfCmd(name, targetKey);
          const isReadOnly = readOnly(name);
          const atIso = now().toISOString();
          const resolvedChannel = name === 'conn.close'
            ? (() => {
                const parsed = z.object({ id: text, channel_id: text.optional() }).safeParse(args);
                if (!parsed.success) return '';
                const actual = resolveConnectionChannel?.(parsed.data.id);
                return actual && (parsed.data.channel_id === undefined || parsed.data.channel_id === actual) ? actual : '';
              })()
            : plan?.channel_id ?? targetChannel[name]?.(args, store) ?? '';
          const prevSchedule = name === 'schedule.update' && plan?.id ? store.schedules.get(plan.id) : undefined;
          const crossChannelScheduleMove = Boolean(prevSchedule && plan && prevSchedule.channel_id !== plan.channel_id);
          const verdictChannel = crossChannelScheduleMove ? null : (resolvedChannel || agent?.channel || null);
          const localDecision = judged !== undefined && !refused
            ? verdict(store, risk, judged, name, targetKey, {
                allowAuto,
                triggeredBy: turnTriggeredBy,
                channel: verdictChannel,
                app: callApp,
                isReadOnly,
                nowIso: atIso,
                commandPolicy: cmd => ({ exists: true, ownerOnly: Boolean(policy(cmd).ownerOnly) }),
              })
            : { authorization: 'direct' as const };
          const decided = !isMemberTriggered && externalApproval === 'auto' && localDecision === 'ask' && risk === 'external' && allowAuto
            ? { authorization: 'auto' as const }
            : localDecision;
          const target = agent ? undefined : store.getChannel(resolvedChannel);
          const project = agent || target ? undefined : store.getProject(targetProject[name]?.(args) ?? '');
          const roleProject = roleArgs?.project !== undefined && store.listChannels(roleArgs.project).length ? roleArgs.project : null;
          // 等确认的请求带上确认信息，daemon 重启后 approval.list 仍从记录列出（第 7 节）。
          const approval = decided === 'ask'
            ? approvals.meta(caller, risk, reason, {
                requested_by: turnTriggeredBy,
                app: callApp,
                is_read_only: isReadOnly,
                request_kind: 'tool',
                ...(verdictChannel !== (agent?.channel ?? null) ? { target_channel: verdictChannel } : {}),
              })
            : undefined;
          const chains = approval && agent ? turns?.chains(caller) : undefined;
          const chain = chains?.length === 1 ? chains[0] : null;
          const callPeerRunId = turnPeerRun !== undefined
            ? turnPeerRun
            : agent && externalApproval !== undefined
              ? store.peerRuns.forChannel(agent.channel)?.delegation_id ?? null
              : null;
          const row = store.insert({
            project: privateRole ? roleProject : canvasOrigin?.project ?? cardOrigin?.project ?? agent?.project ?? target?.project ?? project?.id ?? null, channel: canvasOrigin?.channel ?? cardOrigin?.channel ?? agent?.channel ?? target?.id ?? null, from: caller, to: 'daemon', kind: 'call',
            body: JSON.stringify({ arguments: publicArgs, ...scheduleFields(), ...(approval ? { approval: { ...approval, ...(externalApproval === 'delegate' ? { routed: true } : {}) } } : {}) }), replay: privateRole && request_id !== undefined ? JSON.stringify({ arguments: args }) : null,
            status: 'done', request_id: request_id ?? null, chain_id: chain, peer_run_id: callPeerRunId, hops: 0, target: host,
            credential_id: resolved?.target_id ?? null, credential_version: resolved?.credential?.version ?? null,
            created_at: atIso, cmd: name, state: decided === 'ask' ? 'waiting' : 'executing',
            authorization: decided === 'ask' ? null : decided.authorization, origin: originOf(caller) ?? null,
            triggered_by: turnTriggeredBy,
          });
          // 放行它的规则写进这一跳的记录（第 7 节），规则撤销后记录里仍在。
          rule = decided === 'ask' ? undefined : decided.rule;
          if (rule) store.touchRule(rule.id, row.created_at);
          if (approval && agent && chain) store.transaction(() => schedules.approvalRequired(agent.channel, chain));
          let detached = false;
          const gate = decided !== 'ask' ? undefined : approvals.wait(row, signal).then(released => {
            if ('detached' in released) {
              detached = true;
              return { error: { code: 'FORBIDDEN' as const, message: '等待用户确认' } };
            }
            if ('error' in released) return released;
            rule = released.rule;
            refresh(row);
            return undefined;
          });
          const finish = (outcome: ExecuteResult) => {
            if (detached) return;
            finisher(row)(outcome);
          };
          return { finish, gate: refused ? Promise.resolve(refused) : gate };
        },
      };
    },

    register(add: Register, { executeUi, uiError, commandPolicy, cards: cardDeps }: { executeUi: (name: string, args: unknown, call: Call) => unknown; uiError?: (message: string, project: string, channel?: string) => void; commandPolicy?: GrantCommandPolicy; cards?: Parameters<typeof cards.register>[1] }) {
      approvals.register(add, { commandPolicy });
      if (cardDeps) cards.register(add, { ...cardDeps, commandPolicy: cardDeps.commandPolicy ?? commandPolicy });
      schedules.register(add);
      add({
        name: 'outbox.send',
        description: '发消息给本频道的另一个 Agent，写入对方 inbox。main 发给本频道已派生且未停止的 worker；worker 发给本频道 main。\n继续一条链路时带上收到的 chain_id：这一轮的消息只有一条链路时可以不填，有多条时必填；不带且这一轮没有链路时新开一条。同一链路实际参与的 worker 有数量上限。\nreply_to 填被回复的消息 id（须是本频道你读得到的消息），只用来关联，不改变链路。',
        schema: z.strictObject({
          to: text, body: text, chain_id: text.optional(), reply_to: z.int().positive().optional(),
        }),
        roles: ['main', 'worker'], risk: 'internal',
        execute(input, { caller, request_id }) {
          return sendOutbox(input, { caller, request_id }).result;
        },
      });

      add({
        name: 'inbox.read',
        description: '批量查收信件正文及附件。不传 ids 时读取本轮全部信件（并动态领取运行中新到达的 queued 信件），轮外读取自己已领取的信件。remaining_ids 非空时将它传给下一次调用的 ids。',
        schema: z.strictObject({ ids: z.array(z.int().positive()).min(1).max(100)
          .refine(ids => new Set(ids).size === ids.length, '信件 ID 不能重复').optional() }),
        roles: ['main', 'worker'], risk: 'read',
        execute({ ids }, { caller }) {
          const me = agentOf(store, caller);
          let active = turns?.messageIds(caller);
          if (active !== undefined) {
            const room = Math.max(0, 20 - active.length);
            if (room > 0) {
              const turnTriggerer = turns?.triggeredBy?.(caller);
              const compatibleTriggerer = (row: Row) => {
                if (turnTriggerer === undefined) return true;
                const next = rowTriggerer(row);
                if (next === turnTriggerer) return true;
                // 仅允许系统/节点无用户归属消息（null）与同一活跃 owner 合并；普通成员严禁与 owner、null 或其他成员混批。
                if (turnTriggerer === null && next !== null && store.isOwnerId(next)) return true;
                if (next === null && turnTriggerer !== null && store.isOwnerId(turnTriggerer)) return true;
                return false;
              };
              store.transaction(() => {
                const candidates = ids === undefined
                  ? store.inbox(caller).filter(row => !active!.includes(row.id))
                  : ids.flatMap(id => {
                      if (active!.includes(id)) return [];
                      const row = store.get(id);
                      return row && row.kind !== 'call' && row.to === caller && row.status === 'queued' ? [row] : [];
                    });
                // 禁止在活跃轮次中吸收不同触发用户（triggered_by）的新信件，防止权限混杂/提权。
                const fresh: Row[] = [];
                for (const row of candidates) {
                  if (!compatibleTriggerer(row)) {
                    if (ids === undefined) break;
                    continue;
                  }
                  fresh.push(row);
                  if (fresh.length >= room) break;
                }
                if (!fresh.length) return;
                const claimed_at = now().toISOString();
                for (const row of fresh) store.update(row.id, { status: 'claimed', claimed_at });
                turns?.absorb?.(caller, fresh);
              });
              active = turns?.messageIds(caller);
            }
          }
          const selected = ids ?? active;
          const rows = selected === undefined ? store.claimed(caller) : [...selected].sort((a, b) => a - b).map(id => inboxRow(id, caller, active));
          const page = inboxPage(rows, me);
          turns?.markRead?.(caller, page.messages.map(message => message.id));
          return page;
        },
      });

      add({
        name: 'inbox.claim',
        description: '领取自己 inbox 里全部待处理的消息，状态变为 claimed。\n处理完用 inbox.ack 标记；领取后超时未 ack 的消息会退回，下次领取时重新送达。',
        schema: z.strictObject({}),
        roles: ['main', 'worker'], risk: 'internal',
        execute(_args, { caller }) {
          const me = agentOf(store, caller);
          const at = now();
          return store.transaction(() => {
            store.requeue(new Date(at.getTime() - claimTimeoutMs).toISOString());
            const claimed_at = at.toISOString();
            const rows = store.inbox(me.address);
            for (const row of rows) store.update(row.id, { status: 'claimed', claimed_at });
            return { messages: rows.map(row => view({ ...row, status: 'claimed', claimed_at }, me)) };
          });
        },
      });

      add({
        name: 'inbox.ack',
        description: '把自己领取过的消息标记为处理完成（done）。',
        schema: z.strictObject({ ids: z.array(z.int().positive()).min(1) }),
        roles: ['main', 'worker'], risk: 'internal',
        execute({ ids }, { caller }) {
          const me = agentOf(store, caller);
          const active = turns?.messageIds(caller);
          return store.transaction(() => {
            const rows = ids.map(id => {
              const row = inboxRow(id, me.address, active);
              if (row.status === 'queued') throw new CmdError('INVALID_ARGUMENTS', `消息 ${id} 未领取或已超时退回，请重新领取`);
              return row;
            });
            const settled = rows.filter(row => row.status === 'claimed');
            for (const row of settled) store.update(row.id, { status: 'done' });
            turns?.settle?.(caller, ids);
            // 收尾时这些信已是 done，运行器看不到；在这里记下本轮真实结单，重复 ack 已 done 的信不算推进。
            if (settled.length) turns?.markProgressed?.(caller);
            return { acked: ids };
          });
        },
      });

      add({
        name: 'history.search',
        description: '查询对话、执行记录和信箱，按 cmd、目标、频道、Agent、记录类型 kind（message 对话、call 执行记录、report 系统事件）、执行结果 outcome、时间筛选，返回摘要，最新的在前。\n只读，不改变消息状态；用 history.get 读完整内容。\nproject 只供界面：给出时查这个项目的记录，不给时查不属于项目的全局记录；Agent 不填，范围由所在频道决定。\n传入 view="activity" 或 before 时按 id 倒序游标分页，返回 has_more 和 next_before（不计算 total）；before 与 offset 互斥。',
        schema: z.strictObject({
          project: text.optional(), cmd: text.optional(), target: text.optional(), channel: text.optional(), agent: text.optional(),
          kind: z.enum(['message', 'call', 'report']).optional(), outcome: z.enum(outcomes).optional(), reply_to: z.int().positive().optional(),
          since: z.iso.datetime({ offset: true }).optional(), until: z.iso.datetime({ offset: true }).optional(),
          view: z.enum(['activity']).optional(), before: z.int().positive().optional(), ...page,
        }),
        roles: ['user', 'main', 'worker'], risk: 'read',
        execute({ project, limit = 20, offset, before, view: searchView, since, until, ...filter }, { caller }) {
          if (before !== undefined && offset !== undefined) throw new CmdError('INVALID_ARGUMENTS', 'before 和 offset 不能同时使用');
          const me = callerOf(store, caller);
          if (me !== 'user' && project !== undefined) throw new CmdError('INVALID_ARGUMENTS', 'project 只供界面指定，Agent 的范围由所在频道决定');
          let scope: Scope;
          if (me === 'user') {
            if (store.isOwner(caller)) {
              if (project !== undefined && !store.getProject(project)) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${project}`);
              scope = { project: project ?? null };
            } else {
              const user = store.getUserByCaller(caller);
              if (!user || user.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
              if (project === undefined) throw new CmdError('FORBIDDEN', '只有管理员可以查看全局记录');
              if (!store.canUserSeeProject(caller, project)) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${project}`);
              if (filter.channel !== undefined && !store.canUserReadChannel(caller, filter.channel)) {
                throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${filter.channel}`);
              }
              scope = { project, channels: [...store.userChannelIds(user.id)] };
            }
          } else {
            scope = recordScope(me);
          }
          if (before !== undefined || searchView === 'activity') {
            const { rows, has_more } = store.search(
              scope,
              { ...filter, before, view: searchView, since: iso(since), until: iso(until) },
              { limit, offset: 0, order: 'desc', count: false },
            );
            return {
              messages: rows.map(row => summary(row, me)),
              has_more,
              next_before: has_more && rows.length ? rows[rows.length - 1].id : null,
            };
          }
          const pageOffset = offset ?? 0;
          const { rows, total } = store.search(scope, { ...filter, since: iso(since), until: iso(until) }, { limit, offset: pageOffset, order: 'desc' });
          return { messages: rows.map(row => summary(row, me)), total, next_offset: pageOffset + limit < total ? pageOffset + limit : null };
        },
      });

      add({
        name: 'history.get',
        description: '按 ID 读一条消息或执行记录的完整内容。只读，不改变消息状态。',
        schema: z.strictObject({ id: z.int().positive() }),
        roles: ['user', 'main', 'worker'], risk: 'read',
        execute({ id }, { caller }) {
          const me = callerOf(store, caller);
          // owner 能读所有项目和全局记录；普通成员仅能读所属频道内的记录。
          let row: Row | undefined;
          if (me === 'user') {
            const found = store.get(id);
            if (found && (store.isOwner(caller) || (found.channel !== null && store.canUserReadChannel(caller, found.channel)))) {
              row = found;
            }
          } else {
            row = store.search(recordScope(me), { id }, { limit: 1, offset: 0, order: 'desc' }).rows[0];
          }
          if (!row) throw new CmdError('INVALID_ARGUMENTS', `消息不存在：${id}`);
          return view(row, me);
        },
      });

      add({
        name: 'history.chain_stats',
        description: '按 chain_id 聚合查询一次任务链的累计执行轮次（turns）、耗时（duration_ms）与 token 统计（input_tokens、output_tokens），以及按 Agent（by_agent）、按角色（by_role）和逐轮（turn_details，含 provider_id/model/effort/ready_ms/first_delta_ms/first_call_ms/duration_ms/usage）明细；缺失字段如实返回 null。',
        schema: z.strictObject({ chain_id: text }),
        roles: ['user', 'main', 'worker'], risk: 'read',
        execute({ chain_id }, { caller }) {
          const me = callerOf(store, caller);
          const allRows = store.chain(chain_id);
          if (!allRows.length) throw new CmdError('INVALID_ARGUMENTS', `链路不存在：${chain_id}`);
          if (me === 'user') {
            if (store.isOwner(caller)) return store.chainStats(chain_id, allRows);
            const visible = allRows.filter(r => r.channel !== null && store.canUserReadChannel(caller, r.channel));
            if (!visible.length) throw new CmdError('INVALID_ARGUMENTS', `链路不存在：${chain_id}`);
            return store.chainStats(chain_id, visible);
          }
          const scope = recordScope(me);
          const visibleRows = allRows.filter(r => {
            if (r.project !== scope.project) return false;
            if (!('self' in scope)) return true;
            return (r.channel === scope.channel && (r.kind === 'report' || (r.kind === 'message' && r.hops === 0) || (scope.calls && r.kind === 'call')))
              || (r.kind === 'message' && (r.from === scope.self || r.to === scope.self));
          });
          if (!visibleRows.length) throw new CmdError('INVALID_ARGUMENTS', `链路不存在：${chain_id}`);
          return store.chainStats(chain_id, visibleRows);
        },
      });

      add({
        name: 'channel.list',
        description: '列出本项目的频道。user 另得到每个频道的未读数和对服务的设置（apps，没列的沿用项目）。',
        schema: z.strictObject({}),
        roles: ['user', 'main'], risk: 'read',
        execute(_args, { caller }) {
          const me = callerOf(store, caller);
          if (me !== 'user') return { host: LOCAL, channels: store.listChannels(me.project) };
          const unread = store.unreadByChannel(caller);
          const appsByChannel = store.allChannelApps();
          const memberCounts = store.allChannelMemberCounts();
          const channels = store.listChannels().filter(c => store.canUserReadChannel(caller, c.id));
          return {
            host: LOCAL,
            channels: channels.map(c => ({
              ...c,
              unread: unread.get(c.id) ?? 0,
              apps: appsByChannel.get(c.id) ?? {},
              member_count: memberCounts.get(c.id) ?? 0,
            })),
          };
        },
      });

      add({
        name: 'channel.mark_read',
        description: '记下自己在这个频道读到了哪条消息（时间线上实际显示过的最后一条），只前进不后退；返回已读位置和剩下的未读数。',
        schema: z.strictObject({ channel: text, id: z.int().positive() }),
        roles: ['user'], risk: 'internal',
        execute({ channel, id }, { caller }) {
          const found = store.getChannel(channel);
          if (!found || !canSeeCaller(caller, found)) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${channel}`);
          const row = store.get(id);
          // 只认时间线上的行：执行记录和内部消息用户看不到，不算读到。
          if (!row || row.channel !== channel || !(row.kind === 'report' || (row.kind === 'message' && row.hops === 0))) throw new CmdError('INVALID_ARGUMENTS', `消息不存在：${id}`);
          return { channel, last_read: store.markRead(caller, channel, id), unread: store.unread(caller, found) };
        },
      });

      add({
        name: 'channel.read',
        description: '按顺序读一个频道的消息和记录。\n从 after 之后开始读；返回的 next_after 用作下一页的 after，为 null 表示已读完。\n传入 view="chat" 或 before 时按 id 倒序取最近 limit 条并返回正序数组，同时返回 has_more、next_before 和频道最新全局消息 id（cursor）；after 与 before 互斥。',
        schema: z.strictObject({
          channel: text,
          after: z.int().min(0).optional(),
          before: z.int().positive().optional(),
          view: z.enum(['chat']).optional(),
          limit: page.limit,
        }),
        roles: ['user', 'main'], risk: 'read',
        execute({ channel, after, before, view: readView, limit = 50 }, { caller }) {
          if (after !== undefined && before !== undefined) throw new CmdError('INVALID_ARGUMENTS', 'after 和 before 不能同时使用');
          const me = callerOf(store, caller);
          const found = store.getChannel(channel);
          if (!found || !canSeeCaller(caller, found)) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${channel}`);
          const scope = { project: found.project };
          const viewOpts = readView === 'chat' ? { sanitizeCall: true } : undefined;
          const reverse = before !== undefined || (readView === 'chat' && after === undefined);
          if (reverse) {
            const { rows: descRows, has_more } = store.search(
              scope,
              { channel, before, view: readView },
              { limit, offset: 0, order: 'desc', count: false },
            );
            const rows = descRows.reverse();
            const cursor = store.channelCursor(scope, found.id);
            return {
              name: found.name,
              messages: rows.map(row => view(row, me, viewOpts)),
              has_more,
              next_before: has_more && rows.length ? rows[0].id : null,
              cursor,
            };
          }
          const { rows, has_more } = store.search(
            scope,
            { channel, after: after ?? 0, view: readView },
            { limit, offset: 0, order: 'asc', count: false },
          );
          return {
            name: found.name,
            messages: rows.map(row => view(row, me, viewOpts)),
            next_after: has_more && rows.length ? rows[rows.length - 1].id : null,
            ...(readView === 'chat' ? { cursor: store.channelCursor(scope, found.id) } : {}),
          };
        },
      });

      add({
        name: 'channel.dialogue',
        description: '读取频道内用户与 main 之间的历史对话记录（不含系统通知、内部信箱和执行记录）。\n按时间正序（旧到新）返回最近 limit 条（默认 20，最大 50）；用返回的 next_before 作为 before 可继续向更早历史翻页。main 仅限本项目（默认当前频道）。',
        schema: z.strictObject({
          channel: text.optional(),
          before: z.int().positive().optional(),
          limit: z.int().min(1).max(50).optional(),
        }),
        roles: ['user', 'main'], risk: 'read',
        execute({ channel, before, limit = 20 }, { caller }) {
          const me = callerOf(store, caller);
          let found: Channel | undefined;
          if (me === 'user') {
            if (channel === undefined) throw new CmdError('INVALID_ARGUMENTS', '请指定频道');
            found = store.getChannel(channel);
            if (!found || !canSeeCaller(caller, found)) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${channel}`);
          } else {
            const target = channel ?? me.channel;
            found = store.getChannel(target);
            if (!found || found.project !== me.project) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${target}`);
          }
          const { rows, has_more } = store.dialogue(found.project, found.id, { before, limit });
          return dialoguePage(found, rows, has_more, me);
        },
      });

      add({
        name: 'channel.post',
        description: '在频道发一条消息。\nuser 从界面发，消息进本频道 main 的 inbox 并开启一条链路；main 回复用户，只能发到自己所在频道，不进任何 inbox，系统会自动脱敏内部标识。\nmain 需要展示方案对比、指标/图例、决策选项或简短参数表单时，可附带声明式 JSON 交互块 ui（支持 card/stack/text/kv/metrics/chart/actions/form，总大小 <= 16 KiB，节点 <= 40，深度 <= 5）。按钮或表单可通过 ui.manifest 所述 exec 绑定服务端白名单动作。提供 ui 时 body 可省略；若保留 body 只写一句简短引导语，不重复卡片标题、正文或键值内容，审批与参数类键值字段优先用 kv 块展示而非长段文本。',
        schema: z.strictObject({
          channel: text,
          body: z.string().trim().describe('可省略；附带 ui 时仅写简短引导语，不重复卡片内容').optional(),
          attachments: z.array(text).max(10).optional(),
          reply_to: z.int().positive().optional(),
          chain_id: text.optional(),
          mentions: z.array(text).max(20).optional(),
          ui: z.unknown().optional(),
          canvas: z.strictObject({
            id: text.max(80),
            version: z.int().positive().optional(),
          }).optional(),
        }),
        roles: ['user', 'main'], risk: 'internal',
        execute({ channel, body = '', attachments = [], reply_to, chain_id: givenChain, mentions, ui, canvas }, { caller, request_id }) {
          const me = callerOf(store, caller);
          const found = store.getChannel(channel);
          if (!found || !canSeeCaller(caller, found)) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${channel}`);
          if (me !== 'user' && channel !== me.channel) throw new CmdError('FORBIDDEN', '只能向当前频道发送消息');
          if (found.archived_at !== null) throw new CmdError('CONFLICT', '频道已归档，请先恢复后再发送消息');
          const fromUser = me === 'user';
          if (!fromUser && found.source?.kind === 'peer' && turns?.isRemoteOnlyPeerTurn?.(caller)) {
            throw new CmdError('INVALID_ARGUMENTS', '跨节点协作频道的远端委派轮次不能调用 channel.post，请调用 peer.complete 回传最终结果');
          }
          if (fromUser && ui !== undefined) throw new CmdError('INVALID_ARGUMENTS', '只有 main 可以在消息中附带 ui 交互块');
          if (fromUser && givenChain !== undefined) throw new CmdError('INVALID_ARGUMENTS', '只有 main 可以在 channel.post 中指定 chain_id');
          const turnUser = !fromUser ? turns?.triggeredBy?.(caller) : undefined;
          const boundUser = turnUser ? userCaller(turnUser) : undefined;
          const uiSpec = ui === undefined ? null : bindUi(validateUiSpec(ui), found, boundUser);
          const refs = [...new Set(attachments)];
          const effectiveBody = fromUser ? body : sanitizeChannelBody(body);
          if (!effectiveBody && !refs.length && !uiSpec && !canvas) throw new CmdError('INVALID_ARGUMENTS', '须提供正文、附件、ui 交互块或画布引用');
          const replied = reply_to === undefined ? null : replyTarget(me, reply_to, found.project, found.id);
          const turnChains = fromUser ? undefined : turns?.chains(caller);
          const normalizedMentions = mentions && mentions.length ? [...new Set(mentions)] : null;
          const { row, fresh } = store.transaction(() => {
            let postChainId: string | null = null;
            if (!fromUser) {
              if (givenChain !== undefined) {
                const chainRows = store.chain(givenChain).filter(r => r.project === found.project && r.channel === found.id);
                const validInTurn = Boolean(turnChains?.includes(givenChain));
                if (!chainRows.length && !validInTurn) throw new CmdError('INVALID_ARGUMENTS', `链路不存在：${givenChain}`);
                postChainId = givenChain;
              } else {
                const repliedChain = replied !== null ? (store.get(replied)?.chain_id ?? null) : null;
                const singleTurnChain = turnChains?.length === 1 ? turnChains[0] : null;
                postChainId = repliedChain ?? singleTurnChain;
              }
            }
            for (const ref of refs) {
              const artifact = store.getArtifact(ref);
              if (!artifact || artifact.project !== found.project || artifact.channel !== channel) throw new CmdError('INVALID_ARGUMENTS', `附件不存在：${ref}`);
            }
            let canvasSnapshot: MessageCanvasRef | null = null;
            if (canvas !== undefined) {
              const base = store.getCanvas(canvas.id);
              if (!base) throw new CmdError('NOT_FOUND', `画布不存在：${canvas.id}`);
              if (base.project !== found.project || base.channel !== found.id) {
                throw new CmdError('INVALID_ARGUMENTS', '只能引用当前频道的画布');
              }
              const target = canvas.version === undefined ? base : store.getCanvas(canvas.id, canvas.version);
              if (!target) throw new CmdError('NOT_FOUND', `画布版本不存在：${canvas.id}@v${canvas.version}`);
              canvasSnapshot = {
                id: target.id,
                version: target.version,
                title: target.title,
                summary: target.summary,
                kind: target.kind,
              };
            }
            let wakeMain = false;
            if (fromUser) {
              if (found.trigger_mode === 'muted') {
                wakeMain = false;
              } else if (store.channelMemberCount(found.id) <= 1) {
                wakeMain = true;
              } else {
                const repliedRow = replied !== null ? store.get(replied) : undefined;
                const repliedToMain = repliedRow !== undefined && repliedRow.origin === 'main';
                wakeMain = mentionsBot(effectiveBody, normalizedMentions) || repliedToMain;
              }
            }
            const message = store.insert({
              project: found.project, channel, from: caller, to: fromUser && wakeMain ? agentAddress('main', channel) : CHANNEL, kind: 'message', body: effectiveBody,
              status: fromUser && wakeMain ? 'queued' : 'done', request_id: request_id ?? null, chain_id: fromUser ? (wakeMain ? randomUUID() : null) : postChainId, hops: 0, created_at: now().toISOString(),
              origin: fromUser ? 'user' : 'main', reply_to: replied, attachments: refs.length ? refs : null, ui: uiSpec, canvas: canvasSnapshot,
              triggered_by: fromUser ? (userAccountOf(caller) ?? null) : (turnUser ?? null),
              mentions: normalizedMentions,
            });
            for (const ref of refs) store.bindArtifact(ref, message.id);
            return { row: message, fresh: true };
          });
          if (fresh) publish(row);
          return view(row);
        },
      });

      add({
        name: 'channel.recall',
        description: '撤回频道中的一条用户消息。发送者本人可撤回自己发送的消息（返回原正文与附件供重新编辑）；管理员（owner）可撤回任意成员发送的消息（不返回原内容）。',
        schema: z.strictObject({
          channel: text,
          id: z.int().positive(),
        }),
        roles: ['user'], risk: 'internal',
        execute({ channel, id }, { caller }) {
          const found = store.getChannel(channel);
          if (!found || !canSeeCaller(caller, found)) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${channel}`);
          if (found.archived_at !== null) throw new CmdError('CONFLICT', '频道已归档，无法撤回消息');
          const { updated, isSelf, originalBody, originalAttachments } = store.transaction(() => {
            const row = store.get(id);
            if (!row || row.channel !== channel || row.kind !== 'message' || row.hops !== 0) {
              throw new CmdError('INVALID_ARGUMENTS', `消息不存在：${id}`);
            }
            if (row.origin !== 'user' || row.event_type === 'ui_answer') {
              throw new CmdError('INVALID_ARGUMENTS', '该消息不支持撤回');
            }
            if (row.recalled_at !== null) {
              throw new CmdError('CONFLICT', '该消息已撤回');
            }
            const isSelf = row.from === caller;
            if (!isSelf && !store.isOwner(caller)) {
              throw new CmdError('FORBIDDEN', '只能撤回自己发送的消息');
            }
            const originalBody = isSelf ? row.body : undefined;
            const originalAttachments = isSelf ? messageAttachments(store, row) : undefined;
            const updated = store.recallMessage(id, caller, now().toISOString());
            return { updated, isSelf, originalBody, originalAttachments };
          });
          publishUpdate(updated);
          return {
            ok: true,
            message: view(updated, 'user'),
            ...(isSelf ? { original_body: originalBody, original_attachments: originalAttachments } : {}),
          };
        },
      });

      add({
        name: 'channel.ui_respond',
        description: '提交频道交互按钮或表单。系统在同一事务内执行原消息绑定的白名单动作并锁卡，再把执行结果作为 ui_answer 回复给 Agent。',
        schema: z.strictObject({
          ...uiChannelSchema.shape,
          message_id: z.int().positive(),
          action_id: text.optional(),
          values: z.unknown().optional(),
        }),
        roles: ['user'], risk: 'internal',
        execute({ channel, channel_id, message_id, action_id, values }, { caller, request_id }) {
          const id = uiChannelOf({ channel, channel_id });
          const found = store.getChannel(id);
          if (!found || !canSeeCaller(caller, found)) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${id}`);
          if (found.archived_at !== null) throw new CmdError('CONFLICT', '频道已归档，请先恢复后再操作');
          const afterCommit: (() => void)[] = [];
          const { reply, updatedTarget, execution } = store.transaction(() => {
            const target = store.get(message_id);
            if (!target || target.kind !== 'message' || target.project !== found.project || target.channel !== found.id || !target.ui) {
              throw new CmdError('INVALID_ARGUMENTS', `交互消息不存在：${message_id}`);
            }
            if (!hasInteractiveUi(target.ui)) throw new CmdError('INVALID_ARGUMENTS', '该消息不包含可交互组件');
            if (target.ui_answer !== null) throw new CmdError('CONFLICT', '该交互块已作答，不能重复提交');
            const { summary: replySummary, response, exec } = validateUiResponse(target.ui, target.id, { action_id, values });
            let execution: UiExecution = { mode: 'reply_only' };
            if (exec) {
              try {
                if (target.ui._exec_user !== caller) throw new CmdError('FORBIDDEN', '只能执行绑定给当前用户的确认动作');
                const app = staticAppOf(exec.cmd);
                if (app && store.appStates(found.project, found.id).get(app) !== true) {
                  const disabled_reason = store.getApp(app)?.enabled === false ? 'app_disabled' : 'project_disabled';
                  throw new CmdError('CMD_DISABLED', `${exec.cmd} 已停用（所属应用${disabled_reason === 'app_disabled' ? '已全局禁用' : '在当前项目或频道未开启'}）`, { disabled_reason });
                }
                execution = runUiBinding(exec, response, found, { caller, request_id, afterCommit: notify => afterCommit.push(notify), fromUiRespond: true, uiRespondChannel: found.id, uiRespondMessageId: target.id }, executeUi);
              } catch (error) {
                uiError?.(`交互动作执行失败，消息 ${target.id}，错误 ${error instanceof CmdError ? error.code : 'EXECUTION_FAILED'}`, found.project, found.id);
                if (error instanceof CmdError) throw error;
                throw new CmdError('EXECUTION_FAILED', '操作未完成，请重试。');
              }
            }
            response.execution = execution;
            checkUiResponseSize(response);
            const summary = execution.mode === 'executed' ? executedSummary(execution) : replySummary;
            const createdAt = now().toISOString();
            const replyRow = store.insert({
              project: found.project,
              channel: found.id,
              from: caller,
              to: agentAddress('main', found.id),
              kind: 'message',
              body: summary,
              status: 'queued',
              request_id: request_id ?? null,
              chain_id: randomUUID(),
              hops: 0,
              created_at: createdAt,
              origin: 'user',
              reply_to: target.id,
              attachments: null,
              ui_response: response,
              event_type: 'ui_answer',
              triggered_by: userAccountOf(caller) ?? null,
            });
            const answer: UiAnswer = {
              reply_id: replyRow.id,
              answered_by: caller,
              answered_at: createdAt,
              kind: response.kind,
              ...(response.kind === 'action'
                ? { action_id: response.action_id, label: response.label, ...(response.value !== undefined ? { value: response.value } : {}) }
                : { ...(response.form_id ? { form_id: response.form_id } : {}), values: response.values }),
              summary,
              execution,
            };
            if (!store.answerUi(target.id, answer)) throw new CmdError('CONFLICT', '该交互块已作答，不能重复提交');
            const locked = store.get(target.id);
            if (!locked) throw new Error('交互消息更新后缺失');
            return { reply: replyRow, updatedTarget: locked, execution };
          });
          for (const notify of afterCommit) notify();
          publish(reply);
          publishUpdate(updatedTarget);
          return { message: view(reply), target: view(updatedTarget), execution };
        },
      });
    },
  };
}

export type Mailbox = ReturnType<typeof createMailbox>;
