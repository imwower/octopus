// AI 提供商（design.md 第 6.7 节）最小版：记录存状态目录下的 JSON 文件，密钥单独存私有文件，只写不读。
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { locateAgent, userCaller } from './address.ts';
import { resolveTurnActor } from './approval.ts';
import type { Register } from './index.ts';
import { checkNativeOpenAi } from './native-openai.ts';
import type { HostRuntime } from './runtime.ts';
import { ensurePrivateDir, writePrivate } from './state.ts';
import type { Store } from './store.ts';

import { probeHostCli, resolveHostBinary, type DetectedHostCapabilities, type HostCliOptions, type HostCliProbe } from './host-cli.ts';

export type ProviderStatus = 'unchecked' | HostCliProbe['status'];
export const QUOTA_COOLDOWN_MS = 30 * 60 * 1000;

export type DeclaredCapability = 'web_search' | 'image_generation';

export interface ModelCapabilities {
  agent?: boolean;
  web_search?: boolean;
  image_generation?: boolean;
}

export interface ModelCapabilitiesView {
  agent: boolean | null;
  web_search?: boolean;
  image_generation?: boolean;
}

export interface ModelCapabilitiesPatch {
  agent?: boolean | null;
  web_search?: boolean | null;
  image_generation?: boolean | null;
}


export interface ProviderCommon {
  id: string;
  name: string;
  enabled?: boolean;
  models: string[];
  disabled_models?: string[];
  model_capabilities?: Record<string, ModelCapabilities>;
  detected_capabilities?: DetectedHostCapabilities;
  default_model: string;
  status: ProviderStatus;
  cli_path?: string | null;
  cli_version?: string | null;
  models_source?: 'default' | 'discovered' | 'manual' | 'cli' | 'builtin';
  quota_exhausted_at?: string;
  quota_reset_at?: string;
  quota_reason?: string;
  checked_at: string | null;
  error: string | null;
}

// 第三方密钥只由 daemon 持有，其余认证方式由官方 CLI 维护。
export type Provider = ProviderCommon & (
  | { runtime: 'claude'; api: 'anthropic'; auth: 'api_key'; base_url: string }
  | { runtime: 'openai'; api: 'openai'; auth: 'api_key'; base_url: string }
  | { runtime: 'claude'; api: 'anthropic'; auth: 'oauth' }
  | { runtime: 'codex'; api: 'responses'; auth: 'chatgpt' }
  | { runtime: 'agy'; api: 'cloud_code'; auth: 'google' }
);
type LegacyProvider = ProviderCommon & { api: 'anthropic'; base_url: string; runtime?: 'claude'; auth?: 'api_key' };

export interface ProviderRepository {
  list(): Provider[];
  get(id: string): Provider | undefined;
  save(provider: Provider | LegacyProvider): void;
  delete(id: string): void;
}

export interface ProviderKeys {
  write(id: string, key: string): void;
  has(id: string): boolean;
  // 只给检查和以后的 desktop 配置用，不经任何 cmd 返回。
  read(id: string): string;
  delete(id: string): void;
}

export interface Providers {
  repository: ProviderRepository;
  keys: ProviderKeys;
  // 账号登录的提供商（auth 不是 api_key）最近一次查到的登录状态。
}

// 检查执行器：调用成功则正常返回，失败则抛出错误；错误信息由 checkProvider 脱敏后写入记录。
export type CheckRunner = (input: { base_url: string; model: string; key: string }) => Promise<void>;

const idPattern = /^[a-z][a-z0-9-]*$/;
const disabledModelsSchema = z.array(z.string());
const normalizeDisabledModels = (models: string[] = []) => [...new Set(models.filter(model => model.trim()))];
const storedModelCapabilitiesEntrySchema = z.strictObject({
  agent: z.boolean().optional(),
  web_search: z.boolean().optional(),
  image_generation: z.boolean().optional(),
}).refine(
  entry => entry.agent !== undefined || entry.web_search !== undefined || entry.image_generation !== undefined,
  '模型能力声明至少包含一项布尔能力',
);
const modelCapabilitiesPatchSchema = z.record(
  z.string(),
  z.strictObject({
    agent: z.boolean().nullable().optional(),
    web_search: z.boolean().nullable().optional(),
    image_generation: z.boolean().nullable().optional(),
  }),
);
const detectedCapabilitiesSchema = z.strictObject({
  web_search: z.boolean().optional(),
  image_generation: z.boolean().optional(),
}).refine(
  entry => entry.web_search !== undefined || entry.image_generation !== undefined,
  '自动探测能力至少包含一项布尔能力',
);
const capabilitySchema = z.object({
  auth: z.string().optional(),
  enabled: z.boolean().optional(),
  quota_exhausted_at: z.iso.datetime().optional(),
  quota_reset_at: z.iso.datetime().optional(),
  quota_reason: z.string().optional(),
  models: z.array(z.string()),
  disabled_models: disabledModelsSchema.optional(),
  models_source: z.enum(['default', 'discovered', 'manual', 'cli', 'builtin']).optional(),
  model_capabilities: z.record(z.string(), storedModelCapabilitiesEntrySchema).optional(),
  detected_capabilities: detectedCapabilitiesSchema.optional(),
}).refine(
  provider => (provider.auth !== undefined && provider.auth !== 'api_key')
    || Object.keys(provider.model_capabilities ?? {}).every(model => provider.models.includes(model)),
  '能力声明的模型须在 models 中',
);

export function isProviderModelEnabled(provider: Provider, model: string): boolean {
  return provider.enabled !== false && !provider.disabled_models?.includes(model);
}

export function modelCapabilitiesOf(provider: Provider, model: string): ModelCapabilities | undefined {
  const detected = provider.detected_capabilities;
  const manual = Object.hasOwn(provider.model_capabilities ?? {}, model) ? provider.model_capabilities?.[model] : undefined;
  if (!detected && !manual) return undefined;
  return { ...(detected ?? {}), ...(manual ?? {}) };
}

export function modelAgentCapability(provider: Provider, model: string): boolean | null {
  return modelCapabilitiesOf(provider, model)?.agent ?? null;
}

export function modelActiveCapabilities(provider: Provider, model: string): DeclaredCapability[] {
  const cap = modelCapabilitiesOf(provider, model);
  const active: DeclaredCapability[] = [];
  if (cap?.web_search === true) active.push('web_search');
  if (cap?.image_generation === true) active.push('image_generation');
  return active;
}

export function modelTurnCapabilities(provider: Provider, model: string): { web_search?: boolean; image_generation?: boolean } | undefined {
  const cap = modelCapabilitiesOf(provider, model);
  if (!cap) return undefined;
  const out: { web_search?: boolean; image_generation?: boolean } = {};
  if (cap.web_search !== undefined) out.web_search = cap.web_search;
  if (cap.image_generation !== undefined) out.image_generation = cap.image_generation;
  return Object.keys(out).length ? out : undefined;
}

