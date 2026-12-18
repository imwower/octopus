// 令牌自动刷新引擎：OAuth2（client_credentials / refresh_token）与登录接口（JSON POST）换取访问令牌。
// 根凭据留在 v<version>.json，运行时访问令牌和轮换后的 refresh_token 存在 v<version>.runtime.json（0600），
// 自动刷新不递增凭证 version，不撤销已绑定的应用授权与规则。
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import type { CredentialRef } from './apps.ts';
import type { Log } from './log.ts';
import type { Store } from './store.ts';

export const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
export const RESERVED_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection',
  'keep-alive', 'proxy-connection', 'te', 'trailer', 'upgrade',
]);

export const TOKEN_REFRESH_CONFIG_KEYS = new Set([
  'mode', 'url', 'client_id', 'scope', 'username',
  'body_template', 'token_path', 'expires_in_path', 'header_name',
]);

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_SECRET_BYTES = 64 * 1024;
const MAX_REFRESH_RESPONSE_BYTES = 65536;
const DEFAULT_REFRESH_TIMEOUT_MS = 15_000;
const THRASH_WINDOW_MS = 120_000;
const THRASH_LIMIT = 3;
const THRASH_ERROR = '连续认证失败，已暂停自动刷新，请检查是否存在多节点共用账号。';
const AUTO_TOKEN_PATHS = ['access_token', 'token', 'data.access_token', 'data.token', 'result.access_token', 'result.token'] as const;
const AUTO_EXPIRY_PATHS = ['expires_in', 'expiresIn', 'data.expires_in', 'data.expiresIn', 'exp'] as const;

export type TokenRefreshConfig = {
  mode: 'oauth2' | 'login';
  url: string;
  client_id?: string;
  scope?: string;
  username?: string;
  body_template?: string;
  token_path?: string;
  expires_in_path?: string;
  header_name?: string;
};

export type TokenRefreshSecrets = {
  client_secret?: string;
  refresh_token?: string;
  password?: string;
};

export type TokenRefreshSecretsUpdate = {
  client_secret?: string | null;
  refresh_token?: string | null;
  password?: string | null;
};

export type CredentialRuntimeState = {
  access_token: string;
  expires_at: string | null;
  rotated_refresh_token?: string;
  refreshed_at: string;
  previous_tokens?: string[];
};

export type PreparedToken = {
  token: string;
  headerName?: string;
  extraSecrets: string[];
};

export type RefreshFailedNotice = {
  credential_id: string;
  credential_name: string;
  reason: string;
};

