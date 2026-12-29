import { CmdError } from '@octopus/catalog';
import { openPeerRuns } from './peer-store.ts';
// 信箱和频道的存储接口与 node:sqlite 实现。只用通用 SQL，换别的数据库时只替换这个文件。见 docs/design.md 第 5 节。
import { pauseCode } from './turn-failure.ts';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import { agentAddress, parseAgent, RESTRICTED_TRIGGERER, userAccountOf } from './address.ts';
import { openEvents } from './events.ts';
import { openSchedules } from './schedule-store.ts';
import { openCardActions } from './card-actions.ts';
import { openNodeTokens } from './node-tokens.ts';
import type { AppSchema } from './connector.ts';
import type { ProviderSessions } from './runtime.ts';
import type { UiAnswer, UiResponse, UiSpec } from './gen-ui.ts';

export const origins = ['user', 'main', 'worker', 'system', 'program', 'node', 'canvas'] as const;
export const outcomes = ['succeeded', 'failed', 'rejected', 'expired', 'uncertain'] as const;
export const TOGGLEABLE_BUILTIN_APPS = ['ui', 'canvas', 'schedules', 'fs', 'shell', 'browser', 'fetch'] as const;
export const CORE_BUILTIN_APPS = ['daemon', 'artifact'] as const;
export const DEFAULT_PROJECT_APPS: readonly string[] = ['browser', 'fetch', 'artifact', 'ui', 'daemon', 'shell', 'fs', 'schedules', 'canvas'];
export const MAX_SKILL_REVISIONS = 50;

export type SkillSourceKind = 'manual' | 'host_import';

const skillRowSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  source_kind: z.enum(['manual', 'host_import']),
  source_ref: z.string().nullable(),
  active_revision: z.number(),
  created_by: z.string(),
  created_at: z.string(),
  updated_by: z.string(),
  updated_at: z.string(),
});
export type Skill = z.infer<typeof skillRowSchema>;

const skillRevisionRowSchema = z.object({
  skill_id: z.string(),
  revision: z.number(),
  name: z.string(),
  description: z.string(),
  body: z.string(),
  note: z.string(),
  updated_by: z.string(),
  updated_at: z.string(),
});
export type SkillRevision = z.infer<typeof skillRevisionRowSchema>;

export interface SkillSummary extends Skill {
  enabled_projects: string[];
  revision_count: number;
}

export interface SkillDetail extends SkillSummary {
  body: string;
  revisions: SkillRevision[];
}

export interface ProjectSkillView {
  id: string;
  slug: string;
  name: string;
  description: string;
  source_kind: SkillSourceKind;
  source_ref: string | null;
  active_revision: number;
  updated_by: string;
  updated_at: string;
  enabled: boolean;
  enabled_by: string | null;
  enabled_at: string | null;
}

export interface ActiveSkillRead {
  id: string;
  slug: string;
  name: string;
  description: string;
  revision: number;
  body: string;
  updated_by: string;
  updated_at: string;
}

export interface EnabledProjectSkillSummary {
  id: string;
  slug: string;
  name: string;
  description: string;
  active_revision: number;
}
const pauseNotice = z.object({ roles: z.array(z.string()), pause_code: pauseCode, pause_message: z.string() });
export type PauseNotice = z.infer<typeof pauseNotice>;
const json = <T extends z.ZodType>(schema: T) => z.string().transform(text => schema.parse(JSON.parse(text)));
export function readJson<T extends z.ZodType>(schema: T, text: string): z.output<T> | undefined {
  let input: unknown;
  try { input = JSON.parse(text); }
  catch { return undefined; }
  return schema.safeParse(input).data;
}

const targetList = z.array(z.string());
const dataObject = z.record(z.string(), z.unknown());
const rowSchema = z.object({
  id: z.number(),
  project: z.string().nullable(),
  channel: z.string().nullable(),
  from: z.string(),
  to: z.string(),
  // message：Agent 之间的消息；call：一次 execute 的执行记录；report：daemon 回报到频道
  kind: z.enum(['message', 'call', 'report']),
  body: z.string(),
  attachments: json(z.array(z.string())).nullable(),
  status: z.enum(['queued', 'claimed', 'done']),
  request_id: z.string().nullable(),
  chain_id: z.string().nullable(),
  peer_run_id: z.string().nullable(),
  hops: z.number(),
  created_at: z.string(),
  claimed_at: z.string().nullable(),
  // 以下只用于执行记录（第 4.6 节）
  cmd: z.string().nullable(),
  target: z.string().nullable(),
  state: z.enum(['request', 'waiting', 'executing', 'result']).nullable(),
  authorization: z.enum(['direct', 'rule', 'once', 'auto']).nullable(),
  credential_id: z.string().nullable(),
  credential_version: z.number().nullable(),
  outcome: z.enum(outcomes).nullable(),
  finished_at: z.string().nullable(),
  // 查询类调用的完整结果，只给同一调用者按 request_id 回放用，任何 cmd 都不返回这一列（第 5 节）
  replay: z.string().nullable(),
  // 发送者的类别与角色，具体身份是 from；由可信控制面写入，旧数据按 from 回填，认不出的为空（第 5.2 节）
  origin: z.enum(origins).nullable(),
  // 被回复的消息 id，只是关联，不替代 chain_id 的路由与权限（第 5.2 节）
  reply_to: z.number().nullable(),
  // chat 转交 main 时附带的频道回执消息 id，用于通知 main 已发送回执、避免重复空确认
  receipt_id: z.number().nullable(),
  // 事件类型和事件对象（如 agent:<地址>），只由控制面写入
  event_type: z.string().nullable(),
  event_object: z.string().nullable(),
  pause: z.string().nullable().transform(value => value === null ? null : pauseNotice.parse(JSON.parse(value))),
  ui: z.string().nullable().transform(value => value === null ? null : JSON.parse(value) as UiSpec),
  ui_answer: z.string().nullable().transform(value => value === null ? null : JSON.parse(value) as UiAnswer),
  ui_response: z.string().nullable().transform(value => value === null ? null : JSON.parse(value) as UiResponse),
  canvas: z.string().nullable().transform(value => value === null ? null : JSON.parse(value) as MessageCanvasRef),
  triggered_by: z.string().nullable(),
  decided_by: z.string().nullable(),
  reject_reason: z.string().nullable(),
  mentions: json(z.array(z.string())).nullable(),
  recalled_at: z.string().nullable(),
  recalled_by: z.string().nullable(),
});
export const channelTriggerModes = ['normal', 'muted'] as const;
export type ChannelTriggerMode = typeof channelTriggerModes[number];
const channelSchema = z.object({
  id: z.string(),
  project: z.string(),
  name: z.string(),
  created_at: z.string(),
  is_default: z.boolean(),
  archived_at: z.number().nullable(),
  pinned_at: z.number().nullable(),
  trigger_mode: z.enum(channelTriggerModes),
  source: z.object({ kind: z.string() }).catchall(z.string()).optional(),
});
const channelRowSchema = z.object({
  id: z.string(),
  project: z.string(),
  name: z.string(),
  created_at: z.string(),
  is_default: z.number().optional().transform(v => v === 1),
  archived_at: z.number().nullable().optional().transform(v => v ?? null),
  pinned_at: z.number().nullable().optional().transform(v => v ?? null),
  trigger_mode: z.enum(channelTriggerModes).nullable().optional().transform(v => v ?? 'normal'),
  source_json: z.string().nullable().optional(),
});
// 项目（第 1.1 节）：id 就是频道表 project 列的值，本期名称与 id 相同、不改名。auto_run 为项目级自动执行开关（第 7 节）。
export const projectKinds = ['user', 'internal'] as const;
const projectSchema = z.object({
  id: z.string(), name: z.string(), kind: z.enum(projectKinds), auto_run: z.number().transform(n => n === 1), created_by: z.string().nullable().optional().transform(v => v || 'admin'), created_at: z.string(),
});
export const userRoles = ['owner', 'member'] as const;
export type UserRole = typeof userRoles[number];
export const userStatuses = ['active', 'disabled'] as const;
export type UserStatus = typeof userStatuses[number];
const userSchema = z.object({
  id: z.string(),
  account: z.string(),
  display_name: z.string(),
  role: z.enum(userRoles),
  password_hash: z.string().nullable(),
  status: z.enum(userStatuses),
  external_ids: json(z.record(z.string(), z.string())),
  created_at: z.string(),
  updated_at: z.string(),
  last_login_at: z.string().nullable(),
});
export type User = z.output<typeof userSchema>;
export type PublicUser = Omit<User, 'password_hash'>;
const channelMemberSchema = z.object({
  channel: z.string(),
  user_id: z.string(),
  added_by: z.string(),
  added_at: z.string(),
});
export type ChannelMember = z.output<typeof channelMemberSchema>;
const channelMemberDetailSchema = channelMemberSchema.extend({
  account: z.string(),
  display_name: z.string(),
  role: z.enum(userRoles),
  status: z.enum(userStatuses),
});
export type ChannelMemberDetail = z.output<typeof channelMemberDetailSchema>;
export interface ProjectMemberView {
  user_id: string;
  account: string;
  display_name: string;
  role: UserRole;
  status: UserStatus;
  is_creator: boolean;
  channels: { id: string; name: string }[];
}
export interface ProjectChannelSummary {
  id: string;
  name: string;
  is_default: boolean;
  archived_at: number | null;
  trigger_mode: ChannelTriggerMode;
  member_count: number;
  member_ids: string[];
}
// 产物的归属由 daemon 按保存者的可信身份写入；file 是后端目录里的文件名，只在 daemon 内部用（第 4.5 节）。
const artifactSchema = z.object({ ref: z.string(), file: z.string(), project: z.string(), channel: z.string(), name: z.string(), size: z.number(), saved_by: z.string(), saved_at: z.string(), source: z.enum(['user', 'agent']), mime: z.string().nullable(), message_id: z.number().nullable() });

// Agent 登记（第 8.2 节）：main 第一次被唤醒时登记，worker 在 worker.spawn 时登记。grants 是授予的 cmd 前缀。
const agentSchema = z.object({
  address: z.string(),
  channel: z.string(),
  role: z.enum(['main', 'worker']),
  session_id: z.string(),
  model: z.string().nullable(),
  grants: z.string().transform(text => z.array(z.string()).parse(JSON.parse(text))),
  // 派生时授予的目标（凭证记录 ID），要凭证的程序命令只能在这些目标上用（第 7 节）
  targets: json(targetList),
  // 失败计数：只有正常结束才清零
  failures: z.number(),
  // 连续没开始输出的次数：开始输出或用户继续时清零
  retries: z.number(),
  unhandled_count: z.number(),
  // 让它暂停的那条系统通知的 id，空表示没有暂停
  paused_report: z.number().nullable(),
  pause_code: pauseCode.nullable(),
  pause_message: z.string().nullable(),
  created_at: z.string(),
  // 不为空表示 worker 已停止
  stopped_at: z.string().nullable(),
  // 启动时没能清掉 desktop 里上次遗留的命令的时间：不为空时继续之前要先清理成功
  sweep_failed_at: z.string().nullable(),
  // 停止/清理失败时的脱敏可读原因，供系统异常与重试界面展示
  sweep_failed_reason: z.string().nullable(),
  // 急停施加的仅用户可解除门禁：保留原暂停原因展示，但 main 不可绕过急停恢复
  emergency_locked: z.number().transform(n => n === 1),
});

// 一轮运行（第 8.2 节）：领取消息时写入，结束时由运行器判定。message_ids 是这一轮领取的消息，处理完成后只结单这些信件。
const turnSchema = z.object({
  id: z.number(),
  address: z.string(),
  message_ids: z.string().transform(text => z.array(z.number()).parse(JSON.parse(text))),
  started_at: z.string(),
  provider_id: z.string().nullable(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  // 进程启动/会话续接完成、即将送出本轮提示的时间
  ready_at: z.string().nullable(),
  // 收到首个非空文本增量的时间（所有角色均记录）
  first_delta_at: z.string().nullable(),
  // 第一个 tools/call 的时间：不为空说明这一轮开始输出了
  first_call_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  outcome: z.enum(['completed', 'not_started', 'interrupted', 'stopped', 'unhandled']).nullable(),
  // CLI 结果里的回合数和 token 数（JSON），不存模型的回复
  usage: z.string().nullable(),
  error: z.string().nullable(),
  triggered_by: z.string().nullable().optional().transform(v => v ?? null),
});

export type Row = z.output<typeof rowSchema>;
export type Channel = z.output<typeof channelSchema>;
export type Project = z.output<typeof projectSchema>;
export const ruleGranteeTypes = ['owner', 'user', 'channel'] as const;
export type RuleGranteeType = typeof ruleGranteeTypes[number];
export const ruleSources = ['approval', 'pregrant'] as const;
export type RuleSource = typeof ruleSources[number];
// 确认规则（第 7 节）：统一承载 owner 规则与普通成员/频道的预授权及按需授权规则。
const ruleSchema = z.object({
  id: z.number(),
  scope: z.enum(['project', 'all']),
  project: z.string().nullable(),
  cmd: z.string(),
  target_id: z.string().nullable(),
  grantee_type: z.enum(ruleGranteeTypes).nullable().optional().transform(v => v ?? 'owner'),
  grantee_id: z.string().nullable().optional().transform(v => v ?? null),
  app: z.string().nullable().optional().transform(v => v ?? null),
  created_by: z.string().nullable().optional().transform(v => v ?? null),
  expires_at: z.string().nullable().optional().transform(v => v ?? null),
  source: z.enum(ruleSources).nullable().optional().transform(v => v ?? 'approval'),
  // 由哪条执行记录的确认写入
  created_from: z.number().nullable(),
  created_at: z.string(),
  last_used_at: z.string().nullable(),
});
export type Rule = z.output<typeof ruleSchema>;
export type NewRuleInput = {
  scope: Rule['scope'];
  project: string | null;
  cmd: string;
  target_id: string | null;
  grantee_type?: RuleGranteeType;
  grantee_id?: string | null;
  app?: string | null;
  created_by?: string | null;
  expires_at?: string | null;
  source?: RuleSource;
  created_from: number | null;
  created_at: string;
};
export interface RuleMatchOptions {
  granteeType?: 'owner' | 'member';
  userId?: string | null;
  channelId?: string | null;
  app?: string | null;
  isReadOnly?: boolean;
  ownerOnly?: boolean;
  nowIso?: string;
}

// 不允许使用通配符（* / *:read）对普通成员授权的内置系统/敏感/管理前缀。
export const FORBIDDEN_GRANT_WILDCARD_APPS = new Set([
  'daemon', 'credential', 'user', 'rule', 'approval',
  'account', 'app', 'connector', 'role', 'skill',
  'system', 'node', 'token', 'provider', 'target', 'grant_token',
]);

// 动态全通配（app: '*'）额外排除的核心/控制面前缀（如 project.create / channel.create 须显式单独授权）。
export const NON_WILDCARD_DYNAMIC_APPS = new Set([
  'project', 'channel', 'agent', 'worker', 'inbox', 'outbox', 'history', 'auth', 'session',
]);

export function normalizeRuleApp(app: string | null | undefined): string | null {
  if (app == null) return null;
  const trimmed = app.trim();
  if (!trimmed) return null;
  return trimmed === '*' ? '*' : trimmed;
}

export function ruleAppMatches(
  ruleApp: string | null,
  reqApp: string | null,
  opts?: { ruleTargetId?: string | null; isCustomApp?: boolean },
): boolean {
  if (ruleApp === null || reqApp === null) return false;
  if (ruleApp === reqApp) {
    // 无 target_id 的历史 app='schedule' 规则专指内置定时任务，不得误放行同名自定义应用。
    if (opts?.isCustomApp && ruleApp.toLowerCase() === 'schedule' && (opts?.ruleTargetId ?? null) === null) return false;
    return true;
  }
  // 历史规则曾将内置定时任务记作 app='schedule'（无 target_id）；仅在评估内置 schedules 时兼容，绝不与同名自定义应用串权。
  return reqApp === 'schedules' && !opts?.isCustomApp && (opts?.ruleTargetId ?? null) === null && ruleApp.toLowerCase() === 'schedule';
}

export function isForbiddenWildcardApp(app: string | null | undefined): boolean {
  const norm = normalizeRuleApp(app);
  if (!norm || norm === '*') return true;
  const lower = norm.toLowerCase();
  const prefix = lower.split('.')[0];
  return FORBIDDEN_GRANT_WILDCARD_APPS.has(lower) || FORBIDDEN_GRANT_WILDCARD_APPS.has(prefix);
}

export function matchesDynamicWildcardRule(
  r: Pick<Rule, 'app' | 'cmd' | 'scope' | 'target_id'>,
  app: string | null | undefined,
  opts?: { isReadOnly?: boolean; ownerOnly?: boolean },
): boolean {
  if (r.app !== '*') return false;
  if (r.cmd !== '*' && r.cmd !== '*:read') return false;
  if (r.target_id !== null) return false;
  if (r.cmd === '*:read' && opts?.isReadOnly !== true) return false;
  if (opts?.ownerOnly) return false;
  const targetApp = normalizeRuleApp(app);
  if (!targetApp || targetApp === '*') return false;
  if (isForbiddenWildcardApp(targetApp)) return false;
  const lower = targetApp.toLowerCase();
  const prefix = lower.split('.')[0];
  if (NON_WILDCARD_DYNAMIC_APPS.has(lower) || NON_WILDCARD_DYNAMIC_APPS.has(prefix)) return false;
  if (lower === 'browsers' && r.scope !== 'all') return false;
  return true;
}
// 凭证记录（第 6 节）：只保存纯认证材料元数据（密码、令牌、密钥、自定义请求头），不含目标地址或范围。
// 凭证内容不在库里：只记版本，密文在状态目录的版本文件里（credential.ts）。has_secret 为密码、令牌或密钥有没有填，header_names 是自定义请求头的名称。
// 凭证是全局的，供服务绑定使用（第 6 节）。
export const credentialTypes = ['password', 'token', 'key', 'headers'] as const;
export const credentialRefreshStatuses = ['ok', 'failed'] as const;
export type CredentialRefreshStatus = typeof credentialRefreshStatuses[number];
export type CredentialStatus = 'unchecked' | 'ok' | 'down' | 'active';
const epoch = z.number().transform(value => new Date(value).toISOString());
const configValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);
const credentialSchema = z.object({
  id: z.string(), name: z.string(), type: z.enum(credentialTypes),
  fields: json(z.record(z.string(), z.unknown())),
  version: z.number(),
  has_secret: z.number().transform(n => n === 1), header_names: json(z.array(z.string())),
  status: z.enum(['unchecked', 'ok', 'down', 'active']), created_at: epoch, updated_at: epoch, last_used_at: epoch.nullable(),
  refresh_status: z.enum(credentialRefreshStatuses).nullable(),
  refresh_error: z.string().nullable(),
  token_expires_at: z.string().nullable(),
  refreshed_at: z.string().nullable(),
});
export type Credential = z.output<typeof credentialSchema>;
export type NewCredential = Omit<Credential, 'refresh_status' | 'refresh_error' | 'token_expires_at' | 'refreshed_at'>
  & Partial<Pick<Credential, 'refresh_status' | 'refresh_error' | 'token_expires_at' | 'refreshed_at'>>;
export type CredentialChange = Partial<Pick<Credential,
  'name' | 'fields' | 'version' | 'has_secret' | 'header_names' | 'status' | 'updated_at' | 'last_used_at'
  | 'refresh_status' | 'refresh_error' | 'token_expires_at' | 'refreshed_at'
>>;
export type CredentialRefreshState = {
  refresh_status: CredentialRefreshStatus | null;
  refresh_error: string | null;
  token_expires_at: string | null;
  refreshed_at: string | null;
};
export const connectorProtocols = ['http', 'mcp'] as const;
const connectorSchema = z.object({
  name: z.string(), protocol: z.enum(connectorProtocols), spec: z.string(),
  options_schema: z.string().transform((value): AppSchema => JSON.parse(value)),
  version: z.string(), description: z.string(), created_at: epoch, updated_at: epoch, read_at: epoch,
});
const connectorCmdSchema = z.object({
  name: z.string(), connector: z.string(), description: z.string(), input_schema: json(z.record(z.string(), z.unknown())), op: z.string(),
  supported: z.number().transform(n => n === 1), read_only: z.number().transform(n => n === 1),
  canvas_readable: z.number().default(0).transform(n => n === 1),
  timeout_ms: z.number().int().positive().nullable().default(null),
});
const appSchema = z.object({
  name: z.string(), kind: z.enum(['connector', 'builtin', 'node']), connector: z.string().nullable(),
  credential: z.string().nullable(), config: json(z.record(z.string(), configValue)),
  description: z.string().default(''),
  created_at: epoch, updated_at: epoch,
  enabled: z.number().transform(n => n === 1),
});
const appCmdSchema = z.object({ cmd: z.string(), enabled: z.number().transform(n => n === 1) });
const uiVersionSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  version: z.number(),
  status: z.enum(['draft', 'published', 'discarded']),
  title: z.string(),
  summary: z.string(),
  spec_json: z.string(),
  active: z.number().transform(n => n === 1),
  created_by: z.string(),
  created_at: z.string(),
  updated_at: z.string().nullable().optional().transform(v => v ?? null),
  rev: z.number().int().positive().optional().default(1),
  published_at: z.string().nullable(),
  discarded_at: z.string().nullable(),
  source_project: z.string().nullable(),
  source_channel: z.string().nullable(),
  capability_msg_id: z.string().nullable().optional().transform(v => v ?? null),
});
const uiCapabilitySchema = z.object({
  id: z.string(),
  project: z.string(),
  capability: z.string(),
  scope: z.enum(['once', 'project']),
  granted_by_msg_id: z.string().nullable(),
  created_at: z.number(),
  revoked_at: z.number().nullable(),
});
export type UiCapabilityScope = 'once' | 'project';
export type UiCapabilityGrant = z.output<typeof uiCapabilitySchema>;
export type UiCapabilityDecision = 'once' | 'project' | 'deny';
const uiCapabilityApprovalRowSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  project: z.string(),
  channel: z.string(),
  draft_version_id: z.string(),
  msg_id: z.number(),
  capabilities_json: z.string(),
  decision: z.enum(['once', 'project', 'deny']).nullable(),
  created_at: z.number(),
  decided_at: z.number().nullable(),
});
export type UiCapabilityApproval = Omit<z.output<typeof uiCapabilityApprovalRowSchema>, 'capabilities_json'> & {
  capabilities: string[];
};
export interface CreateUiCapabilityApprovalInput {
  id: string;
  userId: string;
  project: string;
  channel: string;
  draftVersionId: string;
  msgId: number;
  capabilities: string[];
  now?: number;
}
const uiDiscardedSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  version: z.number(),
  status: z.literal('discarded'),
  title: z.string(),
  summary: z.string(),
  created_by: z.string(),
  created_at: z.string(),
  discarded_at: z.string().nullable(),
});
export type UiVersion = Omit<z.output<typeof uiVersionSchema>, 'spec_json'> & {
  spec: unknown;
  active_capabilities?: string[];
};
export type UiDiscardedSummary = z.output<typeof uiDiscardedSchema>;
export interface UiVersionState {
  active: UiVersion | null;
  draft: UiVersion | null;
  versions: UiVersion[];
  recent_discarded: UiDiscardedSummary[];
  active_capabilities: string[];
  active_preset_id: string | null;
}
export interface SaveUiDraftInput {
  title: string;
  summary: string;
  spec: unknown;
  createdBy: string;
  sourceProject?: string | null;
  sourceChannel?: string | null;
  now?: string;
}
export interface UpdateUiDraftInPlaceInput extends SaveUiDraftInput {
  draftId: string;
  expectedRev: number;
}
export const canvasKinds = ['html', 'svg'] as const;
export type CanvasKind = typeof canvasKinds[number];
export interface MessageCanvasRef {
  id: string;
  version: number;
  title: string;
  summary: string;
  kind: CanvasKind;
}
const canvasRowSchema = z.object({
  id: z.string(),
  project: z.string(),
  channel: z.string(),
  title: z.string(),
  kind: z.enum(canvasKinds),
  current_version: z.number(),
  pinned: z.number().int().transform(v => v !== 0),
  created_by: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});
