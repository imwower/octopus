// cmd 目录：注册 cmd，提供 discover / describe / execute 三个入口。见 docs/design.md 第 4 节。
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

export interface Cmd<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  transactional?: true;
  // 禁用幂等回放：每次调用实时执行（如按项目启用状态动态授权的读取），不复用在途或历史 request_id 缓存。
  noReplay?: true;
  execute(args: z.output<S>, call: Call): unknown;
}

// signal 由调用方给出：中止表示这次调用的资格已作废（如发起它的那一轮已结束），cmd 在有副作用的步骤之前检查。
export interface Call { caller: string; request_id?: string; signal?: AbortSignal; afterCommit?: (notify: () => void) => void; fromUiRespond?: boolean; uiRespondChannel?: string; uiRespondMessageId?: number }

export const errorCodes = ['NOT_FOUND', 'INVALID_ARGUMENTS', 'FORBIDDEN', 'PERMISSION_DENIED', 'CMD_DISABLED', 'CONFLICT', 'IDEMPOTENCY_CONFLICT', 'EXECUTION_FAILED', 'CURRENT_PASSWORD_INCORRECT', 'TOO_MANY_ATTEMPTS'] as const;
export type ErrorCode = typeof errorCodes[number];
export const disabledReasons = ['app_disabled', 'project_disabled', 'cmd_disabled'] as const;
export type DisabledReason = typeof disabledReasons[number];
// cmd 处理器抛出它来返回指定的错误码；其他异常一律为 EXECUTION_FAILED。
// uncertain 表示不知道操作有没有完成：调用方拿到错误，执行记录记为结果不明，不重放。
export class CmdError extends Error {
  readonly code: ErrorCode;
  readonly uncertain: boolean;
  readonly used_by?: string[];
  readonly disabled_reason?: DisabledReason;
  readonly upstreamStatus?: number;
  readonly can_request?: boolean;
  constructor(
    code: ErrorCode,
    message: string,
    { uncertain = false, used_by, disabled_reason, upstreamStatus, can_request }: {
      uncertain?: boolean;
      used_by?: string[];
      disabled_reason?: DisabledReason;
      upstreamStatus?: number;
      can_request?: boolean;
    } = {},
  ) {
    super(message);
    this.code = code;
    this.uncertain = uncertain;
    this.used_by = used_by;
    this.disabled_reason = disabled_reason;
    this.upstreamStatus = upstreamStatus;
    this.can_request = can_request;
  }
}
// note 是用户拒绝时写给调用者的说明（第 7 节），只由执行记录一方给出。
export type Failure = { error: { code: ErrorCode; message: string; uncertain?: true; note?: string; used_by?: string[]; disabled_reason?: DisabledReason; can_request?: boolean } };
export type ExecuteResult = { result: unknown } | Failure;

export interface ExecuteRequest {
  name: string;
  arguments: unknown;
  request_id?: string;
}

// 执行记录：catalog 只在这里读写幂等记录，存储由调用方提供（daemon 用消息表，第 5 节）。幂等键为 caller × cmd × request_id。
export interface Journal {
  // 没有 outcome 表示已记下、获准但还没执行（daemon 重启前等确认、重启后才同意的调用）：照常校验后执行一次，begin 沿用这条记录。
  find(caller: string, name: string, request_id: string): { args: unknown; outcome?: ExecuteResult } | undefined;
  // 在执行前同步写下请求，返回写结果的函数。带 gate 时先等它：得到 Failure 就不执行，直接作为结果（如等待确认后被拒绝或失效）。
  begin(call: { caller: string; name: string; request_id?: string; arguments: unknown; signal?: AbortSignal }): {
    finish(outcome: ExecuteResult): void;
    gate?: Promise<Failure | undefined>;
  };
  // 参数在记录里的形式：不能落库的内容（如凭证）换成指纹。有它时 find 返回的 args 是这种形式，判断同一 request_id 的参数是否相同也用它。
  recorded?(name: string, args: unknown): unknown;
  // 并发重试共用在途调用。只能交付一次的结果在这里换成回放摘要。
  replayInFlight?(name: string, outcome: ExecuteResult): ExecuteResult;
}

// input_schema 是 describe 返回的 JSON Schema。
export type Entry = Cmd & { input_schema: object };

// 注册表之外按名字解析的 cmd（扩展程序读到的命令，docs/design.md 第 6.1.1 节）：随程序的保存增删，不进注册表。
export interface Dynamic {
  list(): { name: string; description: string }[];
  get(name: string): Entry | undefined;
}

export interface CatalogScope {
  allows(name: string): boolean;
  enabled(name: string): boolean;
  disabledReason?(name: string): DisabledReason | undefined;
}

