// 授权确认与规则：按风险级别判定直接执行、按规则、自动执行还是等用户确认；approval.list/decide、rule.list/revoke。见 docs/design.md 第 7 节。
import { z } from 'zod';
import { CmdError, type Failure } from '@octopus/catalog';
import { parseAgent, locateAgent, resolveTurnActor, RESTRICTED_TRIGGERER, userAccountOf, userCaller } from './address.ts';
export { resolveTurnActor };
import type { Register } from './index.ts';
import { appTargetId, isBrowserTargetId, isAppTargetId, staticAppOf } from './apps.ts';
import { scheduleSummary } from './schedules.ts';
import type { SystemEventType } from './events.ts';
import {
  FORBIDDEN_GRANT_WILDCARD_APPS,
  isForbiddenWildcardApp,
  isRuleExpired,
  matchesDynamicWildcardRule,
  matchesMemberRuleScope,
  NON_WILDCARD_DYNAMIC_APPS,
  normalizeExpiresAt,
  normalizeRuleApp,
  ruleAppMatches,
  ruleGranteeTypes,
  type Row,
  type Rule,
  type Store,
} from './store.ts';

// 决策表的行（第 7 节）：只读；daemon 内部（含产物）；可恢复；影响外部或不可逆；会中断 Agent（desktop.restart/recycle，自动执行下仍确认）。
export const risks = ['read', 'internal', 'recoverable', 'external', 'interrupt'] as const;
export type Risk = typeof risks[number];
// reason 是 cmd 注册时声明的确认原因，没声明时用风险级别的通用原因。
export type Policy = (name: string) => { risk: Risk; reason?: string; ownerOnly?: boolean };

export type GrantCommandPolicy = (name: string) => { exists: boolean; ownerOnly: boolean };

export { FORBIDDEN_GRANT_WILDCARD_APPS, NON_WILDCARD_DYNAMIC_APPS, normalizeRuleApp, isForbiddenWildcardApp, matchesDynamicWildcardRule };

export const OPERATIONAL_CAPABILITY_APPS = ['schedules', 'desktop', 'event', 'log', 'peer', 'browsers'] as const;

export const BUILTIN_APP_DISPLAY_NAMES: Record<string, string> = {
  artifact: '产出物',
  ui: '界面',
  canvas: '画布',
  fs: '文件',
  shell: '命令行',
  browser: '浏览器',
  fetch: '网络请求',
  schedules: '定时任务',
  desktop: '工作区环境',
  event: '项目事件',
  log: '运行日志',
  peer: '跨节点委托',
  browsers: '宿主机浏览器',
};

export type MemberAppStatus = 'owner' | 'allowed_all' | 'allowed_read' | 'partial' | 'needs_approval';
export type MemberAppScope = 'user' | 'channel' | 'global' | null;

export interface EvaluatedAppPermission {
  status: MemberAppStatus;
  scope: MemberAppScope;
  granted_commands: string[];
  global_only: boolean;
}

const SCOPE_RANK: Record<Exclude<MemberAppScope, null>, number> = { global: 3, user: 2, channel: 1 };

function ruleScopeKind(r: Rule): Exclude<MemberAppScope, null> {
  if (r.grantee_type === 'channel') return 'channel';
  return r.scope === 'all' ? 'global' : 'user';
}

function pickBestScope(rules: readonly Rule[]): MemberAppScope {
  let best: MemberAppScope = null;
  for (const r of rules) {
    const kind = ruleScopeKind(r);
    if (best === null || SCOPE_RANK[kind] > SCOPE_RANK[best]) best = kind;
  }
  return best;
}

function formatPartialGrantLabel(r: Rule, isCustomApp: boolean): string {
  if (isCustomApp || r.target_id === null || r.target_id === 'local') return r.cmd;
  const targetName = isAppTargetId(r.target_id) ?? isBrowserTargetId(r.target_id) ?? r.target_id;
  if (r.cmd === '*' || r.cmd === '*:read') return `${targetName}:${r.cmd}`;
  return `${r.cmd} (${targetName})`;
}

export function evaluateMemberAppPermission(
  rules: readonly Rule[],
  opts: {
    actorId: string;
    isOwner: boolean;
    projectId: string;
    channelId: string;
    appId: string;
    isCustomApp: boolean;
    nowIso: string;
  },
): EvaluatedAppPermission {
  const { actorId, isOwner, projectId, channelId, appId, isCustomApp, nowIso } = opts;
  const globalOnly = isGlobalOnlyGrant('*', appId);
  if (isOwner) {
    return { status: 'owner', scope: null, granted_commands: [], global_only: globalOnly };
  }
  const targetId = isCustomApp ? appTargetId(appId) : null;
  const allWildcard: Rule[] = [];
  const readWildcard: Rule[] = [];
  const specific: Rule[] = [];
  for (const r of rules) {
    if (!matchesMemberRuleScope(r, { project: projectId, userId: actorId, channelId, nowIso })) continue;
    if (r.app === '*') {
      if (matchesDynamicWildcardRule(r, appId, { isReadOnly: r.cmd === '*:read' })) {
        if (r.cmd === '*') allWildcard.push(r);
        else readWildcard.push(r);
      }
      continue;
    }
    if (r.cmd === '*' || r.cmd === '*:read') {
      const ruleApp = normalizeRuleApp(r.app);
      if (!ruleAppMatches(ruleApp, appId, { ruleTargetId: r.target_id, isCustomApp })) continue;
      if (r.target_id !== null) {
        if (isCustomApp) {
          if (r.target_id !== targetId) continue;
        } else {
          specific.push(r);
          continue;
        }
      }
      if (r.cmd === '*') allWildcard.push(r);
      else readWildcard.push(r);
      continue;
    }
    const normRuleApp = normalizeRuleApp(r.app);
    const rawInferred = normRuleApp ?? appOfCmd(r.cmd, r.target_id);
    const inferredApp = rawInferred === 'conn' ? 'shell' : rawInferred;
    if (!ruleAppMatches(inferredApp, appId, { ruleTargetId: r.target_id, isCustomApp })) continue;
    if (isCustomApp) {
      if (r.target_id !== null) {
        if (r.target_id !== targetId) continue;
      } else if (r.source !== 'pregrant') {
        continue;
      }
    } else if (r.target_id !== null && r.target_id !== 'local' && appId !== 'peer' && appId !== 'browser' && appId !== 'browsers') {
      continue;
    }
    specific.push(r);
  }
  if (allWildcard.length > 0) {
    return { status: 'allowed_all', scope: pickBestScope(allWildcard), granted_commands: [], global_only: globalOnly };
  }
  if (readWildcard.length > 0) {
    return { status: 'allowed_read', scope: pickBestScope(readWildcard), granted_commands: [], global_only: globalOnly };
  }
  if (specific.length > 0) {
    const cmds = [...new Set(specific.map(r => formatPartialGrantLabel(r, isCustomApp)))].sort();
    return { status: 'partial', scope: pickBestScope(specific), granted_commands: cmds, global_only: globalOnly };
  }
  return { status: 'needs_approval', scope: null, granted_commands: [], global_only: globalOnly };
}