const canvasListRowSchema = canvasRowSchema.extend({
  version_count: z.number(),
  summary: z.string(),
});
const canvasVersionMetaSchema = z.object({
  id: z.string(),
  canvas_id: z.string(),
  version: z.number(),
  title: z.string(),
  summary: z.string(),
  data_sources_json: json(z.array(z.string())),
  created_by: z.string(),
  created_at: z.string(),
});
const canvasVersionFullSchema = canvasVersionMetaSchema.extend({
  html: z.string(),
});
export interface CanvasVersionMeta {
  id: string;
  canvas_id: string;
  version: number;
  title: string;
  summary: string;
  data_sources: string[];
  created_by: string;
  created_at: string;
}
export interface CanvasSummary {
  id: string;
  project: string;
  channel: string;
  title: string;
  kind: CanvasKind;
  current_version: number;
  pinned: boolean;
  version_count: number;
  summary: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}
export interface CanvasDetail {
  id: string;
  project: string;
  channel: string;
  title: string;
  kind: CanvasKind;
  current_version: number;
  pinned: boolean;
  version: number;
  version_id: string;
  summary: string;
  html: string;
  data_sources: string[];
  created_by: string;
  created_at: string;
  updated_at: string;
  version_created_by: string;
  version_created_at: string;
  versions: CanvasVersionMeta[];
}
export interface PinCanvasInput {
  canvasId: string;
  project: string;
  channel: string;
  pinned: boolean;
  now?: string;
}
export interface CreateCanvasInput {
  project: string;
  channel: string;
  title: string;
  kind: CanvasKind;
  summary: string;
  html: string;
  dataSources?: readonly string[];
  createdBy: string;
  now?: string;
}
export interface UpdateCanvasInput {
  canvasId: string;
  project: string;
  channel: string;
  title?: string;
  summary: string;
  html: string;
  dataSources?: readonly string[];
  createdBy: string;
  now?: string;
}
export interface RollbackCanvasInput {
  canvasId: string;
  project: string;
  channel: string;
  version: number;
  now?: string;
}
export const canvasGrantScopes = ['once', 'canvas_version'] as const;
export type CanvasGrantScope = typeof canvasGrantScopes[number];
const canvasGrantSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  project: z.string(),
  channel: z.string(),
  canvas_id: z.string(),
  canvas_version: z.number(),
  cmd: z.string(),
  target: z.string(),
  scope: z.enum(canvasGrantScopes),
  args_hash: z.string().nullable(),
  created_at: z.string(),
  used_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
});
export type CanvasGrant = z.output<typeof canvasGrantSchema>;
export interface CreateCanvasGrantInput {
  userId: string;
  project: string;
  channel: string;
  canvasId: string;
  canvasVersion: number;
  cmd: string;
  target?: string;
  scope: CanvasGrantScope;
  argsHash?: string | null;
  usedAt?: string | null;
  now?: string;
}
export interface CanvasGrantMatchInput {
  userId: string;
  project: string;
  channel: string;
  canvasId: string;
  canvasVersion: number;
  cmd: string;
  target?: string;
}
export type Connector = z.output<typeof connectorSchema>;
export type ConnectorCmd = z.output<typeof connectorCmdSchema>;
export type PutConnectorCmdInput = Omit<ConnectorCmd, 'canvas_readable' | 'timeout_ms'> & { canvas_readable?: boolean; timeout_ms?: number | null };
export type App = z.output<typeof appSchema>;
export type NewApp = Omit<App, 'enabled' | 'description'> & { enabled?: boolean; description?: string };
export type AppCmd = z.output<typeof appCmdSchema>;
export type AgentRecord = z.output<typeof agentSchema>;
export type AgentChange = Partial<Pick<AgentRecord, 'session_id' | 'model' | 'grants' | 'targets' | 'pause_code' | 'pause_message' | 'failures' | 'retries' | 'unhandled_count' | 'paused_report' | 'stopped_at' | 'sweep_failed_at' | 'sweep_failed_reason' | 'emergency_locked'>>;
export type Sleep = { address: string; until: string };
export type SleepContext = { chain_id: string | null; peer_run_id: string | null; triggered_by?: string | null };
export type Turn = z.output<typeof turnSchema>;
export type TurnEnd = Pick<Turn, 'finished_at' | 'outcome' | 'usage' | 'error'>;
export interface ChainAgentStats {
  address: string;
  role: string | null;
  provider_id: string | null;
  model: string | null;
  effort: string | null;
  turns: number;
  completed_turns: number;
  input_tokens: number | null;
  output_tokens: number | null;
  ready_ms: number | null;
  first_delta_ms: number | null;
  first_call_ms: number | null;
  duration_ms: number | null;
}
export interface ChainRoleStats {
  role: string;
  turns: number;
  completed_turns: number;
  input_tokens: number | null;
  output_tokens: number | null;
  ready_ms: number | null;
  first_delta_ms: number | null;
  first_call_ms: number | null;
  duration_ms: number | null;
}
export interface ChainTurnStats {
  id: number;
  address: string;
  role: string | null;
  provider_id: string | null;
  model: string | null;
  effort: string | null;
  started_at: string;
  ready_at: string | null;
  first_delta_at: string | null;
  first_call_at: string | null;
  finished_at: string | null;
  outcome: Turn['outcome'];
  ready_ms: number | null;
  first_delta_ms: number | null;
  first_call_ms: number | null;
  duration_ms: number | null;
  usage: Record<string, unknown> | null;
}
export interface ChainStats {
  chain_id: string;
  turns: number;
  completed_turns: number;
  model_turns: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  turns_with_usage: number;
  duration_ms: number | null;
  by_agent: ChainAgentStats[];
  by_role: ChainRoleStats[];
  turn_details: ChainTurnStats[];
}
export type Artifact = z.output<typeof artifactSchema>;
type CallFields = 'cmd' | 'target' | 'state' | 'authorization' | 'credential_id' | 'credential_version' | 'outcome' | 'finished_at' | 'replay';
type OptionalFields = 'attachments' | CallFields | 'origin' | 'reply_to' | 'receipt_id' | 'event_type' | 'event_object' | 'ui' | 'ui_answer' | 'ui_response' | 'canvas' | 'peer_run_id' | 'triggered_by' | 'decided_by' | 'reject_reason' | 'mentions' | 'recalled_at' | 'recalled_by';
export type NewRow = Omit<Row, 'id' | 'claimed_at' | 'pause' | OptionalFields> & Partial<Pick<Row, OptionalFields>> & { pause?: PauseNotice };
export type Change = Partial<Pick<Row, 'status' | 'claimed_at' | 'body' | 'state' | 'authorization' | 'credential_version' | 'outcome' | 'finished_at' | 'replay' | 'decided_by' | 'reject_reason'>>;
// project 为调用者所在项目，user 查不属于项目的全局记录时为 null；带 channels 时限制为指定频道集合（普通成员可见范围）；带 self 时为 worker 的范围。
export type Scope = { project: string | null; channels?: readonly string[] } | { project: string; channel: string; self: string; calls: boolean };
export interface Filter {
  id?: number;
  cmd?: string;
  target?: string;
  channel?: string;
  agent?: string;
  kind?: Row['kind'];
  outcome?: NonNullable<Row['outcome']>;
  since?: string;
  until?: string;
  after?: number;
  before?: number;
  reply_to?: number;
  view?: 'chat' | 'activity';
}

export type Store = ReturnType<typeof openStore>;

const COLUMN_MIGRATIONS: readonly [string, string, string][] = [
  ['project_apps', 'options_json', "TEXT NOT NULL DEFAULT '{}'"],
  ['channels', 'source_json', 'TEXT'],
  ['channels', 'archived_at', 'INTEGER'],
  ['channels', 'pinned_at', 'INTEGER'],
  ['channels', 'is_default', 'INTEGER NOT NULL DEFAULT 0'],
  ['agents', 'emergency_locked', 'INTEGER NOT NULL DEFAULT 0'],
  ['agents', 'sweep_failed_reason', 'TEXT'],
  ['agent_sleep', 'settled_ids', 'TEXT'],
  ['agent_sleep', 'chain_id', 'TEXT'],
  ['agent_sleep', 'peer_run_id', 'TEXT'],
  ['messages', 'peer_run_id', 'TEXT'],
  ['messages', 'receipt_id', 'INTEGER'],
  ['messages', 'ui', 'TEXT'],
  ['messages', 'ui_answer', 'TEXT'],
  ['messages', 'ui_response', 'TEXT'],
  ['messages', 'canvas', 'TEXT'],
  ['agent_turns', 'provider_id', 'TEXT'],
  ['agent_turns', 'model', 'TEXT'],
  ['agent_turns', 'effort', 'TEXT'],
  ['agent_turns', 'ready_at', 'TEXT'],
  ['agent_turns', 'first_delta_at', 'TEXT'],
  ['connector_cmds', 'canvas_readable', 'INTEGER NOT NULL DEFAULT 0'],
  ['connector_cmds', 'timeout_ms', 'INTEGER'],
  ['ui_versions', 'discarded_at', 'TEXT'],
  ['ui_versions', 'source_project', 'TEXT'],
  ['ui_versions', 'source_channel', 'TEXT'],
  ['ui_versions', 'updated_at', 'TEXT'],
  ['ui_versions', 'rev', 'INTEGER NOT NULL DEFAULT 1'],
  ['ui_versions', 'capability_msg_id', 'TEXT'],
  ['canvases', 'pinned', 'INTEGER NOT NULL DEFAULT 0'],
  ['credentials', 'refresh_status', 'TEXT'],
  ['credentials', 'refresh_error', 'TEXT'],
  ['credentials', 'token_expires_at', 'TEXT'],
  ['credentials', 'refreshed_at', 'TEXT'],
  ['projects', 'created_by', "TEXT NOT NULL DEFAULT 'admin'"],
  ['channels', 'trigger_mode', "TEXT NOT NULL DEFAULT 'normal'"],
  ['rules', 'grantee_type', "TEXT NOT NULL DEFAULT 'owner'"],
  ['rules', 'grantee_id', 'TEXT'],
  ['rules', 'app', 'TEXT'],
  ['rules', 'created_by', 'TEXT'],
  ['rules', 'expires_at', 'TEXT'],
  ['rules', 'source', "TEXT NOT NULL DEFAULT 'approval'"],
  ['messages', 'triggered_by', 'TEXT'],
  ['messages', 'decided_by', 'TEXT'],
  ['messages', 'reject_reason', 'TEXT'],
  ['messages', 'mentions', 'TEXT'],
  ['messages', 'recalled_at', 'TEXT'],
  ['messages', 'recalled_by', 'TEXT'],
  ['agent_turns', 'triggered_by', 'TEXT'],
  ['agent_sleep', 'triggered_by', 'TEXT'],
  ['apps', 'description', "TEXT NOT NULL DEFAULT ''"],
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  password_hash TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  external_ids TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  auto_run INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'admin',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_apps (
  project TEXT NOT NULL,
  app TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (project, app)
);
CREATE TABLE IF NOT EXISTS channel_apps (
  channel TEXT NOT NULL,
  app TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (channel, app)
);
CREATE INDEX IF NOT EXISTS project_apps_app ON project_apps (app);
CREATE UNIQUE INDEX IF NOT EXISTS projects_name ON projects (name);
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  trigger_mode TEXT NOT NULL DEFAULT 'normal'
);
CREATE UNIQUE INDEX IF NOT EXISTS channels_name ON channels (project, name);
CREATE TABLE IF NOT EXISTS channel_members (
  channel TEXT NOT NULL,
  user_id TEXT NOT NULL,
  added_by TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (channel, user_id)
);
CREATE INDEX IF NOT EXISTS channel_members_user ON channel_members (user_id, channel);
CREATE TABLE IF NOT EXISTS artifacts (
  ref TEXT PRIMARY KEY,
  file TEXT NOT NULL,
  project TEXT NOT NULL,
  channel TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  saved_by TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'agent',
  mime TEXT,
  message_id INTEGER
);
CREATE INDEX IF NOT EXISTS artifacts_project ON artifacts (project, saved_at);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  project TEXT,
  channel TEXT,
  "from" TEXT NOT NULL,
  "to" TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,
  request_id TEXT,
  chain_id TEXT,
  peer_run_id TEXT,
  hops INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  claimed_at TEXT,
  cmd TEXT,
  target TEXT,
  state TEXT,
  "authorization" TEXT,
  credential_id TEXT,
  credential_version INTEGER,
  outcome TEXT,
  finished_at TEXT,
  replay TEXT,
  origin TEXT,
  reply_to INTEGER,
  receipt_id INTEGER,
  event_type TEXT,
  event_object TEXT,
  pause TEXT,
  attachments TEXT,
  ui TEXT,
  ui_answer TEXT,
  ui_response TEXT,
  canvas TEXT,
  triggered_by TEXT,
  decided_by TEXT,
  reject_reason TEXT,
  mentions TEXT,
  recalled_at TEXT,
  recalled_by TEXT
);
CREATE INDEX IF NOT EXISTS messages_inbox ON messages ("to", status);
CREATE INDEX IF NOT EXISTS messages_chain ON messages (chain_id);
CREATE INDEX IF NOT EXISTS messages_channel_id ON messages (project, channel, id);
CREATE INDEX IF NOT EXISTS messages_project_id ON messages (project, id);
CREATE INDEX IF NOT EXISTS messages_approval_decide ON messages (project, id)
  WHERE kind = 'call' AND cmd = 'approval.decide' AND outcome = 'succeeded';
CREATE INDEX IF NOT EXISTS messages_timeline_unread ON messages (channel, id, "from")
  WHERE channel IS NOT NULL AND (kind = 'report' OR (kind = 'message' AND hops = 0));
CREATE INDEX IF NOT EXISTS messages_active_inbox ON messages ("to", status, id, origin)
  WHERE kind IN ('message', 'report') AND status IN ('queued', 'claimed');