export type ExchangeTokenOptions = {
  config: TokenRefreshConfig;
  secrets: TokenRefreshSecrets;
  rotatedRefreshToken?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type ExchangeTokenResult = {
  access_token: string;
  expires_at: string | null;
  rotated_refresh_token?: string;
  refreshed_at: string;
};

export class TokenRefreshError extends Error {
  readonly authRejected: boolean;
  readonly permanent: boolean;
  readonly status?: number;

  constructor(message: string, opts?: { authRejected?: boolean; permanent?: boolean; status?: number }) {
    super(message);
    this.name = 'TokenRefreshError';
    this.authRejected = opts?.authRejected ?? false;
    this.permanent = opts?.permanent ?? false;
    this.status = opts?.status;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const tokenRefreshConfigInputSchema = z.strictObject({
  mode: z.enum(['oauth2', 'login']),
  url: z.string(),
  client_id: z.string().optional(),
  scope: z.string().optional(),
  username: z.string().optional(),
  body_template: z.string().optional(),
  token_path: z.string().optional(),
  expires_in_path: z.string().optional(),
  header_name: z.string().optional(),
});

export const tokenRefreshSecretsSchema = z.strictObject({
  client_secret: z.string().min(1).max(MAX_SECRET_BYTES).optional(),
  refresh_token: z.string().min(1).max(MAX_SECRET_BYTES).optional(),
  password: z.string().min(1).max(MAX_SECRET_BYTES).optional(),
});

export const tokenRefreshSecretsUpdateSchema = z.strictObject({
  client_secret: z.string().min(1).max(MAX_SECRET_BYTES).nullable().optional(),
  refresh_token: z.string().min(1).max(MAX_SECRET_BYTES).nullable().optional(),
  password: z.string().min(1).max(MAX_SECRET_BYTES).nullable().optional(),
});

export const credentialRuntimeStateSchema = z.strictObject({
  access_token: z.string().min(1),
  expires_at: z.string().nullable(),
  rotated_refresh_token: z.string().min(1).optional(),
  refreshed_at: z.string().min(1),
  previous_tokens: z.array(z.string().min(1)).max(2).optional(),
});

export function isTokenRefreshConfig(value: unknown): value is TokenRefreshConfig {
  return isRecord(value)
    && (value.mode === 'oauth2' || value.mode === 'login')
    && typeof value.url === 'string'
    && value.url.length > 0;
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function validateDotPath(path: string, label: string): string {
  if (path.length > 256 || /[\x00-\x1f\x7f]/.test(path)) {
    throw new CmdError('INVALID_ARGUMENTS', `${label}包含非法字符`);
  }
  const segments = path.split('.');
  if (segments.length === 0 || segments.length > 16) {
    throw new CmdError('INVALID_ARGUMENTS', `${label}格式不正确`);
  }
  for (const seg of segments) {
    if (!seg || /\s/.test(seg)) {
      throw new CmdError('INVALID_ARGUMENTS', `${label}不能包含空段或空白字符`);
    }
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      throw new CmdError('INVALID_ARGUMENTS', `${label}不允许使用保留字段名：${seg}`);
    }
  }
  return path;
}

export function validateRefreshHeaderName(raw: string): string {
  const name = raw.trim();
  if (!name || name.length > 256 || !HEADER_NAME_RE.test(name)) {
    throw new CmdError('INVALID_ARGUMENTS', '自定义请求头名称格式不对');
  }
  if (RESERVED_HEADERS.has(name.toLowerCase())) {
    throw new CmdError('INVALID_ARGUMENTS', `请求头名称不允许使用保留头：${name}`);
  }
  return name;
}

export function parseTokenRefreshConfig(input: unknown): TokenRefreshConfig {
  const parsed = tokenRefreshConfigInputSchema.safeParse(input);
  if (!parsed.success) throw new CmdError('INVALID_ARGUMENTS', z.prettifyError(parsed.error));
  const raw = parsed.data;

  const urlStr = raw.url.trim();
  if (!urlStr || urlStr.length > 2048 || /[\x00-\x1f\x7f]/.test(urlStr)) {
    throw new CmdError('INVALID_ARGUMENTS', '刷新地址格式不正确');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlStr);
  } catch {
    throw new CmdError('INVALID_ARGUMENTS', '刷新地址格式不正确');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new CmdError('INVALID_ARGUMENTS', '刷新地址仅支持 http 或 https');
  }
  if (parsedUrl.username !== '' || parsedUrl.password !== '') {
    throw new CmdError('INVALID_ARGUMENTS', '刷新地址不能包含用户名或密码');
  }

  const client_id = normalizeOptionalString(raw.client_id);
  const scope = normalizeOptionalString(raw.scope);
  const username = normalizeOptionalString(raw.username);
  const body_template = normalizeOptionalString(raw.body_template);
  const token_path = normalizeOptionalString(raw.token_path);
  const expires_in_path = normalizeOptionalString(raw.expires_in_path);
  const header_name = normalizeOptionalString(raw.header_name);

  const out: TokenRefreshConfig = { mode: raw.mode, url: urlStr };
  if (header_name !== undefined) {
    out.header_name = validateRefreshHeaderName(header_name);
  }

  if (raw.mode === 'oauth2') {
    if (!client_id) throw new CmdError('INVALID_ARGUMENTS', 'OAuth2 模式请填写 client_id');
    if (client_id.length > 512 || /[\x00-\x1f\x7f]/.test(client_id)) {
      throw new CmdError('INVALID_ARGUMENTS', 'client_id 包含非法字符');
    }
    if (scope !== undefined && (scope.length > 1024 || /[\x00-\x1f\x7f]/.test(scope))) {
      throw new CmdError('INVALID_ARGUMENTS', 'scope 包含非法字符');
    }
    if (username !== undefined || body_template !== undefined || token_path !== undefined || expires_in_path !== undefined) {
      throw new CmdError('INVALID_ARGUMENTS', 'OAuth2 模式不支持登录模式专用字段');
    }
    out.client_id = client_id;
    if (scope !== undefined) out.scope = scope;
  } else {
    if (!username) throw new CmdError('INVALID_ARGUMENTS', '登录模式请填写用户名（username）');
    if (username.length > 512 || /[\x00-\x1f\x7f]/.test(username)) {
      throw new CmdError('INVALID_ARGUMENTS', '用户名不能含控制字符');
    }
    if (client_id !== undefined || scope !== undefined) {
      throw new CmdError('INVALID_ARGUMENTS', '登录模式不支持 OAuth2 专用字段');
    }
    out.username = username;
    if (body_template !== undefined) {
      if (body_template.length > 16384) {
        throw new CmdError('INVALID_ARGUMENTS', '请求体模板超过长度上限');
      }
      try {
        JSON.parse(body_template);
      } catch {
        throw new CmdError('INVALID_ARGUMENTS', '请求体模板必须是合法 JSON');
      }
      out.body_template = body_template;
    }
    if (token_path !== undefined) {
      out.token_path = validateDotPath(token_path, '令牌字段路径');
    }
    if (expires_in_path !== undefined) {
      out.expires_in_path = validateDotPath(expires_in_path, '有效期字段路径');
    }
  }
  return out;
}

function validateSingleLineSecret(value: string, label: string) {
  if (value.length === 0 || value.length > MAX_SECRET_BYTES || /[\r\n\0]/.test(value)) {
    throw new CmdError('INVALID_ARGUMENTS', `${label}不能为空，也不能含换行或控制字符`);
  }
}

export function validateTokenRefreshSecrets(
  config: TokenRefreshConfig,
  input: TokenRefreshSecrets | undefined,
): TokenRefreshSecrets {
  const parsed = tokenRefreshSecretsSchema.safeParse(input ?? {});
  if (!parsed.success) throw new CmdError('INVALID_ARGUMENTS', z.prettifyError(parsed.error));
  const raw = parsed.data;
  const out: TokenRefreshSecrets = {};
  if (config.mode === 'oauth2') {
    if (raw.password !== undefined) {
      throw new CmdError('INVALID_ARGUMENTS', 'OAuth2 模式不填写 password');
    }
    if (raw.client_secret !== undefined) {
      validateSingleLineSecret(raw.client_secret, 'client_secret');
      out.client_secret = raw.client_secret;
    }
    if (raw.refresh_token !== undefined) {
      validateSingleLineSecret(raw.refresh_token, 'refresh_token');
      out.refresh_token = raw.refresh_token;
    }
    if (!out.refresh_token && !out.client_secret) {
      throw new CmdError('INVALID_ARGUMENTS', 'OAuth2 模式至少填写 refresh_token 或 client_secret');
    }
  } else {
    if (raw.client_secret !== undefined || raw.refresh_token !== undefined) {
      throw new CmdError('INVALID_ARGUMENTS', '登录模式不填写 client_secret 或 refresh_token');
    }
    if (raw.password === undefined) {
      throw new CmdError('INVALID_ARGUMENTS', '登录模式请填写密码（password）');
    }
    validateSingleLineSecret(raw.password, '密码');
    out.password = raw.password;
  }
  return out;
}

export function readDotPath(obj: unknown, path: string): unknown {
  const segments = path.split('.');
  let current: unknown = obj;
  for (const segment of segments) {
    if (!segment || FORBIDDEN_PATH_SEGMENTS.has(segment)) return undefined;
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

export function parseExpiry(value: unknown, nowMs: number): string | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    if (value >= 1_000_000_000_000) return new Date(value).toISOString();
    if (value >= 1_000_000_000) return new Date(value * 1000).toISOString();
    return new Date(nowMs + value * 1000).toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return parseExpiry(Number(trimmed), nowMs);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  return null;
}

export function parseJwtExpiry(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!isRecord(payload) || typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= 0) {
      return null;
    }
    return new Date(payload.exp * 1000).toISOString();
  } catch {
    return null;
  }
}

export function substituteTemplate(node: unknown, vars: { username: string; password: string }): unknown {
  if (typeof node === 'string') {
    return node.replace(/\{\{(username|password)\}\}/g, (_, key: 'username' | 'password') => vars[key]);
  }
  if (Array.isArray(node)) {
    return node.map(item => substituteTemplate(item, vars));
  }
  if (isRecord(node)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = substituteTemplate(v, vars);
    }
    return out;
  }
  return node;
}

