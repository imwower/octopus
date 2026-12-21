// 凭证（docs/design.md 第 6、6.1、7 节，ui.md 第 5.2 节）：纯认证材料（密码、令牌、密钥、自定义请求头），不含目标地址或范围。
// 记录在库里，凭证内容只写不读：按版本存在状态目录下的私有文件，库、执行记录、cmd 的返回和错误里都没有内容。
// credential.list/add/update/delete/refresh 是设置类 cmd，只给 user。
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import type { Register } from './index.ts';
import type { Mailbox } from './mailbox.ts';
import { appTargetId, type CredentialRef } from './apps.ts';
import {
  createCredentialRefresher,
  credentialRuntimeStateSchema,
  HEADER_NAME_RE,
  isTokenRefreshConfig,
  parseTokenRefreshConfig,
  RESERVED_HEADERS,
  TOKEN_REFRESH_CONFIG_KEYS,
  tokenRefreshConfigInputSchema,
  TokenRefreshError,
  tokenRefreshSecretsSchema,
  tokenRefreshSecretsUpdateSchema,
  validateTokenRefreshSecrets,
  type CredentialRefresher,
  type CredentialRuntimeState,
  type TokenRefreshSecrets,
} from './credential-refresh.ts';
import { ensurePrivateDir, writePrivate } from './state.ts';
import { credentialTypes, type Credential, type App, type Store } from './store.ts';

export type CredentialType = typeof credentialTypes[number];
// 一个版本的凭证内容：secret 是密码、令牌或密钥；headers 只有自定义请求头凭证有；refresh_secrets 只有开启自动刷新的令牌凭证有。
export type CredentialContent = {
  secret?: string;
  headers?: Record<string, string>;
  refresh_secrets?: TokenRefreshSecrets;
};
export type RevealedCredential =
  | { id: string; type: 'headers'; headers: Record<string, string> }
  | { id: string; type: 'token'; secret: string; refresh_secrets?: TokenRefreshSecrets }
  | { id: string; type: Exclude<CredentialType, 'headers' | 'token'>; secret: string };

const legacyHeaderSchema = z.strictObject({ name: z.string(), value: z.string() });
const contentSchema = z.strictObject({
  secret: z.string().optional(),
  headers: z.union([z.record(z.string(), z.string()), z.array(legacyHeaderSchema)]).optional(),
  refresh_secrets: tokenRefreshSecretsSchema.optional(),
}).transform(({ secret, headers, refresh_secrets }): CredentialContent => ({
  ...(secret === undefined ? {} : { secret }),
  ...(headers === undefined ? {} : {
    headers: Array.isArray(headers) ? Object.fromEntries(headers.map(h => [h.name, h.value])) : headers,
  }),
  ...(refresh_secrets === undefined ? {} : { refresh_secrets }),
}));

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
// 对象的键排序后再算指纹：重试时键的顺序不同、内容相同，指纹也相同。数组保持顺序。
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : isObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;