CREATE UNIQUE INDEX IF NOT EXISTS messages_call_by_caller ON messages ("from", cmd, request_id);
CREATE INDEX IF NOT EXISTS messages_state ON messages (state);
CREATE TABLE IF NOT EXISTS agents (
  address TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  role TEXT NOT NULL,
  session_id TEXT NOT NULL,
  model TEXT,
  grants TEXT NOT NULL,
  targets TEXT NOT NULL DEFAULT '[]',
  failures INTEGER NOT NULL,
  retries INTEGER NOT NULL,
  unhandled_count INTEGER NOT NULL DEFAULT 0,
  paused_report INTEGER,
  pause_code TEXT,
  pause_message TEXT,
  created_at TEXT NOT NULL,
  stopped_at TEXT,
  sweep_failed_at TEXT,
  sweep_failed_reason TEXT,
  emergency_locked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS agents_channel ON agents (channel);
CREATE TABLE IF NOT EXISTS agent_provider_sessions (
  agent TEXT,
  provider_id TEXT,
  session_id TEXT,
  external_id TEXT,
  PRIMARY KEY (agent, provider_id)
);
CREATE TABLE IF NOT EXISTS native_openai_history (
  agent TEXT NOT NULL REFERENCES agents(address) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  messages TEXT NOT NULL,
  PRIMARY KEY (agent, provider_id)
);
CREATE TABLE IF NOT EXISTS agent_sleep (
  address TEXT PRIMARY KEY,
  wake_at TEXT NOT NULL,
  woken_by INTEGER,
  settled_ids TEXT,
  chain_id TEXT,
  peer_run_id TEXT,
  triggered_by TEXT
);
CREATE TABLE IF NOT EXISTS agent_turns (
  id INTEGER PRIMARY KEY,
  address TEXT NOT NULL,
  message_ids TEXT NOT NULL,
  started_at TEXT NOT NULL,
  provider_id TEXT,
  model TEXT,
  effort TEXT,
  ready_at TEXT,
  first_delta_at TEXT,
  first_call_at TEXT,
  finished_at TEXT,
  outcome TEXT,
  usage TEXT,
  error TEXT,
  triggered_by TEXT
);
CREATE INDEX IF NOT EXISTS agent_turns_address ON agent_turns (address, finished_at);
CREATE INDEX IF NOT EXISTS agent_turns_address_started ON agent_turns (address, started_at, id);
CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL,
  project TEXT,
  cmd TEXT NOT NULL,
  target_id TEXT,
  grantee_type TEXT NOT NULL DEFAULT 'owner',
  grantee_id TEXT,
  app TEXT,
  created_by TEXT,
  expires_at TEXT,
  source TEXT NOT NULL DEFAULT 'approval',
  created_from INTEGER,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, type TEXT NOT NULL, fields TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1, has_secret INTEGER NOT NULL DEFAULT 0,
  header_names TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_used_at INTEGER,
  refresh_status TEXT, refresh_error TEXT, token_expires_at TEXT, refreshed_at TEXT
);
CREATE TABLE IF NOT EXISTS channel_reads (
  reader TEXT NOT NULL, channel TEXT NOT NULL, last_read INTEGER NOT NULL, PRIMARY KEY (reader, channel)
);
CREATE TABLE IF NOT EXISTS connectors (
  name TEXT PRIMARY KEY, protocol TEXT NOT NULL, spec TEXT NOT NULL, options_schema TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, read_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS connector_cmds (
  name TEXT NOT NULL, connector TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  input_schema TEXT NOT NULL DEFAULT '{}', op TEXT NOT NULL DEFAULT '',
  read_only INTEGER NOT NULL DEFAULT 0, supported INTEGER NOT NULL DEFAULT 1,
  canvas_readable INTEGER NOT NULL DEFAULT 0,
  timeout_ms INTEGER,
  PRIMARY KEY (connector, name)
);
CREATE UNIQUE INDEX IF NOT EXISTS connector_cmds_name ON connector_cmds (name);
CREATE TABLE IF NOT EXISTS apps (
  name TEXT PRIMARY KEY, kind TEXT NOT NULL, connector TEXT, credential TEXT, config TEXT NOT NULL DEFAULT '{}',
  description TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS app_cmds (
  app TEXT NOT NULL, cmd TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (app, cmd)
);
CREATE INDEX IF NOT EXISTS app_cmds_cmd ON app_cmds (cmd);
CREATE INDEX IF NOT EXISTS messages_reply_to ON messages (reply_to);
CREATE TABLE IF NOT EXISTS disabled_browser_engines (
  id TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS ui_versions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT,
  rev INTEGER NOT NULL DEFAULT 1,
  published_at TEXT,
  discarded_at TEXT,
  source_project TEXT,
  source_channel TEXT,
  capability_msg_id TEXT
);
CREATE INDEX IF NOT EXISTS ui_versions_user_status ON ui_versions (user_id, status, version DESC);
CREATE INDEX IF NOT EXISTS ui_versions_user_active ON ui_versions (user_id, active);
CREATE TABLE IF NOT EXISTS ui_user_prefs (
  user_id TEXT PRIMARY KEY,
  active_preset_id TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ui_capabilities (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  capability TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('once','project')),
  granted_by_msg_id TEXT,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS ui_capabilities_project_cap_revoked ON ui_capabilities (project, capability, revoked_at);
CREATE TABLE IF NOT EXISTS ui_capability_approvals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  project TEXT NOT NULL,
  channel TEXT NOT NULL,
  draft_version_id TEXT NOT NULL,
  msg_id INTEGER NOT NULL,
  capabilities_json TEXT NOT NULL,
  decision TEXT CHECK (decision IS NULL OR decision IN ('once','project','deny')),
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS ui_capability_approvals_user_pending ON ui_capability_approvals (user_id, decided_at);
CREATE TABLE IF NOT EXISTS canvases (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  channel TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  current_version INTEGER NOT NULL DEFAULT 1,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS canvases_project_channel_updated ON canvases (project, channel, updated_at DESC);
CREATE TABLE IF NOT EXISTS canvas_versions (
  id TEXT PRIMARY KEY,
  canvas_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  html TEXT NOT NULL,
  data_sources_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS canvas_versions_canvas_version ON canvas_versions (canvas_id, version);
CREATE TABLE IF NOT EXISTS canvas_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  project TEXT NOT NULL,
  channel TEXT NOT NULL,
  canvas_id TEXT NOT NULL,
  canvas_version INTEGER NOT NULL,
  cmd TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL CHECK (scope IN ('once', 'canvas_version')),
  args_hash TEXT,
  created_at TEXT NOT NULL,
  used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS canvas_grants_lookup ON canvas_grants (user_id, project, channel, canvas_id, canvas_version, cmd, target, scope);
CREATE INDEX IF NOT EXISTS canvas_grants_canvas ON canvas_grants (canvas_id, created_at DESC);
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source_kind TEXT NOT NULL CHECK (source_kind IN ('manual', 'host_import')),
  source_ref TEXT,
  active_revision INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS skill_revisions (
  skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (skill_id, revision)
);
CREATE INDEX IF NOT EXISTS skill_revisions_skill_rev ON skill_revisions (skill_id, revision DESC);
CREATE TABLE IF NOT EXISTS project_skills (
  project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  enabled_by TEXT NOT NULL,
  enabled_at TEXT NOT NULL,
  PRIMARY KEY (project, skill_id)
);
CREATE INDEX IF NOT EXISTS project_skills_skill ON project_skills (skill_id);
`;

function openProviderSessions(db: DatabaseSync): ProviderSessions {
  const entry = z.object({ session_id: z.string(), external_id: z.string() });
  const owned = entry.extend({ provider_id: z.string() });
  const get = db.prepare('SELECT session_id, external_id FROM agent_provider_sessions WHERE agent = ? AND provider_id = ?');
  const set = db.prepare(`INSERT INTO agent_provider_sessions (agent, provider_id, session_id, external_id) VALUES (?, ?, ?, ?)
    ON CONFLICT (agent, provider_id) DO UPDATE SET session_id = excluded.session_id, external_id = excluded.external_id`);
  const list = db.prepare('SELECT provider_id, session_id, external_id FROM agent_provider_sessions WHERE agent = ? ORDER BY provider_id');
  const remove = db.prepare('DELETE FROM agent_provider_sessions WHERE agent = ? AND provider_id = ?');
  const removeAll = db.prepare('DELETE FROM agent_provider_sessions WHERE agent = ?');
  const removeProvider = db.prepare('DELETE FROM agent_provider_sessions WHERE provider_id = ?');
  return {
    get(agent, provider) {
      const row = get.get(agent, provider);
      return row ? entry.parse(row) : null;
    },
    set(agent, provider, session, external) { set.run(agent, provider, session, external); },
    listByAgent: agent => list.all(agent).map(r => owned.parse(r)),
    delete(agent, provider) {
      if (provider === undefined) removeAll.run(agent);
      else remove.run(agent, provider);
    },
    deleteByAgent(agent) { removeAll.run(agent); },
    deleteByProvider(provider) { removeProvider.run(provider); },
  };
}

const COLUMNS = Object.keys(rowSchema.shape).filter(c => c !== 'id');
const quote = (column: string) => `"${column}"`;
const MESSAGE_LIST_COLUMNS = ['id', ...COLUMNS.filter(c => c !== 'replay')].map(quote).join(', ');

function mapRow(raw: unknown): Row {
  const r = raw as Record<string, unknown>;
  const attachmentsRaw = r.attachments;
  const pauseRaw = r.pause;
  const uiRaw = r.ui;
  const uiAnswerRaw = r.ui_answer;
  const uiResponseRaw = r.ui_response;
  const canvasRaw = r.canvas;
  return {
    id: r.id as number,
    project: r.project as string | null,
    channel: r.channel as string | null,
    from: r.from as string,
    to: r.to as string,
    kind: r.kind as Row['kind'],
    body: r.body as string,
    attachments: typeof attachmentsRaw === 'string' ? JSON.parse(attachmentsRaw) as string[] : null,
    status: r.status as Row['status'],
    request_id: r.request_id as string | null,
    chain_id: r.chain_id as string | null,
    peer_run_id: (r.peer_run_id as string | null) ?? null,
    hops: r.hops as number,
    created_at: r.created_at as string,
    claimed_at: r.claimed_at as string | null,
    cmd: r.cmd as string | null,
    target: r.target as string | null,
    state: r.state as Row['state'],
    authorization: r.authorization as Row['authorization'],
    credential_id: r.credential_id as string | null,
    credential_version: r.credential_version as number | null,
    outcome: r.outcome as Row['outcome'],
    finished_at: r.finished_at as string | null,
    replay: typeof r.replay === 'string' ? r.replay : null,
    origin: r.origin as Row['origin'],
    reply_to: r.reply_to as number | null,
    receipt_id: (r.receipt_id as number | null) ?? null,
    event_type: r.event_type as string | null,
    event_object: r.event_object as string | null,
    pause: typeof pauseRaw === 'string' ? pauseNotice.parse(JSON.parse(pauseRaw)) : null,
    ui: typeof uiRaw === 'string' ? JSON.parse(uiRaw) as UiSpec : null,
    ui_answer: typeof uiAnswerRaw === 'string' ? JSON.parse(uiAnswerRaw) as UiAnswer : null,
    ui_response: typeof uiResponseRaw === 'string' ? JSON.parse(uiResponseRaw) as UiResponse : null,
    canvas: typeof canvasRaw === 'string' ? JSON.parse(canvasRaw) as MessageCanvasRef : null,
    triggered_by: (r.triggered_by as string | null) ?? null,
    decided_by: (r.decided_by as string | null) ?? null,
    reject_reason: (r.reject_reason as string | null) ?? null,
    mentions: typeof r.mentions === 'string' ? JSON.parse(r.mentions) as string[] : null,
    recalled_at: (r.recalled_at as string | null) ?? null,
    recalled_by: (r.recalled_by as string | null) ?? null,
  };
}

function scopeFilter(scope: Scope): { where: string[]; params: SQLInputValue[] } {
  const where = [scope.project === null ? 'project IS NULL' : 'project = ?'];
  const params: SQLInputValue[] = scope.project === null ? [] : [scope.project];
  if ('self' in scope) {
    where.push(`((channel = ? AND (kind = 'report' OR (kind = 'message' AND hops = 0)${scope.calls ? " OR kind = 'call'" : ''})) OR (kind = 'message' AND ("from" = ? OR "to" = ?)))`);
    params.push(scope.channel, scope.self, scope.self);
  } else if (scope.channels !== undefined) {
    if (scope.channels.length === 0) {
      where.push('1 = 0');
    } else {
      where.push(`channel IN (${scope.channels.map(() => '?').join(', ')})`);
      params.push(...scope.channels);
    }
  }
  return { where, params };
}

export function normalizeExpiresAt(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throw new CmdError('INVALID_ARGUMENTS', 'expires_at 格式无效');
  return new Date(ms).toISOString();
}

export function isRuleExpired(expiresAt: string | null, nowIso: string): boolean {
  if (expiresAt === null) return false;
  const expMs = Date.parse(expiresAt);
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(expMs)) return true;
  return expMs <= (Number.isFinite(nowMs) ? nowMs : Date.now());
}

export function matchesMemberRuleScope(
  r: Rule,
  opts: { project: string | null; userId?: string | null; channelId?: string | null; nowIso: string },
): boolean {
  if (isRuleExpired(r.expires_at, opts.nowIso)) return false;
  if (r.grantee_type === 'owner') return false;
  if (r.scope !== 'all' && (opts.project === null || r.project !== opts.project)) return false;
  return (r.grantee_type === 'user' && opts.userId != null && r.grantee_id === opts.userId)
    || (r.grantee_type === 'channel' && opts.channelId != null && r.grantee_id === opts.channelId);
}

const SCHEMA_VERSION = 'connector_app_v1';

export function openStore(path: string) {
  const db = new DatabaseSync(path, { timeout: 2000 });
  try {
    db.exec('PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;');
    if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA mmap_size = 67108864;');
    db.exec('BEGIN IMMEDIATE');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name));
    const version = tables.has('meta') ? db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value : undefined;
    if (version !== SCHEMA_VERSION && tables.size > 0) {
      throw new Error('数据库使用不兼容的旧版结构。请先备份，再为 connector_app_v1 使用空数据库。');
    }
    db.exec('DROP TRIGGER IF EXISTS node_returns_on_finish; DROP TABLE IF EXISTS node_returns; DROP INDEX IF EXISTS messages_project;');
    db.exec(SCHEMA);
    const tableCols = new Map<string, Set<unknown>>();
    for (const [table, col, def] of COLUMN_MIGRATIONS) {
      let cols = tableCols.get(table);
      if (!cols) {
        cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name));
        tableCols.set(table, cols);
      }
      if (!cols.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
    }
    db.exec("UPDATE channels SET is_default = 1 WHERE name = 'default' AND NOT EXISTS (SELECT 1 FROM channels c2 WHERE c2.project = channels.project AND c2.is_default = 1)");
    db.exec('CREATE INDEX IF NOT EXISTS canvases_project_pinned_updated ON canvases (project, pinned, updated_at DESC)');
    db.exec('CREATE INDEX IF NOT EXISTS rules_grantee ON rules (grantee_type, grantee_id, cmd)');
    // 一次性幂等启动迁移：初始化默认 owner（admin）、回填项目创建者/频道成员/规则归属，并收敛历史 chat 记录到 main。
    db.exec(`
      INSERT OR IGNORE INTO users (id, account, display_name, role, password_hash, status, external_ids, created_at, updated_at)
      VALUES ('admin', 'admin', 'Admin', 'owner', NULL, 'active', '{}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
      UPDATE projects SET created_by = 'admin' WHERE created_by IS NULL OR created_by = '';
      UPDATE channels SET trigger_mode = 'normal' WHERE trigger_mode IS NULL OR trigger_mode = '';
      UPDATE rules SET grantee_type = 'owner' WHERE grantee_type IS NULL OR grantee_type = '';
      UPDATE rules SET source = 'approval' WHERE source IS NULL OR source = '';
      UPDATE messages SET origin = 'main' WHERE origin = 'chat';
      UPDATE messages
        SET "to" = 'main.' || substr("to", 6),
            status = 'queued',
            claimed_at = NULL
        WHERE "to" LIKE 'chat.%'
          AND kind IN ('message', 'report')
          AND status IN ('queued', 'claimed')
          AND origin = 'user';
      UPDATE messages
        SET status = 'done'
        WHERE "to" LIKE 'chat.%'
          AND kind IN ('message', 'report')
          AND status IN ('queued', 'claimed');
      UPDATE agent_turns
        SET finished_at = COALESCE(finished_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            outcome = COALESCE(outcome, 'stopped')
        WHERE address LIKE 'chat.%' AND finished_at IS NULL;
      DELETE FROM agent_sleep WHERE address LIKE 'chat.%';
      DELETE FROM agent_provider_sessions WHERE agent LIKE 'chat.%';
      DELETE FROM native_openai_history WHERE agent LIKE 'chat.%';
      DELETE FROM agents WHERE role = 'chat' OR address LIKE 'chat.%';
    `);
    const membersBackfilled = db.prepare("SELECT value FROM meta WHERE key = 'channel_members_backfilled_v1'").get();
    if (!membersBackfilled) {
      db.exec(`
        INSERT OR IGNORE INTO channel_members (channel, user_id, added_by, added_at)
        SELECT c.id, COALESCE(NULLIF(p.created_by, ''), 'admin'), 'system', c.created_at
        FROM channels c
        LEFT JOIN projects p ON p.id = c.project
        WHERE NOT EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel = c.id);
      `);
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('channel_members_backfilled_v1', '1')").run();
    }
    db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    throw error;
  }
  const nodeTokens = openNodeTokens(db);
  const peerRuns = openPeerRuns(db);
  db.prepare(`INSERT INTO meta (key, value) VALUES ('instance_id', ?) ON CONFLICT (key) DO NOTHING`).run(randomBytes(16).toString('hex'));
  const instanceId = z.object({ value: z.string() }).parse(db.prepare(`SELECT value FROM meta WHERE key = 'instance_id'`).get()).value;
  const row = mapRow;
  const stmtCache = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  const cachedStmt = (sql: string) => {
    let stmt = stmtCache.get(sql);
    if (!stmt) {
      if (stmtCache.size >= 256) stmtCache.clear();
      stmt = db.prepare(sql);
      stmtCache.set(sql, stmt);
    }
    return stmt;
  };
  let configVersion = 0;
  const bumpConfig = () => { configVersion++; };
  const EPOCH_DATE_COLS = new Set(['created_at', 'updated_at', 'last_used_at', 'read_at']);
  const encodeColumn = (col: string, val: unknown, parseDates: boolean): SQLInputValue => {
    if (val === undefined || val === null) return null;
    if (typeof val === 'boolean') return val ? 1 : 0;
    if (parseDates && typeof val === 'string' && EPOCH_DATE_COLS.has(col)) return Date.parse(val);
    if (typeof val === 'object') return JSON.stringify(val);
    return val as SQLInputValue;
  };
  const updateByKey = (
    table: string,
    keyCol: string,
    key: SQLInputValue,
    change: Record<string, unknown>,
    opts: { parseDates?: boolean; extraWhere?: string; bump?: boolean } = {},
  ) => {
    const entries = Object.entries(change).map(([c, v]): [string, SQLInputValue] => [c, encodeColumn(c, v, opts.parseDates ?? false)]);
    const where = opts.extraWhere ? `${quote(keyCol)} = ? AND ${opts.extraWhere}` : `${quote(keyCol)} = ?`;
    const result = cachedStmt(`UPDATE ${table} SET ${entries.map(([c]) => `${quote(c)} = ?`).join(', ')} WHERE ${where}`).run(...entries.map(([, v]) => v), key);
    if (opts.bump) bumpConfig();
    return result;
  };
  const channel = (r: unknown): Channel => {
    const { source_json, ...rest } = channelRowSchema.parse(r);
    return source_json ? channelSchema.parse({ ...rest, source: JSON.parse(source_json) }) : channelSchema.parse(rest);
  };
  const project = (r: unknown) => projectSchema.parse(r);
  const user = (r: unknown) => userSchema.parse(r);
  const channelMemberDetail = (r: unknown) => channelMemberDetailSchema.parse(r);
  const rule = (r: unknown) => ruleSchema.parse(r);
  const credential = (r: unknown) => credentialSchema.parse(r);
  const artifact = (r: unknown) => artifactSchema.parse(r);
  const agent = (r: unknown) => agentSchema.parse(r);
  const turn = (r: unknown) => turnSchema.parse(r);
  const statements = {
    getUser: db.prepare('SELECT * FROM users WHERE id = ?'),
    getUserByAccount: db.prepare('SELECT * FROM users WHERE account = ?'),
    usersByExternalId: db.prepare('SELECT u.* FROM users u, json_each(u.external_ids) e WHERE LOWER(e.key) = ? AND e.value = ? ORDER BY u.created_at, u.id LIMIT 2'),
    listUsers: db.prepare('SELECT * FROM users ORDER BY created_at, id'),
    addUser: db.prepare('INSERT INTO users (id, account, display_name, role, password_hash, status, external_ids, created_at, updated_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *'),
    activeOwnerCount: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND status = 'active'"),
    addChannelMember: db.prepare('INSERT OR IGNORE INTO channel_members (channel, user_id, added_by, added_at) VALUES (?, ?, ?, ?)'),
    removeChannelMember: db.prepare('DELETE FROM channel_members WHERE channel = ? AND user_id = ?'),
    isChannelMember: db.prepare('SELECT 1 FROM channel_members WHERE channel = ? AND user_id = ?'),
    listChannelMembers: db.prepare(`
      SELECT cm.channel, cm.user_id, cm.added_by, cm.added_at, u.account, u.display_name, u.role, u.status
      FROM channel_members cm
      JOIN users u ON u.id = cm.user_id
      WHERE cm.channel = ?
      ORDER BY cm.added_at, cm.user_id
    `),
    channelMemberCount: db.prepare('SELECT COUNT(*) AS n FROM channel_members WHERE channel = ?'),
    allChannelMemberCounts: db.prepare('SELECT channel, COUNT(*) AS n FROM channel_members GROUP BY channel'),
    userChannelIds: db.prepare('SELECT channel FROM channel_members WHERE user_id = ?'),
    userInProject: db.prepare(`
      SELECT 1 FROM channel_members cm
      JOIN channels c ON c.id = cm.channel
      WHERE cm.user_id = ? AND c.project = ?
      LIMIT 1
    `),
    getNativeOpenAiHistory: db.prepare('SELECT messages FROM native_openai_history WHERE agent = ? AND provider_id = ? AND session_id = ?'),
    setNativeOpenAiHistory: db.prepare(`INSERT INTO native_openai_history (agent, provider_id, session_id, messages) VALUES (?, ?, ?, ?)
      ON CONFLICT (agent, provider_id) DO UPDATE SET session_id = excluded.session_id, messages = excluded.messages`),
    deleteNativeOpenAiHistoryByAgent: db.prepare('DELETE FROM native_openai_history WHERE agent = ?'),
    deleteNativeOpenAiHistoryByProvider: db.prepare('DELETE FROM native_openai_history WHERE provider_id = ?'),
    addProject: db.prepare('INSERT INTO projects (id, name, kind, auto_run, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    ensureProject: db.prepare(`INSERT INTO projects (id, name, kind, auto_run, created_by, created_at) VALUES (?, ?, 'user', 0, 'admin', ?) ON CONFLICT (id) DO NOTHING`),
    getProject: db.prepare('SELECT * FROM projects WHERE id = ?'),
    listProjects: db.prepare('SELECT * FROM projects WHERE kind = ? ORDER BY id'),
    allProjects: db.prepare('SELECT * FROM projects ORDER BY id'),
    projectApps: db.prepare('SELECT app FROM project_apps WHERE project = ? ORDER BY app'),
    projectAppRows: db.prepare('SELECT app, enabled FROM project_apps WHERE project = ? ORDER BY app'),
    allProjectApps: db.prepare('SELECT project, app, enabled, options_json FROM project_apps ORDER BY project, app'),
    getProjectOptions: db.prepare('SELECT options_json FROM project_apps WHERE project = ? AND app = ?'),
    setProjectOptions: db.prepare('UPDATE project_apps SET options_json = ? WHERE project = ? AND app = ?'),
    removeProjectApp: db.prepare('DELETE FROM project_apps WHERE project = ? AND app = ?'),
    addProjectApp: db.prepare('INSERT OR IGNORE INTO project_apps (project, app) VALUES (?, ?)'),
    setProjectAppEnabled: db.prepare('UPDATE project_apps SET enabled = ? WHERE project = ? AND app = ?'),
    deleteChannelOrphans: db.prepare(`DELETE FROM channel_apps WHERE channel IN (SELECT id FROM channels WHERE project = ?)
      AND app NOT IN (SELECT app FROM project_apps WHERE project = ?)`),
    channelApps: db.prepare('SELECT app, enabled FROM channel_apps WHERE channel = ? ORDER BY app'),
    allChannelApps: db.prepare('SELECT channel, app, enabled FROM channel_apps ORDER BY channel, app'),
    clearChannelApps: db.prepare('DELETE FROM channel_apps WHERE channel = ?'),
    addChannelApp: db.prepare('INSERT INTO channel_apps (channel, app, enabled) VALUES (?, ?, ?)'),
    appStates: db.prepare(`SELECT p.app, COALESCE(s.enabled, 1) * COALESCE(o.enabled, p.enabled) AS enabled FROM project_apps p
      LEFT JOIN apps s ON s.name = p.app LEFT JOIN channel_apps o ON o.app = p.app AND o.channel = ? WHERE p.project = ? ORDER BY p.app`),
    appProjects: db.prepare('SELECT project FROM project_apps WHERE app = ? ORDER BY project'),
    addRule: db.prepare('INSERT INTO rules (scope, project, cmd, target_id, grantee_type, grantee_id, app, created_by, expires_at, source, created_from, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *'),
    listRules: db.prepare('SELECT * FROM rules ORDER BY id'),
    deleteRule: db.prepare('DELETE FROM rules WHERE id = ?'),
    touchRule: db.prepare('UPDATE rules SET last_used_at = ? WHERE id = ?'),
    deleteRulesFor: db.prepare('DELETE FROM rules WHERE target_id = ?'),
    deleteRulesForTargetCmd: db.prepare('DELETE FROM rules WHERE target_id = ? AND cmd = ?'),
    deleteRulesForChannel: db.prepare("DELETE FROM rules WHERE grantee_type = 'channel' AND grantee_id = ?"),
    addCredential: db.prepare(`INSERT INTO credentials (id, name, type, fields, version, has_secret, header_names, status, created_at, updated_at, last_used_at, refresh_status, refresh_error, token_expires_at, refreshed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    getCredential: db.prepare('SELECT * FROM credentials WHERE id = ?'),
    credentialByName: db.prepare('SELECT * FROM credentials WHERE name = ?'),
    listCredentials: db.prepare('SELECT * FROM credentials ORDER BY name'),
    updateCredentialRefreshState: db.prepare(`UPDATE credentials
      SET refresh_status = ?, refresh_error = ?, token_expires_at = ?, refreshed_at = ?
      WHERE id = ? AND version = ?`),
    deleteCredential: db.prepare('DELETE FROM credentials WHERE id = ?'),
    disabledBrowserEngines: db.prepare('SELECT id FROM disabled_browser_engines ORDER BY id'),
    browserEngineDisabled: db.prepare('SELECT 1 FROM disabled_browser_engines WHERE id = ?'),
    disableBrowserEngine: db.prepare('INSERT INTO disabled_browser_engines (id) VALUES (?) ON CONFLICT (id) DO NOTHING'),
    enableBrowserEngine: db.prepare('DELETE FROM disabled_browser_engines WHERE id = ?'),
    addChannel: db.prepare('INSERT INTO channels (id, project, name, created_at, source_json, is_default, archived_at, pinned_at, trigger_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    getChannel: db.prepare('SELECT * FROM channels WHERE id = ?'),
    listChannels: db.prepare('SELECT * FROM channels WHERE project = ? ORDER BY id'),
    allChannels: db.prepare('SELECT * FROM channels ORDER BY project, id'),
    addArtifact: db.prepare('INSERT INTO artifacts (ref, file, project, channel, name, size, saved_by, saved_at, source, mime, message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    channelArtifacts: db.prepare('SELECT * FROM artifacts WHERE project = ? AND channel = ?'),
    channelLinkMessages: db.prepare(`SELECT ${MESSAGE_LIST_COLUMNS} FROM messages WHERE project = ? AND channel = ? AND kind = 'message' AND hops = 0 AND recalled_at IS NULL AND body LIKE '%http%' ORDER BY created_at DESC, id DESC`),
    bindArtifact: db.prepare('UPDATE artifacts SET message_id = ? WHERE ref = ? AND message_id IS NULL'),
    unbindMessageArtifacts: db.prepare('UPDATE artifacts SET message_id = NULL WHERE message_id = ?'),
    getArtifact: db.prepare('SELECT * FROM artifacts WHERE ref = ?'),
    listArtifacts: db.prepare('SELECT * FROM artifacts WHERE project = ? ORDER BY saved_at DESC, ref LIMIT ? OFFSET ?'),
    countArtifacts: db.prepare('SELECT COUNT(*) AS n FROM artifacts WHERE project = ?'),
    countArtifactsByFile: db.prepare('SELECT COUNT(*) AS n FROM artifacts WHERE file = ?'),
    deleteArtifact: db.prepare('DELETE FROM artifacts WHERE ref = ?'),
    insert: db.prepare(`INSERT INTO messages (${COLUMNS.map(quote).join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')}) RETURNING *`),
    recallMessage: db.prepare(`UPDATE messages SET recalled_at = ?, recalled_by = ?, body = '', mentions = NULL, attachments = NULL, canvas = NULL, status = CASE WHEN status = 'queued' THEN 'done' ELSE status END WHERE id = ? RETURNING ${MESSAGE_LIST_COLUMNS}`),
    answerUi: db.prepare('UPDATE messages SET ui_answer = ? WHERE id = ? AND ui_answer IS NULL'),
    get: db.prepare(`SELECT ${MESSAGE_LIST_COLUMNS} FROM messages WHERE id = ?`),
    chain: db.prepare(`SELECT ${MESSAGE_LIST_COLUMNS} FROM messages WHERE chain_id = ? ORDER BY id`),
    chainCause: db.prepare(`SELECT id FROM messages WHERE chain_id = ? AND kind = 'message' AND hops = 0 AND origin = 'user' ORDER BY id LIMIT 1`),
    inbox: db.prepare(`SELECT ${MESSAGE_LIST_COLUMNS} FROM messages WHERE "to" = ? AND kind IN ('message', 'report') AND status IN ('queued', 'claimed') AND status = 'queued' ORDER BY id LIMIT ?`),
    inboxCounts: db.prepare(`SELECT "to", COUNT(*) AS n FROM messages WHERE kind IN ('message', 'report') AND status IN ('queued', 'claimed') AND status = 'queued' GROUP BY "to"`),
    claimed: db.prepare(`SELECT ${MESSAGE_LIST_COLUMNS} FROM messages WHERE "to" = ? AND kind IN ('message', 'report') AND status IN ('queued', 'claimed') AND status = 'claimed' ORDER BY id LIMIT ?`),
    pendingRecipients: db.prepare(`SELECT "to", MAX(CASE WHEN origin = 'user' THEN 1 ELSE 0 END) AS from_user
      FROM messages WHERE kind IN ('message', 'report') AND status IN ('queued', 'claimed') GROUP BY "to"`),
    closeInbox: db.prepare(`UPDATE messages SET status = 'done' WHERE "to" = ? AND kind IN ('message', 'report') AND status <> 'done'`),
    addAgent: db.prepare('INSERT INTO agents (address, channel, role, session_id, model, grants, targets, failures, retries, paused_report, created_at, stopped_at, sweep_failed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    getAgent: db.prepare('SELECT * FROM agents WHERE address = ?'),
    listAgents: db.prepare('SELECT * FROM agents WHERE channel = ? ORDER BY created_at, address'),
    allAgents: db.prepare('SELECT * FROM agents ORDER BY channel, created_at, address'),
    requeue: db.prepare(`UPDATE messages SET status = 'queued', claimed_at = NULL WHERE kind IN ('message', 'report') AND status = 'claimed' AND claimed_at < ?
      AND NOT EXISTS (SELECT 1 FROM agent_turns WHERE address = messages."to" AND finished_at IS NULL)`),
    findCall: db.prepare(`SELECT * FROM messages WHERE kind = 'call' AND "from" = ? AND cmd = ? AND request_id = ?`),
    waitingCalls: db.prepare(`SELECT ${MESSAGE_LIST_COLUMNS} FROM messages WHERE kind = 'call' AND state = 'waiting' ORDER BY id`),
    uncertainCalls: db.prepare(`SELECT ${MESSAGE_LIST_COLUMNS} FROM messages WHERE kind = 'call' AND "from" = ? AND outcome = 'uncertain' AND created_at > ? ORDER BY id`),
    setSleep: db.prepare('INSERT INTO agent_sleep (address, wake_at, settled_ids, chain_id, peer_run_id, triggered_by) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (address) DO UPDATE SET wake_at = excluded.wake_at, woken_by = NULL, settled_ids = excluded.settled_ids, chain_id = excluded.chain_id, peer_run_id = excluded.peer_run_id, triggered_by = excluded.triggered_by'),
    clearSleep: db.prepare('DELETE FROM agent_sleep WHERE address = ?'),
    sleepOf: db.prepare('SELECT wake_at AS until FROM agent_sleep WHERE address = ?'),
    sleepSettledIds: db.prepare('SELECT settled_ids FROM agent_sleep WHERE address = ?'),
    sleepContext: db.prepare('SELECT chain_id, peer_run_id, triggered_by FROM agent_sleep WHERE address = ?'),
    sleepWokenBy: db.prepare('SELECT woken_by FROM agent_sleep WHERE address = ?'),
    markSleepWoken: db.prepare('UPDATE agent_sleep SET woken_by = ? WHERE address = ?'),
    markRead: db.prepare(`INSERT INTO channel_reads (reader, channel, last_read) VALUES (?, ?, ?)
      ON CONFLICT (reader, channel) DO UPDATE SET last_read = excluded.last_read WHERE excluded.last_read > channel_reads.last_read`),
    lastRead: db.prepare('SELECT last_read FROM channel_reads WHERE reader = ? AND channel = ?'),
    // 时间线上的行与 search 的频道范围相同：hops 为 0 的消息（用户消息、chat 的回复）和系统通知，不含已撤回与交互卡作答回执（ui_answer）。
    unread: db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE project = ? AND channel = ? AND (kind = 'report' OR (kind = 'message' AND hops = 0))
      AND recalled_at IS NULL AND (event_type IS NULL OR event_type <> 'ui_answer') AND "from" <> ? AND id > COALESCE((SELECT last_read FROM channel_reads WHERE reader = ? AND channel = ?), 0)`),
    unreadByChannel: db.prepare(`SELECT m.channel AS channel, COUNT(*) AS n FROM messages m
      LEFT JOIN channel_reads r ON r.reader = ? AND r.channel = m.channel
      WHERE m.channel IS NOT NULL AND (m.kind = 'report' OR (m.kind = 'message' AND m.hops = 0))
      AND m.recalled_at IS NULL AND (m.event_type IS NULL OR m.event_type <> 'ui_answer') AND m."from" <> ? AND m.id > COALESCE(r.last_read, 0) GROUP BY m.channel`),
    sleepers: db.prepare('SELECT address, wake_at AS until FROM agent_sleep ORDER BY address'),
    activeSleepers: db.prepare(`SELECT s.address, s.wake_at AS until FROM agent_sleep s JOIN agents a ON a.address = s.address
      WHERE s.woken_by IS NULL AND a.paused_report IS NULL AND a.stopped_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM agent_turns t WHERE t.address = s.address AND t.finished_at IS NULL)`),
    sleepUntil: db.prepare(`SELECT s.wake_at AS until FROM agent_sleep s JOIN agents a ON a.address = s.address
      WHERE s.address = ? AND s.woken_by IS NULL AND a.paused_report IS NULL AND a.stopped_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM agent_turns t WHERE t.address = s.address AND t.finished_at IS NULL)`),
    addTurn: db.prepare('INSERT INTO agent_turns (address, message_ids, started_at, triggered_by) VALUES (?, ?, ?, ?) RETURNING *'),
    openTurn: db.prepare('SELECT * FROM agent_turns WHERE address = ? AND finished_at IS NULL ORDER BY id LIMIT 1'),
    openTurns: db.prepare('SELECT * FROM agent_turns WHERE finished_at IS NULL ORDER BY id'),
    lastTurn: db.prepare('SELECT * FROM agent_turns WHERE address = ? ORDER BY id DESC LIMIT 1'),
    lastTurnWith: db.prepare('SELECT * FROM agent_turns WHERE address = ? AND outcome = ? ORDER BY id DESC LIMIT 1'),
    turnsSinceCompleted: db.prepare(`SELECT * FROM agent_turns WHERE address = ? AND id > COALESCE((SELECT MAX(id) FROM agent_turns WHERE address = ? AND outcome = 'completed'), 0) ORDER BY id`),
    setTurnMeta: db.prepare('UPDATE agent_turns SET provider_id = ?, model = ?, effort = ? WHERE id = ? AND finished_at IS NULL'),
    markReady: db.prepare('UPDATE agent_turns SET ready_at = ? WHERE id = ? AND ready_at IS NULL'),
    markFirstDelta: db.prepare('UPDATE agent_turns SET first_delta_at = ? WHERE id = ? AND first_delta_at IS NULL'),
    markFirstCall: db.prepare('UPDATE agent_turns SET first_call_at = ? WHERE id = ? AND first_call_at IS NULL'),
    updateTurnMessages: db.prepare('UPDATE agent_turns SET message_ids = ? WHERE id = ? AND finished_at IS NULL'),
    finishTurn: db.prepare('UPDATE agent_turns SET finished_at = ?, outcome = ?, usage = ?, error = ? WHERE id = ? AND finished_at IS NULL'),
    executingCalls: db.prepare(`SELECT ${MESSAGE_LIST_COLUMNS} FROM messages WHERE kind = 'call' AND state = 'executing'`),
    executingCallsOf: db.prepare(`SELECT ${MESSAGE_LIST_COLUMNS} FROM messages WHERE kind = 'call' AND state = 'executing' AND "from" = ?`),
    abandonCall: db.prepare(`UPDATE messages SET state = 'result', outcome = ?, finished_at = ? WHERE id = ?`),
    addConnector: db.prepare('INSERT INTO connectors (name, protocol, spec, options_schema, version, description, created_at, updated_at, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    getConnector: db.prepare('SELECT * FROM connectors WHERE name = ?'),
    listConnectors: db.prepare('SELECT * FROM connectors ORDER BY name'),
    deleteConnector: db.prepare('DELETE FROM connectors WHERE name = ?'),
    deleteConnectorCmds: db.prepare('DELETE FROM connector_cmds WHERE connector = ?'),
    listConnectorCmds: db.prepare('SELECT * FROM connector_cmds WHERE connector = ? ORDER BY name'),
    getConnectorCmd: db.prepare('SELECT * FROM connector_cmds WHERE name = ?'),
    putConnectorCmd: db.prepare(`INSERT INTO connector_cmds (name, connector, description, input_schema, op, read_only, supported, canvas_readable, timeout_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (connector, name) DO UPDATE SET description = excluded.description, input_schema = excluded.input_schema,
      op = excluded.op, read_only = excluded.read_only, supported = excluded.supported, canvas_readable = excluded.canvas_readable, timeout_ms = excluded.timeout_ms`),
    deleteConnectorCmd: db.prepare('DELETE FROM connector_cmds WHERE name = ?'),
    deleteCmdSwitches: db.prepare('DELETE FROM app_cmds WHERE cmd = ?'),
    addApp: db.prepare('INSERT INTO apps (name, kind, connector, credential, config, description, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    getApp: db.prepare('SELECT * FROM apps WHERE name = ?'),
    listApps: db.prepare('SELECT * FROM apps ORDER BY name'),
    deleteApp: db.prepare('DELETE FROM apps WHERE name = ?'),
    deleteAppCmds: db.prepare('DELETE FROM app_cmds WHERE app = ?'),
    deleteAppProjects: db.prepare('DELETE FROM project_apps WHERE app = ?'),
    deleteAppChannels: db.prepare('DELETE FROM channel_apps WHERE app = ?'),
    listAppCmds: db.prepare('SELECT cmd, enabled FROM app_cmds WHERE app = ? ORDER BY cmd'),
    addAppCmd: db.prepare('INSERT INTO app_cmds (app, cmd, enabled) VALUES (?, ?, ?)'),
    deleteRulesForCmd: db.prepare('DELETE FROM rules WHERE cmd = ?'),
    // 记录 ID 是 crd_ 加十六进制，不含 LIKE 的通配符；匹配到的再按 JSON 解析核对。
    agentsWithTarget: db.prepare(`SELECT * FROM agents WHERE targets LIKE ?`),
    getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'),
  };
  const MANAGED_CONNECTORS_DESIRED_KEY = 'managed_connectors.desired';
  function readDesiredManagedConnectors(): string[] {
    const r = statements.getMeta.get(MANAGED_CONNECTORS_DESIRED_KEY);
    if (!r) return [];
    const raw = z.object({ value: z.string() }).parse(r).value;
    const parsed = readJson(z.array(z.string()), raw);
    if (!parsed) return [];
    return [...new Set(parsed.map(name => name.trim()).filter(Boolean))];
  }
  const events = openEvents(db);
  const dialogueStmt = db.prepare(`SELECT ${MESSAGE_LIST_COLUMNS} FROM messages WHERE project = ? AND channel = ? AND kind = 'message' AND hops = 0 AND origin IN ('user', 'main') AND recalled_at IS NULL AND NOT EXISTS (SELECT 1 FROM event_deliveries ed WHERE ed.posted = messages.id) ORDER BY id DESC LIMIT ?`);
  const dialogueBeforeStmt = db.prepare(`SELECT ${MESSAGE_LIST_COLUMNS} FROM messages WHERE project = ? AND channel = ? AND kind = 'message' AND hops = 0 AND origin IN ('user', 'main') AND recalled_at IS NULL AND id < ? AND NOT EXISTS (SELECT 1 FROM event_deliveries ed WHERE ed.posted = messages.id) ORDER BY id DESC LIMIT ?`);
  const lastChannelUserStmt = db.prepare(`SELECT "from" FROM messages WHERE channel = ? AND kind = 'message' AND origin = 'user' AND "from" LIKE 'user:%' ORDER BY id DESC LIMIT 1`);
  const channelUsersStmt = db.prepare(`SELECT DISTINCT "from" FROM messages WHERE channel = ? AND kind = 'message' AND origin = 'user' AND "from" LIKE 'user:%'`);
  const uiVersionById = db.prepare('SELECT * FROM ui_versions WHERE user_id = ? AND id = ?');
  const uiDraftOf = db.prepare("SELECT * FROM ui_versions WHERE user_id = ? AND status = 'draft' LIMIT 1");
  const uiActiveOf = db.prepare("SELECT * FROM ui_versions WHERE user_id = ? AND status = 'published' AND active = 1 LIMIT 1");
  const uiPublishedOf = db.prepare("SELECT * FROM ui_versions WHERE user_id = ? AND status = 'published' ORDER BY version DESC");
  const uiRecentDiscardedOf = db.prepare("SELECT id, user_id, version, status, title, summary, created_by, created_at, discarded_at FROM ui_versions WHERE user_id = ? AND status = 'discarded' ORDER BY discarded_at DESC, rowid DESC LIMIT 10");
  const uiMaxVersionOf = db.prepare("SELECT COALESCE(MAX(version), 0) AS n FROM ui_versions WHERE user_id = ? AND status = 'published'");
  const uiInsertDraft = db.prepare("INSERT INTO ui_versions (id, user_id, version, status, title, summary, spec_json, active, created_by, created_at, updated_at, rev, published_at, discarded_at, source_project, source_channel, capability_msg_id) VALUES (?, ?, 0, 'draft', ?, ?, ?, 0, ?, ?, ?, 1, NULL, NULL, ?, ?, NULL)");
  const uiUpdateDraftInPlace = db.prepare("UPDATE ui_versions SET title = ?, summary = ?, spec_json = ?, created_by = ?, updated_at = ?, rev = COALESCE(rev, 1) + 1, source_project = COALESCE(?, source_project), source_channel = COALESCE(?, source_channel) WHERE user_id = ? AND id = ? AND status = 'draft' AND COALESCE(rev, 1) = ?");
  const uiSetCapabilityMsgId = db.prepare('UPDATE ui_versions SET capability_msg_id = ? WHERE user_id = ? AND id = ?');
  const uiCapInsert = db.prepare('INSERT INTO ui_capabilities (id, project, capability, scope, granted_by_msg_id, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)');
  const uiCapById = db.prepare('SELECT * FROM ui_capabilities WHERE id = ?');
  const uiCapActiveProject = db.prepare("SELECT * FROM ui_capabilities WHERE project = ? AND capability = ? AND scope = 'project' AND revoked_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1");
  const uiCapActiveOnce = db.prepare("SELECT * FROM ui_capabilities WHERE project = ? AND capability = ? AND scope = 'once' AND granted_by_msg_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1");
  const uiCapListActive = db.prepare('SELECT * FROM ui_capabilities WHERE project = ? AND revoked_at IS NULL ORDER BY created_at DESC, id DESC');
  const uiCapListAll = db.prepare('SELECT * FROM ui_capabilities WHERE project = ? ORDER BY created_at DESC, id DESC');
  const uiCapActiveForProjectOnly = db.prepare("SELECT DISTINCT capability FROM ui_capabilities WHERE project = ? AND scope = 'project' AND revoked_at IS NULL ORDER BY capability ASC");
  const uiCapActiveForDraft = db.prepare("SELECT DISTINCT capability FROM ui_capabilities WHERE project = ? AND revoked_at IS NULL AND (scope = 'project' OR (scope = 'once' AND granted_by_msg_id = ?)) ORDER BY capability ASC");
  const uiCapRevokeById = db.prepare('UPDATE ui_capabilities SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL');
  const uiCapRevokeByIdProject = db.prepare('UPDATE ui_capabilities SET revoked_at = ? WHERE id = ? AND project = ? AND revoked_at IS NULL');
  const uiCapApprovalInsert = db.prepare(
    'INSERT INTO ui_capability_approvals (id, user_id, project, channel, draft_version_id, msg_id, capabilities_json, decision, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)',
  );
  const uiCapApprovalById = db.prepare('SELECT * FROM ui_capability_approvals WHERE id = ?');
  const uiCapApprovalDecide = db.prepare(
    'UPDATE ui_capability_approvals SET decision = ?, decided_at = ? WHERE id = ? AND decided_at IS NULL',
  );
  const uiDiscardDraft = db.prepare("UPDATE ui_versions SET status = 'discarded', discarded_at = ?, spec_json = '{}' WHERE user_id = ? AND status = 'draft'");
  const uiDiscardDraftById = db.prepare("UPDATE ui_versions SET status = 'discarded', discarded_at = ?, spec_json = '{}' WHERE user_id = ? AND status = 'draft' AND id = ?");
  const uiDeactivateAll = db.prepare('UPDATE ui_versions SET active = 0 WHERE user_id = ? AND active = 1');
  const uiPublishDraftStmt = db.prepare("UPDATE ui_versions SET status = 'published', version = ?, active = 1, published_at = ? WHERE user_id = ? AND id = ? AND status = 'draft'");
  const uiActivateVersion = db.prepare("UPDATE ui_versions SET active = 1 WHERE user_id = ? AND id = ? AND status = 'published'");
  const uiDeleteVersionById = db.prepare("DELETE FROM ui_versions WHERE user_id = ? AND id = ? AND status = 'published' AND active = 0");
  const uiUserPrefOf = db.prepare('SELECT active_preset_id FROM ui_user_prefs WHERE user_id = ?');
  const uiUserPrefSet = db.prepare('INSERT INTO ui_user_prefs (user_id, active_preset_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET active_preset_id = excluded.active_preset_id, updated_at = excluded.updated_at');
  const specHasPreset = (spec: unknown, presetId: string | null | undefined): boolean => {
    if (!presetId || !spec || typeof spec !== 'object' || Array.isArray(spec)) return false;
    const presets = (spec as { presets?: unknown }).presets;
    if (!Array.isArray(presets)) return false;
    return presets.some(p => Boolean(p && typeof p === 'object' && !Array.isArray(p) && (p as { id?: unknown }).id === presetId));
  };
  const parseUiVersion = (raw: unknown): UiVersion => {
    const parsed = uiVersionSchema.parse(raw);
    const { spec_json, ...rest } = parsed;
    return { ...rest, spec: JSON.parse(spec_json) as unknown };
  };
  const reconcileActivePreset = (userId: string, now: string) => {
    const pref = uiUserPrefOf.get(userId) as { active_preset_id: string | null } | undefined;
    const stored = pref?.active_preset_id ?? null;
    if (!stored) return;
    const currentRaw = uiDraftOf.get(userId) ?? uiActiveOf.get(userId);
    const currentSpec = currentRaw ? parseUiVersion(currentRaw).spec : null;
    if (!specHasPreset(currentSpec, stored)) {
      uiUserPrefSet.run(userId, null, now);
    }
  };
  const parseUiCapabilityApproval = (raw: unknown): UiCapabilityApproval => {
    const parsed = uiCapabilityApprovalRowSchema.parse(raw);
    const { capabilities_json, ...rest } = parsed;
    return { ...rest, capabilities: z.array(z.string()).parse(JSON.parse(capabilities_json)) };
  };
  const resolveActiveUiCapabilities = (version: Pick<UiVersion, 'source_project' | 'capability_msg_id'> | null | undefined): string[] => {
    if (!version?.source_project) return [];
    const rows = version.capability_msg_id
      ? uiCapActiveForDraft.all(version.source_project, version.capability_msg_id)
      : uiCapActiveForProjectOnly.all(version.source_project);
    return rows.map(r => z.object({ capability: z.string() }).parse(r).capability);
  };
  const canvasById = db.prepare('SELECT * FROM canvases WHERE id = ?');
  const canvasGrantInsert = db.prepare(`
    INSERT INTO canvas_grants (id, user_id, project, channel, canvas_id, canvas_version, cmd, target, scope, args_hash, created_at, used_at, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `);
  const canvasGrantById = db.prepare('SELECT * FROM canvas_grants WHERE id = ?');
  const canvasGrantActiveVersion = db.prepare(`
    SELECT * FROM canvas_grants
    WHERE user_id = ? AND project = ? AND channel = ? AND canvas_id = ? AND canvas_version = ? AND cmd = ? AND target = ?
      AND scope = 'canvas_version' AND revoked_at IS NULL
    ORDER BY created_at DESC LIMIT 1
  `);
  const canvasGrantUnusedOnce = db.prepare(`
    SELECT * FROM canvas_grants
    WHERE user_id = ? AND project = ? AND channel = ? AND canvas_id = ? AND canvas_version = ? AND cmd = ? AND target = ?
      AND scope = 'once' AND args_hash = ? AND used_at IS NULL AND revoked_at IS NULL
    ORDER BY created_at ASC, id ASC
  `);
  const canvasGrantConsumeOnce = db.prepare(`
    UPDATE canvas_grants SET used_at = ?
    WHERE id = ? AND scope = 'once' AND used_at IS NULL AND revoked_at IS NULL
  `);
  const canvasGrantListAll = db.prepare(`
    SELECT * FROM canvas_grants WHERE user_id = ? AND canvas_id = ? ORDER BY created_at DESC, id DESC
  `);
  const canvasGrantListActive = db.prepare(`
    SELECT * FROM canvas_grants
    WHERE user_id = ? AND canvas_id = ? AND revoked_at IS NULL AND (scope = 'canvas_version' OR used_at IS NULL)
    ORDER BY created_at DESC, id DESC
  `);
  const canvasGrantListActiveForVersion = db.prepare(`
    SELECT * FROM canvas_grants
    WHERE user_id = ? AND canvas_id = ? AND canvas_version = ? AND revoked_at IS NULL AND (scope = 'canvas_version' OR used_at IS NULL)
    ORDER BY created_at DESC, id DESC
  `);
  const canvasGrantRevoke = db.prepare(`
    UPDATE canvas_grants SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL
  `);
  const canvasInsert = db.prepare('INSERT INTO canvases (id, project, channel, title, kind, current_version, pinned, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, ?)');
  const canvasUpdateCurrent = db.prepare('UPDATE canvases SET current_version = ?, title = ?, updated_at = ? WHERE id = ?');
  const canvasSetPinned = db.prepare('UPDATE canvases SET pinned = ?, updated_at = ? WHERE id = ?');
  const canvasVersionInsert = db.prepare('INSERT INTO canvas_versions (id, canvas_id, version, title, summary, html, data_sources_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const canvasVersionGet = db.prepare('SELECT * FROM canvas_versions WHERE canvas_id = ? AND version = ?');
  const canvasVersionMax = db.prepare('SELECT COALESCE(MAX(version), 0) AS n FROM canvas_versions WHERE canvas_id = ?');
  const canvasVersionsMetaOf = db.prepare('SELECT id, canvas_id, version, title, summary, data_sources_json, created_by, created_at FROM canvas_versions WHERE canvas_id = ? ORDER BY version DESC');
  const canvasListByChannel = db.prepare(`
    SELECT c.id, c.project, c.channel, c.title, c.kind, c.current_version, c.pinned, c.created_by, c.created_at, c.updated_at,
      (SELECT COUNT(*) FROM canvas_versions cv WHERE cv.canvas_id = c.id) AS version_count,
      COALESCE((SELECT cv.summary FROM canvas_versions cv WHERE cv.canvas_id = c.id AND cv.version = c.current_version), '') AS summary
    FROM canvases c
    WHERE c.project = ? AND c.channel = ?
    ORDER BY c.updated_at DESC, c.rowid DESC
  `);
  const canvasListPinnedByProject = db.prepare(`
    SELECT c.id, c.project, c.channel, c.title, c.kind, c.current_version, c.pinned, c.created_by, c.created_at, c.updated_at,
      (SELECT COUNT(*) FROM canvas_versions cv WHERE cv.canvas_id = c.id) AS version_count,
      COALESCE((SELECT cv.summary FROM canvas_versions cv WHERE cv.canvas_id = c.id AND cv.version = c.current_version), '') AS summary
    FROM canvases c
    WHERE c.project = ? AND c.pinned = 1
    ORDER BY c.updated_at DESC, c.rowid DESC
  `);
  const parseCanvasVersionMeta = (raw: unknown): CanvasVersionMeta => {
    const parsed = canvasVersionMetaSchema.parse(raw);
    const { data_sources_json, ...rest } = parsed;
    return { ...rest, data_sources: data_sources_json };
  };
  const readCanvasDetail = (canvasId: string, version?: number): CanvasDetail | null => {
    const rawCanvas = canvasById.get(canvasId);
    if (!rawCanvas) return null;
    const base = canvasRowSchema.parse(rawCanvas);
    const targetVersion = version ?? base.current_version;
    const rawVer = canvasVersionGet.get(canvasId, targetVersion);
    if (!rawVer) return null;
    const ver = canvasVersionFullSchema.parse(rawVer);
    const versions = canvasVersionsMetaOf.all(canvasId).map(parseCanvasVersionMeta);
    return {
      id: base.id,
      project: base.project,
      channel: base.channel,
      title: ver.title,
      kind: base.kind,
      current_version: base.current_version,
      pinned: base.pinned,
      version: ver.version,
      version_id: ver.id,
      summary: ver.summary,
      html: ver.html,
      data_sources: ver.data_sources_json,
      created_by: base.created_by,
      created_at: base.created_at,
      updated_at: base.updated_at,
      version_created_by: ver.created_by,
      version_created_at: ver.created_at,
      versions,
    };
  };
  const callListeners = new Set<(id: number) => void>();
  // 在事务里时等它提交（同步执行完）再通知；回滚了的，监听方重读时看不到结果，不会误报。
  const callFinished = (id: number) => { if (callListeners.size) queueMicrotask(() => { for (const listener of callListeners) listener(id); }); };

  function transaction<T>(fn: () => T): T {
    const nested = db.isTransaction;
    db.exec(nested ? 'SAVEPOINT octopus_nested' : 'BEGIN');
    try {
      const result = fn();
      db.exec(nested ? 'RELEASE octopus_nested' : 'COMMIT');
      return result;
    } catch (error) {
      db.exec(nested ? 'ROLLBACK TO octopus_nested; RELEASE octopus_nested' : 'ROLLBACK');
      bumpConfig();
      events.invalidateProjectSubscriptions();
      throw error;
    }
  }

  function listProjects(kind?: Project['kind']): Project[] {
    return (kind === undefined ? statements.allProjects.all() : statements.listProjects.all(kind)).map(project);
  }

  function channelApps(ch: string): Record<string, boolean> {
    return Object.fromEntries(statements.channelApps.all(ch).map(r => z.object({ app: z.string(), enabled: z.number() }).parse(r)).map(r => [r.app, r.enabled === 1]));
  }

  function getChannel(id: string): Channel | undefined {
    const r = statements.getChannel.get(id);
    return r && channel(r);
  }

  function getApp(name: string): App | undefined {
    const r = statements.getApp.get(name);
    return r && appSchema.parse(r);
  }

  function listAgents(ch: string): AgentRecord[] {
    return statements.listAgents.all(ch).map(agent);
  }

  function deleteChannel(id: string): { deleted: boolean; artifactFiles: string[] } {
    const existing = statements.getChannel.get(id);
    if (!existing) return { deleted: false, artifactFiles: [] };
    const candidateFiles = new Set<string>();
    const artifactFiles: string[] = [];
    const chatAddr = agentAddress('chat', id);
    const mainAddr = agentAddress('main', id);
    const hasTable = (name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
    transaction(() => {
      for (const r of db.prepare('SELECT file FROM artifacts WHERE channel = ?').all(id)) {
        const parsed = z.object({ file: z.string() }).safeParse(r);
        if (parsed.success) candidateFiles.add(parsed.data.file);
      }
      db.prepare('DELETE FROM channel_apps WHERE channel = ?').run(id);
      db.prepare('DELETE FROM channel_members WHERE channel = ?').run(id);
      db.prepare('DELETE FROM channel_reads WHERE channel = ?').run(id);
      statements.deleteRulesForChannel.run(id);
      if (hasTable('canvas_grants')) db.prepare('DELETE FROM canvas_grants WHERE channel = ?').run(id);
      db.prepare('DELETE FROM canvas_versions WHERE canvas_id IN (SELECT id FROM canvases WHERE channel = ?)').run(id);
      db.prepare('DELETE FROM canvases WHERE channel = ?').run(id);
      db.prepare('DELETE FROM schedules WHERE channel_id = ?').run(id);
      db.prepare('DELETE FROM agent_sleep WHERE address IN (SELECT address FROM agents WHERE channel = ?) OR address IN (?, ?)').run(id, chatAddr, mainAddr);
      db.prepare('DELETE FROM agent_provider_sessions WHERE agent IN (SELECT address FROM agents WHERE channel = ?) OR agent IN (?, ?)').run(id, chatAddr, mainAddr);
      db.prepare('DELETE FROM agent_turns WHERE address IN (SELECT address FROM agents WHERE channel = ?) OR address IN (?, ?)').run(id, chatAddr, mainAddr);
      db.prepare("DELETE FROM event_deliveries WHERE address IN (SELECT address FROM agents WHERE channel = ?) OR address IN (?, ?) OR subscription_id IN (SELECT id FROM project_event_subscriptions WHERE json_extract(config, '$.channel_id') = ?)").run(id, chatAddr, mainAddr, id);
      db.prepare("DELETE FROM project_event_subscriptions WHERE json_extract(config, '$.channel_id') = ?").run(id);
      db.prepare('DELETE FROM event_subscriptions WHERE owner IN (SELECT address FROM agents WHERE channel = ?) OR owner IN (?, ?)').run(id, chatAddr, mainAddr);
      db.prepare('DELETE FROM agents WHERE channel = ?').run(id);
      db.prepare('DELETE FROM artifacts WHERE channel = ?').run(id);
      db.prepare('DELETE FROM messages WHERE channel = ?').run(id);
      peerRuns.cancelChannel(id);
      db.prepare('DELETE FROM channels WHERE id = ?').run(id);
      for (const file of candidateFiles) {
        if (z.object({ n: z.number() }).parse(statements.countArtifactsByFile.get(file)).n === 0) artifactFiles.push(file);
      }
    });
    bumpConfig();
    events.invalidateProjectSubscriptions();
    return { deleted: true, artifactFiles };
  }

  return {
    nodeTokens,
    peerRuns,
    projectOptions(proj: string, app: string): App['config'] {
      const found = statements.getProjectOptions.get(proj, app);
      return found && typeof found.options_json === 'string' ? appSchema.shape.config.parse(found.options_json) : {};
    },
    setProjectOptions(proj: string, app: string, options: App['config']) {
      if (!statements.setProjectOptions.run(JSON.stringify(options), proj, app).changes) {
        throw new CmdError('INVALID_ARGUMENTS', '项目未选用此应用');
      }
      bumpConfig();
    },
    events,
    schedules: openSchedules(db),
    cardActions: openCardActions(db),
    providerSessions: openProviderSessions(db),
    nativeOpenAiHistory: {
      get(agent: string, provider: string, session: string) {
        const row = statements.getNativeOpenAiHistory.get(agent, provider, session);
        return row ? z.string().parse(row.messages) : undefined;
      },
      set(agent: string, provider: string, session: string, messages: string) {
        statements.setNativeOpenAiHistory.run(agent, provider, session, messages);
      },
      deleteByAgent(agent: string) { statements.deleteNativeOpenAiHistoryByAgent.run(agent); },
      deleteByProvider(provider: string) { statements.deleteNativeOpenAiHistoryByProvider.run(provider); },
    },
    instanceId,
    get configVersion() {
      return configVersion;
    },
    transaction,
    inTransaction: () => db.isTransaction,
    addProject({ id, name, kind, auto_run, created_by = 'admin', created_at }: Omit<Project, 'created_by'> & Partial<Pick<Project, 'created_by'>>) {
      statements.addProject.run(id, name, kind, auto_run ? 1 : 0, created_by, created_at);
    },
    deleteProject(id: string): { deleted: boolean; artifactFiles: string[] } {
      const existing = statements.getProject.get(id);
      if (!existing) return { deleted: false, artifactFiles: [] };
      const files = new Set<string>();
      const hasTable = (name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
      const runDelete = () => {
        const channels = statements.listChannels.all(id).map(channel);
        for (const ch of channels) {
          for (const f of deleteChannel(ch.id).artifactFiles) files.add(f);
        }
        const projectCandidates = new Set<string>();
        for (const r of db.prepare('SELECT file FROM artifacts WHERE project = ?').all(id)) {
          const parsed = z.object({ file: z.string() }).safeParse(r);
          if (parsed.success) projectCandidates.add(parsed.data.file);
        }
        db.prepare('DELETE FROM project_apps WHERE project = ?').run(id);
        if (hasTable('project_skills')) db.prepare('DELETE FROM project_skills WHERE project = ?').run(id);
        db.prepare('DELETE FROM rules WHERE project = ?').run(id);
        if (hasTable('canvas_grants')) db.prepare('DELETE FROM canvas_grants WHERE project = ?').run(id);
        db.prepare('DELETE FROM canvas_versions WHERE canvas_id IN (SELECT id FROM canvases WHERE project = ?)').run(id);
        db.prepare('DELETE FROM canvases WHERE project = ?').run(id);
        db.prepare('DELETE FROM artifacts WHERE project = ?').run(id);
        for (const file of projectCandidates) {
          if (z.object({ n: z.number() }).parse(statements.countArtifactsByFile.get(file)).n === 0) files.add(file);
        }
        db.prepare('DELETE FROM messages WHERE project = ?').run(id);
        db.prepare('DELETE FROM event_subscriptions WHERE owner = ?').run(id);
        db.prepare("DELETE FROM event_deliveries WHERE subscription_id IN (SELECT id FROM project_event_subscriptions WHERE owner = ? OR json_extract(config, '$.project_id') = ?)").run(id, id);
        db.prepare("DELETE FROM project_event_subscriptions WHERE owner = ? OR json_extract(config, '$.project_id') = ?").run(id, id);
        db.prepare('DELETE FROM projects WHERE id = ?').run(id);
      };
      transaction(runDelete);
      bumpConfig();
      events.invalidateProjectSubscriptions();
      return { deleted: true, artifactFiles: [...files] };
    },
    getProject(id: string): Project | undefined {
      const r = statements.getProject.get(id);
      return r && project(r);
    },
    listProjects,
    updateProject(id: string, change: Partial<Pick<Project, 'auto_run'>>) {
      updateByKey('projects', 'id', id, change);
    },
    projectApps(proj: string): string[] {
      return [...new Set([...DEFAULT_PROJECT_APPS, ...statements.projectApps.all(proj).map(r => z.object({ app: z.string() }).parse(r).app)])];
    },
    allProjectApps() {
      const grouped = new Map<string, { apps: string[]; disabled: string[]; options: Record<string, App['config']> }>();
      for (const raw of statements.allProjectApps.all()) {
        const r = raw as { project: string; app: string; enabled: number; options_json: string };
        let entry = grouped.get(r.project);
        if (!entry) {
          entry = { apps: [...DEFAULT_PROJECT_APPS], disabled: [], options: {} };
          grouped.set(r.project, entry);
        }
        if (!DEFAULT_PROJECT_APPS.includes(r.app)) entry.apps.push(r.app);
        if (!r.enabled) entry.disabled.push(r.app);
        if (r.options_json && r.options_json !== '{}') {
          const parsed = appSchema.shape.config.parse(r.options_json);
          if (Object.keys(parsed).length) entry.options[r.app] = parsed;
        }
      }
      return grouped;
    },
    setProjectApps(proj: string, picked: readonly string[]) {
      const apps = [...new Set([...DEFAULT_PROJECT_APPS, ...picked])];
      for (const { app } of statements.projectAppRows.all(proj).map(r => z.object({ app: z.string() }).parse(r))) if (!apps.includes(app)) statements.removeProjectApp.run(proj, app);
      for (const app of apps) statements.addProjectApp.run(proj, app);
      statements.deleteChannelOrphans.run(proj, proj);
      bumpConfig();
    },
    disabledApps(proj: string): string[] {
      return statements.projectAppRows.all(proj).map(r => z.object({ app: z.string(), enabled: z.number() }).parse(r)).filter(r => !r.enabled).map(r => r.app);
    },
    setDisabledApps(proj: string, disabled: readonly string[]) {
      for (const app of DEFAULT_PROJECT_APPS) statements.addProjectApp.run(proj, app);
      for (const { app } of statements.projectAppRows.all(proj).map(r => z.object({ app: z.string() }).parse(r))) statements.setProjectAppEnabled.run(disabled.includes(app) ? 0 : 1, proj, app);
      bumpConfig();
    },
    channelApps,
    allChannelApps() {
      const grouped = new Map<string, Record<string, boolean>>();
      for (const raw of statements.allChannelApps.all()) {
        const r = raw as { channel: string; app: string; enabled: number };
        let entry = grouped.get(r.channel);
        if (!entry) {
          entry = {};
          grouped.set(r.channel, entry);
        }
        entry[r.app] = r.enabled === 1;
      }
      return grouped;
    },
    setChannelApps(ch: string, apps: Record<string, boolean>) {
      statements.clearChannelApps.run(ch);
      for (const [app, enabled] of Object.entries(apps)) statements.addChannelApp.run(ch, app, enabled ? 1 : 0);
      bumpConfig();
    },
    appStates(proj: string, ch?: string | null): Map<string, boolean> {
      const states = new Map(statements.appStates.all(ch ?? null, proj).map(r => z.object({ app: z.string(), enabled: z.number() }).parse(r)).map(r => [r.app, r.enabled === 1]));
      const missing = DEFAULT_PROJECT_APPS.filter(app => !states.has(app));
      if (missing.length) {
        const overrides = ch == null ? undefined : channelApps(ch);
        for (const app of missing) {
          const globalOn = getApp(app)?.enabled ?? true;
          states.set(app, globalOn && (overrides?.[app] ?? true));
        }
      }
      return states;
    },
    appProjects(app: string): string[] {
      if (DEFAULT_PROJECT_APPS.includes(app)) return listProjects().map(p => p.id);
      return statements.appProjects.all(app).map(r => z.object({ project: z.string() }).parse(r).project);
    },
    getUser(id: string): User | undefined {
      const r = statements.getUser.get(id);
      return r && user(r);
    },
    getUserByAccount(account: string): User | undefined {
      const r = statements.getUserByAccount.get(account.trim().toLowerCase());
      return r && user(r);
    },
    getUserByCaller(caller: string): User | undefined {
      const account = userAccountOf(caller);
      if (!account) return undefined;
      const r = statements.getUserByAccount.get(account.trim().toLowerCase());
      return r && user(r);
    },
    listUsersByExternalId(provider: string, externalId: string): User[] {
      return statements.usersByExternalId.all(provider.trim().toLowerCase(), externalId.trim()).map(user);
    },
    getUserByExternalId(provider: string, externalId: string): User | undefined {
      const rows = statements.usersByExternalId.all(provider.trim().toLowerCase(), externalId.trim()).map(user);
      if (rows.length > 1) {
        console.error('外部账号映射存在多条冲突记录，已按未映射处理');
        return undefined;
      }
      return rows[0];
    },
    listUsers(): User[] {
      return statements.listUsers.all().map(user);
    },
    addUser(input: Omit<User, 'last_login_at'> & { last_login_at?: string | null }): User {
      return user(statements.addUser.get(
        input.id,
        input.account,
        input.display_name,
        input.role,
        input.password_hash,
        input.status,
        JSON.stringify(input.external_ids),
        input.created_at,
        input.updated_at,
        input.last_login_at ?? null,
      ));
    },
    updateUser(id: string, change: Partial<Pick<User, 'display_name' | 'role' | 'password_hash' | 'status' | 'external_ids' | 'updated_at' | 'last_login_at'>>): User | undefined {
      if (Object.keys(change).length) updateByKey('users', 'id', id, change);
      const r = statements.getUser.get(id);
      return r && user(r);
    },
    activeOwnerCount(): number {
      return z.object({ n: z.number() }).parse(statements.activeOwnerCount.get()).n;
    },
    isOwner(caller: string): boolean {
      const account = userAccountOf(caller);
      if (!account) return false;
      const r = statements.getUserByAccount.get(account.trim().toLowerCase());
      if (!r) return false;
      const found = user(r);
      return found.status === 'active' && found.role === 'owner';
    },
    isOwnerId(userId: string): boolean {
      if (userId === RESTRICTED_TRIGGERER) return false;
      const normalized = userId.startsWith('user:') ? userId.slice(5) : userId;
      if (!normalized || normalized === RESTRICTED_TRIGGERER) return false;
      const r = statements.getUser.get(normalized) ?? statements.getUserByAccount.get(normalized.trim().toLowerCase());
      if (!r) return false;
      const found = user(r);
      return found.status === 'active' && found.role === 'owner';
    },
    isActiveUser(caller: string): boolean {
      const account = userAccountOf(caller);
      if (!account) return false;
      const r = statements.getUserByAccount.get(account.trim().toLowerCase());
      if (!r) return false;
      return user(r).status === 'active';
    },
    addChannelMember(ch: string, userId: string, addedBy: string, addedAt: string): boolean {
      return Number(statements.addChannelMember.run(ch, userId, addedBy, addedAt).changes) > 0;
    },
    removeChannelMember(ch: string, userId: string): boolean {
      return Number(statements.removeChannelMember.run(ch, userId).changes) > 0;
    },
    isChannelMember(ch: string, userId: string): boolean {
      return statements.isChannelMember.get(ch, userId) !== undefined;
    },
    listChannelMembers(ch: string): ChannelMemberDetail[] {
      return statements.listChannelMembers.all(ch).map(channelMemberDetail);
    },
    listProjectMembers(projectId: string, allowedChannelIds?: ReadonlySet<string>): { members: ProjectMemberView[]; channels: ProjectChannelSummary[] } {
      const rawProj = statements.getProject.get(projectId);
      if (!rawProj) return { members: [], channels: [] };
      const proj = project(rawProj);
      const projectChannels = statements.listChannels.all(projectId)
        .map(channel)
        .filter(ch => allowedChannelIds === undefined || allowedChannelIds.has(ch.id));
      const byUserId = new Map<string, ProjectMemberView>();
      const channels: ProjectChannelSummary[] = [];
      for (const ch of projectChannels) {
        const chMembers = statements.listChannelMembers.all(ch.id).map(channelMemberDetail);
        channels.push({
          id: ch.id,
          name: ch.name,
          is_default: ch.is_default,
          archived_at: ch.archived_at,
          trigger_mode: ch.trigger_mode,
          member_count: chMembers.length,
          member_ids: chMembers.map(m => m.user_id),
        });
        for (const m of chMembers) {
          let entry = byUserId.get(m.user_id);
          if (!entry) {
            entry = {
              user_id: m.user_id,
              account: m.account,
              display_name: m.display_name,
              role: m.role,
              status: m.status,
              is_creator: m.user_id === proj.created_by,
              channels: [],
            };
            byUserId.set(m.user_id, entry);
          }
          entry.channels.push({ id: ch.id, name: ch.name });
        }
      }
      if (proj.created_by && !byUserId.has(proj.created_by)) {
        const rawCreator = statements.getUser.get(proj.created_by);
        if (rawCreator) {
          const creator = user(rawCreator);
          byUserId.set(creator.id, {
            user_id: creator.id,
            account: creator.account,
            display_name: creator.display_name,
            role: creator.role,
            status: creator.status,
            is_creator: true,
            channels: [],
          });
        }
      }
      const statusRank = (s: UserStatus) => (s === 'active' ? 0 : 1);
      const roleRank = (m: ProjectMemberView) => (m.is_creator ? 0 : m.role === 'owner' ? 1 : 2);
      const members = [...byUserId.values()].sort((a, b) =>
        statusRank(a.status) - statusRank(b.status)
        || roleRank(a) - roleRank(b)
        || a.account.localeCompare(b.account),
      );
      return { members, channels };
    },
    channelMemberCount(ch: string): number {
      return z.object({ n: z.number() }).parse(statements.channelMemberCount.get(ch)).n;
    },
    allChannelMemberCounts(): Map<string, number> {
      const counts = new Map<string, number>();
      for (const raw of statements.allChannelMemberCounts.all()) {
        const r = raw as { channel: string; n: number };
        counts.set(r.channel, r.n);
      }
      return counts;
    },
    userChannelIds(userId: string): Set<string> {
      return new Set(statements.userChannelIds.all(userId).map(r => (r as { channel: string }).channel));
    },
    canUserReadChannel(caller: string, chId: string): boolean {
      const account = userAccountOf(caller);
      if (!account) return false;
      const rawUser = statements.getUserByAccount.get(account.trim().toLowerCase());
      if (!rawUser) return false;
      const foundUser = user(rawUser);
      if (foundUser.status !== 'active') return false;
      const foundChannel = getChannel(chId);
      if (!foundChannel) return false;
      if (foundUser.role === 'owner') return true;
      const proj = statements.getProject.get(foundChannel.project);
      if (proj && project(proj).kind === 'internal') return false;
      return statements.isChannelMember.get(chId, foundUser.id) !== undefined;
    },
    canUserSeeProject(caller: string, projId: string): boolean {
      const account = userAccountOf(caller);
      if (!account) return false;
      const rawUser = statements.getUserByAccount.get(account.trim().toLowerCase());
      if (!rawUser) return false;
      const foundUser = user(rawUser);
      if (foundUser.status !== 'active') return false;
      const rawProj = statements.getProject.get(projId);
      if (!rawProj) return false;
      const foundProj = project(rawProj);
      if (foundUser.role === 'owner') return true;
      if (foundProj.kind === 'internal') return false;
      if (foundProj.created_by === foundUser.id) return true;
      return statements.userInProject.get(foundUser.id, projId) !== undefined;
    },
    addRule({
      scope, project: proj, cmd, target_id,
      grantee_type = 'owner', grantee_id = null, app = null, created_by = null, expires_at = null, source = 'approval',
      created_from, created_at,
    }: NewRuleInput): Rule {
      const normalizedExpiresAt = normalizeExpiresAt(expires_at);
      return rule(statements.addRule.get(
        scope, proj, cmd, target_id, grantee_type, grantee_id, app, created_by, normalizedExpiresAt, source, created_from, created_at,
      ));
    },
    matchRule(proj: string | null, cmd: string, target: string | null, opts?: RuleMatchOptions): Rule | undefined {
      const mode = opts?.granteeType ?? 'owner';
      const nowIso = opts?.nowIso ?? new Date().toISOString();
      if (mode === 'member' && (opts?.userId === RESTRICTED_TRIGGERER || opts?.ownerOnly)) return undefined;
      const reqApp = normalizeRuleApp(opts?.app);
      const reqAppRec = reqApp ? statements.getApp.get(reqApp) as { kind?: string } | undefined : undefined;
      const reqIsCustomApp = Boolean(reqAppRec && reqAppRec.kind !== 'builtin');
      const all = statements.listRules.all().map(rule);
      for (const r of all) {
        if (isRuleExpired(r.expires_at, nowIso)) continue;
        if (r.scope !== 'all' && (proj === null || r.project !== proj)) continue;
        const ruleApp = normalizeRuleApp(r.app);
        const appMatches = ruleAppMatches(ruleApp, reqApp, { ruleTargetId: r.target_id, isCustomApp: reqIsCustomApp });
        if (mode === 'owner') {
          if (r.grantee_type !== 'owner') continue;
          const cmdMatch = r.cmd === cmd
            || (r.cmd === '*' && ruleApp !== null && ruleApp !== '*' && appMatches)
            || (r.cmd === '*:read' && ruleApp !== null && ruleApp !== '*' && appMatches && opts?.isReadOnly === true);
          if (!cmdMatch) continue;
          if (r.cmd === cmd && ruleApp !== null && reqApp !== null && !appMatches) continue;
          if (r.target_id !== null) {
            if (target === null || r.target_id !== target) continue;
          } else if (r.cmd === cmd && target !== null) {
            continue;
          }
          return r;
        }
        // Member path: NEVER matches owner rules!
        if (!matchesMemberRuleScope(r, { project: proj, userId: opts?.userId, channelId: opts?.channelId, nowIso })) continue;
        const dynamicMatch = matchesDynamicWildcardRule(r, reqApp, { isReadOnly: opts?.isReadOnly === true });
        const cmdMatch = dynamicMatch
          || r.cmd === cmd
          || (r.cmd === '*' && ruleApp !== null && ruleApp !== '*' && appMatches)
          || (r.cmd === '*:read' && ruleApp !== null && ruleApp !== '*' && appMatches && opts?.isReadOnly === true);
        if (!cmdMatch) continue;
        if (!dynamicMatch && r.cmd === cmd && ruleApp !== null && reqApp !== null && !appMatches) continue;
        if (r.target_id !== null) {
          if (target === null || r.target_id !== target) continue;
        } else if (!dynamicMatch && r.cmd === cmd && r.source !== 'pregrant' && target !== null && target.startsWith('app:') && ruleApp !== 'peer') {
          continue;
        }
        return r;
      }
      return undefined;
    },
    listRules(): Rule[] {
      return statements.listRules.all().map(rule);
    },
    listRulesForUser(userId: string, channelIds?: ReadonlySet<string>): Rule[] {
      const chSet = channelIds ?? new Set(statements.userChannelIds.all(userId).map(r => (r as { channel: string }).channel));
      return statements.listRules.all().map(rule).filter(r =>
        (r.grantee_type === 'user' && r.grantee_id === userId)
        || (r.grantee_type === 'channel' && r.grantee_id !== null && chSet.has(r.grantee_id)),
      );
    },
    deleteRule(id: number): boolean {
      return Number(statements.deleteRule.run(id).changes) > 0;
    },
    touchRule(id: number, at: string) {
      statements.touchRule.run(at, id);
    },
    deleteRulesFor(target_id: string, cmd?: string): number {
      return Number((cmd === undefined ? statements.deleteRulesFor.run(target_id) : statements.deleteRulesForTargetCmd.run(target_id, cmd)).changes);
    },
    addCredential(c: NewCredential) {
      statements.addCredential.run(c.id, c.name, c.type, JSON.stringify(c.fields),
        c.version, c.has_secret ? 1 : 0, JSON.stringify(c.header_names), c.status, Date.parse(c.created_at), Date.parse(c.updated_at), c.last_used_at === null ? null : Date.parse(c.last_used_at),
        c.refresh_status ?? null, c.refresh_error ?? null, c.token_expires_at ?? null, c.refreshed_at ?? null);
      bumpConfig();
    },
    getCredential(id: string): Credential | undefined {
      const r = statements.getCredential.get(id);
      return r && credential(r);
    },
    credentialByName(name: string): Credential | undefined {
      const r = statements.credentialByName.get(name);
      return r && credential(r);
    },
    listCredentials(): Credential[] {
      return statements.listCredentials.all().map(credential);
    },
    updateCredential(id: string, change: CredentialChange) {
      updateByKey('credentials', 'id', id, change, { parseDates: true, bump: true });
    },
    updateCredentialRefreshState(id: string, expectedVersion: number, state: CredentialRefreshState): boolean {
      const result = statements.updateCredentialRefreshState.run(
        state.refresh_status,
        state.refresh_error,
        state.token_expires_at,
        state.refreshed_at,
        id,
        expectedVersion,
      );
      return Number(result.changes) > 0;
    },
    updateCredentialStatusIfVersion(
      id: string,
      expectedVersion: number,
      patch: { status?: CredentialStatus; last_used_at?: string | null },
    ): boolean {
      const entries = Object.entries(patch).filter(([, v]) => v !== undefined)
        .map(([c, v]): [string, SQLInputValue] => [c, encodeColumn(c, v, true)]);
      if (entries.length === 0) return false;
      const result = cachedStmt(
        `UPDATE credentials SET ${entries.map(([c]) => `${quote(c)} = ?`).join(', ')} WHERE "id" = ? AND "version" = ?`,
      ).run(...entries.map(([, v]) => v), id, expectedVersion);
      const changed = Number(result.changes) > 0;
      if (changed && patch.status !== undefined) bumpConfig();
      return changed;
    },
    deleteCredential(id: string) {
      statements.deleteCredential.run(id);
      bumpConfig();
    },
    disabledBrowserEngines(): Set<string> {
      return new Set(statements.disabledBrowserEngines.all().map(r => z.object({ id: z.string() }).parse(r).id));
    },
    isBrowserEngineDisabled(id: string): boolean {
      return statements.browserEngineDisabled.get(id) !== undefined;
    },
    setBrowserEngineEnabled(id: string, enabled: boolean) {
      (enabled ? statements.enableBrowserEngine : statements.disableBrowserEngine).run(id);
      bumpConfig();
    },
    addChannel(
      { id, project: proj, name, created_at, source, is_default, archived_at = null, pinned_at = null, trigger_mode = 'normal' }: Omit<Channel, 'is_default' | 'archived_at' | 'pinned_at' | 'trigger_mode'> & Partial<Pick<Channel, 'is_default' | 'archived_at' | 'pinned_at' | 'trigger_mode'>>,
      creatorUserId?: string,
    ) {
      statements.ensureProject.run(proj, proj, created_at);
      const isDefault = is_default ?? (name === 'default');
      statements.addChannel.run(id, proj, name, created_at, source ? JSON.stringify(source) : null, isDefault ? 1 : 0, archived_at, pinned_at, trigger_mode);
      const initialMember = creatorUserId ?? (statements.getProject.get(proj) ? project(statements.getProject.get(proj)).created_by : 'admin');
      statements.addChannelMember.run(id, initialMember || 'admin', 'system', created_at);
    },
    updateChannel(id: string, change: { name?: string; archived_at?: number | null; pinned_at?: number | null; trigger_mode?: ChannelTriggerMode }): Channel | undefined {
      if (Object.keys(change).length) updateByKey('channels', 'id', id, change, { bump: true });
      return getChannel(id);
    },
    getChannel,
    listChannels(proj?: string): Channel[] {
      return (proj === undefined ? statements.allChannels.all() : statements.listChannels.all(proj)).map(channel);
    },
    deleteChannel,
    addArtifact({ ref, file, project: proj, channel: ch, name, size, saved_by, saved_at, source = 'agent', mime = null, message_id = null }: Omit<Artifact, 'source' | 'mime' | 'message_id'> & Partial<Pick<Artifact, 'source' | 'mime' | 'message_id'>>) {
      statements.addArtifact.run(ref, file, proj, ch, name, size, saved_by, saved_at, source, mime, message_id);
    },
    channelArtifacts(proj: string, ch: string): Artifact[] {
      return statements.channelArtifacts.all(proj, ch).map(artifact);
    },
    channelLinkMessages(proj: string, ch: string): Row[] {
      return statements.channelLinkMessages.all(proj, ch).map(row);
    },
    bindArtifact(ref: string, messageId: number) {
      statements.bindArtifact.run(messageId, ref);
    },
    getArtifact(ref: string): Artifact | undefined {
      const r = statements.getArtifact.get(ref);
      return r && artifact(r);
    },
    listArtifacts(proj: string, { limit, offset }: { limit: number; offset: number }): { rows: Artifact[]; total: number } {
      const total = z.object({ n: z.number() }).parse(statements.countArtifacts.get(proj)).n;
      return { rows: statements.listArtifacts.all(proj, limit, offset).map(artifact), total };
    },
    deleteArtifact(ref: string) {
      statements.deleteArtifact.run(ref);
    },
    countArtifactsByFile(file: string): number {
      return z.object({ n: z.number() }).parse(statements.countArtifactsByFile.get(file)).n;
    },
    insert(fields: NewRow): Row {
      const { pause, attachments, ui, ui_answer, ui_response, canvas, mentions, ...message } = fields;
      const values: Partial<Record<string, SQLInputValue>> = {
        ...message,
        attachments: attachments ? JSON.stringify(attachments) : null,
        pause: pause ? JSON.stringify(pause) : null,
        ui: ui ? JSON.stringify(ui) : null,
        ui_answer: ui_answer ? JSON.stringify(ui_answer) : null,
        ui_response: ui_response ? JSON.stringify(ui_response) : null,
        canvas: canvas ? JSON.stringify(canvas) : null,
        mentions: mentions ? JSON.stringify(mentions) : null,
      };
      return row(statements.insert.get(...COLUMNS.map(c => values[c] ?? null)));
    },
    recentChannelBackground(ch: string, excludeIds: ReadonlySet<number>, limit = 20): Row[] {
      const lastMain = db.prepare(`SELECT MAX(id) AS id FROM messages WHERE channel = ? AND kind = 'message' AND hops = 0 AND origin = 'main'`).get(ch) as { id: number | null } | undefined;
      const afterId = lastMain?.id ?? 0;
      const rows = cachedStmt(`SELECT ${MESSAGE_LIST_COLUMNS} FROM messages WHERE channel = ? AND kind = 'message' AND hops = 0 AND origin = 'user' AND "to" = 'channel' AND status = 'done' AND recalled_at IS NULL AND id > ? ORDER BY id DESC LIMIT ?`).all(ch, afterId, limit).map(row);
      return rows.filter(r => !excludeIds.has(r.id)).reverse();
    },
    recallMessage(id: number, recalledBy: string, at = new Date().toISOString()): Row {
      return transaction(() => {
        const updated = statements.recallMessage.get(at, recalledBy, id);
        if (!updated) throw new Error(`消息不存在：${id}`);
        statements.unbindMessageArtifacts.run(id);
        return row(updated);
      });
    },
    update(id: number, change: Change) {
      updateByKey('messages', 'id', id, change);
    },
    answerUi(id: number, answer: UiAnswer): boolean {
      const done = statements.answerUi.run(JSON.stringify(answer), id);
      return Number(done.changes) > 0;
    },
    finishCall(id: number, change: Change) {
      const done = updateByKey('messages', 'id', id, change, { extraWhere: "state <> 'result'" });
      if (done.changes && change.outcome) callFinished(id);
    },
    get(id: number): Row | undefined {
      const r = statements.get.get(id);
      return r && row(r);
    },
    chain(chain_id: string): Row[] {
      return statements.chain.all(chain_id).map(row);
    },
    chainCause(chain_id: string): number | null {
      const r = statements.chainCause.get(chain_id);
      return r ? z.object({ id: z.number() }).parse(r).id : null;
    },
    inbox(to: string, limit = -1): Row[] {
      return statements.inbox.all(to, limit).map(row);
    },
    inboxCounts(): Map<string, number> {
      const counts = new Map<string, number>();
      for (const raw of statements.inboxCounts.all()) {
        const r = raw as { to: string; n: number };
        counts.set(r.to, r.n);
      }
      return counts;
    },
    claimed(to: string, limit = -1): Row[] {
      return statements.claimed.all(to, limit).map(row);
    },
    pendingRecipients(): { to: string; fromUser: boolean }[] {
      return statements.pendingRecipients.all().map(r => {
        const { to, from_user } = r as { to: string; from_user: number };
        return { to, fromUser: from_user === 1 };
      });
    },
    closeInbox(to: string) {
      statements.closeInbox.run(to);
    },
    addAgent({ address, channel: ch, role, session_id, model, grants, targets, failures, retries, paused_report, created_at, stopped_at, sweep_failed_at }: Omit<AgentRecord, 'pause_code' | 'pause_message' | 'unhandled_count' | 'emergency_locked' | 'sweep_failed_reason'>) {
      statements.addAgent.run(address, ch, role, session_id, model, JSON.stringify(grants), JSON.stringify(targets), failures, retries, paused_report, created_at, stopped_at, sweep_failed_at);
    },
    getAgent(address: string): AgentRecord | undefined {
      const r = statements.getAgent.get(address);
      return r && agent(r);
    },
    listAgents,
    allAgents(): AgentRecord[] {
      return statements.allAgents.all().map(agent);
    },
    activeSleepers(): Map<string, string> {
      const map = new Map<string, string>();
      for (const raw of statements.activeSleepers.all()) {
        const r = raw as { address: string; until: string };
        map.set(r.address, r.until);
      }
      return map;
    },
    updateAgent(address: string, change: AgentChange) {
      updateByKey('agents', 'address', address, change);
    },
    revokeTarget(target_id: string, scope?: { channel?: string; project?: string }) {
      const found = statements.agentsWithTarget.all(`%"${target_id}"%`).map(agent).filter(a => a.targets.includes(target_id)
        && (scope?.channel === undefined || a.channel === scope.channel)
        && (scope?.project === undefined || getChannel(a.channel)?.project === scope.project));
      for (const a of found) updateByKey('agents', 'address', a.address, { targets: a.targets.filter(t => t !== target_id) });
    },
    setSleep(address: string, until: string, settledIds: readonly number[] | null = null, context?: SleepContext) {
      statements.setSleep.run(
        address,
        until,
        settledIds === null ? null : JSON.stringify(settledIds),
        context?.chain_id ?? null,
        context?.peer_run_id ?? null,
        context?.triggered_by ?? null,
      );
    },
    clearSleep(address: string) {
      statements.clearSleep.run(address);
    },
    sleepOf(address: string): string | undefined {
      const r = statements.sleepOf.get(address);
      return r && z.object({ until: z.string() }).parse(r).until;
    },
    sleepSettledIds(address: string): number[] | null | undefined {
      const r = statements.sleepSettledIds.get(address);
      if (!r) return undefined;
      const raw = z.object({ settled_ids: z.string().nullable() }).parse(r).settled_ids;
      return raw === null ? null : z.array(z.number()).parse(JSON.parse(raw));
    },
    sleepContext(address: string): { chain_id: string | null; peer_run_id: string | null } | undefined {
      const r = statements.sleepContext.get(address);
      if (!r) return undefined;
      return z.object({ chain_id: z.string().nullable(), peer_run_id: z.string().nullable() }).parse(r);
    },
    sleepTriggeredBy(address: string): string | null | undefined {
      const r = statements.sleepContext.get(address);
      if (!r) return undefined;
      return z.object({ triggered_by: z.string().nullable().optional().transform(v => v ?? null) }).parse(r).triggered_by;
    },
    sleepWokenBy(address: string): number | null | undefined {
      const r = statements.sleepWokenBy.get(address);
      return r && z.object({ woken_by: z.number().nullable() }).parse(r).woken_by;
    },
    markSleepWoken(address: string, t: number) {
      statements.markSleepWoken.run(t, address);
    },
    sleepers(): Sleep[] {
      return statements.sleepers.all().map(r => z.object({ address: z.string(), until: z.string() }).parse(r));
    },
    markRead(reader: string, ch: string, id: number): number {
      statements.markRead.run(reader, ch, id);
      return z.object({ last_read: z.number() }).parse(statements.lastRead.get(reader, ch)).last_read;
    },
    unread(reader: string, { project: proj, id }: Channel): number {
      return z.object({ n: z.number() }).parse(statements.unread.get(proj, id, reader, reader, id)).n;
    },
    unreadByChannel(reader: string): Map<string, number> {
      const rows = z.array(z.object({ channel: z.string(), n: z.number() })).parse(statements.unreadByChannel.all(reader, reader));
      return new Map(rows.map(r => [r.channel, r.n]));
    },
    sleepUntil(address: string): string | undefined {
      const r = statements.sleepUntil.get(address);
      return r && z.object({ until: z.string() }).parse(r).until;
    },
    requeue(claimedBefore: string) {
      statements.requeue.run(claimedBefore);
    },
    findCall(from: string, cmd: string, request_id: string): Row | undefined {
      const r = statements.findCall.get(from, cmd, request_id);
      return r && row(r);
    },
    abandonCalls(at: string, readOnly: (cmd: string) => boolean, caller?: string) {
      const rows = (caller === undefined ? statements.executingCalls.all() : statements.executingCallsOf.all(caller)).map(row);
      for (const { id, cmd } of rows) {
        if (!readOnly(cmd ?? '')) statements.abandonCall.run('uncertain', at, id);
        else if (caller === undefined) statements.abandonCall.run('failed', at, id);
        else continue;
        callFinished(id);
      }
    },
    getMeta(key: string): string | undefined {
      const r = statements.getMeta.get(key);
      return r && z.object({ value: z.string() }).parse(r).value;
    },
    setMeta(key: string, value: string) {
      statements.setMeta.run(key, value);
    },
    listDesiredManagedConnectors: readDesiredManagedConnectors,
    setManagedConnectorDesired(name: string, desired: boolean) {
      const trimmed = name.trim();
      if (!trimmed) return;
      const next = new Set(readDesiredManagedConnectors());
      if (desired) next.add(trimmed);
      else next.delete(trimmed);
      statements.setMeta.run(MANAGED_CONNECTORS_DESIRED_KEY, JSON.stringify([...next].sort()));
    },
    onCallFinished(listener: (id: number) => void) {
      callListeners.add(listener);
    },
    addConnector(e: Connector) {
      statements.addConnector.run(e.name, e.protocol, e.spec, JSON.stringify(e.options_schema), e.version, e.description, Date.parse(e.created_at), Date.parse(e.updated_at), Date.parse(e.read_at));
      bumpConfig();
    },
    getConnector(name: string): Connector | undefined {
      const r = statements.getConnector.get(name);
      return r && connectorSchema.parse(r);
    },
    listConnectors(): Connector[] {
      return statements.listConnectors.all().map(r => connectorSchema.parse(r));
    },
    updateConnector(name: string, change: Partial<Pick<Connector, 'spec' | 'protocol' | 'options_schema' | 'version' | 'description' | 'updated_at' | 'read_at'>>) {
      updateByKey('connectors', 'name', name, change, { parseDates: true, bump: true });
    },
    deleteConnector(name: string) {
      statements.deleteConnectorCmds.run(name);
      statements.deleteConnector.run(name);
      bumpConfig();
    },
    listConnectorCmds(program: string): ConnectorCmd[] {
      return statements.listConnectorCmds.all(program).map(r => connectorCmdSchema.parse(r));
    },
    getConnectorCmd(name: string): ConnectorCmd | undefined {
      const r = statements.getConnectorCmd.get(name);
      return r && connectorCmdSchema.parse(r);
    },
    putConnectorCmd(c: PutConnectorCmdInput) {
      statements.putConnectorCmd.run(c.name, c.connector, c.description, JSON.stringify(c.input_schema), c.op, c.read_only ? 1 : 0, c.supported ? 1 : 0, c.canvas_readable ? 1 : 0, c.timeout_ms ?? null);
      bumpConfig();
    },
    deleteConnectorCmd(name: string) {
      statements.deleteConnectorCmd.run(name);
      statements.deleteCmdSwitches.run(name);
      bumpConfig();
    },
    addApp(s: NewApp) {
      statements.addApp.run(s.name, s.kind, s.connector, s.credential, JSON.stringify(s.config), s.description ?? '', s.enabled === false ? 0 : 1, Date.parse(s.created_at), Date.parse(s.updated_at));
      bumpConfig();
    },
    getApp,
    listApps(): App[] {
      return statements.listApps.all().map(r => appSchema.parse(r));
    },
    updateApp(name: string, change: Partial<Pick<App, 'credential' | 'config' | 'description' | 'updated_at' | 'enabled'>>) {
      updateByKey('apps', 'name', name, change, { parseDates: true, bump: true });
    },
    deleteApp(name: string) {
      events.removeApp(name);
      statements.deleteAppCmds.run(name);
      statements.deleteAppProjects.run(name);
      statements.deleteAppChannels.run(name);
      statements.deleteApp.run(name);
      bumpConfig();
    },
    listAppCmds(app: string): AppCmd[] {
      return statements.listAppCmds.all(app).map(r => appCmdSchema.parse(r));
    },
    setAppCmds(app: string, cmds: readonly AppCmd[]) {
      statements.deleteAppCmds.run(app);
      for (const { cmd, enabled } of cmds) statements.addAppCmd.run(app, cmd, enabled ? 1 : 0);
      bumpConfig();
    },
    deleteRulesForCmd(cmd: string): number {
      return Number(statements.deleteRulesForCmd.run(cmd).changes);
    },
    waitingCalls(): Row[] {
      return statements.waitingCalls.all().map(row);
    },
    uncertainCalls(caller: string, after: string | null): Row[] {
      return statements.uncertainCalls.all(caller, after ?? '').map(row);
    },
    addTurn({ address, message_ids, started_at, triggered_by = null }: Pick<Turn, 'address' | 'message_ids' | 'started_at'> & { triggered_by?: string | null }): Turn {
      return turn(statements.addTurn.get(address, JSON.stringify(message_ids), started_at, triggered_by));
    },
    openTurn(address: string): Turn | undefined {
      const r = statements.openTurn.get(address);
      return r && turn(r);
    },
    openTurns(): Turn[] {
      return statements.openTurns.all().map(turn);
    },
    lastTurn(address: string, outcome?: NonNullable<Turn['outcome']>): Turn | undefined {
      const r = outcome === undefined ? statements.lastTurn.get(address) : statements.lastTurnWith.get(address, outcome);
      return r && turn(r);
    },
    turnsSinceCompleted(address: string): Turn[] {
      return statements.turnsSinceCompleted.all(address, address).map(turn);
    },
    setTurnMeta(id: number, meta: { provider_id: string | null; model: string | null; effort: string | null }) {
      statements.setTurnMeta.run(meta.provider_id, meta.model, meta.effort, id);
    },
    markReady(id: number, at: string) {
      statements.markReady.run(at, id);
    },
    markFirstDelta(id: number, at: string) {
      statements.markFirstDelta.run(at, id);
    },
    markFirstCall(id: number, at: string) {
      statements.markFirstCall.run(at, id);
    },
    updateTurnMessages(id: number, message_ids: readonly number[]) {
      statements.updateTurnMessages.run(JSON.stringify(message_ids), id);
    },
    finishTurn(id: number, { finished_at, outcome, usage, error }: TurnEnd): boolean {
      return Number(statements.finishTurn.run(finished_at, outcome, usage, error, id).changes) > 0;
    },
    chainStats(chain_id: string, prefilteredRows?: readonly Row[]): ChainStats {
      const chainRows = prefilteredRows ?? statements.chain.all(chain_id).map(row);
      const msgIds = new Set(chainRows.map(r => r.id));
      const addresses = new Set<string>();
      const channels = new Set<string>();
      let minCreatedAt: string | null = null;
      for (const r of chainRows) {
        if (minCreatedAt === null || r.created_at < minCreatedAt) minCreatedAt = r.created_at;
        if (r.channel) channels.add(r.channel);
        if (r.from && !r.from.startsWith('user:') && r.from !== 'daemon' && r.from !== 'system') addresses.add(r.from);
        if (r.to && !r.to.startsWith('user:') && r.to !== 'daemon' && r.to !== 'system' && r.to !== 'channel' && !r.to.startsWith('channel:')) addresses.add(r.to);
      }
      if (prefilteredRows === undefined) {
        for (const ch of channels) {
          for (const a of listAgents(ch)) addresses.add(a.address);
        }
      }
      const matchingTurns: Turn[] = [];
      if (msgIds.size > 0 && addresses.size > 0) {
        const addrList = [...addresses];
        const placeholders = addrList.map(() => '?').join(', ');
        const candidateTurns = (minCreatedAt !== null
          ? cachedStmt(`SELECT * FROM agent_turns WHERE address IN (${placeholders}) AND started_at >= ? ORDER BY id`).all(...addrList, minCreatedAt)
          : cachedStmt(`SELECT * FROM agent_turns WHERE address IN (${placeholders}) ORDER BY id`).all(...addrList)
        ).map(turn);
        for (const t of candidateTurns) {
          if (t.message_ids.some(mid => msgIds.has(mid))) matchingTurns.push(t);
        }
      }
      const numField = (obj: Record<string, unknown>, ...keys: string[]): number | null => {
        for (const k of keys) {
          const v = obj[k];
          if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
        }
        return null;
      };
      const diffMs = (start: string, end: string | null): number | null => {
        if (end === null) return null;
        const s = Date.parse(start);
        const e = Date.parse(end);
        if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
        return Math.max(0, e - s);
      };
      type TimingAgg = {
        turns: number;
        completed_turns: number;
        inputSum: number;
        hasInput: boolean;
        outputSum: number;
        hasOutput: boolean;
        readySum: number;
        hasReady: boolean;
        firstDeltaSum: number;
        hasFirstDelta: boolean;
        firstCallSum: number;
        hasFirstCall: boolean;
        durationSum: number;
        hasDuration: boolean;
      };
      const newTimingAgg = (): TimingAgg => ({
        turns: 0,
        completed_turns: 0,
        inputSum: 0,
        hasInput: false,
        outputSum: 0,
        hasOutput: false,
        readySum: 0,
        hasReady: false,
        firstDeltaSum: 0,
        hasFirstDelta: false,
        firstCallSum: 0,
        hasFirstCall: false,
        durationSum: 0,
        hasDuration: false,
      });
      const addTiming = (agg: TimingAgg, readyMs: number | null, firstDeltaMs: number | null, firstCallMs: number | null, durationMs: number | null) => {
        if (readyMs !== null) { agg.readySum += readyMs; agg.hasReady = true; }
        if (firstDeltaMs !== null) { agg.firstDeltaSum += firstDeltaMs; agg.hasFirstDelta = true; }
        if (firstCallMs !== null) { agg.firstCallSum += firstCallMs; agg.hasFirstCall = true; }
        if (durationMs !== null) { agg.durationSum += durationMs; agg.hasDuration = true; }
      };
      let completed_turns = 0;
      let modelTurnsSum = 0;
      let hasModelTurns = false;
      let inputSum = 0;
      let hasInput = false;
      let outputSum = 0;
      let hasOutput = false;
      let durationSum = 0;
      let hasDuration = false;
      let turns_with_usage = 0;
      const byAgentMap = new Map<string, TimingAgg & { role: string | null; provider_id: string | null; model: string | null; effort: string | null }>();
      const byRoleMap = new Map<string, TimingAgg>();
      const turn_details: ChainTurnStats[] = [];

      for (const t of matchingTurns) {
        if (t.outcome === 'completed') completed_turns++;
        const role = parseAgent(t.address)?.role ?? null;
        let entry = byAgentMap.get(t.address);
        if (!entry) {
          entry = { ...newTimingAgg(), role, provider_id: null, model: null, effort: null };
          byAgentMap.set(t.address, entry);
        }
        entry.turns++;
        if (t.outcome === 'completed') entry.completed_turns++;
        if (t.provider_id !== null) entry.provider_id = t.provider_id;
        if (t.model !== null) entry.model = t.model;
        if (t.effort !== null) entry.effort = t.effort;

        const roleKey = role ?? 'unknown';
        let roleEntry = byRoleMap.get(roleKey);
        if (!roleEntry) {
          roleEntry = newTimingAgg();
          byRoleMap.set(roleKey, roleEntry);
        }
        roleEntry.turns++;
        if (t.outcome === 'completed') roleEntry.completed_turns++;

        const ready_ms = diffMs(t.started_at, t.ready_at);
        const first_delta_ms = diffMs(t.started_at, t.first_delta_at);
        const first_call_ms = diffMs(t.started_at, t.first_call_at);
        const duration_ms = diffMs(t.started_at, t.finished_at);
        if (duration_ms !== null) {
          durationSum += duration_ms;
          hasDuration = true;
        }
        addTiming(entry, ready_ms, first_delta_ms, first_call_ms, duration_ms);
        addTiming(roleEntry, ready_ms, first_delta_ms, first_call_ms, duration_ms);

        let parsedUsage: Record<string, unknown> | null = null;
        if (t.usage) {
          let parsed: unknown;
          try { parsed = JSON.parse(t.usage); } catch { parsed = null; }
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const rec = parsed as Record<string, unknown>;
            const nt = numField(rec, 'num_turns');
            if (nt !== null && nt > 0) {
              modelTurnsSum += nt;
              hasModelTurns = true;
            }
            const u = rec.usage && typeof rec.usage === 'object' && !Array.isArray(rec.usage)
              ? (rec.usage as Record<string, unknown>)
              : rec;
            if (Object.keys(u).length > 0 && (rec.usage === undefined || (rec.usage && typeof rec.usage === 'object'))) {
              parsedUsage = rec.usage && typeof rec.usage === 'object' && !Array.isArray(rec.usage)
                ? (rec.usage as Record<string, unknown>)
                : rec;
            }
            const inp = numField(u, 'input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens');
            const out = numField(u, 'output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens');
            if (inp !== null) {
              inputSum += inp;
              hasInput = true;
              entry.inputSum += inp;
              entry.hasInput = true;
              roleEntry.inputSum += inp;
              roleEntry.hasInput = true;
            }
            if (out !== null) {
              outputSum += out;
              hasOutput = true;
              entry.outputSum += out;
              entry.hasOutput = true;
              roleEntry.outputSum += out;
              roleEntry.hasOutput = true;
            }
            if (inp !== null || out !== null) turns_with_usage++;
          }
        }
        turn_details.push({
          id: t.id,
          address: t.address,
          role,
          provider_id: t.provider_id,
          model: t.model,
          effort: t.effort,
          started_at: t.started_at,
          ready_at: t.ready_at,
          first_delta_at: t.first_delta_at,
          first_call_at: t.first_call_at,
          finished_at: t.finished_at,
          outcome: t.outcome,
          ready_ms,
          first_delta_ms,
          first_call_ms,
          duration_ms,
          usage: parsedUsage,
        });
      }
      const by_agent: ChainAgentStats[] = [...byAgentMap.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([address, e]) => ({
          address,
          role: e.role,
          provider_id: e.provider_id,
          model: e.model,
          effort: e.effort,
          turns: e.turns,
          completed_turns: e.completed_turns,
          input_tokens: e.hasInput ? e.inputSum : null,
          output_tokens: e.hasOutput ? e.outputSum : null,
          ready_ms: e.hasReady ? e.readySum : null,
          first_delta_ms: e.hasFirstDelta ? e.firstDeltaSum : null,
          first_call_ms: e.hasFirstCall ? e.firstCallSum : null,
          duration_ms: e.hasDuration ? e.durationSum : null,
        }));
      const by_role: ChainRoleStats[] = [...byRoleMap.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([role, e]) => ({
          role,
          turns: e.turns,
          completed_turns: e.completed_turns,
          input_tokens: e.hasInput ? e.inputSum : null,
          output_tokens: e.hasOutput ? e.outputSum : null,
          ready_ms: e.hasReady ? e.readySum : null,
          first_delta_ms: e.hasFirstDelta ? e.firstDeltaSum : null,
          first_call_ms: e.hasFirstCall ? e.firstCallSum : null,
          duration_ms: e.hasDuration ? e.durationSum : null,
        }));
      return {
        chain_id,
        turns: matchingTurns.length,
        completed_turns,
        model_turns: hasModelTurns ? modelTurnsSum : null,
        input_tokens: hasInput ? inputSum : null,
        output_tokens: hasOutput ? outputSum : null,
        turns_with_usage,
        duration_ms: hasDuration ? durationSum : null,
        by_agent,
        by_role,
        turn_details,
      };
    },
    search(scope: Scope, filter: Filter, { limit, offset, order, count = true }: { limit: number; offset: number; order: 'asc' | 'desc'; count?: boolean }): { rows: Row[]; total: number; has_more: boolean } {
      const { where, params } = scopeFilter(scope);
      const clauses: [keyof Filter, string][] = [
        ['id', 'id = ?'], ['cmd', 'cmd = ?'], ['target', 'target = ?'], ['channel', 'channel = ?'], ['kind', 'kind = ?'], ['outcome', 'outcome = ?'],
        ['since', 'created_at >= ?'], ['until', 'created_at < ?'], ['after', 'id > ?'], ['before', 'id < ?'], ['reply_to', 'reply_to = ?'],
      ];
      for (const [key, clause] of clauses) {
        const value = filter[key];
        if (value === undefined) continue;
        where.push(clause);
        params.push(value);
      }
      if (filter.agent !== undefined) {
        where.push('("from" = ? OR "to" = ?)');
        params.push(filter.agent, filter.agent);
      }
      if (filter.view === 'chat') {
        where.push(`(kind = 'report'
          OR (kind = 'message' AND hops = 0 AND ("from" LIKE 'user:%' OR "to" = 'channel'))
          OR (kind = 'call' AND (
            state = 'waiting'
            OR outcome IN ('expired', 'rejected')
            OR "authorization" = 'once'
            OR (cmd = 'approval.decide' AND outcome = 'succeeded' AND "from" LIKE 'user:%')
            OR ("authorization" = 'rule' AND EXISTS (
              SELECT 1 FROM messages d
              WHERE d.project = messages.project
                AND d.kind = 'call'
                AND d.cmd = 'approval.decide'
                AND d.outcome = 'succeeded'
                AND d."from" LIKE 'user:%'
                AND json_valid(d.body)
                AND (
                  json_extract(d.body, '$.arguments.id') = messages.id
                  OR EXISTS (SELECT 1 FROM json_each(d.body, '$.result.released') r WHERE r.value = messages.id)
                )
            ))
          )))`);
      } else if (filter.view === 'activity') {
        where.push(`NOT (kind = 'message' AND hops = 0)`);
      }
      const condition = where.join(' AND ');
      const dir = order === 'asc' ? 'ASC' : 'DESC';
      if (!count) {
        const fetched = cachedStmt(`SELECT ${MESSAGE_LIST_COLUMNS} FROM messages WHERE ${condition} ORDER BY id ${dir} LIMIT ? OFFSET ?`).all(...params, limit + 1, offset).map(row);
        const has_more = fetched.length > limit;
        const rows = has_more ? fetched.slice(0, limit) : fetched;
        return { rows, total: rows.length, has_more };
      }
      const total = (cachedStmt(`SELECT COUNT(*) AS n FROM messages WHERE ${condition}`).get(...params) as { n: number }).n;
      const rows = cachedStmt(`SELECT ${MESSAGE_LIST_COLUMNS} FROM messages WHERE ${condition} ORDER BY id ${dir} LIMIT ? OFFSET ?`).all(...params, limit, offset).map(row);
      return { rows, total, has_more: offset + rows.length < total };
    },
    channelCursor(scope: Scope, ch: string): number {
      const { where, params } = scopeFilter(scope);
      where.push('channel = ?');
      params.push(ch);
      return (cachedStmt(`SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE ${where.join(' AND ')}`).get(...params) as { id: number }).id;
    },
    dialogue(proj: string, ch: string, { before, limit }: { before?: number; limit: number }): { rows: Row[]; has_more: boolean } {
      const fetched = (before === undefined
        ? dialogueStmt.all(proj, ch, limit + 1)
        : dialogueBeforeStmt.all(proj, ch, before, limit + 1)).map(row);
      const has_more = fetched.length > limit;
      const rows = (has_more ? fetched.slice(0, limit) : fetched).reverse();
      return { rows, has_more };
    },
    getUiState(userId: string): UiVersionState {
      const activeRaw = uiActiveOf.get(userId);
      const draftRaw = uiDraftOf.get(userId);
      const withCapabilities = (v: UiVersion): UiVersion => ({
        ...v,
        active_capabilities: resolveActiveUiCapabilities(v),
      });
      const versions = uiPublishedOf.all(userId).map(raw => withCapabilities(parseUiVersion(raw)));
      const recent_discarded = uiRecentDiscardedOf.all(userId).map(raw => uiDiscardedSchema.parse(raw));
      const active = activeRaw ? withCapabilities(parseUiVersion(activeRaw)) : null;
      const draft = draftRaw ? withCapabilities(parseUiVersion(draftRaw)) : null;
      const current = draft ?? active;
      const active_capabilities = current?.active_capabilities ?? [];
      const pref = uiUserPrefOf.get(userId) as { active_preset_id: string | null } | undefined;
      const storedPreset = pref?.active_preset_id ?? null;
      const active_preset_id = specHasPreset(current?.spec, storedPreset) ? storedPreset : null;
      return {
        active,
        draft,
        versions,
        recent_discarded,
        active_capabilities,
        active_preset_id,
      };
    },
    setActiveUiPreset(userId: string, presetId: string | null, now = new Date().toISOString()): UiVersionState | null {
      return transaction(() => {
        if (presetId !== null) {
          const currentRaw = uiDraftOf.get(userId) ?? uiActiveOf.get(userId);
          const currentSpec = currentRaw ? parseUiVersion(currentRaw).spec : null;
          if (!specHasPreset(currentSpec, presetId)) return null;
        }
        uiUserPrefSet.run(userId, presetId, now);
        const activeRaw = uiActiveOf.get(userId);
        const draftRaw = uiDraftOf.get(userId);
        const withCapabilities = (v: UiVersion): UiVersion => ({
          ...v,
          active_capabilities: resolveActiveUiCapabilities(v),
        });
        const versions = uiPublishedOf.all(userId).map(raw => withCapabilities(parseUiVersion(raw)));
        const recent_discarded = uiRecentDiscardedOf.all(userId).map(raw => uiDiscardedSchema.parse(raw));
        const active = activeRaw ? withCapabilities(parseUiVersion(activeRaw)) : null;
        const draft = draftRaw ? withCapabilities(parseUiVersion(draftRaw)) : null;
        const current = draft ?? active;
        const active_capabilities = current?.active_capabilities ?? [];
        return {
          active,
          draft,
          versions,
          recent_discarded,
          active_capabilities,
          active_preset_id: presetId,
        };
      });
    },
    resolveActiveUiCapabilities(version: Pick<UiVersion, 'source_project' | 'capability_msg_id'> | null | undefined): string[] {
      return resolveActiveUiCapabilities(version);
    },
    createUiCapabilityApproval({
      id,
      userId,
      project: proj,
      channel,
      draftVersionId,
      msgId,
      capabilities,
      now = Date.now(),
    }: CreateUiCapabilityApprovalInput): UiCapabilityApproval {
      uiCapApprovalInsert.run(id, userId, proj, channel, draftVersionId, msgId, JSON.stringify(capabilities), now);
      return parseUiCapabilityApproval(uiCapApprovalById.get(id));
    },
    getUiCapabilityApproval(id: string): UiCapabilityApproval | null {
      const raw = uiCapApprovalById.get(id);
      return raw ? parseUiCapabilityApproval(raw) : null;
    },
    decideUiCapabilityApproval(id: string, decision: UiCapabilityDecision, now = Date.now()): boolean {
      return uiCapApprovalDecide.run(decision, now, id).changes > 0;
    },
    setUiVersionCapabilityMsgId(userId: string, versionId: string, msgId: string): boolean {
      return uiSetCapabilityMsgId.run(msgId, userId, versionId).changes > 0;
    },
    grantUiCapability({
      id,
      project: proj,
      capability,
      scope,
      grantedByMsgId = null,
      now = Date.now(),
    }: {
      id?: string;
      project: string;
      capability: string;
      scope: UiCapabilityScope;
      grantedByMsgId?: string | null;
      now?: number;
    }): UiCapabilityGrant {
      return transaction(() => {
        if (scope === 'project') {
          const existing = uiCapActiveProject.get(proj, capability);
          if (existing) return uiCapabilitySchema.parse(existing);
        } else if (grantedByMsgId) {
          const existing = uiCapActiveOnce.get(proj, capability, grantedByMsgId);
          if (existing) return uiCapabilitySchema.parse(existing);
        }
        const grantId = id ?? `uic_${randomBytes(8).toString('hex')}`;
        uiCapInsert.run(grantId, proj, capability, scope, grantedByMsgId, now);
        return uiCapabilitySchema.parse(uiCapById.get(grantId));
      });
    },
    getUiCapability(id: string): UiCapabilityGrant | null {
      const raw = uiCapById.get(id);
      return raw ? uiCapabilitySchema.parse(raw) : null;
    },
    listUiCapabilities(proj: string, { activeOnly = true }: { activeOnly?: boolean } = {}): UiCapabilityGrant[] {
      return (activeOnly ? uiCapListActive.all(proj) : uiCapListAll.all(proj)).map(raw => uiCapabilitySchema.parse(raw));
    },
    hasActiveUiCapability(proj: string, capability: string, { grantedByMsgId }: { grantedByMsgId?: string | null } = {}): boolean {
      if (uiCapActiveProject.get(proj, capability)) return true;
      if (grantedByMsgId && uiCapActiveOnce.get(proj, capability, grantedByMsgId)) return true;
      return false;
    },
    listActiveUiCapabilitiesForDraft(proj: string, grantedByMsgId?: string | null): string[] {
      return resolveActiveUiCapabilities({ source_project: proj, capability_msg_id: grantedByMsgId ?? null });
    },
    revokeUiCapability(id: string, proj?: string, now = Date.now()): UiCapabilityGrant | null {
      return transaction(() => {
        const res = proj !== undefined
          ? uiCapRevokeByIdProject.run(now, id, proj)
          : uiCapRevokeById.run(now, id);
        if (res.changes === 0) return null;
        return uiCapabilitySchema.parse(uiCapById.get(id));
      });
    },
    saveUiDraft(userId: string, { title, summary, spec, createdBy, sourceProject = null, sourceChannel = null, now = new Date().toISOString() }: SaveUiDraftInput): UiVersion {
      return transaction(() => {
        const specJson = JSON.stringify(spec);
        // 每次保存或覆盖草稿均生成全新 draft_id，旧草稿软丢弃留状态、清空大配置。
        uiDiscardDraft.run(now, userId);
        const id = `uiv_${randomBytes(8).toString('hex')}`;
        uiInsertDraft.run(id, userId, title, summary, specJson, createdBy, now, now, sourceProject, sourceChannel);
        reconcileActivePreset(userId, now);
        return parseUiVersion(uiVersionById.get(userId, id));
      });
    },
    updateUiDraftInPlace(userId: string, { draftId, expectedRev, title, summary, spec, createdBy, sourceProject = null, sourceChannel = null, now = new Date().toISOString() }: UpdateUiDraftInPlaceInput): UiVersion | null {
      return transaction(() => {
        const specJson = JSON.stringify(spec);
        const res = uiUpdateDraftInPlace.run(title, summary, specJson, createdBy, now, sourceProject, sourceChannel, userId, draftId, expectedRev);
        if (res.changes === 0) return null;
        reconcileActivePreset(userId, now);
        return parseUiVersion(uiVersionById.get(userId, draftId));
      });
    },
    discardUiDraft(userId: string, draftId?: string, now = new Date().toISOString(), expectedDraftRev?: number): boolean {
      return transaction(() => {
        let discarded: boolean;
        if (draftId !== undefined || expectedDraftRev !== undefined) {
          const raw = uiDraftOf.get(userId);
          if (!raw) return false;
          const draft = uiVersionSchema.parse(raw);
          if (draftId !== undefined && draft.id !== draftId) return false;
          if (expectedDraftRev !== undefined && draft.rev !== expectedDraftRev) return false;
          discarded = uiDiscardDraftById.run(now, userId, draft.id).changes > 0;
        } else {
          discarded = uiDiscardDraft.run(now, userId).changes > 0;
        }
        if (discarded) reconcileActivePreset(userId, now);
        return discarded;
      });
    },
    publishUiDraft(userId: string, draftId: string, now = new Date().toISOString(), expectedDraftRev?: number): UiVersion | null {
      return transaction(() => {
        if (!draftId) return null;
        const raw = uiDraftOf.get(userId);
        if (!raw) return null;
        const draft = uiVersionSchema.parse(raw);
        if (draft.id !== draftId) return null;
        if (expectedDraftRev !== undefined && draft.rev !== expectedDraftRev) return null;
        const nextVersion = z.object({ n: z.number() }).parse(uiMaxVersionOf.get(userId)).n + 1;
        uiDeactivateAll.run(userId);
        uiPublishDraftStmt.run(nextVersion, now, userId, draft.id);
        reconcileActivePreset(userId, now);
        return parseUiVersion(uiVersionById.get(userId, draft.id));
      });
    },
    rollbackUiVersion(userId: string, versionId: string, now = new Date().toISOString()): { version: UiVersion; changed: boolean } | null {
      return transaction(() => {
        const raw = uiVersionById.get(userId, versionId);
        if (!raw) return null;
        const target = uiVersionSchema.parse(raw);
        if (target.status !== 'published') return null;
        const wasActive = target.active;
        const discardedDraft = uiDiscardDraft.run(now, userId).changes > 0;
        if (wasActive && !discardedDraft) {
          return { version: parseUiVersion(raw), changed: false };
        }
        if (!wasActive) {
          uiDeactivateAll.run(userId);
          uiActivateVersion.run(userId, target.id);
        }
        reconcileActivePreset(userId, now);
        return { version: parseUiVersion(uiVersionById.get(userId, target.id)), changed: true };
      });
    },
    resetUiDefault(userId: string, now = new Date().toISOString()): { hadActive: boolean; hadDraft: boolean } {
      return transaction(() => {
        const hadActive = uiDeactivateAll.run(userId).changes > 0;
        const hadDraft = uiDiscardDraft.run(now, userId).changes > 0;
        uiUserPrefSet.run(userId, null, now);
        return { hadActive, hadDraft };
      });
    },
    deleteUiVersion(userId: string, versionId: string): { status: 'deleted'; version: UiVersion } | { status: 'active'; version: UiVersion } | { status: 'not_found' } {
      return transaction(() => {
        const raw = uiVersionById.get(userId, versionId);
        if (!raw) return { status: 'not_found' as const };
        const parsed = parseUiVersion(raw);
        if (parsed.status !== 'published') return { status: 'not_found' as const };
        if (parsed.active) return { status: 'active' as const, version: parsed };
        const changes = uiDeleteVersionById.run(userId, parsed.id).changes;
        if (changes === 0) return { status: 'not_found' as const };
        return { status: 'deleted' as const, version: parsed };
      });
    },
    createCanvas({ project: proj, channel: ch, title, kind, summary, html, dataSources = [], createdBy, now = new Date().toISOString() }: CreateCanvasInput): CanvasDetail {
      return transaction(() => {
        const id = `cnv_${randomBytes(8).toString('hex')}`;
        const versionId = `cnvv_${randomBytes(8).toString('hex')}`;
        canvasInsert.run(id, proj, ch, title, kind, createdBy, now, now);
        canvasVersionInsert.run(versionId, id, 1, title, summary, html, JSON.stringify([...dataSources]), createdBy, now);
        return readCanvasDetail(id, 1)!;
      });
    },
    updateCanvas({ canvasId, project: proj, channel: ch, title, summary, html, dataSources, createdBy, now = new Date().toISOString() }: UpdateCanvasInput): CanvasDetail | null {
      return transaction(() => {
        const raw = canvasById.get(canvasId);
        if (!raw) return null;
        const base = canvasRowSchema.parse(raw);
        if (base.project !== proj || base.channel !== ch) return null;
        const nextVersion = z.object({ n: z.number() }).parse(canvasVersionMax.get(canvasId)).n + 1;
        const nextTitle = title ?? base.title;
        let nextDataSources: readonly string[];
        if (dataSources !== undefined) {
          nextDataSources = dataSources;
        } else {
          const currentVer = canvasVersionGet.get(canvasId, base.current_version);
          nextDataSources = currentVer ? canvasVersionFullSchema.parse(currentVer).data_sources_json : [];
        }
        const versionId = `cnvv_${randomBytes(8).toString('hex')}`;
        canvasVersionInsert.run(versionId, canvasId, nextVersion, nextTitle, summary, html, JSON.stringify([...nextDataSources]), createdBy, now);
        canvasUpdateCurrent.run(nextVersion, nextTitle, now, canvasId);
        return readCanvasDetail(canvasId, nextVersion)!;
      });
    },
    rollbackCanvas({ canvasId, project: proj, channel: ch, version, now = new Date().toISOString() }: RollbackCanvasInput): { canvas: CanvasDetail; changed: boolean } | null {
      return transaction(() => {
        const raw = canvasById.get(canvasId);
        if (!raw) return null;
        const base = canvasRowSchema.parse(raw);
        if (base.project !== proj || base.channel !== ch) return null;
        const rawTarget = canvasVersionGet.get(canvasId, version);
        if (!rawTarget) return null;
        const target = canvasVersionFullSchema.parse(rawTarget);
        if (base.current_version === version) {
          return { canvas: readCanvasDetail(canvasId, version)!, changed: false };
        }
        canvasUpdateCurrent.run(version, target.title, now, canvasId);
        return { canvas: readCanvasDetail(canvasId, version)!, changed: true };
      });
    },
    pinCanvas({ canvasId, project: proj, channel: ch, pinned, now = new Date().toISOString() }: PinCanvasInput): { canvas: CanvasDetail; changed: boolean } | null {
      return transaction(() => {
        const raw = canvasById.get(canvasId);
        if (!raw) return null;
        const base = canvasRowSchema.parse(raw);
        if (base.project !== proj || base.channel !== ch) return null;
        if (base.pinned === pinned) {
          return { canvas: readCanvasDetail(canvasId)!, changed: false };
        }
        canvasSetPinned.run(pinned ? 1 : 0, now, canvasId);
        return { canvas: readCanvasDetail(canvasId)!, changed: true };
      });
    },
    listCanvases(proj: string, ch: string): CanvasSummary[] {
      return canvasListByChannel.all(proj, ch).map(r => canvasListRowSchema.parse(r));
    },
    listPinnedCanvases(proj: string): CanvasSummary[] {
      return canvasListPinnedByProject.all(proj).map(r => canvasListRowSchema.parse(r));
    },
    getCanvas(canvasId: string, version?: number): CanvasDetail | null {
      return readCanvasDetail(canvasId, version);
    },
    createCanvasGrant({ userId, project: proj, channel: ch, canvasId, canvasVersion, cmd, target = '', scope, argsHash = null, usedAt = null, now = new Date().toISOString() }: CreateCanvasGrantInput): CanvasGrant {
      const id = `cvg_${randomBytes(8).toString('hex')}`;
      canvasGrantInsert.run(id, userId, proj, ch, canvasId, canvasVersion, cmd, target, scope, argsHash, now, usedAt);
      return canvasGrantSchema.parse(canvasGrantById.get(id));
    },
    findActiveCanvasVersionGrant({ userId, project: proj, channel: ch, canvasId, canvasVersion, cmd, target = '' }: CanvasGrantMatchInput): CanvasGrant | null {
      const found = canvasGrantActiveVersion.get(userId, proj, ch, canvasId, canvasVersion, cmd, target);
      return found ? canvasGrantSchema.parse(found) : null;
    },
    findUnusedOnceCanvasGrant({ userId, project: proj, channel: ch, canvasId, canvasVersion, cmd, target = '', argsHash, excludeIds }: CanvasGrantMatchInput & { argsHash: string; excludeIds?: ReadonlySet<string> }): CanvasGrant | null {
      const rows = canvasGrantUnusedOnce.all(userId, proj, ch, canvasId, canvasVersion, cmd, target, argsHash);
      for (const r of rows) {
        const parsed = canvasGrantSchema.parse(r);
        if (!excludeIds?.has(parsed.id)) return parsed;
      }
      return null;
    },
    consumeOnceCanvasGrantById(id: string, now = new Date().toISOString()): boolean {
      return canvasGrantConsumeOnce.run(now, id).changes === 1;
    },
    listCanvasGrants({ userId, canvasId, activeOnly = false, canvasVersion }: { userId: string; canvasId: string; activeOnly?: boolean; canvasVersion?: number }): CanvasGrant[] {
      if (activeOnly && canvasVersion !== undefined) {
        return canvasGrantListActiveForVersion.all(userId, canvasId, canvasVersion).map(r => canvasGrantSchema.parse(r));
      }
      if (activeOnly) {
        return canvasGrantListActive.all(userId, canvasId).map(r => canvasGrantSchema.parse(r));
      }
      return canvasGrantListAll.all(userId, canvasId).map(r => canvasGrantSchema.parse(r));
    },
    getCanvasGrant(id: string): CanvasGrant | null {
      const found = canvasGrantById.get(id);
      return found ? canvasGrantSchema.parse(found) : null;
    },
    revokeCanvasGrant({ id, userId, now = new Date().toISOString() }: { id: string; userId: string; now?: string }): CanvasGrant | null {
      const existing = canvasGrantById.get(id);
      if (!existing) return null;
      const parsed = canvasGrantSchema.parse(existing);
      if (parsed.user_id !== userId) return null;
      canvasGrantRevoke.run(now, id, userId);
      return canvasGrantSchema.parse(canvasGrantById.get(id));
    },
    lastChannelUser(channelId: string): string | null {
      const found = lastChannelUserStmt.get(channelId);
      if (!found) return null;
      return z.object({ from: z.string() }).parse(found).from;
    },
    channelUsers(channelId: string): string[] {
      return channelUsersStmt.all(channelId).map(r => z.object({ from: z.string() }).parse(r).from);
    },
    listSkills(): SkillSummary[] {
      const rows = db.prepare('SELECT id, slug, name, description, source_kind, source_ref, active_revision, created_by, created_at, updated_by, updated_at FROM skills ORDER BY updated_at DESC, slug ASC').all().map(r => skillRowSchema.parse(r));
      if (!rows.length) return [];
      const projMap = new Map<string, string[]>();
      for (const r of db.prepare('SELECT skill_id, project FROM project_skills ORDER BY project ASC').all()) {
        const parsed = z.object({ skill_id: z.string(), project: z.string() }).parse(r);
        let list = projMap.get(parsed.skill_id);
        if (!list) { list = []; projMap.set(parsed.skill_id, list); }
        list.push(parsed.project);
      }
      const revCounts = new Map<string, number>();
      for (const r of db.prepare('SELECT skill_id, COUNT(*) AS n FROM skill_revisions GROUP BY skill_id').all()) {
        const parsed = z.object({ skill_id: z.string(), n: z.number() }).parse(r);
        revCounts.set(parsed.skill_id, parsed.n);
      }
      return rows.map(s => ({
        ...s,
        enabled_projects: projMap.get(s.id) ?? [],
        revision_count: revCounts.get(s.id) ?? 1,
      }));
    },
    getSkillBySlug(slug: string): Skill | undefined {
      const r = db.prepare('SELECT id, slug, name, description, source_kind, source_ref, active_revision, created_by, created_at, updated_by, updated_at FROM skills WHERE slug = ?').get(slug);
      return r ? skillRowSchema.parse(r) : undefined;
    },
    getSkill(idOrSlug: string): SkillDetail | undefined {
      const raw = db.prepare('SELECT id, slug, name, description, source_kind, source_ref, active_revision, created_by, created_at, updated_by, updated_at FROM skills WHERE id = ? OR slug = ?').get(idOrSlug, idOrSlug);
      if (!raw) return undefined;
      const skill = skillRowSchema.parse(raw);
      const revisions = db.prepare('SELECT skill_id, revision, name, description, body, note, updated_by, updated_at FROM skill_revisions WHERE skill_id = ? ORDER BY revision DESC').all(skill.id).map(r => skillRevisionRowSchema.parse(r));
      const active = revisions.find(rev => rev.revision === skill.active_revision) ?? revisions[0];
      const enabled_projects = db.prepare('SELECT project FROM project_skills WHERE skill_id = ? ORDER BY project ASC').all(skill.id).map(r => z.object({ project: z.string() }).parse(r).project);
      return {
        ...skill,
        body: active?.body ?? '',
        enabled_projects,
        revision_count: revisions.length,
        revisions,
      };
    },
    createSkill(input: { slug: string; name: string; description?: string; body: string; note?: string; source_kind?: SkillSourceKind; source_ref?: string | null; actor: string; now?: string }): SkillDetail {
      const now = input.now ?? new Date().toISOString();
      const id = `sk_${randomBytes(8).toString('hex')}`;
      const description = input.description ?? '';
      const note = input.note ?? '';
      const sourceKind = input.source_kind ?? 'manual';
      const sourceRef = input.source_ref ?? null;
      transaction(() => {
        db.prepare('INSERT INTO skills (id, slug, name, description, source_kind, source_ref, active_revision, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)').run(
          id, input.slug, input.name, description, sourceKind, sourceRef, input.actor, now, input.actor, now,
        );
        db.prepare('INSERT INTO skill_revisions (skill_id, revision, name, description, body, note, updated_by, updated_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?)').run(
          id, input.name, description, input.body, note, input.actor, now,
        );
      });
      bumpConfig();
      return this.getSkill(id)!;
    },
    updateSkill(id: string, input: { name?: string; description?: string; body?: string; note?: string; source_kind?: SkillSourceKind; source_ref?: string | null; actor: string; now?: string }): SkillDetail | undefined {
      const now = input.now ?? new Date().toISOString();
      const updatedId = transaction(() => {
        const raw = db.prepare('SELECT id, slug, name, description, source_kind, source_ref, active_revision, created_by, created_at, updated_by, updated_at FROM skills WHERE id = ? OR slug = ?').get(id, id);
        if (!raw) return null;
        const skill = skillRowSchema.parse(raw);
        const curRevRaw = db.prepare('SELECT skill_id, revision, name, description, body, note, updated_by, updated_at FROM skill_revisions WHERE skill_id = ? AND revision = ?').get(skill.id, skill.active_revision);
        const curRev = curRevRaw ? skillRevisionRowSchema.parse(curRevRaw) : undefined;
        const maxRev = z.object({ m: z.number().nullable() }).parse(db.prepare('SELECT MAX(revision) AS m FROM skill_revisions WHERE skill_id = ?').get(skill.id)).m ?? skill.active_revision;
        const nextRev = maxRev + 1;
        const nextName = input.name ?? skill.name;
        const nextDesc = input.description ?? skill.description;
        const nextBody = input.body ?? curRev?.body ?? '';
        const nextNote = input.note ?? '';
        const nextSourceKind = input.source_kind ?? skill.source_kind;
        const nextSourceRef = input.source_ref === undefined ? skill.source_ref : input.source_ref;
        db.prepare('INSERT INTO skill_revisions (skill_id, revision, name, description, body, note, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
          skill.id, nextRev, nextName, nextDesc, nextBody, nextNote, input.actor, now,
        );
        db.prepare('UPDATE skills SET name = ?, description = ?, source_kind = ?, source_ref = ?, active_revision = ?, updated_by = ?, updated_at = ? WHERE id = ?').run(
          nextName, nextDesc, nextSourceKind, nextSourceRef, nextRev, input.actor, now, skill.id,
        );
        // Keep active revision plus up to MAX_SKILL_REVISIONS - 1 newest non-active revisions.
        db.prepare(`DELETE FROM skill_revisions
          WHERE skill_id = ? AND revision <> ? AND revision NOT IN (
            SELECT revision FROM skill_revisions WHERE skill_id = ? AND revision <> ? ORDER BY revision DESC LIMIT ?
          )`).run(skill.id, nextRev, skill.id, nextRev, MAX_SKILL_REVISIONS - 1);
        return skill.id;
      });
      if (!updatedId) return undefined;
      bumpConfig();
      return this.getSkill(updatedId);
    },
    activateSkillRevision(id: string, revision: number, actor: string, now = new Date().toISOString()): { status: 'not_found' } | { status: 'revision_not_found' } | { status: 'ok'; skill: SkillDetail } {
      const outcome = transaction(() => {
        const raw = db.prepare('SELECT id, slug, name, description, source_kind, source_ref, active_revision, created_by, created_at, updated_by, updated_at FROM skills WHERE id = ? OR slug = ?').get(id, id);
        if (!raw) return { status: 'not_found' as const };
        const skill = skillRowSchema.parse(raw);
        const revRaw = db.prepare('SELECT skill_id, revision, name, description, body, note, updated_by, updated_at FROM skill_revisions WHERE skill_id = ? AND revision = ?').get(skill.id, revision);
        if (!revRaw) return { status: 'revision_not_found' as const };
        const rev = skillRevisionRowSchema.parse(revRaw);
        db.prepare('UPDATE skills SET name = ?, description = ?, active_revision = ?, updated_by = ?, updated_at = ? WHERE id = ?').run(
          rev.name, rev.description, rev.revision, actor, now, skill.id,
        );
        return { status: 'ok' as const, id: skill.id };
      });
      if (outcome.status !== 'ok') return outcome;
      bumpConfig();
      return { status: 'ok', skill: this.getSkill(outcome.id)! };
    },
    deleteSkill(id: string): { deleted: boolean; affected_projects: string[] } {
      const res = transaction(() => {
        const raw = db.prepare('SELECT id FROM skills WHERE id = ? OR slug = ?').get(id, id);
        if (!raw) return { deleted: false, affected_projects: [] as string[] };
        const skillId = z.object({ id: z.string() }).parse(raw).id;
        const affected = db.prepare('SELECT project FROM project_skills WHERE skill_id = ? ORDER BY project ASC').all(skillId).map(r => z.object({ project: z.string() }).parse(r).project);
        db.prepare('DELETE FROM project_skills WHERE skill_id = ?').run(skillId);
        db.prepare('DELETE FROM skill_revisions WHERE skill_id = ?').run(skillId);
        db.prepare('DELETE FROM skills WHERE id = ?').run(skillId);
        return { deleted: true, affected_projects: affected };
      });
      if (res.deleted) bumpConfig();
      return res;
    },
    listProjectSkills(proj: string, opts?: { enabledOnly?: boolean }): ProjectSkillView[] {
      const enabledOnly = Boolean(opts?.enabledOnly);
      const sql = enabledOnly
        ? `SELECT s.id, s.slug, s.name, s.description, s.source_kind, s.source_ref, s.active_revision, s.updated_by, s.updated_at,
            1 AS enabled, ps.enabled_by, ps.enabled_at
           FROM skills s
           INNER JOIN project_skills ps ON ps.skill_id = s.id AND ps.project = ?
           ORDER BY s.name ASC, s.slug ASC`
        : `SELECT s.id, s.slug, s.name, s.description, s.source_kind, s.source_ref, s.active_revision, s.updated_by, s.updated_at,
            CASE WHEN ps.skill_id IS NOT NULL THEN 1 ELSE 0 END AS enabled, ps.enabled_by, ps.enabled_at
           FROM skills s
           LEFT JOIN project_skills ps ON ps.skill_id = s.id AND ps.project = ?
           ORDER BY enabled DESC, s.name ASC, s.slug ASC`;
      const schema = z.object({
        id: z.string(),
        slug: z.string(),
        name: z.string(),
        description: z.string(),
        source_kind: z.enum(['manual', 'host_import']),
        source_ref: z.string().nullable(),
        active_revision: z.number(),
        updated_by: z.string(),
        updated_at: z.string(),
        enabled: z.number(),
        enabled_by: z.string().nullable(),
        enabled_at: z.string().nullable(),
      });
      return db.prepare(sql).all(proj).map(r => {
        const parsed = schema.parse(r);
        return { ...parsed, enabled: parsed.enabled === 1 };
      });
    },
    setProjectSkill(proj: string, skillIdOrSlug: string, enabled: boolean, actor: string, now = new Date().toISOString()): { status: 'project_not_found' } | { status: 'skill_not_found' } | { status: 'ok'; skill_id: string; changed: boolean; enabled: boolean } {
      const res = transaction(() => {
        if (!statements.getProject.get(proj)) return { status: 'project_not_found' as const };
        const rawSkill = db.prepare('SELECT id FROM skills WHERE id = ? OR slug = ?').get(skillIdOrSlug, skillIdOrSlug);
        if (!rawSkill) return { status: 'skill_not_found' as const };
        const skillId = z.object({ id: z.string() }).parse(rawSkill).id;
        if (enabled) {
          const info = db.prepare('INSERT OR IGNORE INTO project_skills (project, skill_id, enabled_by, enabled_at) VALUES (?, ?, ?, ?)').run(proj, skillId, actor, now);
          return { status: 'ok' as const, skill_id: skillId, changed: Number(info.changes) > 0, enabled: true };
        }
        const info = db.prepare('DELETE FROM project_skills WHERE project = ? AND skill_id = ?').run(proj, skillId);
        return { status: 'ok' as const, skill_id: skillId, changed: Number(info.changes) > 0, enabled: false };
      });
      if (res.status === 'ok' && res.changed) bumpConfig();
      return res;
    },
    getActiveProjectSkill(proj: string, idOrSlug: string): { status: 'not_found' } | { status: 'not_enabled' } | { status: 'ok'; skill: ActiveSkillRead } {
      const raw = db.prepare('SELECT id, slug, name, description, source_kind, source_ref, active_revision, created_by, created_at, updated_by, updated_at FROM skills WHERE id = ? OR slug = ?').get(idOrSlug, idOrSlug);
      if (!raw) return { status: 'not_found' };
      const skill = skillRowSchema.parse(raw);
      const enabledRow = db.prepare('SELECT 1 FROM project_skills WHERE project = ? AND skill_id = ?').get(proj, skill.id);
      if (!enabledRow) return { status: 'not_enabled' };
      const revRaw = db.prepare('SELECT skill_id, revision, name, description, body, note, updated_by, updated_at FROM skill_revisions WHERE skill_id = ? AND revision = ?').get(skill.id, skill.active_revision);
      if (!revRaw) return { status: 'not_found' };
      const rev = skillRevisionRowSchema.parse(revRaw);
      return {
        status: 'ok',
        skill: {
          id: skill.id,
          slug: skill.slug,
          name: rev.name,
          description: rev.description,
          revision: rev.revision,
          body: rev.body,
          updated_by: rev.updated_by,
          updated_at: rev.updated_at,
        },
      };
    },
    listEnabledProjectSkillSummaries(proj: string): EnabledProjectSkillSummary[] {
      const schema = z.object({
        id: z.string(),
        slug: z.string(),
        name: z.string(),
        description: z.string(),
        active_revision: z.number(),
      });
      return db.prepare(`SELECT s.id, s.slug, s.name, s.description, s.active_revision
        FROM skills s
        INNER JOIN project_skills ps ON ps.skill_id = s.id AND ps.project = ?
        ORDER BY s.name ASC, s.slug ASC`).all(proj).map(r => schema.parse(r));
    },
    close() {
      db.close();
    },
  };
}