export function redactRefreshMessage(text: string, secretValues: readonly (string | undefined)[]): string {
  const secrets = [...new Set(secretValues.filter((s): s is string => typeof s === 'string' && s.length > 0))]
    .sort((a, b) => b.length - a.length);
  let out = text.replace(/[\r\n\t]+/g, ' ').trim();
  for (const secret of secrets) {
    out = out.split(secret).join('[已隐去]');
  }
  return out.length > 240 ? `${out.slice(0, 240)}...` : out;
}

async function readCappedText(response: Response, limit = MAX_REFRESH_RESPONSE_BYTES): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new TokenRefreshError('刷新响应体超过大小上限（64 KiB）', { permanent: true });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readSafeErrorText(response: Response): Promise<string> {
  try {
    return await readCappedText(response, MAX_REFRESH_RESPONSE_BYTES);
  } catch {
    return '';
  }
}

export async function exchangeToken({
  config,
  secrets,
  rotatedRefreshToken,
  fetchImpl = fetch,
  now = () => Date.now(),
  timeoutMs = DEFAULT_REFRESH_TIMEOUT_MS,
  signal,
}: ExchangeTokenOptions): Promise<ExchangeTokenResult> {
  const secretValues = [secrets.client_secret, secrets.refresh_token, secrets.password, rotatedRefreshToken];
  const deadline = AbortSignal.timeout(timeoutMs);
  const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;

  let response: Response;
  try {
    if (config.mode === 'oauth2') {
      const form = new URLSearchParams();
      const effectiveRefreshToken = rotatedRefreshToken || secrets.refresh_token;
      if (effectiveRefreshToken) {
        form.set('grant_type', 'refresh_token');
        form.set('refresh_token', effectiveRefreshToken);
      } else {
        form.set('grant_type', 'client_credentials');
      }
      if (config.client_id) form.set('client_id', config.client_id);
      if (secrets.client_secret) form.set('client_secret', secrets.client_secret);
      if (config.scope) form.set('scope', config.scope);
      response = await fetchImpl(config.url, {
        method: 'POST',
        redirect: 'manual',
        signal: abort,
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
      });
    } else {
      const vars = { username: config.username ?? '', password: secrets.password ?? '' };
      const bodyObj = config.body_template
        ? substituteTemplate(JSON.parse(config.body_template), vars)
        : { username: vars.username, password: vars.password };
      response = await fetchImpl(config.url, {
        method: 'POST',
        redirect: 'manual',
        signal: abort,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(bodyObj),
      });
    }
  } catch (err) {
    if (deadline.aborted && !signal?.aborted) {
      throw new TokenRefreshError('刷新请求超时');
    }
    if (signal?.aborted) {
      throw new TokenRefreshError('刷新请求已取消');
    }
    const rawDetail = err instanceof Error ? err.message : '';
    const detail = rawDetail ? redactRefreshMessage(rawDetail, secretValues) : '';
    throw new TokenRefreshError(detail ? `刷新请求失败：${detail}` : '刷新请求失败，无法连接认证服务');
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new TokenRefreshError('刷新地址不允许重定向', { permanent: true, status: response.status });
  }

  if (!response.ok) {
    const rawText = await readSafeErrorText(response);
    if (config.mode === 'oauth2') {
      let errCode: string | undefined;
      let errDesc: string | undefined;
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (isRecord(parsed)) {
          if (typeof parsed.error === 'string' && parsed.error.trim()) errCode = parsed.error.trim();
          if (typeof parsed.error_description === 'string' && parsed.error_description.trim()) {
            errDesc = redactRefreshMessage(parsed.error_description, secretValues);
          }
        }
      } catch {
        // 非 JSON 错误体只使用状态码。
      }
      const authRejected = response.status === 401
        || response.status === 403
        || (response.status === 400 && (errCode === 'invalid_grant' || errCode === 'invalid_client' || errCode === 'unauthorized_client'));
      if (errCode === 'invalid_grant') {
        throw new TokenRefreshError('刷新令牌已失效，请编辑更新。', { authRejected: true, status: response.status });
      }
      if (authRejected) {
        const suffix = errDesc ? `（${errDesc.slice(0, 120)}）` : '';
        throw new TokenRefreshError(redactRefreshMessage(`刷新认证失败，请检查凭据后编辑更新${suffix}。`, secretValues), {
          authRejected: true,
          status: response.status,
        });
      }
      const codePart = errCode ? `：${redactRefreshMessage(errCode, secretValues).slice(0, 64)}` : '';
      throw new TokenRefreshError(`刷新失败（状态码 ${response.status}${codePart}）`, { status: response.status });
    }
    if (response.status === 401 || response.status === 403) {
      throw new TokenRefreshError('登录凭据无效，请编辑更新。', { authRejected: true, status: response.status });
    }
    throw new TokenRefreshError(`刷新失败（状态码 ${response.status}）`, { status: response.status });
  }

  const text = await readCappedText(response, MAX_REFRESH_RESPONSE_BYTES);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new TokenRefreshError('刷新响应不是有效的 JSON', { permanent: true });
  }
  if (!isRecord(json)) {
    throw new TokenRefreshError('刷新响应不是有效的 JSON 对象', { permanent: true });
  }

  const nowMs = now();
  const refreshed_at = new Date(nowMs).toISOString();

  if (config.mode === 'oauth2') {
    const accessToken = json.access_token;
    if (typeof accessToken !== 'string' || accessToken.length === 0 || /[\r\n\0]/.test(accessToken)) {
      throw new TokenRefreshError('刷新响应缺少有效的 access_token', { permanent: true });
    }
    const expires_at = parseExpiry(json.expires_in, nowMs) ?? parseJwtExpiry(accessToken);
    let rotated_refresh_token: string | undefined;
    if (typeof json.refresh_token === 'string' && json.refresh_token.length > 0) {
      if (/[\r\n\0]/.test(json.refresh_token)) {
        throw new TokenRefreshError('刷新响应中的 refresh_token 格式无效', { permanent: true });
      }
      rotated_refresh_token = json.refresh_token;
    }
    return {
      access_token: accessToken,
      expires_at,
      ...(rotated_refresh_token ? { rotated_refresh_token } : {}),
      refreshed_at,
    };
  }

  // login mode
  let rawToken: unknown;
  if (config.token_path) {
    rawToken = readDotPath(json, config.token_path);
  } else {
    for (const candidate of AUTO_TOKEN_PATHS) {
      const value = readDotPath(json, candidate);
      if (typeof value === 'string' && value.length > 0) {
        rawToken = value;
        break;
      }
    }
  }
  if (typeof rawToken !== 'string' || rawToken.length === 0 || /[\r\n\0]/.test(rawToken)) {
    throw new TokenRefreshError(
      config.token_path
        ? '刷新响应中未找到有效令牌，请检查令牌字段路径。'
        : '刷新响应中未找到有效令牌，请配置令牌字段路径。',
      { permanent: true },
    );
  }

  let expires_at: string | null = null;
  if (config.expires_in_path) {
    expires_at = parseExpiry(readDotPath(json, config.expires_in_path), nowMs);
  } else {
    for (const candidate of AUTO_EXPIRY_PATHS) {
      const parsed = parseExpiry(readDotPath(json, candidate), nowMs);
      if (parsed !== null) {
        expires_at = parsed;
        break;
      }
    }
  }
  if (expires_at === null) {
    expires_at = parseJwtExpiry(rawToken);
  }
  return {
    access_token: rawToken,
    expires_at,
    refreshed_at,
  };
}

