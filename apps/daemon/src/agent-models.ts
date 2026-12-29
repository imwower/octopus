// Agent 的模型配置（design.md 第 8.2 节）：状态目录下的 agent-models.json，{main, worker}。main 是一个模型引用
// <提供商 id>/<模型>，worker 是可用模型的引用列表（旧文件里的单值按一项的列表读，旧的 chat 键在读取时自动忽略，下次写入时存成新格式）。
// 不设默认值；main 每一轮读，worker 派生时从可用模型里定下来。
import { join } from 'node:path';
import { z } from 'zod';
import { cachedStateFile, isProviderModelEnabled, modelActiveCapabilities, modelAgentCapability, type Provider, type Providers } from './ai-provider.ts';
import { ensurePrivateDir, writePrivate } from './state.ts';

const refSchema = z.string().refine(value => value.trim().length > 0);
const configSchema = z.strictObject({ main: refSchema.optional(), worker: z.union([refSchema, z.array(refSchema).min(1)]).optional() })
  .transform(({ worker, ...rest }) => ({ ...rest, ...(worker === undefined ? {} : { worker: typeof worker === 'string' ? [worker] : worker }) }));
export type SingleRole = 'main';

function stripLegacyChat(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('chat' in raw)) return raw;
  const { chat: _legacy, ...rest } = raw as Record<string, unknown>;
  return rest;
}

export function openAgentModels(dir: string, providers: Pick<Providers, 'repository'>) {
  const file = join(dir, 'agent-models.json');
  const cached = cachedStateFile(file, text => configSchema.parse(stripLegacyChat(JSON.parse(text))), () => ({}));
  const read = () => structuredClone(cached.read());
  function write(config: ReturnType<typeof read>) {
    ensurePrivateDir(dir);
    writePrivate(file, `${JSON.stringify(config, null, 2)}\n`);
    cached.invalidate();
  }
  const missing = (ref: string) => new Error(`模型引用不存在：${ref}；可选：${refs().join('、') || '无，请先用 pnpm provider import 导入提供商'}`);
  // Agent 能用的模型（能力没有声明为 false 的），main 派 worker 时看（第 8.2 节）。
  const available = () => providers.repository.list().flatMap(p => p.models.filter(m => isProviderModelEnabled(p, m) && modelAgentCapability(p, m) !== false).map(m => ({
    ref: `${p.id}/${m}`, provider: { id: p.id, name: p.name }, capabilities: modelActiveCapabilities(p, m),
  })));
  const refs = () => available().map(m => m.ref);

  // 按第一个 / 拆分，保留提供商清单外的禁用模型引用。
  function reference(ref: string): { provider: Provider; model: string } | undefined {
    const at = ref.indexOf('/');
    const provider = at > 0 ? providers.repository.get(ref.slice(0, at)) : undefined;
    const model = ref.slice(at + 1);
    return provider ? { provider, model } : undefined;
  }

  function error(ref: string): 'MODEL_REFERENCE_INVALID' | 'MODEL_CAPABILITY_INCOMPATIBLE' | 'MODEL_DISABLED' | 'ACCOUNT_NOT_LOGGED_IN' | 'ACCOUNT_REAUTH_REQUIRED' | null {
    const found = reference(ref);
    if (!found) return 'MODEL_REFERENCE_INVALID';
    if (!isProviderModelEnabled(found.provider, found.model)) return 'MODEL_DISABLED';
    if (!found.provider.models.includes(found.model)) return 'MODEL_REFERENCE_INVALID';
    if (modelAgentCapability(found.provider, found.model) === false) return 'MODEL_CAPABILITY_INCOMPATIBLE';
    // 账号登录的提供商按最近一次查到的登录状态。
    if (found.provider.auth !== 'api_key') {
      if (found.provider.status === 'unavailable') return 'ACCOUNT_REAUTH_REQUIRED';
      if (found.provider.status !== 'available') return 'ACCOUNT_NOT_LOGGED_IN';
    }
    return null;
  }
  function resolve(ref: string) {
    const found = reference(ref);
    return found && isProviderModelEnabled(found.provider, found.model) && found.provider.models.includes(found.model) && modelAgentCapability(found.provider, found.model) !== false ? found : undefined;
  }

  return {
    available,
    refs,
    error,
    resolve,
    read,
    get: (role: SingleRole) => cached.read()[role],
    workers: () => cached.read().worker?.slice(),
    set(role: SingleRole, ref: string | null) {
      if (ref !== null && !resolve(ref)) throw missing(ref);
      const config = read();
      if (ref === null) delete config[role];
      else config[role] = ref;
      write(config);
    },
    // worker 的可用模型整组替换，至少一个、不重复；null 清除。
    setWorkers(list: string[] | null) {
      const bad = list?.find(ref => !resolve(ref));
      if (bad !== undefined) throw missing(bad);
      if (list && (!list.length || new Set(list).size !== list.length)) throw new Error('可用模型至少一个，不能重复');
      const config = read();
      if (list === null) delete config.worker;
      else config.worker = list;
      write(config);
    },
  };
}

export type AgentModels = ReturnType<typeof openAgentModels>;