// 密文目录 <状态目录>/credentials/<记录 ID>/v<版本>.json，目录 700、文件 600。替换只写新版本文件：已有连接用旧版本直到关闭（第 7 节）。
// 自动刷新的衍生运行时状态存在 v<版本>.runtime.json（同样 600、原子写入），不修改根文件。
// fingerprint.key 是本机的随机密钥，只用来给执行记录里的凭证参数算指纹：同一内容的重试指纹相同，只拿到库也推不出内容。
export function openCredentialSecrets(dir: string) {
  const root = join(dir, 'credentials');
  ensurePrivateDir(root);
  const keyFile = join(root, 'fingerprint.key');
  if (!existsSync(keyFile)) writePrivate(keyFile, randomBytes(32).toString('hex'));
  chmodSync(keyFile, 0o600);
  const key = readFileSync(keyFile, 'utf8');
  const file = (id: string, version: number) => join(root, id, `v${version}.json`);
  const runtimeFile = (id: string, version: number) => join(root, id, `v${version}.runtime.json`);
  return {
    fingerprint: (value: unknown) => `hmac-sha256:${createHmac('sha256', key).update(String(JSON.stringify(canonical(value)))).digest('hex').slice(0, 32)}`,
    write(id: string, version: number, content: CredentialContent) {
      ensurePrivateDir(join(root, id));
      writePrivate(file(id, version), JSON.stringify(content));
    },
    // 只给替换部分内容时合并旧版本，以及交给程序用；不经任何 cmd 返回。
    read: (id: string, version: number): CredentialContent => contentSchema.parse(JSON.parse(readFileSync(file(id, version), 'utf8'))),
    readRuntime(id: string, version: number): CredentialRuntimeState | null {
      const target = runtimeFile(id, version);
      if (!existsSync(target)) return null;
      try {
        const parsed = credentialRuntimeStateSchema.safeParse(JSON.parse(readFileSync(target, 'utf8')));
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },
    writeRuntime(id: string, version: number, state: CredentialRuntimeState) {
      ensurePrivateDir(join(root, id));
      writePrivate(runtimeFile(id, version), JSON.stringify(state));
    },
    remove(id: string) {
      rmSync(join(root, id), { recursive: true, force: true });
    },
  };
}

export type CredentialSecrets = ReturnType<typeof openCredentialSecrets>;

// ---------- 字段与密文校验 ----------

const plain = (label: string) => z.string().trim().min(1, `请输入${label}`).max(256).regex(/^[^\s\p{Cc}]+$/u, `${label}不能含空白或控制字符`);

const FIELDS = {
  password: z.strictObject({ username: plain('用户名') }),
  token: z.strictObject({ refresh: tokenRefreshConfigInputSchema.nullish() }),
  key: z.strictObject({ username: plain('用户名').optional() }),
  headers: z.strictObject({}),
} satisfies Record<CredentialType, z.ZodType>;

const FIELD_KEYS = new Map(Object.entries(FIELDS).map(([type, schema]) => [type, new Set(Object.keys(schema.shape))]));
const ALL_FIELD_KEYS = new Set([...FIELD_KEYS.values()].flatMap(keys => [...keys]));
const WRITES = new Set(['credential.add', 'credential.update']);
const ACCOUNT_SECRET_CMDS = new Set(['account.create', 'account.update', 'account.fetch_models']);

// 执行记录里的参数（mailbox 的 redact）：凭证内容、自定义请求头、刷新密文和提供商 API 密钥换成指纹。参数在校验前就进记录，
// fields 里不是该类型字段的键（误把密码填进 fields）也只记指纹；update 不带类型，按所有类型的字段算。
export function redactCredentialArgs(secrets: Pick<CredentialSecrets, 'fingerprint'>) {
  return (name: string, args: unknown) => {
    if (/^(?:connector\.(?:read|install|update)|fetch\.(?:get|page))$/.test(name)) return { fingerprint: secrets.fingerprint(args) };
    if (name === 'user.set_password' || name === 'user.reset_password') return { fingerprint: secrets.fingerprint(args) };
    if (name === 'user.create') {
      if (!isObject(args)) return { fingerprint: secrets.fingerprint(args) };
      const out = { ...args };
      if (Object.hasOwn(out, 'password')) out.password = secrets.fingerprint(out.password);
      return out;
    }
    if (ACCOUNT_SECRET_CMDS.has(name)) {
      if (!isObject(args)) return { fingerprint: secrets.fingerprint(args) };
      const out = { ...args };
      if (Object.hasOwn(out, 'api_key')) out.api_key = secrets.fingerprint(out.api_key);
      return out;
    }
    if (!WRITES.has(name) || !isObject(args)) return args;
    const out = { ...args };
    for (const key of ['secret', 'headers']) if (Object.hasOwn(out, key)) out[key] = secrets.fingerprint(out[key]);
    if (Object.hasOwn(out, 'refresh_secrets')) {
      if (isObject(out.refresh_secrets)) {
        out.refresh_secrets = Object.fromEntries(
          Object.entries(out.refresh_secrets).map(([k, v]) => [k, v === null ? null : secrets.fingerprint(v)]),
        );
      } else {
        out.refresh_secrets = secrets.fingerprint(out.refresh_secrets);
      }
    }
    if (isObject(out.fields)) {
      const known = (typeof out.type === 'string' ? FIELD_KEYS.get(out.type) : undefined) ?? ALL_FIELD_KEYS;
      out.fields = Object.fromEntries(Object.entries(out.fields).map(([key, value]) => {
        if (!known.has(key)) return [key, secrets.fingerprint(value)];
        if (key === 'refresh' && isObject(value)) {
          return [key, Object.fromEntries(Object.entries(value).map(([rk, rv]) => [
            rk,
            TOKEN_REFRESH_CONFIG_KEYS.has(rk) ? rv : secrets.fingerprint(rv),
          ]))];
        }
        return [key, value];
      }));
    }
    return out;
  };
}

function parseFields(type: CredentialType, input: Record<string, unknown>): Credential['fields'] {
  if (type === 'token') {
    const parsed = FIELDS.token.safeParse(input);
    if (!parsed.success) throw new CmdError('INVALID_ARGUMENTS', z.prettifyError(parsed.error));
    if (parsed.data.refresh === undefined || parsed.data.refresh === null) return {};
    return { refresh: parseTokenRefreshConfig(parsed.data.refresh) };
  }
  const parsed = FIELDS[type].safeParse(input);
  if (!parsed.success) throw new CmdError('INVALID_ARGUMENTS', z.prettifyError(parsed.error));
  const data = parsed.data as Record<string, string | undefined>;
  const out: Credential['fields'] = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

const nameSchema = z.string().trim().min(1, '请输入名称').max(64).regex(/^[a-z][a-z0-9_-]*$/, '名称只能用小写字母、数字、_ 和 -，以字母开头');
const SECRET_MAX = 64 * 1024;
const secretSchema = z.string().min(1, '请填写凭证内容').max(SECRET_MAX);

const MAX_HEADERS = 32;
const HEADER_VALUE_MAX = 8192;

function validateHeaderEntries(
  input: Record<string, string | null>,
  previous?: Record<string, string>,
): Record<string, string> {
  const entries = Object.entries(input);
  if (entries.length === 0) throw new CmdError('INVALID_ARGUMENTS', '自定义请求头至少填写一项');
  if (entries.length > MAX_HEADERS) throw new CmdError('INVALID_ARGUMENTS', `自定义请求头最多 ${MAX_HEADERS} 项`);
  const seen = new Set<string>();
  const out: Record<string, string> = {};
  for (const [rawName, rawValue] of entries) {
    const name = rawName.trim();
    if (!name || name.length > 256 || !HEADER_NAME_RE.test(name)) {
      throw new CmdError('INVALID_ARGUMENTS', '请求头名称格式不对');
    }
    const lower = name.toLowerCase();
    if (RESERVED_HEADERS.has(lower)) {
      throw new CmdError('INVALID_ARGUMENTS', `请求头名称不允许使用保留头：${name}`);
    }
    if (seen.has(lower)) {
      throw new CmdError('INVALID_ARGUMENTS', '自定义请求头的名称重复');
    }
    seen.add(lower);
    if (rawValue === null) {
      if (!previous || !Object.hasOwn(previous, name)) {
        throw new CmdError('INVALID_ARGUMENTS', `请填写请求头 ${name} 的值`);
      }
      out[name] = previous[name];
      continue;
    }
    if (rawValue.length > HEADER_VALUE_MAX || rawValue.trim() === '' || /[\r\n\0]/.test(rawValue)) {
      throw new CmdError('INVALID_ARGUMENTS', '请求头的值不能为空，也不能含换行或控制字符');
    }
    out[name] = rawValue;
  }
  return out;
}

function validateSecretValue(type: Exclude<CredentialType, 'headers'>, secret: string) {
  if (type === 'key') {
    if (secret.trim() === '' || /\0/.test(secret)) throw new CmdError('INVALID_ARGUMENTS', '密钥不能为空或包含非法字符');
    return;
  }
  if (/[\r\n\0]/.test(secret)) {
    throw new CmdError('INVALID_ARGUMENTS', type === 'password' ? '密码不能含换行或控制字符' : '令牌不能含换行或控制字符');
  }
}

const headersAddSchema = z.record(z.string(), z.string());
const headersUpdateSchema = z.record(z.string(), z.string().nullable());

// 程序读凭证的入口（第 7 节）：按 daemon 交给它的记录 ID 和版本读字段和内容，只读它声明支持的类型。
// 进程内的程序建立时拿到它；内容只在程序里用，不经过 Agent，不进执行记录和日志。
export function credentialReader(
  store: Pick<Store, 'getCredential'>,
  secrets: Pick<CredentialSecrets, 'read'> & Partial<Pick<CredentialSecrets, 'readRuntime'>>,
  types: readonly string[],
) {
  return (ref: CredentialRef) => {
    const found = store.getCredential(ref.id);
    if (!found || !types.includes(found.type)) throw new Error(`凭证不存在或类型不支持：${ref.id}`);
    const content = secrets.read(ref.id, ref.version);
    const runtime = found.type === 'token' && isTokenRefreshConfig(found.fields.refresh)
      ? secrets.readRuntime?.(ref.id, ref.version) ?? null
      : null;
    return {
      type: found.type,
      fields: found.fields,
      ...content,
      ...(runtime ? { secret: runtime.access_token, runtime } : {}),
    };
  };
}

// 仅给 Web 设置页专用 HTTP 接口（POST /api/credentials/:id/reveal）使用；不注册为 cmd，不写执行记录。
export function revealCredential(store: Store, secrets: CredentialSecrets, id: string): RevealedCredential | null {
  const found = store.getCredential(id);
  if (!found) return null;
  const content = secrets.read(found.id, found.version);
  if (found.type === 'headers') {
    return { id: found.id, type: 'headers', headers: content.headers ?? {} };
  }
  if (found.type === 'token' && isTokenRefreshConfig(found.fields.refresh)) {
    const runtime = secrets.readRuntime(found.id, found.version);
    const effectiveRefreshSecrets: TokenRefreshSecrets = {
      ...(content.refresh_secrets ?? {}),
      ...(runtime?.rotated_refresh_token ? { refresh_token: runtime.rotated_refresh_token } : {}),
    };
    return {
      id: found.id,
      type: 'token',
      secret: runtime?.access_token ?? '',
      refresh_secrets: effectiveRefreshSecrets,
    };
  }
  return { id: found.id, type: found.type, secret: content.secret ?? '' };
}

export function registerCredentialCmds(add: Register, { store, secrets, mailbox, now = () => new Date(), onCredentialChange, refresher }: {
  store: Store;
  secrets: CredentialSecrets;
  mailbox: Pick<Mailbox, 'expireTarget' | 'redact'>;
  now?: () => Date;
  onCredentialChange?: (apps: string[]) => void;
  refresher?: CredentialRefresher;
}) {
  const activeRefresher = refresher ?? createCredentialRefresher({ store, secrets, now: () => now().getTime() });
  // 不靠组装处记得给 createMailbox 传 redact：凭证内容会原样进执行记录时直接启动失败。
  const probe = `probe-${randomBytes(8).toString('hex')}`;
  for (const name of WRITES) {
    const recorded = mailbox.redact(name, {
      type: 'headers',
      fields: { password: probe, refresh: { mode: 'login', url: 'https://example.com/login', password: probe } },
      secret: probe,
      headers: { 'X-Probe': probe },
      refresh_secrets: { client_secret: probe, refresh_token: probe, password: probe },
    });
    if (JSON.stringify(recorded).includes(probe)) throw new Error(`${name} 的凭证内容会写进执行记录：createMailbox 要传 redact: redactCredentialArgs(secrets)`);
  }

  function view(c: Credential, apps: App[]) {
    let refresh_secret_keys: string[] = [];
    if (c.type === 'token' && isTokenRefreshConfig(c.fields.refresh)) {
      try {
        const content = secrets.read(c.id, c.version);
        refresh_secret_keys = Object.keys(content.refresh_secrets ?? {}).sort();
      } catch {
        refresh_secret_keys = [];
      }
    }
    return {
      id: c.id,
      name: c.name,
      type: c.type,
      fields: c.fields,
      has_secret: c.has_secret,
      header_names: c.header_names,
      version: c.version,
      status: c.status,
      refresh_status: c.refresh_status,
      refresh_error: c.refresh_error,
      token_expires_at: c.token_expires_at,
      refreshed_at: c.refreshed_at,
      refresh_secret_keys,
      last_used_at: c.last_used_at,
      created_at: c.created_at,
      updated_at: c.updated_at,
      used_by: apps.filter(s => s.credential === c.id).map(s => s.name),
    };
  }

  add({
    name: 'credential.list',
    description: '列出凭证：名称、类型、字段、版本、状态、自动刷新状态、最近使用时间及引用该凭证的服务列表。不含凭证密文内容。',
    schema: z.strictObject({}),
    roles: ['user'], ownerOnly: true, risk: 'read',
    execute() {
      const apps = store.listApps();
      return { credentials: store.listCredentials().map(c => view(c, apps)) };
    },
  });

  add({
    name: 'credential.add',
    description: '添加一条纯认证凭证（password、token、key 或 headers）。凭证是全局的，不含目标地址，供服务按需绑定。\n'
      + 'password 填 fields.username 和 secret；token 填 secret，或通过 fields.refresh 与 refresh_secrets 开启自动刷新；key 填 secret 及可选 fields.username；headers 填 headers（请求头键值映射）。\n'
      + '凭证内容只写不读，保存后任何 cmd 都不返回。新记录状态为未检查。',
    schema: z.strictObject({
      name: nameSchema,
      type: z.enum(credentialTypes),
      fields: z.record(z.string(), z.unknown()).default({}),
      secret: secretSchema.optional(),
      headers: headersAddSchema.optional(),
      refresh_secrets: tokenRefreshSecretsSchema.optional(),
    }),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    async execute({ name, type, fields: input, secret, headers, refresh_secrets }, { signal }) {
      const fields = parseFields(type, input);
      const refreshConfig = type === 'token' && isTokenRefreshConfig(fields.refresh) ? fields.refresh : undefined;
      if (type !== 'token' && refresh_secrets !== undefined) {
        throw new CmdError('INVALID_ARGUMENTS', '只有令牌凭证可以填写 refresh_secrets');
      }
      if (store.credentialByName(name)) {
        throw new CmdError('INVALID_ARGUMENTS', `已有同名凭证：${name}`);
      }

      let content: CredentialContent;
      let has_secret = false;
      let header_names: string[] = [];
      let runtimeToWrite: CredentialRuntimeState | undefined;
      let refresh_status: Credential['refresh_status'] = null;
      let refresh_error: Credential['refresh_error'] = null;
      let token_expires_at: Credential['token_expires_at'] = null;
      let refreshed_at: Credential['refreshed_at'] = null;

      if (type === 'headers') {
        if (secret !== undefined) throw new CmdError('INVALID_ARGUMENTS', '自定义请求头凭证不填 secret');
        if (headers === undefined) throw new CmdError('INVALID_ARGUMENTS', '请填写自定义请求头（headers）');
        const validated = validateHeaderEntries(headers);
        content = { headers: validated };
        header_names = Object.keys(validated);
      } else if (refreshConfig) {
        if (headers !== undefined) throw new CmdError('INVALID_ARGUMENTS', '只有自定义请求头凭证可以填 headers');
        if (secret !== undefined) throw new CmdError('INVALID_ARGUMENTS', '开启自动刷新时不能同时填写静态令牌（secret）');
        const validatedSecrets = validateTokenRefreshSecrets(refreshConfig, refresh_secrets);
        let exchanged;
        try {
          exchanged = await activeRefresher.exchange({ config: refreshConfig, secrets: validatedSecrets, signal });
        } catch (err) {
          if (err instanceof TokenRefreshError) throw new CmdError('EXECUTION_FAILED', err.message);
          throw err;
        }
        content = { refresh_secrets: validatedSecrets };
        has_secret = true;
        refresh_status = 'ok';
        refresh_error = null;
        token_expires_at = exchanged.expires_at;
        refreshed_at = exchanged.refreshed_at;
        runtimeToWrite = {
          access_token: exchanged.access_token,
          expires_at: exchanged.expires_at,
          ...(exchanged.rotated_refresh_token ? { rotated_refresh_token: exchanged.rotated_refresh_token } : {}),
          refreshed_at: exchanged.refreshed_at,
        };
      } else {
        if (headers !== undefined) throw new CmdError('INVALID_ARGUMENTS', '只有自定义请求头凭证可以填 headers');
        if (refresh_secrets !== undefined) throw new CmdError('INVALID_ARGUMENTS', '未开启自动刷新时不能填写 refresh_secrets');
        if (secret === undefined) throw new CmdError('INVALID_ARGUMENTS', type === 'password' ? '请填写密码（secret）' : type === 'key' ? '请填写密钥（secret）' : '请填写令牌（secret）');
        validateSecretValue(type, secret);
        content = { secret };
        has_secret = true;
      }

      const id = `crd_${randomBytes(8).toString('hex')}`;
      const at = now().toISOString();
      const record: Credential = {
        id, name, type, fields, version: 1, has_secret, header_names,
        status: 'unchecked', created_at: at, updated_at: at, last_used_at: null,
        refresh_status, refresh_error, token_expires_at, refreshed_at,
      };
      try {
        store.transaction(() => {
          if (store.credentialByName(name)) throw new CmdError('INVALID_ARGUMENTS', `已有同名凭证：${name}`);
          secrets.write(id, 1, content);
          if (runtimeToWrite) secrets.writeRuntime(id, 1, runtimeToWrite);
          store.addCredential(record);
        });
      } catch (error) {
        secrets.remove(id);
        throw error;
      }
      return view(record, store.listApps());
    },
  });

  add({
    name: 'credential.update',
    description: '编辑一条凭证。支持修改名称、字段、密文与自动刷新配置，不支持修改类型。不传的项不变。\n'
      + '更新字段（如用户名、自动刷新配置）或密文（secret / headers / refresh_secrets）时版本加一、状态变为未检查，并清理引用该凭证的服务上的确认规则、worker 目标授权及等待中的审批。',
    schema: z.strictObject({
      id: z.string().min(1),
      name: nameSchema.optional(),
      fields: z.record(z.string(), z.unknown()).optional(),
      secret: secretSchema.optional(),
      headers: headersUpdateSchema.optional(),
      refresh_secrets: tokenRefreshSecretsUpdateSchema.optional(),
    }),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    async execute({ id, name, fields: input, secret, headers, refresh_secrets }, { signal }) {
      const found = store.getCredential(id);
      if (!found) throw new CmdError('INVALID_ARGUMENTS', `凭证不存在：${id}`);
      const nextName = name ?? found.name;
      if (nextName !== found.name) {
        const conflict = store.credentialByName(nextName);
        if (conflict && conflict.id !== id) throw new CmdError('INVALID_ARGUMENTS', `已有同名凭证：${nextName}`);
      }
      if (found.type !== 'token' && refresh_secrets !== undefined) {
        throw new CmdError('INVALID_ARGUMENTS', '只有令牌凭证可以填写 refresh_secrets');
      }
      const nextFields = input === undefined ? found.fields : parseFields(found.type, input);
      const fieldsChanged = !isDeepStrictEqual(nextFields, found.fields);
      const prevRefresh = found.type === 'token' && isTokenRefreshConfig(found.fields.refresh) ? found.fields.refresh : undefined;
      const nextRefresh = found.type === 'token' && isTokenRefreshConfig(nextFields.refresh) ? nextFields.refresh : undefined;

      let nextContent: CredentialContent | undefined;
      let nextRuntime: CredentialRuntimeState | undefined;
      let has_secret = found.has_secret;
      let header_names = found.header_names;
      let refresh_status = found.refresh_status;
      let refresh_error = found.refresh_error;
      let token_expires_at = found.token_expires_at;
      let refreshed_at = found.refreshed_at;

      if (found.type === 'headers') {
        if (secret !== undefined) throw new CmdError('INVALID_ARGUMENTS', '自定义请求头凭证不填 secret');
        if (headers !== undefined) {
          const prev = Object.values(headers).some(v => v === null) ? secrets.read(found.id, found.version).headers : undefined;
          const validated = validateHeaderEntries(headers, prev);
          nextContent = { headers: validated };
          header_names = Object.keys(validated);
          has_secret = false;
        }
      } else if (nextRefresh) {
        if (headers !== undefined) throw new CmdError('INVALID_ARGUMENTS', '只有自定义请求头凭证可以填 headers');
        if (secret !== undefined) throw new CmdError('INVALID_ARGUMENTS', '开启自动刷新时不能同时填写静态令牌（secret）');
        const refreshChanged = fieldsChanged || refresh_secrets !== undefined || !prevRefresh;
        if (refreshChanged) {
          const sameMode = prevRefresh !== undefined && prevRefresh.mode === nextRefresh.mode;
          const prevContent = prevRefresh ? secrets.read(found.id, found.version) : undefined;
          const prevRuntime = prevRefresh ? secrets.readRuntime(found.id, found.version) : null;
          const baseSecrets: TokenRefreshSecrets = sameMode ? { ...(prevContent?.refresh_secrets ?? {}) } : {};
          const merged: Record<string, string | undefined> = { ...baseSecrets };
          if (refresh_secrets !== undefined) {
            for (const key of ['client_secret', 'refresh_token', 'password'] as const) {
              const incoming = refresh_secrets[key];
              if (incoming === null) delete merged[key];
              else if (incoming !== undefined) merged[key] = incoming;
            }
          }
          const validatedSecrets = validateTokenRefreshSecrets(nextRefresh, merged as TokenRefreshSecrets);
          const carryRotated = sameMode
            && prevRefresh.url === nextRefresh.url
            && refresh_secrets?.refresh_token === undefined
            ? prevRuntime?.rotated_refresh_token
            : undefined;
          let exchanged;
          try {
            exchanged = await activeRefresher.exchange({
              config: nextRefresh,
              secrets: validatedSecrets,
              rotatedRefreshToken: carryRotated,
              signal,
            });
          } catch (err) {
            if (err instanceof TokenRefreshError) throw new CmdError('EXECUTION_FAILED', err.message);
            throw err;
          }
          nextContent = { refresh_secrets: validatedSecrets };
          has_secret = true;
          header_names = [];
          refresh_status = 'ok';
          refresh_error = null;
          token_expires_at = exchanged.expires_at;
          refreshed_at = exchanged.refreshed_at;
          const rotated = exchanged.rotated_refresh_token ?? carryRotated;
          nextRuntime = {
            access_token: exchanged.access_token,
            expires_at: exchanged.expires_at,
            ...(rotated ? { rotated_refresh_token: rotated } : {}),
            refreshed_at: exchanged.refreshed_at,
          };
        }
      } else {
        if (headers !== undefined) throw new CmdError('INVALID_ARGUMENTS', '只有自定义请求头凭证可以填 headers');
        if (refresh_secrets !== undefined) throw new CmdError('INVALID_ARGUMENTS', '未开启自动刷新时不能填写 refresh_secrets');
        if (prevRefresh && secret === undefined) {
          throw new CmdError('INVALID_ARGUMENTS', '关闭自动刷新后请填写静态令牌（secret）');
        }
        if (secret !== undefined) {
          validateSecretValue(found.type, secret);
          nextContent = { secret };
          has_secret = true;
          header_names = [];
        }
        if (prevRefresh) {
          refresh_status = null;
          refresh_error = null;
          token_expires_at = null;
          refreshed_at = null;
        }
      }

      const authChanged = fieldsChanged || nextContent !== undefined;
      const version = authChanged ? found.version + 1 : found.version;
      const afterHooks: (() => void)[] = [];
      const expiredIds: number[] = [];
      let affected: string[] = [];
      const { rules_removed } = store.transaction(() => {
        const latest = store.getCredential(id);
        if (!latest || latest.version !== found.version) {
          throw new CmdError('CONFLICT', '凭证已变更，请重新编辑');
        }
        if (nextName !== latest.name) {
          const conflict = store.credentialByName(nextName);
          if (conflict && conflict.id !== id) throw new CmdError('INVALID_ARGUMENTS', `已有同名凭证：${nextName}`);
        }
        if (authChanged) {
          const contentToWrite = nextContent ?? secrets.read(found.id, found.version);
          secrets.write(found.id, version, contentToWrite);
          if (nextRuntime) secrets.writeRuntime(found.id, version, nextRuntime);
        }
        store.updateCredential(id, {
          name: nextName,
          fields: nextFields,
          version,
          has_secret,
          header_names,
          status: authChanged ? 'unchecked' : latest.status,
          refresh_status,
          refresh_error,
          token_expires_at,
          refreshed_at,
          updated_at: now().toISOString(),
        });
        if (!authChanged) return { rules_removed: 0 };
        affected = store.listApps().filter(s => s.credential === id).map(s => s.name);
        let removed = 0;
        for (const svc of affected) {
          const target = appTargetId(svc);
          store.revokeTarget(target);
          removed += store.deleteRulesFor(target);
          const exp = mailbox.expireTarget(target, `凭证 ${nextName} 已更新`);
          expiredIds.push(...exp.expired);
          afterHooks.push(exp.after);
        }
        return { rules_removed: removed };
      });
      afterHooks.forEach(fn => fn());
      if (affected.length) onCredentialChange?.(affected);
      const updated = store.getCredential(id);
      if (!updated) throw new Error(`凭证 ${id} 写入后读不到`);
      return { ...view(updated, store.listApps()), rules_removed, expired_requests: expiredIds };
    },
  });

  add({
    name: 'credential.refresh',
    description: '手动刷新一条开启自动刷新的令牌凭证。不递增凭证版本，也不撤销引用该凭证的应用授权与确认规则。',
    schema: z.strictObject({ id: z.string().min(1) }),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    async execute({ id }, { signal }) {
      await activeRefresher.manualRefresh(id, signal);
      const updated = store.getCredential(id);
      if (!updated) throw new CmdError('INVALID_ARGUMENTS', `凭证不存在：${id}`);
      return view(updated, store.listApps());
    },
  });

  add({
    name: 'credential.delete',
    description: '删除一条未被任何应用引用的凭证及其全部密文版本。',
    schema: z.strictObject({ id: z.string().min(1) }),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute({ id }) {
      const found = store.getCredential(id);
      if (!found) throw new CmdError('INVALID_ARGUMENTS', `凭证不存在：${id}`);
      store.transaction(() => {
        const refs = store.listApps().filter(s => s.credential === id).map(s => s.name);
        if (refs.length > 0) {
          throw new CmdError('INVALID_ARGUMENTS', `凭证正被应用使用，无法删除：${refs.join('、')}`, { used_by: refs });
        }
        store.deleteCredential(id);
      });
      secrets.remove(id);
      return { deleted: id };
    },
  });
}