export type RefresherSecretsStore = {
  read(id: string, version: number): { secret?: string; headers?: Record<string, string>; refresh_secrets?: TokenRefreshSecrets };
  readRuntime(id: string, version: number): CredentialRuntimeState | null;
  writeRuntime(id: string, version: number, state: CredentialRuntimeState): void;
};

function collectAllSecrets(
  rootSecrets: TokenRefreshSecrets | undefined,
  runtime: CredentialRuntimeState | null,
  extra?: readonly string[],
): string[] {
  const list: string[] = [];
  if (rootSecrets) {
    if (rootSecrets.client_secret) list.push(rootSecrets.client_secret);
    if (rootSecrets.refresh_token) list.push(rootSecrets.refresh_token);
    if (rootSecrets.password) list.push(rootSecrets.password);
  }
  if (runtime) {
    if (runtime.access_token) list.push(runtime.access_token);
    if (runtime.rotated_refresh_token) list.push(runtime.rotated_refresh_token);
    for (const prev of runtime.previous_tokens ?? []) {
      if (prev) list.push(prev);
    }
  }
  if (extra) {
    for (const value of extra) {
      if (value) list.push(value);
    }
  }
  return [...new Set(list)];
}

function shouldPreRefresh(runtime: CredentialRuntimeState | null, nowMs: number): boolean {
  if (!runtime || !runtime.access_token) return true;
  if (!runtime.expires_at) return false;
  const expiresMs = Date.parse(runtime.expires_at);
  if (!Number.isFinite(expiresMs)) return false;
  const refreshedMs = Date.parse(runtime.refreshed_at);
  const ttlMs = Number.isFinite(refreshedMs) && expiresMs > refreshedMs ? expiresMs - refreshedMs : NaN;
  const leadMs = Number.isFinite(ttlMs)
    ? Math.min(300_000, Math.max(30_000, Math.floor(ttlMs * 0.1)))
    : 60_000;
  return expiresMs - nowMs <= leadMs;
}

