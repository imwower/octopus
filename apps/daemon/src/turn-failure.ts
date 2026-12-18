import { z } from 'zod';

const messages = {
  no_model: '角色模型未配置或不可用',
  model_unrecognized: '模型服务不支持当前模型',
  auth_required: '请登录模型服务或检查 API 密钥',
  auth_expired: '模型服务登录已过期，请重新登录',
  quota_exceeded: '模型服务额度已用完',
  rate_limited: '模型服务请求过于频繁',
  proxy_unreachable: '无法连接模型服务',
  start_failed: '运行器启动失败',
  sweep_failed: '无法确认上次的模型命令已经结束，请检查宿主机 CLI 后恢复',
  interrupted: '处理过程中断',
  unhandled_turn: '信件未处理，请恢复后查收并回复、转交或确认无需回复',
  manual: '用户暂停了对话',
  emergency_stop: '用户紧急暂停了频道',
};
export const pauseCode = z.enum(['no_model', 'model_unrecognized', 'auth_required', 'auth_expired', 'quota_exceeded', 'rate_limited', 'proxy_unreachable', 'start_failed', 'sweep_failed', 'interrupted', 'unhandled_turn', 'manual', 'emergency_stop']);
export type PauseCode = z.infer<typeof pauseCode>;
export function pauseReason(code: PauseCode, desktop = false) {
  return { pause_code: code, pause_message: code === 'sweep_failed' && desktop ? '无法确认上次的桌面命令已经结束，请确认 Docker 已运行后恢复' : messages[code] };
}
export const disabledModelPause = { pause_code: 'no_model', pause_message: '角色模型已禁用，请换选或重新启用模型' } as const;
export const deterministic = new Set<PauseCode>(['no_model', 'model_unrecognized', 'auth_required', 'auth_expired', 'quota_exceeded']);

export function classifyError(text: string): PauseCode | undefined {
  if (text === 'auth_expired' || text === 'model_unrecognized' || text === 'proxy_unreachable') return text;
  if (/quota[_ -]exceeded|usageLimitExceeded|insufficient[_ -](quota|credits)|credit balance|billing[_ -]|out of credits|exceeded your (?:current )?quota|usage limit/i.test(text)) return 'quota_exceeded';
  if (/token[_ -]?expired|expired[_ -]?token|authentication.{0,20}expired|reauth_required|session.{0,12}expired/i.test(text)) return 'auth_expired';
  if (/unauthorized|authentication[_ -]error|auth_required|invalid[_ -]api[_ -]key|not logged in|please (?:log|sign) in|\b401\b/i.test(text)) return 'auth_required';
  if (/unrecognized[_ -]model|modelNotFound|model[_ -]not[_ -]found|unknown model|invalid model|model.{0,80}(?:does not exist|not supported|not found)|unsupported model/i.test(text)) return 'model_unrecognized';
  if (/rate[_ -]limit|too many requests|\b429\b/i.test(text)) return 'rate_limited';
  if (/upstream_unavailable|econnrefused|econnreset|enotfound|etimedout|ehostunreach|enetunreach|eai_again|und_err_(?:connect|headers)_timeout|fetch failed|unable to connect|failed to connect|could not connect|cannot connect|socket hang up|network error|connect(?:ion)? (?:refused|failed|reset|timed ?out|error)|无法连接模型服务/i.test(text)) return 'proxy_unreachable';
  return undefined;
}

export function classifyStatus(status: number): PauseCode | undefined {
  if (status === 401 || status === 403) return 'auth_required';
  if (status === 402) return 'quota_exceeded';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'proxy_unreachable';
  return undefined;
}

const errorFields = z.object({ is_error: z.unknown().optional(), result: z.unknown().optional(), errors: z.unknown().optional(), subtype: z.unknown().optional(), error: z.unknown().optional() });
const errorItem = z.object({ code: z.unknown().optional(), type: z.unknown().optional(), message: z.unknown().optional() });
export function classifyResult(stdout: string): PauseCode | undefined {
  let value: unknown;
  try { value = JSON.parse(stdout.trimEnd().split('\n').at(-1) ?? ''); } catch { return undefined; }
  const parsed = errorFields.safeParse(value);
  if (!parsed.success) return undefined;
  const { error, errors, is_error, result, subtype } = parsed.data;
  const errorSubtype = typeof subtype === 'string' && /^error(?:_|$)/.test(subtype);
  for (const field of [error, errors, is_error === true || errorSubtype ? result : undefined, subtype]) {
    for (const item of Array.isArray(field) ? field : [field]) {
      const object = errorItem.safeParse(item);
      const values = object.success ? Object.values(object.data) : [item];
      for (const text of values) {
        const code = typeof text === 'string' ? classifyError(text) : undefined;
        if (code) return code;
      }
    }
  }
  return undefined;
}

// Protocol diagnostics can echo credentials. Retain only known classifications, never raw text.
function walkProtocolFailure(error: unknown, seen: Set<object>, depth: number): PauseCode | undefined {
  if (typeof error === 'string') return classifyError(error);
  if (!error || typeof error !== 'object') return undefined;
  if (depth > 8 || seen.has(error)) return undefined;
  seen.add(error);
  for (const key of ['message', 'additionalDetails', 'codexErrorInfo', 'data', 'type', 'code', 'cause'] as const) {
    if (!(key in error)) continue;
    const value = Reflect.get(error, key);
    const reason = typeof value === 'object' && value !== null ? Object.keys(value).map(classifyError).find(Boolean) ?? walkProtocolFailure(value, seen, depth + 1)
      : typeof value === 'number' ? (value >= 400 && value <= 599 ? classifyStatus(value) : undefined) : walkProtocolFailure(value, seen, depth + 1);
    if (reason) return reason;
  }
  return undefined;
}

export function protocolFailure(error: unknown): PauseCode | undefined {
  return walkProtocolFailure(error, new Set<object>(), 0);
}
