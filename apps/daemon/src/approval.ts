// 授权确认与规则：按风险级别判定直接执行、按规则、自动执行还是等用户确认；approval.list/decide、rule.list/revoke。见 docs/design.md 第 7 节。
import { z } from 'zod';
import { CmdError, type Failure } from '@octopus/catalog';
import { parseAgent } from './address.ts';
import type { Register } from './index.ts';
import { isBrowserTargetId, isAppTargetId } from './apps.ts';
import { scheduleSummary } from './schedules.ts';
import type { SystemEventType } from './events.ts';
import type { Row, Rule, Store } from './store.ts';

// 决策表的行（第 7 节）：只读；daemon 内部（含产物）；可恢复；影响外部或不可逆；会中断 Agent（desktop.restart/recycle，自动执行下仍确认）。
export const risks = ['read', 'internal', 'recoverable', 'external', 'interrupt'] as const;
export type Risk = typeof risks[number];
// reason 是 cmd 注册时声明的确认原因，没声明时用风险级别的通用原因。
export type Policy = (name: string) => { risk: Risk; reason?: string };

const REASONS: Record<'external' | 'interrupt', string> = {
  external: '会影响外部，或者做了就不能撤销',
  interrupt: '会中断正在运行的 Agent',
};

export type Verdict = { authorization: 'direct' | 'auto' | 'rule'; rule?: Rule } | 'ask';

// daemon 和界面共用这一个判定。只管 Agent 发起的调用：user 就是做确认的人，它的调用直接执行。
// interrupt 的规则只按 cmd 匹配；target 是目标 ID（app:<服务名>、browser:<浏览器名> 或 local）。
export function verdict(store: Store, risk: Risk, project: string, cmd: string, target: string | null, options?: { allowAuto?: boolean }): Verdict {
  if (risk !== 'external' && risk !== 'interrupt') return { authorization: 'direct' };
  const rule = store.matchRule(project, cmd, risk === 'interrupt' ? null : target);
  if (rule) return { authorization: 'rule', rule };
  if (risk === 'external' && options?.allowAuto !== false && store.getProject(project)?.auto_run) return { authorization: 'auto' };
  return 'ask';
}

export const ruleRef = z.object({ id: z.number(), scope: z.enum(['project', 'all']), project: z.string().nullable(), cmd: z.string(), target_id: z.string().nullable() });
export type RuleRef = z.output<typeof ruleRef>;
export type Released = { authorization: 'once' | 'rule' | 'auto'; rule?: RuleRef };
// 推给界面的只有这几项，界面据此重读 approval.list。approved 是 daemon 重启前发起的请求已同意、等发起者重试。
export type ApprovalChange = { id: number; state: 'waiting' | 'executing' | 'approved' | 'rejected' | 'expired'; project: string | null; channel: string | null };
type WaiterResult = Failure | Released | { detached: true };
type Waiter = { resolve(result: WaiterResult): void; cleanup(): void };

// 确认信息随请求写进执行记录的 body，daemon 重启后 approval.list 仍从记录列出。
const meta = z.object({ risk: z.enum(['external', 'interrupt']), reason: z.string(), cause_id: z.number().nullable(), routed: z.boolean().optional(), source: z.object({ kind: z.string(), peer: z.string() }).optional() });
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