const fail = (code: ErrorCode, message: string, extra?: { disabled_reason?: DisabledReason }): Failure => ({
  error: { code, message, ...(extra?.disabled_reason ? { disabled_reason: extra.disabled_reason } : {}) },
});
const disabledMessage = (name: string, reason?: DisabledReason) =>
  reason === 'app_disabled' ? `${name} 已停用（所属应用已全局禁用）`
    : reason === 'project_disabled' ? `${name} 已停用（所属应用在当前项目或频道未开启）`
      : reason === 'cmd_disabled' ? `${name} 已停用（该命令开关已关闭）`
        : `${name} 已停用`;
const hostOf = (args: unknown) => typeof args === 'object' && args !== null && 'host' in args && typeof args.host === 'string' ? args.host : undefined;

function memoryJournal(): Journal {
  const done = new Map<string, { args: unknown; outcome: ExecuteResult }>();
  return {
    find: (caller, name, request_id) => done.get(JSON.stringify([caller, name, request_id])),
    begin({ caller, name, request_id, arguments: args }) {
      const saved = structuredClone(args);
      return { finish: outcome => { if (request_id !== undefined) done.set(JSON.stringify([caller, name, request_id]), { args: saved, outcome }); } };
    },
  };
}

// allows 决定调用者能否看到、执行某个 cmd（daemon 按角色判断，第 7 节）；看不到的 cmd 对调用者而言就是不存在。
// dynamic 提供注册表之外按名字解析的 cmd，同名时注册的优先；allows 对它们同样生效。
// enabled 是命令开关（docs/design.md 第 6.2 节）：停用的照常出现在 discover、describe 里，execute 返回 CMD_DISABLED。
// host 是参数里的目标名：同一条命令在不同目标上可能一个启用、一个停用；discover 不带 host。
// version 是 cmd 所属程序的版本（第 4.3 节），只供查看，不参与校验。
export function createCatalog({ journal = memoryJournal(), allows = () => true, dynamic, enabled = () => true, disabledReason, version = () => null }: {
  journal?: Journal; allows?: (caller: string, name: string) => boolean; dynamic?: Dynamic;
  enabled?: (name: string, caller: string, host?: string) => boolean;
  disabledReason?: (name: string, caller: string, host?: string) => DisabledReason | undefined;
  version?: (name: string) => string | null;
} = {}) {
  const entries = new Map<string, Entry>();
  // 执行中的调用留在内存，结束后以 journal 为准；两处的键都含 caller。
  const inflight = new Map<string, { args: unknown; outcome: Promise<ExecuteResult> }>();

  // 注册的 cmd 优先，其次是按名字解析的。
  function get(name: string, caller: string, scope?: CatalogScope): Entry | Failure {
    const missing = fail('NOT_FOUND', `未知 cmd：${name}，请用 discover 查找`);
    if (!(scope ? scope.allows(name) : allows(caller, name))) return missing;
    return entries.get(name) ?? dynamic?.get(name) ?? missing;
  }

  async function run(work: () => unknown): Promise<ExecuteResult> {
    try {
      return { result: await work() };
    } catch (e) {
      if (e instanceof CmdError) return { error: {
        code: e.code, message: e.message, ...(e.uncertain ? { uncertain: true } : {}), ...(e.used_by ? { used_by: e.used_by } : {}), ...(e.disabled_reason ? { disabled_reason: e.disabled_reason } : {}), ...(e.can_request !== undefined ? { can_request: e.can_request } : {}),
      } };
      return fail('EXECUTION_FAILED', e instanceof Error ? e.message : String(e));
    }
  }

  return {
    // 同名再注册即替换。
    register<S extends z.ZodType>(cmd: Cmd<S>) {
      if (!/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(cmd.name)) throw new Error(`cmd 名称应形如 模块.动作：${cmd.name}`);
      entries.set(cmd.name, { ...cmd, input_schema: z.toJSONSchema(cmd.schema) });
    },

    discover({ query = '', limit = 20, offset = 0 }: { query?: string; limit?: number; offset?: number }, caller: string, scope?: CatalogScope) {
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      const listed = [...entries.values(), ...(dynamic?.list().filter(c => !entries.has(c.name)) ?? [])];
      const matches = listed.filter(e => (scope ? scope.allows(e.name) : allows(caller, e.name)) && terms.every(t => `${e.name} ${e.description}`.toLowerCase().includes(t)));
      return {
        cmds: matches.slice(offset, offset + limit).map(e => {
          const isEnabled = scope ? scope.enabled(e.name) : enabled(e.name, caller);
          const reason = isEnabled ? undefined : (scope ? scope.disabledReason?.(e.name) : disabledReason?.(e.name, caller));
          return { name: e.name, summary: e.description.split('\n')[0], version: version(e.name), enabled: isEnabled, ...(reason ? { disabled_reason: reason } : {}) };
        }),
        total: matches.length,
        next_offset: offset + limit < matches.length ? offset + limit : null,
      };
    },

    // 带 host 时返回它，enabled 按这个目标算。
    describe(name: string, caller: string, host?: string, scope?: CatalogScope) {
      const found = get(name, caller, scope);
      if ('error' in found) return found;
      const isEnabled = scope ? scope.enabled(name) : enabled(name, caller, host);
      const reason = isEnabled ? undefined : (scope ? scope.disabledReason?.(name) : disabledReason?.(name, caller, host));
      return {
        name, ...(host === undefined ? {} : { host }), description: found.description, input_schema: found.input_schema,
        version: version(name), enabled: isEnabled, ...(reason ? { disabled_reason: reason } : {}),
      };
    },

    executeInTransaction(name: string, args: unknown, call: Call) {
      const found = get(name, call.caller);
      if ('error' in found) throw new CmdError(found.error.code, found.error.message);
      if (!entries.has(name) || !found.transactional) throw new CmdError('FORBIDDEN', '此命令不能用于交互执行');
      const host = hostOf(args);
      if (!enabled(name, call.caller, host)) {
        const reason = disabledReason?.(name, call.caller, host);
        throw new CmdError('CMD_DISABLED', disabledMessage(name, reason), { disabled_reason: reason });
      }
      const parsed = found.schema.safeParse(args);
      if (!parsed.success) throw new CmdError('INVALID_ARGUMENTS', z.prettifyError(parsed.error));
      // 外层交互事务持有幂等与审计记录，命令只能同步写入并把通知推迟到提交后。
      return found.execute(parsed.data, call);
    },

    // 不向调用方抛异常。检查顺序：cmd 存在且调用者可用 → 幂等记录 → 命令开关 → 参数。
    // 幂等记录排在最前：响应丢失后 cmd 恰好停用或改了，重试仍拿到原结果，不会重复执行。
    // 带 scope 时可见和启用按它算（来访节点，第 6.8 节），不按调用者角色。
    async execute({ name, arguments: args, request_id }: ExecuteRequest, caller: string, signal?: AbortSignal, scope?: CatalogScope): Promise<ExecuteResult> {
      try {
        const found = get(name, caller, scope);
        if ('error' in found) return found;
        const useIdempotency = request_id !== undefined && !found.noReplay;
        const key = JSON.stringify([caller, name, request_id]);
        const recorded = journal.recorded ? journal.recorded(name, args) : args;
        const active = useIdempotency ? inflight.get(key) : undefined;
        const prior = useIdempotency ? active ?? journal.find(caller, name, request_id) : undefined;
        if (prior) {
          if (!isDeepStrictEqual(prior.args, recorded)) return fail('IDEMPOTENCY_CONFLICT', `request_id ${request_id} 已用于不同参数`);
          if (prior.outcome) {
            const outcome = await prior.outcome;
            return active ? journal.replayInFlight?.(name, outcome) ?? outcome : outcome;
          }
        }
        const host = hostOf(args);
        if (!(scope ? scope.enabled(name) : enabled(name, caller, host))) {
          const reason = scope ? scope.disabledReason?.(name) : disabledReason?.(name, caller, host);
          return fail('CMD_DISABLED', disabledMessage(name, reason), { disabled_reason: reason });
        }
        const parsed = found.schema.safeParse(args);
        if (!parsed.success) return fail('INVALID_ARGUMENTS', z.prettifyError(parsed.error));
        // 调用方等待期间调用资格可能已作废；处理器只在有副作用的步骤前各自检查，开始前这里统一拒绝。
        if (signal?.aborted) return fail('FORBIDDEN', '这次调用已失效，没有执行');
        // 从查记录到写记录之间没有 await，并发的同一 request_id 只会执行一次。
        // 执行失败也记下：失败时副作用可能已发生，同一 request_id 不再重跑，调用方先查状态再换新 request_id。
        const { finish, gate } = journal.begin({ caller, name, request_id: useIdempotency ? request_id : undefined, arguments: args, signal });
        const call = { caller, request_id, signal };
        const start = () => run(() => found.execute(parsed.data, call));
        // 等确认期间调用资格或授权可能已作废：放行了也不再执行。
        const started = gate ? gate.then(denied => {
          if (denied) return denied;
          if (signal?.aborted) return fail('FORBIDDEN', '这次调用已失效，没有执行');
          if ('error' in get(name, caller, scope)) return fail('FORBIDDEN', '这次调用已失去执行权限，没有执行');
          return start();
        }) : start();
        const outcome = started.then(result => { finish(result); return result; });
        if (useIdempotency) {
          inflight.set(key, { args: structuredClone(recorded), outcome });
          const forget = () => inflight.delete(key);
          outcome.then(forget, forget);
        }
        return await outcome;
      } catch (e) {
        return fail('EXECUTION_FAILED', e instanceof Error ? e.message : String(e));
      }
    },
  };
}

export type Catalog = ReturnType<typeof createCatalog>;