function modelCapabilitiesView(provider: Provider, model: string): ModelCapabilitiesView {
  const cap = modelCapabilitiesOf(provider, model);
  return {
    agent: cap?.agent ?? null,
    ...(cap?.web_search !== undefined ? { web_search: cap.web_search } : {}),
    ...(cap?.image_generation !== undefined ? { image_generation: cap.image_generation } : {}),
  };
}

function applyModelCapabilitiesPatch(
  existing: Record<string, ModelCapabilities> | undefined,
  patch: Record<string, ModelCapabilitiesPatch>,
  models: readonly string[],
): Record<string, ModelCapabilities> | undefined {
  const allowed = new Set(models);
  const next: Record<string, ModelCapabilities> = {};
  if (existing) {
    for (const [model, caps] of Object.entries(existing)) {
      next[model] = { ...caps };
    }
  }
  for (const [model, delta] of Object.entries(patch)) {
    if (!allowed.has(model)) {
      throw new CmdError('INVALID_ARGUMENTS', `能力声明的模型不在模型列表中：${model}`);
    }
    const entry: ModelCapabilities = { ...(Object.hasOwn(next, model) ? next[model] : {}) };
    for (const key of ['agent', 'web_search', 'image_generation'] as const) {
      if (delta[key] === null) delete entry[key];
      else if (typeof delta[key] === 'boolean') entry[key] = delta[key];
    }
    if (entry.agent !== undefined || entry.web_search !== undefined || entry.image_generation !== undefined) {
      next[model] = entry;
    } else {
      delete next[model];
    }
  }
  return Object.keys(next).length ? next : undefined;
}

function mergeDetectedCapabilities(
  existing: DetectedHostCapabilities | undefined,
  detected: DetectedHostCapabilities | undefined,
): DetectedHostCapabilities | undefined {
  if (!detected) return existing;
  const next: DetectedHostCapabilities = { ...(existing ?? {}) };
  for (const key of ['web_search', 'image_generation'] as const) {
    if (typeof detected[key] === 'boolean') next[key] = detected[key];
  }
  return Object.keys(next).length ? next : undefined;
}

function withoutDetected({ detected_capabilities: _detected, ...provider }: Provider): Provider {
  return provider;
}

export function isQuotaCooling(provider: Pick<Provider, 'quota_reset_at'>, now = Date.now()) {
  return provider.quota_reset_at !== undefined && Date.parse(provider.quota_reset_at) > now;
}

export function markQuotaExhausted(repository: ProviderRepository, id: string, reason?: string, now = Date.now()) {
  const provider = repository.get(id);
  if (provider) repository.save({ ...provider, quota_exhausted_at: new Date(now).toISOString(),
    quota_reset_at: new Date(now + QUOTA_COOLDOWN_MS).toISOString(), quota_reason: reason });
}

function withoutQuota({ quota_exhausted_at: _at, quota_reset_at: _reset, quota_reason: _reason, ...provider }: Provider): Provider {
  return provider;
}

export function clearQuotaCooldown(repository: ProviderRepository, id: string) {
  const provider = repository.get(id);
  if (!provider) throw new CmdError('INVALID_ARGUMENTS', `未知 AI 提供商：${id}`);
  if (provider.quota_exhausted_at === undefined && provider.quota_reset_at === undefined && provider.quota_reason === undefined) return provider;
  const cleared = withoutQuota(provider);
  repository.save(cleared);
  return cleared;
}

type StoredProvider = (Provider | LegacyProvider) & { builtin_tools?: boolean; allow_cli_tools?: boolean; attrs?: unknown; model_attrs?: unknown };

function cleanProvider(stored: StoredProvider): Provider {
  capabilitySchema.parse(stored);
  const { builtin_tools: _builtin, allow_cli_tools: _cli, attrs: _attrs, model_attrs: _modelAttrs, ...rest } = stored;
  const provider = { ...rest, enabled: rest.enabled ?? true, disabled_models: normalizeDisabledModels(rest.disabled_models) };
  // 旧 Anthropic 记录没有 runtime 和 auth，使用 API 密钥。
  return provider.api === 'anthropic' && provider.auth !== 'oauth' ? { ...provider, runtime: 'claude', auth: 'api_key' } : provider;
}

export function cachedStateFile<T>(file: string, parse: (text: string) => T, missing: () => NoInfer<T>) {
  let cached: { signature: string; value: T } | undefined;
  return {
    read() {
      const stat = statSync(file, { throwIfNoEntry: false });
      if (!stat) {
        cached = undefined;
        return missing();
      }
      // ctime and inode also distinguish in-place edits and atomic replacements with preserved mtime.
      const signature = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
      if (cached?.signature === signature) return cached.value;
      const value = parse(readFileSync(file, 'utf8'));
      cached = { signature, value };
      return value;
    },
    invalidate() { cached = undefined; },
  };
}

export function openProviders(dir: string): Providers {
  ensurePrivateDir(dir);
  const file = join(dir, 'ai-providers.json');
  const keyDir = join(dir, 'ai-provider-keys');
  const config = cachedStateFile(file, text => {
    const providers: StoredProvider[] = JSON.parse(text).providers;
    return providers.map(cleanProvider);
  }, () => []);
  const keyCache = new Map<string, ReturnType<typeof cachedStateFile<string>>>();
  function save(providers: Provider[]) {
    writePrivate(file, `${JSON.stringify({ providers }, null, 2)}\n`);
    config.invalidate();
  }
  function keyFile(id: string) {
    if (!idPattern.test(id)) throw new Error(`AI 提供商 ID 须为小写字母、数字和连字符：${id}`);
    return join(keyDir, id);
  }
  return {
    repository: {
      list: () => structuredClone(config.read()),
      get: id => structuredClone(config.read().find(p => p.id === id)),
      save(provider) {
        const cleaned = cleanProvider(provider);
        const list = config.read();
        const index = list.findIndex(p => p.id === provider.id);
        save(index === -1 ? [...list, cleaned] : list.map((p, i) => (i === index ? cleaned : p)));
      },
      delete(id) {
        save(config.read().filter(p => p.id !== id));
      },
    },
    keys: {
      write(id, key) {
        const target = keyFile(id);
        ensurePrivateDir(keyDir);
        writePrivate(target, key);
        keyCache.delete(id);
      },
      has: id => existsSync(keyFile(id)),
      read(id) {
        let cached = keyCache.get(id);
        if (!cached) {
          const path = keyFile(id);
          cached = cachedStateFile(path, text => text, () => {
            keyCache.delete(id);
            return readFileSync(path, 'utf8');
          });
          keyCache.set(id, cached);
        }
        return cached.read();
      },
      delete(id) {
        rmSync(keyFile(id), { force: true });
        keyCache.delete(id);
      },
    },
  };
}