const decisions = ['once', 'project', 'all', 'reject'] as const;
export function createApprovals({ store, now, report, publish, chains }: {
  store: Store;
  now: () => Date;
  // 回调与确认结果在同一事务内写入，提交后推送时间线。
  report: (channel: string, body: string, event: { type: Exclude<SystemEventType, 'connector.updated' | 'schedule.fired'>; object: string; payload?: Record<string, string | number | boolean | null>; request_id?: string | null; targets?: string[] }) => Row;
  publish: (row: Row) => void;
  // 调用者这一轮消息的链路（运行器记着），用来推出引出这次调用的用户消息。
  chains: (caller: string) => string[] | undefined;
}) {
  // 发起它的那一轮还在等的请求：放行或失效时由这里交回结果。库里 waiting 而不在这里的，是 daemon 重启前发起的（原调用已不再等待）。
  const waiters = new Map<number, Waiter>();
  const listeners = new Set<(change: ApprovalChange) => void>();
  const notify = (row: Row, state: ApprovalChange['state']) => {
    for (const listener of listeners) listener({ id: row.id, state, project: row.project, channel: row.channel });
  };
  // 没有确认信息的是上一版本留下的，没有 request_id 的发起者没法重试认领，发起的 worker 已停止的没人能取用（之前的版本停止后、作废前崩溃留下的）：
  // 启动时仍记失效，不投事件（原调用都已不在）。
  const startup = now().toISOString();
  store.transaction(() => {
    for (const row of store.waitingCalls()) {
      if (row.request_id !== null && parsed(row).approval && !store.getAgent(row.from)?.stopped_at) continue;
      store.finishCall(row.id, { state: 'result', outcome: 'expired', finished_at: startup });
    }
  });

  const pendingRows = () => store.waitingCalls().filter(row => row.authorization === null && !parsed(row).approval?.routed);
  const metaOf = (row: Row) => {
    const found = parsed(row).approval;
    if (!found) throw new Error(`执行记录 ${row.id} 没有确认信息`);
    return found;
  };
  // 规则的目标：凭证目标用记录 ID，改名、同名重建都不会串；其余（如 local）用目标名。
  const keyOf = (row: Row) => metaOf(row).risk === 'interrupt' ? null : row.credential_id ?? row.target;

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

  function decide(id: number, decision: typeof decisions[number], note: string | undefined, forwarded = false) {
    const found = store.get(id);
    const row = found?.kind === 'call' && found.state === 'waiting' && found.authorization === null ? found : undefined;
    if (!row) throw new CmdError('INVALID_ARGUMENTS', `等待确认的请求不存在或已处理：${id}`);
    const approval = metaOf(row);
    if (Boolean(approval.routed) !== forwarded) throw new CmdError('FORBIDDEN', '此请求须由指定节点确认');
    if (approval.source && (decision === 'project' || decision === 'all')) throw new CmdError('FORBIDDEN', '远端请求仅可单次确认');
    if (note !== undefined && decision !== 'reject') throw new CmdError('INVALID_ARGUMENTS', '只有拒绝时可以带说明');
    const at = now().toISOString();
    const { results, reports, rule } = store.transaction(() => {
      const reports: Row[] = [];
      if (decision === 'reject') {
        const error = { code: 'FORBIDDEN' as const, message: note === undefined ? '用户拒绝了这次调用' : `用户拒绝了这次调用：${note}`, ...(note === undefined ? {} : { note }) };
        store.finishCall(id, { state: 'result', outcome: 'rejected', finished_at: at, body: JSON.stringify({ ...callBase(row), error }) });
        reports.push(...tell(row, `用户拒绝了 ${what(row)}${note === undefined ? '' : `，说明：${note}`}`, 'rejected'));
        return { results: [{ row, state: 'rejected' as const, result: { error } }], reports, rule: undefined };
      }
      const project = row.project;
      if (project === null) throw new Error(`执行记录 ${id} 没有项目`);
      const rule = decision === 'once' ? undefined : store.addRule({
        scope: decision, project: decision === 'project' ? project : null, cmd: row.cmd ?? '', target_id: keyOf(row), created_from: id, created_at: at,
      });
      // 新规则一并放行它覆盖的、还在等待的请求（第 7 节）。
      const covered = rule === undefined ? [row] : pendingRows().filter(r =>
        !metaOf(r).source && r.cmd === rule.cmd && keyOf(r) === rule.target_id && (rule.scope === 'all' || r.project === rule.project));
      if (rule) store.touchRule(rule.id, at);
      const ref = rule && { id: rule.id, scope: rule.scope, project: rule.project, cmd: rule.cmd, target_id: rule.target_id };
      const results = approve(covered, rule === undefined ? 'once' : 'rule', ref, r => (r.id === row.id ? `用户同意了 ${what(r)}` : `按用户新保存的规则放行了 ${what(r)}`), reports);
      return { results, reports, rule };
    });
    settle(results, reports);
    return { id, decision, released: results.filter(r => r.state !== 'rejected').map(r => r.row.id), rule: rule ?? null };
  }

  // 放行等待中的请求（在调用方的事务里写）：还在等的转为执行中，提交后交回结果；原调用已不再等待的记下授权，等发起者用同一 request_id 重试时执行
  // （mailbox 的 journal），规则写进 body，执行时写明放行它的规则。
  function approve(rows: Row[], authorization: Released['authorization'], ref: RuleRef | undefined, textOf: (row: Row) => string, reports: Row[]) {
    return rows.map(r => {
      if (waiters.has(r.id)) {
        store.update(r.id, { state: 'executing', authorization });
        reports.push(...tell(r, textOf(r), 'approved'));
        return { row: r, state: 'executing' as const, result: { authorization, rule: ref } as Failure | Released | undefined };
      }
      store.update(r.id, { authorization, ...(ref ? { body: JSON.stringify({ ...parsed(r), rule: ref }) } : {}) });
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

  // 打开项目的自动执行时（第 7 节，ui.md 第 2.3 节）：本项目等待中的普通请求（影响外部或不可逆）一并放行，记 auto；
  // 会中断 Agent 的（desktop.restart/recycle）仍等确认。在调用方的事务里写，返回放行的请求 id 和提交后要做的交回结果、推送和通知。
  function releaseAuto(project: string) {
    const reports: Row[] = [];
    const rows = pendingRows().filter(r => r.project === project && metaOf(r).risk === 'external' && !metaOf(r).source && !isBrowserTargetId(r.credential_id));
    const results = approve(rows, 'auto', undefined, r => `项目打开了自动执行，放行了 ${what(r)}`, reports);
    return { released: rows.map(r => r.id), after: () => settle(results, reports) };
  }

  return {
    subscribe(listener: (change: ApprovalChange) => void) {
      listeners.add(listener);
    },
    // 等确认的请求写进记录时一并写下的确认信息。
    meta(caller: string, risk: 'external' | 'interrupt', reason: string | undefined): ApprovalMeta {
      return { risk, reason: reason ?? REASONS[risk], cause_id: causeOf(caller) };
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

    register(add: Register) {
      add({
        name: 'approval.list',
        description: '列出所有项目里等待确认的请求，每条带项目、频道、发起的 Agent、cmd、目标、参数、确认原因，以及引出它的用户消息 id（推不出时为空）；'
          + '目标是浏览器服务的带 browser（服务名），计划请求带 schedule_summary。',
        schema: z.strictObject({}),
        roles: ['user'],
        risk: 'read',
        execute() {
          return {
            approvals: pendingRows().map(row => {
              const { risk, reason, cause_id, source } = metaOf(row);
              const browser = isBrowserTargetId(row.credential_id);
              const base = callBase(row);
              const sanitizedArgs = sanitizeApprovalValue(base.arguments);
              const preview = base.schedule_summary ? null : approvalPreview(sanitizedArgs, row.target);
              return {
                id: row.id, project: row.project, channel: row.channel, from: row.from, cmd: row.cmd, target: row.target,
                arguments: sanitizedArgs, ...(base.schedule_summary ? { schedule_summary: base.schedule_summary } : {}),
                ...(preview ? { preview } : {}),
                risk, reason, cause_id, ...(source ? { source, peer: source.peer } : {}), created_at: row.created_at, ...(browser === null ? {} : { browser }),
              };
            }),
          };
        },
      });

      add({
        name: 'approval.decide',
        description: '处理一条等待确认的请求。decision：once 同意这次；project 同意项目内，保存本项目的规则；all 始终同意，保存所有项目的规则；reject 拒绝，可带一句 note 回给发起的 Agent。\n规则按 cmd × 目标匹配，不看参数，保存后同一目标上这条 cmd 不再询问，并一并放行它覆盖的等待中请求。',
        schema: z.strictObject({ id: z.int().positive(), decision: z.enum(decisions), note: z.string().trim().min(1).max(500).optional() }),
        roles: ['user'],
        risk: 'internal',
        execute: ({ id, decision, note }) => decide(id, decision, note),
      });

      add({
        name: 'rule.list',
        description: '列出保存的确认规则：范围（project 本项目 / all 所有项目）、项目、cmd、目标（target_id 为 app:<服务名>、browser:<浏览器服务名> 或 local，target 为目标名）、由哪条执行记录写入、建立和最近使用的时间。',
        schema: z.strictObject({}),
        roles: ['user'],
        risk: 'read',
        execute() {
          return {
            rules: store.listRules().map(rule => ({
              ...rule,
              target: rule.target_id === null ? null : isAppTargetId(rule.target_id) ?? isBrowserTargetId(rule.target_id) ?? rule.target_id,
            })),
          };
        },
      });

      add({
        name: 'rule.revoke',
        description: '撤销一条确认规则，之后同样的调用恢复询问。',
        schema: z.strictObject({ id: z.int().positive() }),
        roles: ['user'],
        risk: 'internal',
        execute({ id }) {
          if (!store.deleteRule(id)) throw new CmdError('INVALID_ARGUMENTS', `规则不存在：${id}`);
          return { revoked: id };
        },
      });
    },
  };
}

export type Approvals = ReturnType<typeof createApprovals>;