export function validateGrantableCommand(
  cmd: string,
  app: string | undefined,
  commandPolicy?: GrantCommandPolicy,
  opts?: { allowDynamicWildcard?: boolean; targetId?: string | null },
): void {
  const trimmedCmd = cmd.trim();
  const trimmedApp = app?.trim();
  if (trimmedApp === '*') {
    if (!opts?.allowDynamicWildcard) {
      throw new CmdError('FORBIDDEN', '不允许申请全局动态通配授权（app: *）');
    }
    if (trimmedCmd !== '*' && trimmedCmd !== '*:read') {
      throw new CmdError('INVALID_ARGUMENTS', '动态通配应用（app: *）仅支持 * 或 *:read 命令');
    }
    if (opts?.targetId !== undefined && opts.targetId !== null) {
      throw new CmdError('INVALID_ARGUMENTS', '动态通配授权（app: *）不能指定 target_id');
    }
    return;
  }
  if (trimmedCmd === '*' || trimmedCmd === '*:read') {
    if (!trimmedApp) {
      throw new CmdError('INVALID_ARGUMENTS', '通配符授权（* 或 *:read）须指定 app');
    }
    if (isForbiddenWildcardApp(trimmedApp)) {
      throw new CmdError('FORBIDDEN', `不能对系统/管理应用使用通配符授权：${trimmedApp}`);
    }
    return;
  }
  if (trimmedCmd === 'project.create' || trimmedCmd === 'channel.create') return;
  if (commandPolicy) {
    const info = commandPolicy(trimmedCmd);
    if (!info.exists) {
      throw new CmdError('INVALID_ARGUMENTS', `未知命令，不能申请或授予授权：${trimmedCmd}`);
    }
    if (info.ownerOnly) {
      throw new CmdError('FORBIDDEN', `管理员专属命令不能授予普通成员：${trimmedCmd}`);
    }
  }
}

export function isGlobalOnlyGrant(cmd: string, app?: string | null): boolean {
  const c = cmd.trim();
  const a = app?.trim().toLowerCase();
  return a === 'browsers' || c.startsWith('browsers.');
}

export function normalizeGrantAppAndTarget(
  store: Store,
  cmd: string,
  app?: string | null,
  targetId?: string | null,
  opts?: { inferAppTarget?: boolean },
): { app: string | undefined; targetId: string | null } {
  let normApp = normalizeRuleApp(app) ?? undefined;
  let normTarget = targetId?.trim() || null;
  if (normApp === '*') {
    return { app: '*', targetId: normTarget };
  }
  if (normTarget) {
    const targetAppName = isAppTargetId(normTarget);
    if (targetAppName) {
      const targetAppRec = store.getApp(targetAppName);
      if (targetAppRec?.kind === 'builtin') {
        normTarget = null;
      } else if (targetAppRec?.connector === 'peer' && (!normApp || normApp === targetAppName || normApp === 'peer')) {
        normApp = 'peer';
      }
    }
  }
  if (normApp) {
    let appRec = store.getApp(normApp);
    if (!appRec && normApp.toLowerCase() === 'schedule' && normTarget === null) {
      normApp = 'schedules';
      appRec = store.getApp(normApp);
    }
    if (appRec?.connector === 'peer') {
      normTarget = normTarget ?? appTargetId(appRec.name);
      normApp = 'peer';
    } else if (appRec?.kind === 'builtin') {
      if (normTarget === appTargetId(appRec.name)) normTarget = null;
    } else if (appRec && (opts?.inferAppTarget || normApp.toLowerCase() === 'schedule') && normTarget === null) {
      normTarget = appTargetId(appRec.name);
    }
  } else if (cmd.startsWith('schedule.')) {
    normApp = 'schedules';
  }
  return { app: normApp, targetId: normTarget };
}

function findUserByIdOrAccount(store: Store, idOrAccount: string) {
  return store.getUser(idOrAccount) ?? store.getUserByAccount(idOrAccount);
}

// 频道内常规对话与协调命令：普通成员触发轮次时无需管理员审批即可执行；其余所有工具/应用/连接器调用一律走统一授权门禁。
export const MEMBER_DIRECT_CMDS = new Set([
  'inbox.read', 'inbox.claim', 'inbox.ack',
  'outbox.send',
  'channel.post', 'channel.read', 'channel.dialogue', 'channel.list', 'channel.members',
  'history.search', 'history.get', 'history.chain_stats',
  'artifact.list', 'artifact.get', 'artifact.save',
  'canvas.list', 'canvas.get',
  'agent.sleep', 'agent.progress', 'agent.list', 'agent.get',
  'worker.spawn', 'worker.update', 'worker.stop',
  'project.get', 'project.members', 'target.list',
  'skill.read',
  'peer.complete',
  'event.summary', 'project.apps_summary', 'approval.summary', 'system.alerts_summary', 'provider.status_summary',
]);

export function appOfCmd(cmd: string, targetId?: string | null): string | null {
  if (cmd.startsWith('peer.')) return 'peer';
  if (cmd.startsWith('browsers.')) return 'browsers';
  const appTarget = isAppTargetId(targetId);
  if (appTarget) return appTarget;
  if (isBrowserTargetId(targetId) || cmd.startsWith('browser.')) return 'browser';
  if (cmd.startsWith('fetch.')) return 'fetch';
  const builtin = staticAppOf(cmd);
  if (builtin && builtin !== 'daemon') return builtin;
  const prefix = cmd.split('.')[0];
  return prefix || null;
}

const REASONS: Record<Risk, string> = {
  read: '普通成员调用工具，需管理员授权确认',
  internal: '普通成员调用能力，需管理员授权确认',
  recoverable: '普通成员调用工具，需管理员授权确认',
  external: '会影响外部，或者做了就不能撤销',
  interrupt: '会中断正在运行的 Agent',
};

export interface VerdictOptions {
  allowAuto?: boolean;
  triggeredBy?: string | null;
  channel?: string | null;
  app?: string | null;
  isReadOnly?: boolean;
  nowIso?: string;
  commandPolicy?: GrantCommandPolicy;
}

export type Verdict = { authorization: 'direct' | 'auto' | 'rule'; rule?: Rule } | 'ask';

// daemon 和界面共用这一个判定。只管 Agent 发起的调用：user 就是做确认的人，它的调用直接执行。
// 当 triggeredBy 是普通成员（非活跃 owner）时：仅频道内对话命令放行，其余全部查 member 预授权/已批准规则，未命中一律 ask（严禁继承 owner 规则或 auto_run）。
// interrupt 的规则只按 cmd 匹配；target 是目标 ID（app:<服务名>、browser:<浏览器名> 或 local）。
export function verdict(store: Store, risk: Risk, project: string, cmd: string, target: string | null, options?: VerdictOptions): Verdict {
  const triggeredBy = options?.triggeredBy ?? null;
  const { isOwner: isOwnerActor, actor } = resolveTurnActor(store, triggeredBy);
  if (!isOwnerActor) {
    if (options?.commandPolicy?.(cmd).ownerOnly) return 'ask';
    if (MEMBER_DIRECT_CMDS.has(cmd)) return { authorization: 'direct' };
    if (!actor || actor.status !== 'active') return 'ask';
    const actorCaller = userCaller(actor.account);
    if (options?.channel != null) {
      if (!store.canUserReadChannel(actorCaller, options.channel)) return 'ask';
    } else if (project) {
      if (!store.canUserSeeProject(actorCaller, project)) return 'ask';
    }
    const rule = store.matchRule(project, cmd, risk === 'interrupt' ? null : target, {
      granteeType: 'member',
      userId: actor.id,
      channelId: options?.channel ?? null,
      app: options?.app ?? appOfCmd(cmd, target),
      isReadOnly: options?.isReadOnly ?? (risk === 'read'),
      nowIso: options?.nowIso,
    });
    if (rule) return { authorization: 'rule', rule };
    return 'ask';
  }
  if (risk !== 'external' && risk !== 'interrupt') return { authorization: 'direct' };
  const rule = store.matchRule(project, cmd, risk === 'interrupt' ? null : target, {
    granteeType: 'owner',
    app: options?.app ?? appOfCmd(cmd, target),
    isReadOnly: options?.isReadOnly ?? false,
    nowIso: options?.nowIso,
  });
  if (rule) return { authorization: 'rule', rule };
  if (risk === 'external' && options?.allowAuto !== false && store.getProject(project)?.auto_run) return { authorization: 'auto' };
  return 'ask';
}