// 本机 Claude Code 配置（如 ~/.config/claude-d/settings.json）里取 base_url、模型和密钥。
// 错误信息不带字段值，避免把密钥带进日志。
export function parseClaudeSettings(text: string, file: string) {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    // JSON.parse 的错误信息带输入片段，可能含密钥，换成固定提示。
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error(`settings 文件不是有效 JSON：${file}`);
  }
  const settings = z.object({
    model: z.string().optional(),
    env: z.record(z.string(), z.string()),
  }).safeParse(json);
  if (!settings.success) throw new Error('配置须含 env 对象，env 的值须为字符串');
  const { env, model } = settings.data;
  const base_url = env.ANTHROPIC_BASE_URL;
  if (!base_url || !URL.canParse(base_url)) throw new Error('配置缺少合法的 env.ANTHROPIC_BASE_URL');
  const key = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('配置缺少 env.ANTHROPIC_AUTH_TOKEN 或 env.ANTHROPIC_API_KEY');
  const models = [...new Set([model, env.ANTHROPIC_MODEL, env.ANTHROPIC_DEFAULT_OPUS_MODEL, env.ANTHROPIC_DEFAULT_SONNET_MODEL, env.ANTHROPIC_DEFAULT_HAIKU_MODEL]
    .filter((m): m is string => Boolean(m)))];
  if (!models.length) throw new Error('配置里没有模型');
  return { base_url, models, default_model: models[0], key };
}

// 重复导入更新同一条记录和密钥；密钥替换后状态回到未检查。
export function importProvider({ repository, keys }: Providers, { id, name, file }: { id: string; name: string; file: string }) {
  const { key, ...config } = parseClaudeSettings(readFileSync(file, 'utf8'), file);
  keys.write(id, key);
  const old = repository.get(id);
  const provider: Provider = { id, name, enabled: old?.enabled ?? true, runtime: 'claude', auth: 'api_key', api: 'anthropic', ...config, disabled_models: old?.disabled_models,
    quota_exhausted_at: old?.quota_exhausted_at, quota_reset_at: old?.quota_reset_at, quota_reason: old?.quota_reason,
    status: 'unchecked', checked_at: null, error: null };
  repository.save(provider);
  return view({ repository, keys }, provider);
}

function view({ keys }: Providers, stored: Provider, now = Date.now()) {
  const cooled = isQuotaCooling(stored, now) ? stored : withoutQuota(stored);
  const model_capabilities = Object.fromEntries(cooled.models.map(model => [model, modelCapabilitiesView(cooled, model)]));
  const provider = withoutDetected(cooled);
  const disabled_models = provider.disabled_models ?? [];
  const enabled = provider.enabled ?? true;
  const error = provider.error ? sanitizeProviderError(provider.error) : provider.error;
  return provider.auth === 'api_key'
    ? { ...provider, enabled, error, model_capabilities, disabled_models, key_set: keys.has(provider.id) }
    : { ...provider, enabled, error, model_capabilities, disabled_models,
      cli_path: provider.cli_path ?? null, cli_version: provider.cli_version ?? null,
      auth_status: provider.status === 'available' ? 'logged_in' as const : 'not_logged_in' as const,
      account_email: null, account_plan: null };
}

export type ProviderView = ReturnType<typeof view>;

const AGY_DEFAULT_MODELS: readonly string[] = Object.freeze([
  'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low',
  'gemini-4-carbon-high', 'gemini-4-carbon-medium', 'gemini-4-carbon-low',
  'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
  'gemini-4-argon-high', 'gemini-4-argon-medium', 'gemini-4-argon-low',
  'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low',
  'gemini-3.7-flash-high', 'gemini-3.7-flash-medium', 'gemini-3.7-flash-low',
  'gemini-3.6-flash-high', 'gemini-3.6-flash-medium', 'gemini-3.6-flash-low',
  'gemini-3.1-pro-high', 'gemini-3.1-pro-low',
]);

const CODEX_MODELS: readonly string[] = Object.freeze([
  'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra',
  'gpt-6.1-terra', 'gpt-6.1-sol',
  'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna',
  'gpt-5.6-luna',
]);