function isExpired(runtime: CredentialRuntimeState | null, nowMs: number): boolean {
  if (!runtime || !runtime.access_token) return true;
  if (!runtime.expires_at) return false;
  const expiresMs = Date.parse(runtime.expires_at);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

export function createCredentialRefresher({
  store,
  secrets,
  fetchImpl = fetch,
  now = () => Date.now(),
  timeoutMs = DEFAULT_REFRESH_TIMEOUT_MS,
  log,
  onRefreshFailed,
}: {
  store: Pick<Store, 'getCredential' | 'updateCredentialRefreshState'>;
  secrets: RefresherSecretsStore;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  log?: Pick<Log, 'write'>;
  onRefreshFailed?: (notice: RefreshFailedNotice) => void;
}) {
  const inFlight = new Map<string, Promise<CredentialRuntimeState | null>>();
  const recent401s = new Map<string, number[]>();

  function keyOf(id: string, version: number) {
    return `${id}:${version}`;
  }

  function prune401Window(key: string, nowMs: number): number[] {
    const existing = recent401s.get(key);
    if (!existing) return [];
    const kept = existing.filter(ts => nowMs - ts < THRASH_WINDOW_MS);
    if (kept.length === 0) recent401s.delete(key);
    else recent401s.set(key, kept);
    return kept;
  }

  function markFailed(
    id: string,
    expectedVersion: number,
    credentialName: string,
    previousRefreshStatus: 'ok' | 'failed' | null,
    reason: string,
    runtime: CredentialRuntimeState | null,
  ) {
    const latest = store.getCredential(id);
    if (!latest || latest.version !== expectedVersion) return;
    const updated = store.updateCredentialRefreshState(id, expectedVersion, {
      refresh_status: 'failed',
      refresh_error: reason,
      token_expires_at: runtime?.expires_at ?? latest.token_expires_at,
      refreshed_at: runtime?.refreshed_at ?? latest.refreshed_at,
    });
    if (updated && previousRefreshStatus !== 'failed') {
      try {
        onRefreshFailed?.({ credential_id: id, credential_name: credentialName, reason });
      } catch {
        log?.write('error', 'credential-refresh', `凭证 ${credentialName} 刷新失败事件通知异常`);
      }
    }
  }

  function runSingleFlight(
    id: string,
    expectedVersion: number,
    opts: {
      failedToken?: string;
      manual?: boolean;
      record401?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<CredentialRuntimeState | null> {
    const key = keyOf(id, expectedVersion);
    const existing = inFlight.get(key);
    if (existing) return existing;

    const promise = (async (): Promise<CredentialRuntimeState | null> => {
      const cred = store.getCredential(id);
      if (!cred || cred.version !== expectedVersion || cred.type !== 'token' || !isTokenRefreshConfig(cred.fields.refresh)) {
        return null;
      }
      const config = cred.fields.refresh;
      const prevRuntime = secrets.readRuntime(id, expectedVersion);
      if (opts.failedToken && prevRuntime && prevRuntime.access_token && prevRuntime.access_token !== opts.failedToken) {
        return prevRuntime;
      }
      if (!opts.manual && cred.refresh_status === 'failed') {
        return null;
      }

      if (opts.record401) {
        const nowMs = now();
        const timestamps = prune401Window(key, nowMs);
        timestamps.push(nowMs);
        recent401s.set(key, timestamps);
      }

      const content = secrets.read(id, expectedVersion);
      const rootSecrets = content.refresh_secrets ?? {};

      try {
        const exchanged = await exchangeToken({
          config,
          secrets: rootSecrets,
          rotatedRefreshToken: prevRuntime?.rotated_refresh_token,
          fetchImpl,
          now,
          timeoutMs,
          signal: opts.manual ? opts.signal : undefined,
        });

        // 版本守卫：换取期间若凭证已被编辑或删除，丢弃陈旧结果，不覆盖新版本状态。
        const latest = store.getCredential(id);
        if (!latest || latest.version !== expectedVersion) {
          if (opts.manual) throw new CmdError('CONFLICT', '凭证已变更，请重试');
          return null;
        }

        const prevTokens: string[] = [];
        for (const candidate of [opts.failedToken, prevRuntime?.access_token, ...(prevRuntime?.previous_tokens ?? [])]) {
          if (candidate && candidate !== exchanged.access_token && !prevTokens.includes(candidate)) {
            prevTokens.push(candidate);
          }
        }
        const rotated = exchanged.rotated_refresh_token ?? prevRuntime?.rotated_refresh_token;
        const nextRuntime: CredentialRuntimeState = {
          access_token: exchanged.access_token,
          expires_at: exchanged.expires_at,
          ...(rotated ? { rotated_refresh_token: rotated } : {}),
          refreshed_at: exchanged.refreshed_at,
          ...(prevTokens.length ? { previous_tokens: prevTokens.slice(0, 2) } : {}),
        };

        secrets.writeRuntime(id, expectedVersion, nextRuntime);
        const updated = store.updateCredentialRefreshState(id, expectedVersion, {
          refresh_status: 'ok',
          refresh_error: null,
          token_expires_at: nextRuntime.expires_at,
          refreshed_at: nextRuntime.refreshed_at,
        });
        if (!updated) {
          if (opts.manual) throw new CmdError('CONFLICT', '凭证已变更，请重试');
          return null;
        }
        if (opts.manual) {
          recent401s.delete(key);
        }
        return nextRuntime;
      } catch (err) {
        if (err instanceof CmdError) throw err;
        const refreshErr = err instanceof TokenRefreshError
          ? err
          : new TokenRefreshError('刷新失败');
        const reason = redactRefreshMessage(
          refreshErr.message,
          [rootSecrets.client_secret, rootSecrets.refresh_token, rootSecrets.password, prevRuntime?.rotated_refresh_token],
        );
        log?.write('error', 'credential-refresh', `凭证 ${cred.name} ${reason}`);
        if (!opts.signal?.aborted && (refreshErr.authRejected || refreshErr.permanent)) {
          markFailed(id, expectedVersion, cred.name, cred.refresh_status, reason, prevRuntime);
        }
        if (opts.manual) {
          throw new CmdError('EXECUTION_FAILED', reason);
        }
        return null;
      }
    })().finally(() => {
      if (inFlight.get(key) === promise) {
        inFlight.delete(key);
      }
    });

    inFlight.set(key, promise);
    return promise;
  }

  return {
    exchange(opts: Omit<ExchangeTokenOptions, 'fetchImpl' | 'now' | 'timeoutMs'> & Partial<Pick<ExchangeTokenOptions, 'fetchImpl' | 'now' | 'timeoutMs'>>) {
      return exchangeToken({
        fetchImpl,
        now,
        timeoutMs,
        ...opts,
      });
    },

    async prepare(ref: CredentialRef, signal?: AbortSignal): Promise<PreparedToken | null> {
      signal?.throwIfAborted();
      const cred = store.getCredential(ref.id);
      if (!cred || cred.type !== 'token' || !isTokenRefreshConfig(cred.fields.refresh)) {
        return null;
      }
      const config = cred.fields.refresh;
      const rootSecrets = secrets.read(ref.id, ref.version).refresh_secrets;
      const runtime = secrets.readRuntime(ref.id, ref.version);
      const nowMs = now();

      // 版本已变更：不主动用旧版本发起上游刷新，直接使用已有运行时令牌（若存在）。
      if (cred.version !== ref.version) {
        if (!runtime?.access_token) {
          throw new CmdError('EXECUTION_FAILED', '凭证版本已更新，当前令牌不可用');
        }
        return {
          token: runtime.access_token,
          headerName: config.header_name,
          extraSecrets: collectAllSecrets(rootSecrets, runtime),
        };
      }

      if (shouldPreRefresh(runtime, nowMs)) {
        if (cred.refresh_status === 'failed') {
          if (!isExpired(runtime, nowMs) && runtime?.access_token) {
            return {
              token: runtime.access_token,
              headerName: config.header_name,
              extraSecrets: collectAllSecrets(rootSecrets, runtime),
            };
          }
          throw new CmdError(
            'EXECUTION_FAILED',
            cred.refresh_error || '令牌自动刷新已暂停，请手动刷新或编辑凭证。',
            { upstreamStatus: 401 },
          );
        }
        const refreshed = await runSingleFlight(ref.id, ref.version).catch(() => null);
        signal?.throwIfAborted();
        if (refreshed?.access_token) {
          return {
            token: refreshed.access_token,
            headerName: config.header_name,
            extraSecrets: collectAllSecrets(rootSecrets, refreshed),
          };
        }
        // 临期预刷新瞬时失败但现有令牌尚未过期时，仍继续使用当前有效令牌。
        const fallback = secrets.readRuntime(ref.id, ref.version);
        if (!isExpired(fallback, now()) && fallback?.access_token) {
          return {
            token: fallback.access_token,
            headerName: config.header_name,
            extraSecrets: collectAllSecrets(rootSecrets, fallback),
          };
        }
        const latest = store.getCredential(ref.id);
        const authFailed = latest?.version === ref.version && latest.refresh_status === 'failed';
        throw new CmdError(
          'EXECUTION_FAILED',
          latest?.refresh_error || '令牌刷新失败',
          authFailed ? { upstreamStatus: 401 } : undefined,
        );
      }

      return {
        token: runtime!.access_token,
        headerName: config.header_name,
        extraSecrets: collectAllSecrets(rootSecrets, runtime),
      };
    },

    async refreshOnUnauthorized(ref: CredentialRef, failedToken: string, signal?: AbortSignal): Promise<PreparedToken | null> {
      signal?.throwIfAborted();
      const cred = store.getCredential(ref.id);
      if (!cred || cred.type !== 'token' || !isTokenRefreshConfig(cred.fields.refresh)) {
        return null;
      }
      if (cred.version !== ref.version) {
        return null;
      }
      if (cred.refresh_status === 'failed') {
        return null;
      }
      const config = cred.fields.refresh;
      const rootSecrets = secrets.read(ref.id, ref.version).refresh_secrets;
      const runtime = secrets.readRuntime(ref.id, ref.version);

      // 已有并发请求换出新令牌，直接复用，不重复请求上游也不计入 401 抖动窗口。
      if (runtime?.access_token && runtime.access_token !== failedToken) {
        return {
          token: runtime.access_token,
          headerName: config.header_name,
          extraSecrets: collectAllSecrets(rootSecrets, runtime, [failedToken]),
        };
      }

      const key = keyOf(ref.id, ref.version);
      // 若同版本已有在途刷新，直接合流等待，不重复计数。
      if (inFlight.has(key)) {
        const joined = await inFlight.get(key)!.catch(() => null);
        signal?.throwIfAborted();
        if (joined?.access_token && joined.access_token !== failedToken) {
          return {
            token: joined.access_token,
            headerName: config.header_name,
            extraSecrets: collectAllSecrets(rootSecrets, joined, [failedToken]),
          };
        }
        return null;
      }

      // 抖动熔断：2 分钟内已发生 >= 3 次 401 触发的刷新且刚换出的令牌再次 401。
      const nowMs = now();
      const recent = prune401Window(key, nowMs);
      if (recent.length >= THRASH_LIMIT) {
        log?.write('error', 'credential-refresh', `凭证 ${cred.name} ${THRASH_ERROR}`);
        markFailed(ref.id, ref.version, cred.name, cred.refresh_status, THRASH_ERROR, runtime);
        return null;
      }

      const refreshed = await runSingleFlight(ref.id, ref.version, {
        failedToken,
        record401: true,
      });
      signal?.throwIfAborted();
      if (!refreshed?.access_token) return null;
      return {
        token: refreshed.access_token,
        headerName: config.header_name,
        extraSecrets: collectAllSecrets(rootSecrets, refreshed, [failedToken]),
      };
    },

    async manualRefresh(id: string, signal?: AbortSignal): Promise<CredentialRuntimeState> {
      signal?.throwIfAborted();
      const cred = store.getCredential(id);
      if (!cred) {
        throw new CmdError('INVALID_ARGUMENTS', `凭证不存在：${id}`);
      }
      if (cred.type !== 'token' || !isTokenRefreshConfig(cred.fields.refresh)) {
        throw new CmdError('INVALID_ARGUMENTS', '只有开启自动刷新的令牌凭证支持手动刷新');
      }
      const key = keyOf(cred.id, cred.version);
      const existing = inFlight.get(key);
      if (existing) {
        const joined = await existing.catch(() => null);
        signal?.throwIfAborted();
        if (joined) {
          recent401s.delete(key);
          return joined;
        }
        const latest = store.getCredential(id);
        if (!latest || latest.version !== cred.version) {
          throw new CmdError('CONFLICT', '凭证已变更，请重试');
        }
      }
      const result = await runSingleFlight(cred.id, cred.version, { manual: true, signal });
      if (!result) {
        throw new CmdError('CONFLICT', '凭证已变更，请重试');
      }
      return result;
    },
  };
}

export type CredentialRefresher = ReturnType<typeof createCredentialRefresher>;