export const ruleRef = z.object({ id: z.number(), scope: z.enum(['project', 'all']), project: z.string().nullable(), cmd: z.string(), target_id: z.string().nullable() });
export type RuleRef = z.output<typeof ruleRef>;
export type Released = { authorization: 'once' | 'rule' | 'auto'; rule?: RuleRef };
// 推给界面的只有这几项，界面据此重读 approval.list。approved 是 daemon 重启前发起的请求已同意、等发起者重试。
export type ApprovalChange = { id: number; state: 'waiting' | 'executing' | 'approved' | 'rejected' | 'expired'; project: string | null; channel: string | null; requested_by?: string | null };
export type RuleChange = {
  action: 'grant' | 'revoke';
  rule_id: number;
  grantee_type: Rule['grantee_type'];
  grantee_id: string | null;
  scope: Rule['scope'];
  project: string | null;
  app: string | null;
};
type WaiterResult = Failure | Released | { detached: true };
type Waiter = { resolve(result: WaiterResult): void; cleanup(): void };

// 确认信息随请求写进执行记录的 body，daemon 重启后 approval.list 仍从记录列出。
const meta = z.object({
  risk: z.enum(risks),
  reason: z.string(),
  cause_id: z.number().nullable(),
  routed: z.boolean().optional(),
  source: z.object({ kind: z.string(), peer: z.string() }).optional(),
  requested_by: z.string().nullable().optional(),
  app: z.string().nullable().optional(),
  is_read_only: z.boolean().optional(),
  request_kind: z.enum(['tool', 'grant']).optional(),
  target_channel: z.string().nullable().optional(),
});
export type ApprovalMeta = z.output<typeof meta>;
const waitingBody = z.looseObject({ arguments: z.unknown(), schedule_summary: scheduleSummary.optional(), approval: meta.optional(), rule: ruleRef.optional() });
const parsed = (row: Row) => waitingBody.parse(JSON.parse(row.body));
const callBase = (row: Row) => {
  const { arguments: args, schedule_summary } = parsed(row);
  return { arguments: args, ...(schedule_summary ? { schedule_summary } : {}) };
};