const hostIds = ['claude', 'codex', 'agy'] as const;
const hostProviders = {
  claude: { id: 'claude', name: 'Claude', runtime: 'claude', auth: 'oauth', api: 'anthropic', models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'] },
  codex: { id: 'codex', name: 'Codex', runtime: 'codex', auth: 'chatgpt', api: 'responses', models: CODEX_MODELS },
  agy: { id: 'agy', name: 'Antigravity', runtime: 'agy', auth: 'google', api: 'cloud_code', models: AGY_DEFAULT_MODELS },
} as const;

export async function discoverHostProviders(
  providers: Providers,
  { id, trigger = 'manual' }: { id?: HostRuntime; trigger?: 'startup' | 'manual' } = {},
  opts?: HostCliOptions,
): Promise<ProviderView[]> {
  const results = await Promise.all((id ? [id] : hostIds).map(async runtime => {
    const existing = providers.repository.get(runtime);
    if (existing && existing.auth !== hostProviders[runtime].auth) return undefined;
    if (existing && existing.enabled === false) return view(providers, existing);
    const probe = await probeHostCli(runtime, { ...opts, trigger });
    const latest = providers.repository.get(runtime);
    if (latest && latest.auth !== hostProviders[runtime].auth) return undefined;
    if (latest && latest.enabled === false) return view(providers, latest);
    const base = latest ?? existing;
    const defaults = hostProviders[runtime];
    if (probe.skippedRemote) {
      const discovered: Provider = base
        ? {
          ...defaults, ...base,
          enabled: base.enabled ?? true,
          cli_path: probe.cli_path,
          cli_version: probe.cli_version,
          ...(base.status === 'not_installed' ? { status: 'unchecked' as const, error: null } : {}),
          models: [...base.models],
          models_source: base.models_source === 'builtin' ? 'default' : base.models_source,
        }
        : {
          ...defaults,
          enabled: true,
          cli_path: probe.cli_path,
          cli_version: probe.cli_version,
          status: 'unchecked',
          checked_at: null,
          error: null,
          models: [...defaults.models],
          default_model: defaults.models[0],
          models_source: 'default',
        };
      providers.repository.save(discovered);
      return view(providers, discovered);
    }
    const { models: detected, models_origin: detectedOrigin, capabilities: detectedCapabilities, skippedRemote: _skipped, error: probeError, ...status } = probe;
    const source = base?.models_source;
    const manual = Boolean(base && (source === 'manual' || (source === undefined && runtime !== 'codex')));
    const existingHasModels = Boolean(base?.models.length);
    const existingIsDiscovered = source === 'discovered' || source === 'cli';
    const isCacheDetected = detectedOrigin === 'cache';
    const isLiveDetected = Boolean(detected?.length) && !isCacheDetected && detectedOrigin !== 'static';
    const canApplyDetected = !manual && Boolean(detected?.length) && (
      isLiveDetected || !existingHasModels || !existingIsDiscovered
    );
    const refreshed = canApplyDetected ? detected : undefined;
    const models = refreshed ?? (existingHasModels ? base!.models : defaults.models);
    const previousDefault = base?.default_model;
    const disabledSet = new Set(base?.disabled_models ?? []);
    const default_model = previousDefault && models.includes(previousDefault)
      ? previousDefault
      : models.find(model => !disabledSet.has(model)) ?? models[0];
    const models_source = (refreshed && isLiveDetected) || source === 'cli'
      ? 'discovered'
      : manual
        ? 'manual'
        : refreshed && isCacheDetected
          ? 'default'
          : source === 'builtin'
            ? 'default'
            : base ? source : 'default';
    const detected_capabilities = mergeDetectedCapabilities(base?.detected_capabilities, detectedCapabilities);
    const discovered: Provider = {
      ...defaults, ...base, ...status,
      enabled: base?.enabled ?? true,
      checked_at: new Date().toISOString(),
      error: status.status === 'available' ? null : (probeError ? sanitizeProviderError(probeError) : null),
      models: [...models], default_model,
      ...(models_source !== undefined ? { models_source } : {}),
      ...(detected_capabilities !== undefined ? { detected_capabilities } : {}),
    };
    providers.repository.save(discovered);
    return view(providers, discovered);
  }));
  return results.filter((item): item is ProviderView => item !== undefined);
}

export function registerHostDiscoveryCmd(
  add: Register,
  providers: Providers,
  opts?: HostCliOptions & { onDiscovered?: () => void },
) {
  add({
    name: 'account.discover',
    description: '探测宿主机 AI CLI 的安装、登录和模型状态',
    schema: z.object({ id: z.enum(hostIds).optional() }).strict(),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute: async args => {
      const found = await discoverHostProviders(providers, args, opts);
      opts?.onDiscovered?.();
      return found;
    },
  });
}

export function listProviders(providers: Providers, now = Date.now()) {
  return providers.repository.list().map(p => view(providers, p, now));
}

export function sanitizeProviderError(raw: string, key = ''): string {
  let text = raw;
  if (key) {
    text = text.split(key).join('***');
    const encoded = encodeURIComponent(key);
    if (encoded !== key) text = text.split(encoded).join('***');
  }
  text = text
    .replace(/(https?:\/\/[^\s"'<>?#]+)[?#][^\s"'<>]*/gi, '$1')
    .replace(/\b(Bearer\s+)[^\s"',;)]+/gi, '$1***')
    .replace(/\b(x-api-key|authorization|api[_-]?key)\b(\s*[:=]\s*)(["']?)([^"'\s,;}\]]+)\3/gi, '$1$2$3***$3')
    .replace(/\bsk-[A-Za-z0-9._-]{4,}\b/g, '***');
  return text.replace(/\s+/g, ' ').trim().slice(0, 200) || '检查失败';
}

function summarize(error: unknown, key: string) {
  const message = error instanceof Error ? error.message : String(error);
  return sanitizeProviderError(message, key);
}

const RESERVED_PROVIDER_IDS = new Set(['claude', 'codex', 'agy', 'claude-cli', 'codex-cli', 'agy-cli']);
const PROVIDER_NAME_MAX = 64;
const PROVIDER_ID_MAX = 64;
const FETCH_MODELS_TIMEOUT_MS = 8_000;
const FETCH_MODELS_MAX_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const normalizeModels = (models: string[]) => [...new Set(models.map(m => m.trim()).filter(Boolean))];

export function normalizeProviderBaseUrl(raw: string): string {
  return new URL(raw.trim()).toString().replace(/\/+$/, '');
}

function stripModelsSuffix(baseUrl: string): string {
  return baseUrl.endsWith('/models') ? baseUrl.slice(0, -'/models'.length) : baseUrl;
}

export function resolveProviderUrl(baseUrl: string, suffix: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  if (base.endsWith('/v1') && /^\/v1(?:\/|\?|$)/.test(suffix)) {
    return base + suffix.slice(3);
  }
  return base + suffix;
}

export function validateProviderBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new CmdError('INVALID_ARGUMENTS', '接口地址格式不正确');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CmdError('INVALID_ARGUMENTS', '接口地址格式不正确');
  }
  if (parsed.username || parsed.password) {
    throw new CmdError('INVALID_ARGUMENTS', '接口地址不能包含账号或密码');
  }
  if (parsed.search || parsed.hash || trimmed.includes('?') || trimmed.includes('#')) {
    throw new CmdError('INVALID_ARGUMENTS', '接口地址不能包含查询参数或锚点');
  }
  if (parsed.protocol === 'https:') return parsed.toString().replace(/\/+$/, '');
  if (parsed.protocol === 'http:') {
    if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return parsed.toString().replace(/\/+$/, '');
    throw new CmdError('INVALID_ARGUMENTS', '接口地址须使用 https，仅本机地址允许 http');
  }
  throw new CmdError('INVALID_ARGUMENTS', '接口地址仅支持 https 或本机 http');
}

function slugifyProviderId(name: string, repository: ProviderRepository): string {
  let base = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!base) base = 'provider';
  else if (!/^[a-z]/.test(base)) base = `p-${base}`;
  base = base.slice(0, 48).replace(/-+$/, '') || 'provider';
  let candidate = base;
  let seq = 2;
  while (RESERVED_PROVIDER_IDS.has(candidate) || repository.get(candidate)) {
    candidate = `${base}-${seq++}`;
  }
  return candidate;
}

export interface CreateProviderInput {
  id?: string;
  name: string;
  api?: string;
  base_url: string;
  api_key: string;
  models: string[];
  disabled_models?: string[];
  model_capabilities?: Record<string, ModelCapabilitiesPatch>;
  default_model?: string;
}

export function createProvider(providers: Providers, input: CreateProviderInput) {
  const api = input.api ?? 'anthropic';
  if (api !== 'anthropic' && api !== 'openai') {
    throw new CmdError('INVALID_ARGUMENTS', '接口格式须为 anthropic 或 openai');
  }
  const name = input.name.trim();
  if (!name) throw new CmdError('INVALID_ARGUMENTS', '请填写提供商名称');
  if (name.length > PROVIDER_NAME_MAX) throw new CmdError('INVALID_ARGUMENTS', `提供商名称最长 ${PROVIDER_NAME_MAX} 个字符`);

  let id: string;
  if (input.id !== undefined) {
    id = input.id.trim().toLowerCase();
    if (!idPattern.test(id) || id.length > PROVIDER_ID_MAX) {
      throw new CmdError('INVALID_ARGUMENTS', 'AI 提供商 ID 须以小写字母开头，仅含小写字母、数字和连字符');
    }
    if (RESERVED_PROVIDER_IDS.has(id)) {
      throw new CmdError('INVALID_ARGUMENTS', `提供商 ID 为系统保留名称：${id}`);
    }
    if (providers.repository.get(id)) {
      throw new CmdError('INVALID_ARGUMENTS', `AI 提供商已存在：${id}`);
    }
  } else {
    id = slugifyProviderId(name, providers.repository);
  }

  const base_url = stripModelsSuffix(validateProviderBaseUrl(input.base_url));
  const api_key = input.api_key.trim();
  if (!api_key) throw new CmdError('INVALID_ARGUMENTS', '请填写 API 密钥');
  const models = normalizeModels(input.models);
  if (!models.length) throw new CmdError('INVALID_ARGUMENTS', '请至少添加一个模型');
  const disabled_models = normalizeDisabledModels(input.disabled_models ?? []);
  const model_capabilities = input.model_capabilities
    ? applyModelCapabilitiesPatch(undefined, input.model_capabilities, models)
    : undefined;
  const default_model = input.default_model && models.includes(input.default_model)
    ? input.default_model
    : models.find(m => !disabled_models.includes(m)) ?? models[0];

  providers.keys.write(id, api_key);
  const provider: Provider = {
    id, name, enabled: true, ...(api === 'openai' ? { runtime: 'openai', api } : { runtime: 'claude', api }), auth: 'api_key', base_url,
    models, disabled_models, default_model, models_source: 'manual',
    ...(model_capabilities !== undefined ? { model_capabilities } : {}),
    status: 'unchecked', checked_at: null, error: null,
  };
  try {
    providers.repository.save(provider);
  } catch (error) {
    try { providers.keys.delete(id); } catch {}
    throw error;
  }
  return view(providers, provider);
}

export interface UpdateProviderInput {
  id: string;
  name?: string;
  base_url?: string;
  api_key?: string;
  models?: string[];
  disabled_models?: string[];
  model_capabilities?: Record<string, ModelCapabilitiesPatch>;
  default_model?: string;
  enabled?: boolean;
}

export function updateProvider(providers: Providers, input: UpdateProviderInput) {
  const provider = providers.repository.get(input.id);
  if (!provider) throw new CmdError('INVALID_ARGUMENTS', `未知 AI 提供商：${input.id}`);

  const mutatesCustom = input.name !== undefined || input.base_url !== undefined || input.api_key !== undefined
    || input.models !== undefined || input.default_model !== undefined;
  if (provider.auth !== 'api_key') {
    if (mutatesCustom) {
      throw new CmdError('INVALID_ARGUMENTS', '官方 CLI 提供商不支持修改连接信息或模型列表');
    }
    const next: Provider = {
      ...provider,
      enabled: input.enabled ?? provider.enabled ?? true,
      disabled_models: normalizeDisabledModels(input.disabled_models ?? provider.disabled_models),
    };
    if (input.model_capabilities !== undefined) {
      const patched = applyModelCapabilitiesPatch(provider.model_capabilities, input.model_capabilities, provider.models);
      if (patched !== undefined) next.model_capabilities = patched;
      else delete next.model_capabilities;
    }
    providers.repository.save(next);
    return view(providers, next);
  }

  let next: Provider = { ...provider };
  let resetStatus = false;

  if (input.enabled !== undefined) {
    next.enabled = input.enabled;
  }

  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) throw new CmdError('INVALID_ARGUMENTS', '请填写提供商名称');
    if (name.length > PROVIDER_NAME_MAX) throw new CmdError('INVALID_ARGUMENTS', `提供商名称最长 ${PROVIDER_NAME_MAX} 个字符`);
    next.name = name;
  }
  const hasNewKey = input.api_key !== undefined && input.api_key.trim().length > 0;
  if (input.base_url !== undefined) {
    const base_url = stripModelsSuffix(validateProviderBaseUrl(input.base_url));
    const prevNormalized = normalizeProviderBaseUrl(provider.base_url);
    if (base_url !== prevNormalized) {
      if (!hasNewKey) {
        throw new CmdError('INVALID_ARGUMENTS', '修改接口地址时须同时填写新的 API 密钥');
      }
      resetStatus = true;
    }
    next = { ...next, base_url };
  }
  if (input.models !== undefined) {
    const models = normalizeModels(input.models);
    if (!models.length) throw new CmdError('INVALID_ARGUMENTS', '请至少保留一个模型');
    next.models = models;
    next.models_source = 'manual';
    if (next.model_capabilities) {
      const kept = Object.fromEntries(Object.entries(next.model_capabilities).filter(([m]) => models.includes(m)));
      if (Object.keys(kept).length) next.model_capabilities = kept;
      else delete next.model_capabilities;
    }
  }
  if (input.model_capabilities !== undefined) {
    const patched = applyModelCapabilitiesPatch(next.model_capabilities, input.model_capabilities, next.models);
    if (patched !== undefined) next.model_capabilities = patched;
    else delete next.model_capabilities;
  }
  if (input.disabled_models !== undefined) {
    next.disabled_models = normalizeDisabledModels(input.disabled_models);
  } else if (input.models !== undefined) {
    next.disabled_models = normalizeDisabledModels((next.disabled_models ?? []).filter(m => next.models.includes(m)));
  } else {
    next.disabled_models = normalizeDisabledModels(provider.disabled_models);
  }

  if (input.default_model !== undefined) {
    if (!next.models.includes(input.default_model)) {
      throw new CmdError('INVALID_ARGUMENTS', `默认模型不在模型列表中：${input.default_model}`);
    }
    next.default_model = input.default_model;
  } else if (!next.models.includes(next.default_model)) {
    next.default_model = next.models.find(m => !next.disabled_models?.includes(m)) ?? next.models[0];
  }

  let previousKey: string | undefined;
  if (hasNewKey) {
    if (providers.keys.has(provider.id)) previousKey = providers.keys.read(provider.id);
    providers.keys.write(provider.id, input.api_key!.trim());
    resetStatus = true;
  }
  if (resetStatus) {
    next = { ...next, status: 'unchecked', checked_at: null, error: null };
  }
  try {
    providers.repository.save(next);
  } catch (error) {
    if (hasNewKey) {
      try {
        if (previousKey !== undefined) providers.keys.write(provider.id, previousKey);
        else providers.keys.delete(provider.id);
      } catch {}
    }
    throw error;
  }
  return view(providers, next);
}

export function deleteProvider(
  providers: Providers,
  id: string,
  references?: (id: string) => string[],
  onDelete?: (id: string) => void,
) {
  const provider = providers.repository.get(id);
  if (!provider) throw new CmdError('INVALID_ARGUMENTS', `未知 AI 提供商：${id}`);
  if (provider.auth !== 'api_key') {
    throw new CmdError('INVALID_ARGUMENTS', '官方 CLI 提供商不能删除');
  }
  const used = references?.(id) ?? [];
  if (used.length) {
    throw new CmdError('INVALID_ARGUMENTS', `AI 提供商仍被引用，无法删除：${used.join('、')}`, { used_by: used });
  }
  const previousKey = providers.keys.has(id) ? providers.keys.read(id) : undefined;
  providers.keys.delete(id);
  try {
    providers.repository.delete(id);
  } catch (error) {
    if (previousKey !== undefined) {
      try { providers.keys.write(id, previousKey); } catch {}
    }
    throw error;
  }
  onDelete?.(id);
  return { id, deleted: true as const };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const buf = await response.arrayBuffer();
    if (buf.byteLength > maxBytes) throw new CmdError('EXECUTION_FAILED', '模型列表响应过大');
    return new TextDecoder().decode(buf);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new CmdError('EXECUTION_FAILED', '模型列表响应过大');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export async function fetchProviderModels(
  providers: Providers,
  input: { id?: string; base_url?: string; api_key?: string; api?: 'anthropic' | 'openai' },
  opts?: { fetch?: typeof globalThis.fetch; timeoutMs?: number; maxBytes?: number },
): Promise<{ models: string[] }> {
  const existing = input.id ? providers.repository.get(input.id) : undefined;
  if (input.id && !existing) throw new CmdError('INVALID_ARGUMENTS', `未知 AI 提供商：${input.id}`);
  if (existing && existing.auth !== 'api_key') {
    throw new CmdError('INVALID_ARGUMENTS', '官方 CLI 提供商请使用刷新探测模型');
  }
  const rawUrl = input.base_url?.trim() || (existing && existing.auth === 'api_key' ? existing.base_url : '');
  if (!rawUrl) throw new CmdError('INVALID_ARGUMENTS', '请填写接口地址');
  const baseUrl = validateProviderBaseUrl(rawUrl);

  const explicitKey = input.api_key?.trim() ?? '';
  let secret = explicitKey;
  if (!secret && existing && existing.auth === 'api_key') {
    if (baseUrl !== normalizeProviderBaseUrl(existing.base_url)) {
      throw new CmdError('INVALID_ARGUMENTS', '修改接口地址时须重新填写 API 密钥');
    }
    if (providers.keys.has(existing.id)) secret = providers.keys.read(existing.id);
  }
  if (!secret) throw new CmdError('INVALID_ARGUMENTS', '请填写 API 密钥');

  const openai = (existing?.api ?? input.api) === 'openai';
  const endpoints: string[] = [
    new URL(baseUrl.endsWith('/models') ? baseUrl : resolveProviderUrl(baseUrl, openai ? '/models' : '/v1/models')).toString(),
  ];
  if (!openai && !baseUrl.endsWith('/models') && !baseUrl.endsWith('/v1')) {
    endpoints.push(new URL(resolveProviderUrl(baseUrl, '/models')).toString());
    const parsedBase = new URL(baseUrl);
    const trimmedPath = parsedBase.pathname.replace(/\/+$/, '');
    if (/\/anthropic$/i.test(trimmedPath)) {
      const parentBase = `${parsedBase.origin}${trimmedPath.slice(0, -'/anthropic'.length)}`;
      endpoints.push(new URL(resolveProviderUrl(parentBase, '/v1/models')).toString());
      endpoints.push(new URL(resolveProviderUrl(parentBase, '/models')).toString());
    }
  }

  const fetchFn = opts?.fetch ?? globalThis.fetch;
  const timeoutMs = opts?.timeoutMs ?? FETCH_MODELS_TIMEOUT_MS;
  const maxBytes = opts?.maxBytes ?? FETCH_MODELS_MAX_BYTES;
  const deadline = Date.now() + timeoutMs;

  const requestModels = async (endpoint: string): Promise<{ ok: true; text: string } | { ok: false; status: number }> => {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new CmdError('EXECUTION_FAILED', '读取模型超时，请检查接口地址');
    }
    try {
      const res = await fetchFn(endpoint, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${secret}`,
          ...(!openai ? { 'x-api-key': secret, 'anthropic-version': '2023-06-01' } : {}),
          accept: 'application/json',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(remainingMs),
      });
      if (res.status >= 300 && res.status < 400) {
        throw new CmdError('EXECUTION_FAILED', '接口地址发生重定向，已拒绝');
      }
      if (res.status === 401 || res.status === 403) {
        throw new CmdError('EXECUTION_FAILED', 'API 密钥无效或无权限');
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, status: res.status };
      }
      const text = await readBoundedText(res, maxBytes);
      return { ok: true, text };
    } catch (error) {
      if (error instanceof CmdError) throw error;
      if ((error instanceof DOMException || error instanceof Error) && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new CmdError('EXECUTION_FAILED', '读取模型超时，请检查接口地址');
      }
      throw new CmdError('EXECUTION_FAILED', '连不上这个地址');
    }
  };

  let fetched = await requestModels(endpoints[0]);
  for (let i = 1; i < endpoints.length && !fetched.ok && fetched.status === 404; i++) {
    fetched = await requestModels(endpoints[i]);
  }
  if (!fetched.ok) {
    throw new CmdError('EXECUTION_FAILED', `读取模型失败（HTTP ${fetched.status}）`);
  }

  const text = fetched.text;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new CmdError('EXECUTION_FAILED', '模型列表返回格式无效');
  }
  const obj = typeof json === 'object' && json !== null ? json as Record<string, unknown> : null;
  const rawList = Array.isArray(obj?.data) ? obj.data : Array.isArray(obj?.models) ? obj.models : null;
  if (!rawList) throw new CmdError('EXECUTION_FAILED', '模型列表返回格式无效');

  const ids = rawList.flatMap(item => {
    if (typeof item === 'string') return [item];
    if (typeof item === 'object' && item !== null && 'id' in item && typeof item.id === 'string') return [item.id];
    return [];
  });
  return { models: normalizeModels(ids).sort((a, b) => a.localeCompare(b)) };
}

const CHECK_MODEL_FALLBACK_MAX = 3;

function buildCheckCandidates(provider: Extract<Provider, { auth: 'api_key' }>): string[] {
  const candidates: string[] = [];
  const push = (m?: string) => {
    if (m && !candidates.includes(m)) candidates.push(m);
  };
  if (isProviderModelEnabled(provider, provider.default_model)) push(provider.default_model);
  for (const m of provider.models) {
    if (candidates.length >= CHECK_MODEL_FALLBACK_MAX) break;
    if (isProviderModelEnabled(provider, m)) push(m);
  }
  if (!candidates.length) push(provider.default_model || provider.models[0]);
  return candidates.slice(0, CHECK_MODEL_FALLBACK_MAX);
}

function isModelSpecificCheckFailure(reason: string): boolean {
  if (/\b401\b|unauthorized|invalid[_\s-]*api[_\s-]*key|invalid\s+x-api-key|authentication[_\s-]*error|account[_\s-]*(?:suspended|disabled)|billing|insufficient[_\s-]*(?:quota|balance|credit)/i.test(reason)) {
    return false;
  }
  if (/\b404\b|not_found_error|model[_\s-]*not[_\s-]*found|unknown\s+model|model\s+.*\bdoes\s+not\s+exist\b/i.test(reason)) {
    return true;
  }
  if (/\b403\b/.test(reason)) {
    return /\b(?:model|permission|forbidden|access\s+is\s+disabled|not\s+allowed|disabled)\b|HTTP\s+403/i.test(reason);
  }
  return /\bpermission_error\b.*\bmodel\b|\bmodel\b.*\b(?:disabled|not\s+allowed|permission)/i.test(reason);
}

export async function checkProvider(
  providers: Providers,
  id: string,
  run: CheckRunner,
  now = () => new Date(),
  opts?: { fetch?: typeof globalThis.fetch; onModelsChanged?: (providerId: string) => void },
) {
  const provider = providers.repository.get(id);
  if (!provider) throw new CmdError('INVALID_ARGUMENTS', `未知 AI 提供商：${id}`);
  if (provider.auth !== 'api_key') throw new CmdError('EXECUTION_FAILED', '账号登录的提供商看登录状态，不做检查');
  if (provider.enabled === false) return { provider: view(providers, provider), duration_ms: 0, added_models: 0 };
  const key = providers.keys.read(id);
  const snapshotBaseUrl = provider.base_url;
  const snapshotKeyHash = createHash('sha256').update(key).digest('hex');
  const started = performance.now();
  const candidates = buildCheckCandidates(provider);
  const runOne = provider.api === 'openai' ? checkNativeOpenAi : run;
  // 连通性检查与只读模型发现并发执行：模型探测失败（如中转不支持 /models）不阻塞或破坏连通性结果。
  const checkPromise = (async (): Promise<{ ok: true; model: string } | { ok: false; model: string; error: string }> => {
    let lastModel = candidates[0];
    let lastError = '检查失败';
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      lastModel = candidate;
      try {
        await runOne({ base_url: provider.base_url, model: candidate, key });
        return { ok: true, model: candidate };
      } catch (e) {
        lastError = summarize(e, key);
        if (i + 1 < candidates.length && isModelSpecificCheckFailure(lastError)) continue;
        return { ok: false, model: candidate, error: lastError };
      }
    }
    return { ok: false, model: lastModel, error: lastError };
  })();
  const discoverPromise = fetchProviderModels(
    providers,
    { id: provider.id, base_url: provider.base_url, api_key: key, api: provider.api },
    { fetch: opts?.fetch, timeoutMs: 4_000 },
  ).catch(() => null);
  const [checkResult, discovered] = await Promise.all([checkPromise, discoverPromise]);
  let error: string | null = null;
  let workingModel: string | null = null;
  if (checkResult.ok) {
    workingModel = checkResult.model;
  } else {
    const raw = checkResult.error;
    error = checkResult.model && isModelSpecificCheckFailure(raw) && !raw.includes(checkResult.model)
      ? sanitizeProviderError(`${checkResult.model}: ${raw}`, key)
      : raw;
    console.error(`[ERROR] ai-provider check failed id=${provider.id} name=${JSON.stringify(provider.name)} api=${provider.api} model=${checkResult.model} reason=${error}`);
  }
  const duration_ms = Math.round(performance.now() - started);
  const current = providers.repository.get(id);
  if (!current || current.auth !== 'api_key' || current.base_url !== snapshotBaseUrl || current.enabled === false) {
    const stale = current ?? { ...provider, status: error ? 'unavailable' : 'available', checked_at: now().toISOString(), error };
    return { provider: view(providers, stale), duration_ms, added_models: 0 };
  }
  let currentKeyHash: string | null = null;
  if (providers.keys.has(id)) {
    try {
      currentKeyHash = createHash('sha256').update(providers.keys.read(id)).digest('hex');
    } catch {
      currentKeyHash = null;
    }
  }
  if (currentKeyHash !== snapshotKeyHash) {
    return { provider: view(providers, current), duration_ms, added_models: 0 };
  }
  let mergedModels = current.models;
  let mergedDisabled = current.disabled_models ?? [];
  let added_models = 0;
  if (discovered?.models.length) {
    const existingSet = new Set(current.models);
    const added = discovered.models.filter(m => !existingSet.has(m));
    if (added.length > 0) {
      added_models = added.length;
      mergedModels = [...current.models, ...added];
      if (mergedDisabled.length > 0) {
        mergedDisabled = [...new Set([...mergedDisabled, ...added])];
      }
    }
  }
  const mergedDisabledSet = new Set(mergedDisabled);
  const default_model = (workingModel && mergedModels.includes(workingModel) && !mergedDisabledSet.has(workingModel))
    ? workingModel
    : (current.default_model || mergedModels.find(m => !mergedDisabledSet.has(m)) || mergedModels[0]);
  const checked: Provider = {
    ...current,
    models: mergedModels,
    default_model,
    ...(mergedDisabled.length || current.disabled_models !== undefined ? { disabled_models: mergedDisabled } : {}),
    status: error ? 'unavailable' : 'available',
    checked_at: now().toISOString(),
    error,
  };
  const next = checked.status === 'available' ? withoutQuota(checked) : checked;
  providers.repository.save(next);
  if (added_models > 0) opts?.onModelsChanged?.(id);
  return { provider: view(providers, next), duration_ms, added_models };
}

// 走以后 desktop 会用的路径：独立 CLAUDE_CONFIG_DIR + 权限 600 的 --settings 文件传入密钥，
// 不放进命令行参数和继承的环境变量；--tools "" 关闭全部自带工具。
export function claudeCheckRunner(claude?: string, timeout = 120_000): CheckRunner {
  return async ({ base_url, model, key }) => {
    const binary = claude ?? resolveHostBinary('claude');
    if (!binary) throw new Error('宿主机未安装 Claude CLI');
    const dir = mkdtempSync(join(tmpdir(), 'octopus-check-'));
    try {
      const settings = join(dir, 'settings.json');
      const anthropicBaseUrl = base_url.replace(/\/+$/, '').replace(/\/v1$/, '');
      writePrivate(settings, JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: anthropicBaseUrl,
          ANTHROPIC_AUTH_TOKEN: key,
          ANTHROPIC_API_KEY: key,
          ANTHROPIC_MODEL: model,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        },
      }));
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC_|CLAUDE_)/.test(name)));
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(binary, [
          '-p', '只回复 OK', '--settings', settings, '--setting-sources', '', '--strict-mcp-config',
          '--tools', '', '--max-turns', '1', '--no-session-persistence', '--output-format', 'json',
        ], { cwd: dir, env: { ...env, CLAUDE_CONFIG_DIR: join(dir, 'config') }, timeout }, (error, out, err) => {
          // stdout 前面可能有 CLI 的提示行，结果是最后一行 JSON。失败时也先看结果，没有再报退出原因和 stderr 末尾。
          const last = out.trim().split('\n').at(-1) ?? '';
          if (last.startsWith('{')) resolve(last);
          else reject(new Error(error?.killed ? `Claude Code 超时（${timeout / 1000} 秒）` : `Claude Code 退出：${err.trim().slice(-200) || error?.message}`));
        }).stdin?.end();
      });
      const result = z.object({ is_error: z.boolean(), result: z.string().optional() }).parse(JSON.parse(stdout));
      if (result.is_error) throw new Error(result.result || 'Claude Code 返回错误');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

export const claudeSources: Record<string, { id: string; name: string }> = {
  'claude-d': { id: 'deepseek', name: 'DeepSeek' },
  'claude-o': { id: 'ollama-glm', name: 'Ollama GLM' },
};

// 设置类 cmd，只给 user（界面），Agent 看不到（第 7 节）；另提供脱敏只读摘要 provider.status_summary 给 main Agent。
export function registerAccountCmds(
  add: Register,
  providers: Providers,
  run: CheckRunner,
  opts?: {
    store?: Store;
    config?: {
      model(role: 'main', project?: string, channel?: string): string | undefined;
      workerModels(project?: string, channel?: string): string[];
    };
    triggeredByForCaller?: (caller: string) => string | null;
    references?: (id: string) => string[];
    onDelete?: (id: string) => void;
    onModelsChanged?: (providerId: string) => void;
    fetch?: typeof globalThis.fetch;
  },
) {
  add({
    name: 'account.list',
    description: '列出 AI 提供商及状态，不含密钥',
    schema: z.object({}).strict(),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute: () => listProviders(providers),
  });
  add({
    name: 'account.create',
    description: '新增第三方 API Key AI 提供商，密钥按独立 0600 文件存储且不返回明文',
    schema: z.object({
      id: z.string().optional(),
      name: z.string(),
      api: z.string().optional(),
      base_url: z.string(),
      api_key: z.string(),
      models: z.array(z.string()),
      disabled_models: disabledModelsSchema.optional(),
      model_capabilities: modelCapabilitiesPatchSchema.optional(),
      default_model: z.string().optional(),
    }).strict(),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute: args => createProvider(providers, args),
  });
  add({
    name: 'account.update',
    description: '更新 AI 提供商的启用状态、禁用模型与模型能力声明；第三方 API Key 提供商还可更新名称、接口地址、密钥和模型列表',
    schema: z.object({
      id: z.string(),
      name: z.string().optional(),
      base_url: z.string().optional(),
      api_key: z.string().optional(),
      models: z.array(z.string()).optional(),
      disabled_models: disabledModelsSchema.optional(),
      model_capabilities: modelCapabilitiesPatchSchema.optional(),
      default_model: z.string().optional(),
      enabled: z.boolean().optional(),
    }).strict(),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute: args => {
      const updated = updateProvider(providers, args);
      opts?.onModelsChanged?.(args.id);
      return updated;
    },
  });
  add({
    name: 'account.delete',
    description: '删除第三方 API Key AI 提供商及其密钥；官方 CLI 或仍被引用的提供商不可删除',
    schema: z.object({ id: z.string() }).strict(),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute: ({ id }) => deleteProvider(providers, id, opts?.references, opts?.onDelete),
  });
  add({
    name: 'account.fetch_models',
    description: '只读探测第三方 AI 提供商的 /v1/models（或 /models）可用模型列表；传 id 且不传 api_key 时在服务端复用已存密钥',
    schema: z.object({
      id: z.string().optional(),
      base_url: z.string().optional(),
      api_key: z.string().optional(),
      api: z.enum(['anthropic', 'openai']).optional(),
    }).strict(),
    roles: ['user'], ownerOnly: true, risk: 'read',
    execute: args => fetchProviderModels(providers, args, { fetch: opts?.fetch }),
  });
  add({
    name: 'account.clear_quota',
    description: '清除一个 AI 提供商的额度冷却，返回更新后的状态',
    schema: z.object({ id: z.string() }).strict(),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute: ({ id }) => view(providers, clearQuotaCooldown(providers.repository, id)),
  });
  add({
    name: 'account.check',
    description: '对一个 AI 提供商做一次真实调用，按结果更新状态',
    schema: z.object({ id: z.string() }).strict(),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute: args => checkProvider(providers, args.id, run, undefined, { fetch: opts?.fetch, onModelsChanged: opts?.onModelsChanged }),
  });
  const providerIdFromRef = (ref: string | null | undefined): string | null => {
    if (!ref) return null;
    const at = ref.indexOf('/');
    return at > 0 ? ref.slice(0, at) : null;
  };
  add({
    name: 'provider.status_summary',
    description: '只读查看 AI 提供商健康状态与可用模型数量摘要（严格脱敏，不含密钥、地址、CLI 路径、账号或错误原文；成员轮次仅限当前项目/频道已配置或使用的提供商）。',
    schema: z.strictObject({ limit: z.int().min(1).max(50).default(20) }),
    roles: ['main'], risk: 'read', noReplay: true,
    execute({ limit }, { caller }) {
      if (!opts?.store) throw new CmdError('FORBIDDEN', '不能读取提供商状态摘要');
      const agent = locateAgent(opts.store, caller);
      if (!agent) throw new CmdError('FORBIDDEN', '不能读取提供商状态摘要');
      const project = opts.store.getProject(agent.project);
      if (!project) throw new CmdError('FORBIDDEN', '不能读取提供商状态摘要');
      const triggeredBy = opts.triggeredByForCaller?.(caller) ?? opts.store.openTurn(caller)?.triggered_by ?? null;
      const { isOwner, actor } = resolveTurnActor(opts.store, triggeredBy);
      let allowedProviderIds: Set<string> | null = null;
      if (!isOwner) {
        if (!actor || actor.status !== 'active' || project.kind === 'internal') {
          throw new CmdError('FORBIDDEN', '无权查看提供商状态摘要');
        }
        if (!opts.store.canUserReadChannel(userCaller(actor.account), agent.channel)) {
          throw new CmdError('FORBIDDEN', '无权查看提供商状态摘要');
        }
        allowedProviderIds = new Set<string>();
        const addRef = (ref: string | null | undefined) => {
          const pid = providerIdFromRef(ref);
          if (pid) allowedProviderIds!.add(pid);
        };
        if (opts.config) {
          addRef(opts.config.model('main', project.id, agent.channel));
          for (const ref of opts.config.workerModels(project.id, agent.channel)) addRef(ref);
        }
        for (const a of opts.store.listAgents(agent.channel)) {
          if (!a.stopped_at) addRef(a.model);
        }
        const open = opts.store.openTurn(caller);
        if (open?.provider_id) allowedProviderIds.add(open.provider_id);
      }
      const nowMs = Date.now();
      const all = providers.repository.list();
      const scoped = allowedProviderIds ? all.filter(p => allowedProviderIds.has(p.id)) : all;
      let enabledCount = 0;
      let availableCount = 0;
      let coolingCount = 0;
      for (const p of scoped) {
        const enabled = p.enabled ?? true;
        if (enabled) enabledCount += 1;
        if (enabled && p.status === 'available') availableCount += 1;
        if (isQuotaCooling(p, nowMs)) coolingCount += 1;
      }
      const items = scoped.slice(0, limit).map(p => {
        const cooling = isQuotaCooling(p, nowMs);
        const enabled = p.enabled ?? true;
        const disabled = new Set(p.disabled_models ?? []);
        const enabledModelCount = p.models.filter(m => !disabled.has(m)).length;
        const base = {
          id: p.id,
          name: p.name,
          runtime: p.runtime,
          enabled,
          status: p.status,
          model_count: p.models.length,
          enabled_model_count: enabledModelCount,
          checked_at: p.checked_at ?? null,
          has_error: Boolean(p.error),
        };
        if (!isOwner) return base;
        return {
          ...base,
          auth_kind: p.auth,
          quota_cooling: cooling,
          quota_reset_at: cooling ? (p.quota_reset_at ?? null) : null,
          default_model: p.default_model ?? null,
        };
      });
      return {
        total: scoped.length,
        enabled_count: enabledCount,
        available_count: availableCount,
        ...(isOwner ? { cooling_count: coolingCount } : {}),
        providers: items,
      };
    },
  });
}