const SENSITIVE_KEY_RE = /^(?:password|passwd|pwd|pgpassword|token|(?:access|refresh|id|auth)[-_]?token|api[-_]?key|apikey|authorization|proxy-authorization|secret|client[-_]?secret|private[-_]?key|key|cookie|set-cookie|x-api-key|x-auth-token)$|(?:^|[_-])(?:password|passwd|pwd|secret|api[-_]?key|apikey)$/i;
const URL_CREDS_RE = /([a-z][a-z0-9+.-]*:\/\/)(?:[^/\s:@?#]+(?::[^/\s@?#]*)?|:[^/\s@?#]+)@/gi;
const COOKIE_HEADER_RE = /((?:^|[\s"'`?&;]|--)(?:set-)?cookie["']?\s*:\s*)([^\r\n"'`]+)/gi;
const KV_SECRET_RE = /((?:^|[\s"'`?&;,{[(]|--)(?:x-api-key|x-auth-token|proxy-authorization|set-cookie|cookie|api[-_]?key|apikey|(?:access|refresh|id|auth)[-_]?token|token|client[-_]?secret|secret|private[-_]?key|pgpassword|password|passwd|pwd|authorization)["']?\s*[:=]\s*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|(?:Bearer|Basic)[ \t]+[\w.~+/-]+=*|\[REDACTED\]|[^\s&"'`,;\]}#]+)/gi;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)([ \t]+)[\w.~+/-]+=*/gi;
const TOKEN_PREFIX_RE = /\b(?:oct_|ocn_|sk-|ghp_)[\w-]+/gi;
const PREVIEW_MAX = 2000;
const PREVIEW_KEYS = ['command', 'cmd', 'sql', 'query', 'script', 'code', 'url', 'path', 'file_path', 'body', 'content', 'text', 'message', 'prompt', 'selector', 'action'] as const;

export function sanitizeApprovalText(text: string): string {
  return text
    .replace(URL_CREDS_RE, '$1[REDACTED]@')
    .replace(COOKIE_HEADER_RE, '$1[REDACTED]')
    .replace(KV_SECRET_RE, (_match, key: string, value: string) => (value.startsWith('"') && value.endsWith('"') ? `${key}"[REDACTED]"`
      : value.startsWith("'") && value.endsWith("'") ? `${key}'[REDACTED]'` : `${key}[REDACTED]`))
    .replace(AUTH_SCHEME_RE, '$1$2[REDACTED]')
    .replace(TOKEN_PREFIX_RE, '[REDACTED]');
}

export function sanitizeApprovalValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (typeof value === 'string') return sanitizeApprovalText(value);
  if (value && typeof value === 'object') {
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    try {
      if (Array.isArray(value)) return value.map(item => sanitizeApprovalValue(item, depth + 1, seen));
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : sanitizeApprovalValue(v, depth + 1, seen);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

const clipPreview = (text: string) => (text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX)}…` : text);

export function approvalPreview(args: unknown, target: string | null = null): string | null {
  const safe = sanitizeApprovalValue(args);
  if (typeof safe === 'string') {
    const text = safe.trim();
    return text ? clipPreview(text) : null;
  }
  if (!safe || typeof safe !== 'object' || Array.isArray(safe)) return null;
  const obj = safe as Record<string, unknown>;
  for (const key of PREVIEW_KEYS) {
    const raw = obj[key];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const text = raw.trim();
    if (key === 'url' && typeof obj.method === 'string' && obj.method.trim()) {
      return clipPreview(`${obj.method.trim().toUpperCase()} ${text}`);
    }
    return clipPreview(text);
  }
  const entries = Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== '');
  const filtered = entries.length > 1 && target ? entries.filter(([k, v]) => !(k === 'host' && v === target)) : entries;
  if (!filtered.length) return null;
  const lines = filtered.map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  return clipPreview(lines.join('\n'));
}


const decisions = ['once', 'project', 'all', 'channel', 'reject'] as const;
const grantScopeModes = ['cmd', 'app', 'app_read'] as const;
const text = z.string().trim().min(1);
export function createApprovals({ store, now, report, publish, chains, triggeredBy }: {
  store: Store;
  now: () => Date;
  // 回调与确认结果在同一事务内写入，提交后推送时间线。
  report: (channel: string, body: string, event: { type: Exclude<SystemEventType, 'connector.updated' | 'schedule.fired'>; object: string; payload?: Record<string, string | number | boolean | null>; request_id?: string | null; targets?: string[] }) => Row;
  publish: (row: Row) => void;
  // 调用者这一轮消息的链路（运行器记着），用来推出引出这次调用的用户消息。
  chains: (caller: string) => string[] | undefined;
  triggeredBy?: (caller: string) => string | null;
}) {
  // 发起它的那一轮还在等的请求：放行或失效时由这里交回结果。库里 waiting 而不在这里的，是 daemon 重启前发起的（原调用已不再等待）。
  const waiters = new Map<number, Waiter>();
  const listeners = new Set<(change: ApprovalChange) => void>();
  const ruleListeners = new Set<(change: RuleChange) => void>();
  const notifyRule = (action: RuleChange['action'], r: Rule) => {
    const change: RuleChange = {
      action,
      rule_id: r.id,
      grantee_type: r.grantee_type,
      grantee_id: r.grantee_id,
      scope: r.scope,
      project: r.project,
      app: r.app,
    };
    for (const listener of ruleListeners) listener(change);
  };
  const requestedByOf = (row: Row): string | null => {
    if (row.triggered_by) return row.triggered_by;
    try {
      return parsed(row).approval?.requested_by ?? null;
    } catch {
      return null;
    }
  };
  const notify = (row: Row, state: ApprovalChange['state']) => {
    const requested_by = requestedByOf(row);
    const change: ApprovalChange = {
      id: row.id, state, project: row.project, channel: row.channel,
      ...(requested_by ? { requested_by } : {}),
    };
    for (const listener of listeners) listener(change);
  };
  // 没有确认信息的是上一版本留下的，没有 request_id 的发起者没法重试认领，发起的 worker 已停止的没人能取用（之前的版本停止后、作废前崩溃留下的）：
  // 启动时仍记失效，不投事件（原调用都已不在）。
  const startup = now().toISOString();
  store.transaction(() => {
    for (const row of store.waitingCalls()) {
      const approvalMeta = parsed(row).approval;
      if (approvalMeta?.request_kind === 'grant') continue;
      if (row.request_id !== null && approvalMeta && !store.getAgent(row.from)?.stopped_at) continue;
      store.finishCall(row.id, { state: 'result', outcome: 'expired', finished_at: startup });
    }
  });

  const pendingRows = () => store.waitingCalls().filter(row => row.authorization === null && !parsed(row).approval?.routed);
  const metaOf = (row: Row) => {
    const found = parsed(row).approval;
    if (!found) throw new Error(`执行记录 ${row.id} 没有确认信息`);
    return found;
  };
  // 规则的目标：能力申请（grant）仅用 credential_id（内置应用为 null，已配置应用为 app:<name>）；凭证目标用记录 ID，其余（如 local）用目标名。
  const keyOf = (row: Row) => {
    const m = metaOf(row);
    if (m.request_kind === 'grant') return row.credential_id;
    return m.risk === 'interrupt' ? null : row.credential_id ?? row.target;
  };

  // 只从可信的链路推导，不接受参数：这一轮只有一条链路时，取链路上用户在频道发的那条消息；推不出时为空。
  function causeOf(caller: string) {
    const own = chains(caller);
    if (own?.length !== 1) return null;
    return store.chainCause(own[0]);
  }

  function release(id: number, waiter: Waiter, result: WaiterResult) {
    waiters.delete(id);
    waiter.cleanup();
    waiter.resolve(result);
  }

  // 结果告知请求所在频道的 main（第 7 节）；若原发起者是已脱离等待的 worker 且未停止，同时直投给原发起者使其用原 request_id 认领。
  const tell = (row: Row, text: string, decision: 'approved' | 'rejected' | 'expired' = 'expired') => {
    if (row.channel === null) return [];
    const fromRole = parseAgent(row.from)?.role;
    const notifyMain = !waiters.has(row.id) || fromRole !== 'main';
    const notifyOrigin = !waiters.has(row.id) && fromRole === 'worker' && store.getAgent(row.from)?.stopped_at === null ? [row.from] : [];
    if (!notifyMain && !notifyOrigin.length) return [];
    return [report(row.channel, text, {
      type: 'approval.resolved',
      object: `approval:${row.id}`,
      request_id: row.request_id,
      payload: { call_id: row.id, decision },
      ...(notifyOrigin.length ? { targets: notifyOrigin } : {}),
    })];
  };
  const what = (row: Row) => `${row.from} 的 ${row.cmd}${row.target === null ? '' : ` @ ${row.target}`}（执行记录 ${row.id}）`;
  const RETRY = '发起它的那一轮已结束，这次没有执行；发起者用同一 request_id 和参数重试时执行一次';

  // 等待中失效：发起它的那一轮结束（中断、停止）或调用资格作废。
  function expire(id: number) {
    const waiter = waiters.get(id);
    const row = store.get(id);
    if (!waiter || !row) return;
    const error = { code: 'FORBIDDEN' as const, message: '等待确认期间这次调用已失效，没有执行' };
    const reports = store.transaction(() => {
      store.finishCall(id, { state: 'result', outcome: 'expired', finished_at: now().toISOString(), body: JSON.stringify({ ...callBase(row), error }) });
      return tell(row, `${what(row)} 等待确认期间失效了，没有执行`);
    });
    release(id, waiter, { error });
    notify(row, 'expired');
    for (const report of reports) publish(report);
  }

  // daemon 重启前发起、还没处理或已同意待重试的请求，在发起者停止（worker.stop）或频道停止（agent.interrupt）时作废。
  // 还在等的请求不在这里：停止作废令牌，它们按上面的 expire 失效。
  // 在停止的同一事务里写：停止提交了作废也就提交了，不会留下没人能取用的请求。返回提交后要做的推送和通知。
  function drop(match: { from: string } | { channel: string }) {
    const rows = store.waitingCalls().filter(row => !waiters.has(row.id) && ('from' in match ? row.from === match.from : row.channel === match.channel));
    const error = { code: 'FORBIDDEN' as const, message: '发起者已停止，这次调用作废，没有执行' };
    const at = now().toISOString();
    const reports = rows.flatMap(row => {
      store.finishCall(row.id, { state: 'result', outcome: 'expired', finished_at: at, body: JSON.stringify({ ...callBase(row), error }) });
      return tell(row, `${what(row)} 因停止作废，没有执行`);
    });
    return () => {
      for (const row of rows) notify(row, 'expired');
      for (const report of reports) publish(report);
    };
  }

  // 还没处理的、已同意待重试的请求里，reasonOf 给出原因的都失效，原因写进错误，Agent 收到错误后自己决定怎么继续。
  // 和 drop 一样在调用方的事务里写，返回失效的请求 id 和提交后要做的交回结果、推送和通知。
  function expireWhere(reasonOf: (row: Row) => string | undefined) {
    const at = now().toISOString();
    const expired = store.waitingCalls().flatMap(row => {
      const reason = reasonOf(row);
      if (reason === undefined) return [];
      const error = { code: 'FORBIDDEN' as const, message: `${reason}，这次调用失效，没有执行` };
      store.finishCall(row.id, { state: 'result', outcome: 'expired', finished_at: at, body: JSON.stringify({ ...callBase(row), error }) });
      return [{ row, error, reports: tell(row, `${what(row)} 失效了：${reason}，没有执行`) }];
    });
    return {
      expired: expired.map(e => e.row.id),
      after() {
        for (const { row, error } of expired) {
          const waiter = waiters.get(row.id);
          if (waiter) release(row.id, waiter, { error });
          notify(row, 'expired');
        }
        for (const report of expired.flatMap(e => e.reports)) publish(report);
      },
    };
  }

  // 目标被删除或改了目标字段（第 6 节）：这个目标上的请求都失效。
  const expireTarget = (credential_id: string, reason: string) => expireWhere(row => row.credential_id === credential_id ? reason : undefined);

  // 停用、移除一条 cmd 或改了它的操作时（第 6.1.1、6.2 节）：它上面等待确认的请求都失效，含还在等的和 daemon 重启前留下的。
  const retire = (cmd: string, reason: string) => expireWhere(row => row.cmd === cmd ? reason : undefined).after;

  const isOwnerUserId = (userId: string | null) => {
    if (!userId) return true;
    if (userId === RESTRICTED_TRIGGERER) return false;
    return store.isOwnerId(userId);
  };

  function ruleCoversRow(rule: Rule, r: Row, nowIso: string): boolean {
    const rMeta = metaOf(r);
    if (rMeta.source || rMeta.request_kind === 'grant') return false;
    if (isRuleExpired(rule.expires_at, nowIso)) return false;
    if (rule.scope !== 'all' && r.project !== rule.project) return false;
    const rRequester = requestedByOf(r);
    const rIsOwner = isOwnerUserId(rRequester);
    const rTarget = keyOf(r);
    const rApp = normalizeRuleApp(rMeta.app ?? appOfCmd(r.cmd ?? '', rTarget));
    const ruleApp = normalizeRuleApp(rule.app);
    const appMatches = ruleAppMatches(ruleApp, rApp, { ruleTargetId: rule.target_id });
    const rReadOnly = rMeta.is_read_only ?? (rMeta.risk === 'read');
    if (rule.grantee_type === 'owner') {
      if (!rIsOwner) return false;
      const cmdMatch = rule.cmd === r.cmd
        || (rule.cmd === '*' && ruleApp !== null && ruleApp !== '*' && appMatches)
        || (rule.cmd === '*:read' && ruleApp !== null && ruleApp !== '*' && appMatches && rReadOnly);
      if (!cmdMatch) return false;
      if (rule.cmd === r.cmd && ruleApp !== null && rApp !== null && !appMatches) return false;
      if (rule.target_id !== null) return rTarget === rule.target_id;
      if (rule.cmd === r.cmd && rTarget !== null) return false;
      return true;
    }
    if (!rRequester || rRequester === RESTRICTED_TRIGGERER) return false;
    if (r.cmd && registeredCommandPolicy?.(r.cmd).ownerOnly) return false;
    const actor = findUserByIdOrAccount(store, rRequester);
    if (!actor || actor.status !== 'active' || actor.role === 'owner') return false;
    const effectiveChannel = rMeta.target_channel !== undefined ? rMeta.target_channel : r.channel;
    const actorCaller = userCaller(actor.account);
    if (effectiveChannel !== null) {
      if (!store.canUserReadChannel(actorCaller, effectiveChannel)) return false;
    } else if (r.project !== null) {
      if (!store.canUserSeeProject(actorCaller, r.project)) return false;
    }
    if (rule.grantee_type === 'user') {
      if (actor.id !== rule.grantee_id) return false;
    } else if (rule.grantee_type === 'channel') {
      if (effectiveChannel === null || effectiveChannel !== rule.grantee_id) return false;
    }
    const dynamicMatch = matchesDynamicWildcardRule(rule, rApp, { isReadOnly: rReadOnly });
    const cmdMatch = dynamicMatch
      || rule.cmd === r.cmd
      || (rule.cmd === '*' && ruleApp !== null && ruleApp !== '*' && appMatches)
      || (rule.cmd === '*:read' && ruleApp !== null && ruleApp !== '*' && appMatches && rReadOnly);
    if (!cmdMatch) return false;
    if (!dynamicMatch && rule.cmd === r.cmd && ruleApp !== null && rApp !== null && !appMatches) return false;
    if (rule.target_id !== null) return rTarget === rule.target_id;
    if (!dynamicMatch && rule.cmd === r.cmd && rule.source !== 'pregrant' && rTarget !== null && rTarget.startsWith('app:') && ruleApp !== 'peer') return false;
    return true;
  }

  let registeredCommandPolicy: GrantCommandPolicy | undefined;

  function decide(
    id: number,
    decision: typeof decisions[number],
    note: string | undefined,
    forwarded = false,
    opts?: { decidedBy?: string | null; grantScopeMode?: typeof grantScopeModes[number]; expiresAt?: string | null },
  ) {
    const at = now().toISOString();
    const deciderId = opts?.decidedBy ?? 'admin';
    const normalizedExpiresAt = normalizeExpiresAt(opts?.expiresAt);
    const { results, reports, rule } = store.transaction(() => {
      const found = store.get(id);
      const row = found?.kind === 'call' && found.state === 'waiting' && found.authorization === null ? found : undefined;
      if (!row) throw new CmdError('INVALID_ARGUMENTS', `等待确认的请求不存在或已处理：${id}`);
      const approval = metaOf(row);
      if (Boolean(approval.routed) !== forwarded) throw new CmdError('FORBIDDEN', '此请求须由指定节点确认');
      if (approval.source && (decision === 'project' || decision === 'all' || decision === 'channel')) {
        throw new CmdError('FORBIDDEN', '远端请求仅可单次确认');
      }
      if (note !== undefined && decision !== 'reject') throw new CmdError('INVALID_ARGUMENTS', '只有拒绝时可以带说明');

      const reports: Row[] = [];
      if (decision === 'reject') {
        const error = { code: 'FORBIDDEN' as const, message: note === undefined ? '用户拒绝了这次调用' : `用户拒绝了这次调用：${note}`, ...(note === undefined ? {} : { note }) };
        store.finishCall(id, {
          state: 'result', outcome: 'rejected', finished_at: at,
          decided_by: deciderId, reject_reason: note ?? null,
          body: JSON.stringify({ ...callBase(row), approval, error }),
        });
        if (approval.request_kind !== 'grant') {
          reports.push(...tell(row, `用户拒绝了 ${what(row)}${note === undefined ? '' : `，说明：${note}`}`, 'rejected'));
        }
        return { results: [{ row, state: 'rejected' as const, result: { error } }], reports, rule: undefined };
      }

      const requestedBy = requestedByOf(row);
      const isMemberRequest = !isOwnerUserId(requestedBy);
      const targetKey = keyOf(row);
      const callApp = approval.app ?? appOfCmd(row.cmd ?? '', targetKey);
      const scopeMode = opts?.grantScopeMode ?? 'cmd';

      let ruleCmd = row.cmd ?? '';
      let ruleApp: string | null = callApp;
      let ruleTargetId: string | null = targetKey;
      if (scopeMode === 'app' || scopeMode === 'app_read') {
        if (!callApp) throw new CmdError('INVALID_ARGUMENTS', '该请求没有关联应用，无法按应用粒度授权');
        if (isMemberRequest || decision === 'channel') {
          validateGrantableCommand(scopeMode === 'app' ? '*' : '*:read', callApp, registeredCommandPolicy);
        }
        ruleCmd = scopeMode === 'app' ? '*' : '*:read';
        ruleApp = callApp;
        ruleTargetId = isAppTargetId(targetKey) ? targetKey : null;
      }

      // 成员主动发起的能力申请（如 project.create / channel.create / 非 ownerOnly 工具或应用）
      if (approval.request_kind === 'grant') {
        if (decision === 'once') {
          throw new CmdError('INVALID_ARGUMENTS', '能力授权申请不支持单次（once）审批，请选择 project、channel、all 或 reject');
        }
        if (!requestedBy) throw new CmdError('INVALID_ARGUMENTS', '能力申请缺少申请人');
        validateGrantableCommand(ruleCmd, ruleApp ?? undefined, registeredCommandPolicy);
        if (isGlobalOnlyGrant(ruleCmd, ruleApp) && decision !== 'all') {
          throw new CmdError('INVALID_ARGUMENTS', '宿主机浏览器权限仅支持全局授权（all），不能按项目或频道授权');
        }
        if (decision === 'channel' && ruleCmd === 'project.create') {
          throw new CmdError('INVALID_ARGUMENTS', 'project.create 不支持频道级授权');
        }
        const grantee_type = decision === 'channel' ? 'channel' : 'user';
        const grantee_id = decision === 'channel' ? row.channel : requestedBy;
        if (!grantee_id) throw new CmdError('INVALID_ARGUMENTS', '频道级授权须关联频道');
        const allowAllScope = decision === 'all' || ruleCmd === 'project.create' || isGlobalOnlyGrant(ruleCmd, ruleApp);
        if (!allowAllScope && row.project === null) {
          throw new CmdError('INVALID_ARGUMENTS', '该能力申请未关联项目，不能按项目级授权，请选择全局（all）或拒绝');
        }
        const scope: 'project' | 'all' = allowAllScope ? 'all' : 'project';
        const ruleProject = scope === 'all' ? null : row.project;
        const createdRule = store.addRule({
          scope,
          project: ruleProject,
          cmd: ruleCmd,
          target_id: ruleTargetId,
          grantee_type,
          grantee_id,
          app: ruleApp,
          created_by: deciderId,
          expires_at: normalizedExpiresAt,
          source: 'approval',
          created_from: id,
          created_at: at,
        });
        store.finishCall(id, {
          state: 'result', outcome: 'succeeded', authorization: 'rule', finished_at: at, decided_by: deciderId,
          body: JSON.stringify({ ...callBase(row), rule: { id: createdRule.id, scope: createdRule.scope, project: createdRule.project, cmd: createdRule.cmd, target_id: createdRule.target_id }, result: { granted: true, rule_id: createdRule.id } }),
        });
        const covered = pendingRows().filter(r => r.id !== id && ruleCoversRow(createdRule, r, at));
        const ref: RuleRef = { id: createdRule.id, scope: createdRule.scope, project: createdRule.project, cmd: createdRule.cmd, target_id: createdRule.target_id };
        const releasedRows = covered.length
          ? approve(covered, 'rule', ref, r => `按用户新保存的规则放行了 ${what(r)}`, reports, deciderId)
          : [];
        return {
          results: [{ row, state: 'approved' as const, result: undefined }, ...releasedRows],
          reports,
          rule: createdRule,
        };
      }

      const project = row.project;
      if (project === null) throw new Error(`执行记录 ${id} 没有项目`);
      if (isGlobalOnlyGrant(ruleCmd, ruleApp) && (decision === 'project' || decision === 'channel')) {
        throw new CmdError('INVALID_ARGUMENTS', '宿主机浏览器权限仅支持单次（once）或全局授权（all），不能按项目或频道授权');
      }
      const effectiveChannel = approval.target_channel !== undefined ? approval.target_channel : row.channel;
      if (decision === 'channel' && (effectiveChannel === null || (row.channel !== null && effectiveChannel !== row.channel))) {
        throw new CmdError('INVALID_ARGUMENTS', '跨频道或未关联频道的请求不能创建频道级授权');
      }
      const createdRule = decision === 'once' ? undefined : store.addRule({
        scope: decision === 'all' ? 'all' : 'project',
        project: decision === 'all' ? null : project,
        cmd: ruleCmd,
        target_id: ruleTargetId,
        grantee_type: decision === 'channel' ? 'channel' : (isMemberRequest ? 'user' : 'owner'),
        grantee_id: decision === 'channel' ? row.channel : (isMemberRequest ? requestedBy : null),
        app: isMemberRequest || decision === 'channel' || scopeMode !== 'cmd' ? ruleApp : null,
        created_by: deciderId,
        expires_at: normalizedExpiresAt,
        source: 'approval',
        created_from: id,
        created_at: at,
      });
      // 新规则一并放行它覆盖的、还在等待的请求（第 7 节）。
      const covered = createdRule === undefined
        ? [row]
        : pendingRows().filter(r => r.id === row.id || ruleCoversRow(createdRule, r, at));
      if (createdRule) store.touchRule(createdRule.id, at);
      const ref = createdRule && { id: createdRule.id, scope: createdRule.scope, project: createdRule.project, cmd: createdRule.cmd, target_id: createdRule.target_id };
      const results = approve(
        covered,
        createdRule === undefined ? 'once' : 'rule',
        ref,
        r => (r.id === row.id ? `用户同意了 ${what(r)}` : `按用户新保存的规则放行了 ${what(r)}`),
        reports,
        deciderId,
      );
      return { results, reports, rule: createdRule };
    });
    settle(results, reports);
    if (rule) notifyRule('grant', rule);
    return {
      id,
      decision,
      decided_by: deciderId,
      ...(decision === 'reject' && note !== undefined ? { reject_reason: note } : {}),
      released: results.filter(r => r.state !== 'rejected').map(r => r.row.id),
      rule: rule ?? null,
    };
  }

  // 放行等待中的请求（在调用方的事务里写）：还在等的转为执行中，提交后交回结果；原调用已不再等待的记下授权，等发起者用同一 request_id 重试时执行
  // （mailbox 的 journal），规则写进 body，执行时写明放行它的规则。
  function approve(rows: Row[], authorization: Released['authorization'], ref: RuleRef | undefined, textOf: (row: Row) => string, reports: Row[], decidedBy?: string | null) {
    return rows.map(r => {
      if (waiters.has(r.id)) {
        store.update(r.id, { state: 'executing', authorization, ...(decidedBy !== undefined ? { decided_by: decidedBy } : {}) });
        reports.push(...tell(r, textOf(r), 'approved'));
        return { row: r, state: 'executing' as const, result: { authorization, rule: ref } as Failure | Released | undefined };
      }
      store.update(r.id, { authorization, ...(decidedBy !== undefined ? { decided_by: decidedBy } : {}), ...(ref ? { body: JSON.stringify({ ...parsed(r), rule: ref }) } : {}) });
      reports.push(...tell(r, `${textOf(r)}，${RETRY}`, 'approved'));
      return { row: r, state: 'approved' as const, result: undefined };
    });
  }
  function settle(results: { row: Row; state: ApprovalChange['state']; result: Failure | Released | undefined }[], reports: Row[]) {
    for (const { row: r, state, result } of results) {
      const waiter = waiters.get(r.id);
      if (waiter && result) release(r.id, waiter, result);
      notify(r, state);
    }
    for (const report of reports) publish(report);
  }

  // 打开项目的自动执行时（第 7 节，ui.md 第 2.3 节）：仅放行本项目由 owner/系统 触发且允许自动执行的待确认请求；
  // 普通成员触发的请求与中断类（desktop.restart/recycle）绝不因 auto_run 放行。
  function releaseAuto(project: string) {
    const reports: Row[] = [];
    const rows = pendingRows().filter(r =>
      r.project === project
      && isOwnerUserId(requestedByOf(r))
      && metaOf(r).request_kind !== 'grant'
      && metaOf(r).risk === 'external'
      && !metaOf(r).source
      && !isBrowserTargetId(r.credential_id));
    const results = approve(rows, 'auto', undefined, r => `项目打开了自动执行，放行了 ${what(r)}`, reports);
    return { released: rows.map(r => r.id), after: () => settle(results, reports) };
  }

  return {
    subscribe(listener: (change: ApprovalChange) => void) {
      listeners.add(listener);
    },
    onRuleChange(listener: (change: RuleChange) => void) {
      ruleListeners.add(listener);
    },
    // 等确认的请求写进记录时一并写下的确认信息。
    meta(
      caller: string,
      risk: Risk,
      reason: string | undefined,
      extra?: { requested_by?: string | null; app?: string | null; is_read_only?: boolean; request_kind?: 'tool' | 'grant'; target_channel?: string | null },
    ): ApprovalMeta {
      return {
        risk,
        reason: reason ?? REASONS[risk],
        cause_id: causeOf(caller),
        ...(extra?.requested_by !== undefined ? { requested_by: extra.requested_by } : {}),
        ...(extra?.app !== undefined ? { app: extra.app } : {}),
        ...(extra?.is_read_only !== undefined ? { is_read_only: extra.is_read_only } : {}),
        ...(extra?.request_kind !== undefined ? { request_kind: extra.request_kind } : {}),
        ...(extra?.target_channel !== undefined ? { target_channel: extra.target_channel } : {}),
      };
    },
    // 这一跳已按 waiting 写进记录：等用户处理，或等调用资格作废（signal）时失效。
    wait(row: Row, signal: AbortSignal | undefined) {
      return new Promise<WaiterResult>(resolve => {
        const onAbort = () => expire(row.id);
        waiters.set(row.id, { resolve, cleanup: () => signal?.removeEventListener('abort', onAbort) });
        notify(row, 'waiting');
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    // 调用方已提前返回 waiting（如 execute_batch）：解绑本轮 signal，保留待确认记录供批准后按原 request_id 认领；仍受 drop/expireWhere 约束。
    detach(id: number) {
      const waiter = waiters.get(id);
      if (!waiter) return false;
      release(id, waiter, { detached: true });
      return true;
    },
    // 发起者用同一 request_id 重试已同意、待重试的请求：直接转为执行中，不比对版本和 cmd 的内容（第 4.3 节）。
    take(row: Row): { rule?: RuleRef } {
      store.update(row.id, { state: 'executing' });
      return { rule: parsed(row).rule };
    },

    resolveExternal(id: number, decision: 'approve' | 'reject') {
      const row = store.get(id);
      if (row?.state !== 'waiting' || row.authorization !== null || !metaOf(row).routed) return false;
      decide(id, decision === 'approve' ? 'once' : 'reject', undefined, true);
      return true;
    },
    drop,
    expireTarget,
    expireWhere,
    retire,
    releaseAuto,

    register(add: Register, registerOpts?: { commandPolicy?: GrantCommandPolicy }) {
      if (registerOpts?.commandPolicy) registeredCommandPolicy = registerOpts.commandPolicy;
      add({
        name: 'approval.list',
        description: '列出等待确认的请求。owner 看到全部项目与成员申请；普通成员仅看到自己触发或提交的待确认请求。',
        schema: z.strictObject({}),
        roles: ['user'],
        risk: 'read',
        execute(_args, { caller }) {
          const isOwner = store.isOwner(caller);
          const callerId = userAccountOf(caller) ?? null;
          const rows = isOwner
            ? pendingRows()
            : pendingRows().filter(row => callerId !== null && requestedByOf(row) === callerId);
          return {
            approvals: rows.map(row => {
              const { risk, reason, cause_id, source, app, is_read_only, request_kind } = metaOf(row);
              const browser = isBrowserTargetId(row.credential_id);
              const base = callBase(row);
              const sanitizedArgs = sanitizeApprovalValue(base.arguments);
              const preview = base.schedule_summary ? null : approvalPreview(sanitizedArgs, row.target);
              const requestedBy = requestedByOf(row);
              const requester = requestedBy ? store.getUser(requestedBy) : undefined;
              return {
                id: row.id, project: row.project, channel: row.channel, from: row.from, cmd: row.cmd, target: row.target,
                arguments: sanitizedArgs, ...(base.schedule_summary ? { schedule_summary: base.schedule_summary } : {}),
                ...(preview ? { preview } : {}),
                risk, reason, cause_id, ...(source ? { source, peer: source.peer } : {}),
                ...(requestedBy ? { requested_by: requestedBy, requested_by_name: requester?.display_name ?? requestedBy } : {}),
                requested_by_role: requester?.role ?? null,
                ...(app ? { app } : {}),
                ...(is_read_only !== undefined ? { is_read_only } : {}),
                ...(request_kind ? { request_kind } : {}),
                created_at: row.created_at, ...(browser === null ? {} : { browser }),
              };
            }),
          };
        },
      });

      add({
        name: 'approval.summary',
        description: '只读查看当前项目或频道的待确认审批摘要（严格脱敏，不含参数、预览或凭证，普通成员轮次仅返回本人申请或触发的条目）。',
        schema: z.strictObject({
          channel: text.optional(),
          limit: z.int().min(1).max(50).default(20),
        }),
        roles: ['main'],
        risk: 'read',
        noReplay: true,
        execute({ channel, limit }, { caller }) {
          const agent = locateAgent(store, caller);
          if (!agent) throw new CmdError('FORBIDDEN', '不能读取审批摘要');
          const project = store.getProject(agent.project);
          if (!project) throw new CmdError('FORBIDDEN', '不能读取审批摘要');
          if (channel !== undefined && store.getChannel(channel)?.project !== project.id) {
            throw new CmdError('NOT_FOUND', '项目下没有此频道');
          }
          const turnTrigger = triggeredBy?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null;
          const { isOwner, actor } = resolveTurnActor(store, turnTrigger);
          if (!isOwner) {
            if (!actor || actor.status !== 'active' || project.kind === 'internal') {
              throw new CmdError('FORBIDDEN', '无权查看该项目审批摘要');
            }
            const actorCaller = userCaller(actor.account);
            if (channel !== undefined) {
              if (!store.canUserReadChannel(actorCaller, channel)) throw new CmdError('FORBIDDEN', '无权查看该频道审批摘要');
            } else if (!store.canUserSeeProject(actorCaller, project.id)) {
              throw new CmdError('FORBIDDEN', '无权查看该项目审批摘要');
            }
          }
          const matched = pendingRows().filter(row => {
            if (row.project !== project.id) return false;
            if (channel !== undefined && row.channel !== channel) return false;
            if (!isOwner) {
              if (!actor || requestedByOf(row) !== actor.id) return false;
              if (row.channel !== null && !store.canUserReadChannel(userCaller(actor.account), row.channel)) return false;
            }
            return true;
          });
          const sliced = matched.slice(0, limit).map(row => {
            const m = metaOf(row);
            const requestedBy = requestedByOf(row);
            const requester = requestedBy ? store.getUser(requestedBy) : undefined;
            return {
              id: row.id,
              channel: row.channel,
              cmd: row.cmd,
              app: normalizeRuleApp(m.app ?? appOfCmd(row.cmd ?? '', keyOf(row))),
              risk: m.risk,
              request_kind: m.request_kind ?? 'tool',
              reason: m.reason,
              requested_by_role: requester?.role ?? null,
              created_at: row.created_at,
            };
          });
          return {
            project: project.id,
            channel: channel ?? null,
            total: matched.length,
            count: sliced.length,
            approvals: sliced,
          };
        },
      });

      add({
        name: 'approval.request_grant',
        description: '普通成员按需申请能力授权（如 project.create、channel.create 或指定应用/命令），生成等待管理员审批的请求。',
        schema: z.strictObject({
          cmd: text,
          project: text.optional(),
          channel: text.optional(),
          app: text.optional(),
          reason: z.string().trim().min(1).max(300).optional(),
        }),
        roles: ['user'],
        risk: 'internal',
        execute({ cmd, project, channel, app, reason }, { caller, request_id }) {
          const me = store.getUserByCaller(caller);
          if (!me || me.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
          const { app: normalizedApp, targetId } = normalizeGrantAppAndTarget(store, cmd, app, null, { inferAppTarget: true });
          validateGrantableCommand(cmd, normalizedApp, registeredCommandPolicy);
          let resolvedProject = project ?? null;
          let resolvedChannel = channel ?? null;
          if (resolvedChannel !== null) {
            const ch = store.getChannel(resolvedChannel);
            if (!ch || !store.canUserReadChannel(caller, ch.id)) {
              throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${resolvedChannel}`);
            }
            if (resolvedProject !== null && ch.project !== resolvedProject) {
              throw new CmdError('INVALID_ARGUMENTS', '频道与项目不匹配');
            }
            resolvedProject = ch.project;
          } else if (resolvedProject !== null) {
            const proj = store.getProject(resolvedProject);
            if (!proj || proj.kind === 'internal' || !store.canUserSeeProject(caller, proj.id)) {
              throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${resolvedProject}`);
            }
          }
          const at = now().toISOString();
          const row = store.insert({
            project: resolvedProject,
            channel: resolvedChannel,
            from: caller,
            to: 'daemon',
            kind: 'call',
            body: JSON.stringify({
              arguments: { cmd, ...(resolvedProject ? { project: resolvedProject } : {}), ...(resolvedChannel ? { channel: resolvedChannel } : {}), ...(normalizedApp ? { app: normalizedApp } : {}) },
              approval: {
                risk: 'internal',
                reason: reason ?? '成员申请能力授权',
                cause_id: null,
                requested_by: me.id,
                app: normalizedApp ?? null,
                is_read_only: cmd === '*:read',
                request_kind: 'grant',
              },
            }),
            status: 'done',
            request_id: request_id ?? null,
            chain_id: null,
            hops: 0,
            cmd,
            target: normalizedApp ?? null,
            credential_id: targetId,
            state: 'waiting',
            authorization: null,
            origin: 'user',
            triggered_by: me.id,
            created_at: at,
          });
          notify(row, 'waiting');
          return { id: row.id, state: 'waiting', cmd, project: row.project, channel: row.channel, requested_by: me.id };
        },
      });

      add({
        name: 'approval.decide',
        description: '处理一条等待确认的请求（仅限 owner，多管理员或签先到先得）。decision：once 同意这次；project 同意项目内；all 始终同意；channel 按当前频道授权；reject 拒绝，可带 note/reason。\n成员触发的请求保存为 user 或 channel 授权规则，绝不写入 owner 规则。',
        schema: z.strictObject({
          id: z.int().positive(),
          decision: z.enum(decisions),
          note: z.string().trim().min(1).max(500).optional(),
          reason: z.string().trim().min(1).max(500).optional(),
          grant_scope_mode: z.enum(grantScopeModes).optional(),
          expires_at: z.iso.datetime({ offset: true }).optional(),
        }),
        roles: ['user'],
        ownerOnly: true,
        risk: 'internal',
        execute: ({ id, decision, note, reason, grant_scope_mode, expires_at }, { caller }) =>
          decide(id, decision, reason ?? note, false, {
            decidedBy: userAccountOf(caller) ?? 'admin',
            grantScopeMode: grant_scope_mode,
            expiresAt: expires_at ?? null,
          }),
      });

      add({
        name: 'rule.grant',
        description: '为指定普通成员或频道直接写入预授权规则（仅限 owner），写入后一并放行被覆盖的等待确认请求。',
        schema: z.strictObject({
          grantee_type: z.enum(['user', 'channel']),
          grantee_id: text,
          scope: z.enum(['project', 'all']),
          project: text.optional(),
          app: text.optional(),
          cmd: text,
          target_id: text.optional(),
          expires_at: z.iso.datetime({ offset: true }).optional(),
        }),
        roles: ['user'],
        ownerOnly: true,
        risk: 'internal',
        execute({ grantee_type, grantee_id, scope, project, app, cmd, target_id, expires_at }, { caller }) {
          const normalized = normalizeGrantAppAndTarget(store, cmd, app, target_id);
          validateGrantableCommand(cmd, normalized.app, registeredCommandPolicy, { allowDynamicWildcard: true, targetId: normalized.targetId });
          if (isGlobalOnlyGrant(cmd, normalized.app) && (grantee_type !== 'user' || scope !== 'all')) {
            throw new CmdError('INVALID_ARGUMENTS', '宿主机浏览器权限仅支持对成员授予全局（all）权限');
          }
          const normalizedExpiresAt = normalizeExpiresAt(expires_at);
          const at = now().toISOString();
          const deciderId = userAccountOf(caller) ?? 'admin';
          const { rule, results, reports } = store.transaction(() => {
            let resolvedProject: string | null = null;
            if (grantee_type === 'user') {
              const targetUser = store.getUser(grantee_id);
              if (!targetUser) throw new CmdError('NOT_FOUND', `用户不存在：${grantee_id}`);
            } else {
              const ch = store.getChannel(grantee_id);
              if (!ch) throw new CmdError('NOT_FOUND', `频道不存在：${grantee_id}`);
              if (store.getProject(ch.project)?.kind === 'internal') {
                throw new CmdError('FORBIDDEN', '不能对内部项目频道授予普通成员权限');
              }
              resolvedProject = ch.project;
            }
            if (scope === 'project') {
              const p = project ?? resolvedProject;
              if (!p) throw new CmdError('INVALID_ARGUMENTS', '项目级预授权须指定 project');
              const proj = store.getProject(p);
              if (!proj) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${p}`);
              if (proj.kind === 'internal') throw new CmdError('FORBIDDEN', '不能对内部项目授予普通成员权限');
              if (resolvedProject !== null && p !== resolvedProject) {
                throw new CmdError('INVALID_ARGUMENTS', '频道不属于指定项目');
              }
              resolvedProject = p;
            } else if (project !== undefined) {
              throw new CmdError('INVALID_ARGUMENTS', '全局预授权不能指定 project');
            } else {
              resolvedProject = null;
            }
            const rule = store.addRule({
              scope,
              project: resolvedProject,
              cmd,
              target_id: normalized.targetId,
              grantee_type,
              grantee_id,
              app: normalized.app ?? null,
              created_by: deciderId,
              expires_at: normalizedExpiresAt,
              source: 'pregrant',
              created_from: null,
              created_at: at,
            });
            const reports: Row[] = [];
            const covered = pendingRows().filter(r => ruleCoversRow(rule, r, at));
            const ref: RuleRef = { id: rule.id, scope: rule.scope, project: rule.project, cmd: rule.cmd, target_id: rule.target_id };
            const results = covered.length
              ? approve(covered, 'rule', ref, r => `按管理员预授权规则放行了 ${what(r)}`, reports, deciderId)
              : [];
            if (covered.length) store.touchRule(rule.id, at);
            return { rule, results, reports };
          });
          if (results.length) settle(results, reports);
          notifyRule('grant', rule);
          return { rule, released: results.map(r => r.row.id) };
        },
      });

      add({
        name: 'rule.list',
        description: '列出保存的确认与预授权规则。owner 查看全部规则；普通成员仅查看授予自身及所在频道的规则。',
        schema: z.strictObject({
          grantee_type: z.enum(ruleGranteeTypes).optional(),
          grantee_id: text.optional(),
        }),
        roles: ['user'],
        risk: 'read',
        execute({ grantee_type, grantee_id }, { caller }) {
          const isOwner = store.isOwner(caller);
          const callerId = userAccountOf(caller);
          let rules: Rule[];
          if (isOwner) {
            rules = store.listRules().filter(r =>
              (grantee_type === undefined || r.grantee_type === grantee_type)
              && (grantee_id === undefined || r.grantee_id === grantee_id),
            );
          } else {
            if (!callerId) return { rules: [] };
            rules = store.listRulesForUser(callerId).filter(r =>
              (grantee_type === undefined || r.grantee_type === grantee_type)
              && (grantee_id === undefined || r.grantee_id === grantee_id),
            );
          }
          return {
            rules: rules.map(rule => {
              const grantee_name = rule.grantee_type === 'user' && rule.grantee_id
                ? (store.getUser(rule.grantee_id)?.display_name ?? rule.grantee_id)
                : rule.grantee_type === 'channel' && rule.grantee_id
                  ? (store.getChannel(rule.grantee_id)?.name ?? rule.grantee_id)
                  : null;
              return {
                ...rule,
                grantee_name,
                target: rule.target_id === null ? null : isAppTargetId(rule.target_id) ?? isBrowserTargetId(rule.target_id) ?? rule.target_id,
              };
            }),
          };
        },
      });

      add({
        name: 'rule.revoke',
        description: '撤销一条确认或预授权规则（仅限 owner），之后同样的调用恢复询问。',
        schema: z.strictObject({ id: z.int().positive() }),
        roles: ['user'],
        ownerOnly: true,
        risk: 'internal',
        execute({ id }) {
          const existing = store.listRules().find(r => r.id === id);
          if (!existing || !store.deleteRule(id)) throw new CmdError('INVALID_ARGUMENTS', `规则不存在：${id}`);
          notifyRule('revoke', existing);
          return { revoked: id };
        },
      });
    },
  };
}

export type Approvals = ReturnType<typeof createApprovals>;
