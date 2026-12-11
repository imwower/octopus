// 凭证（docs/design.md 第 6、6.1、7 节，ui.md 第 5.2 节）：纯认证材料（密码、令牌、密钥、自定义请求头），不含目标地址或范围。
// 记录在库里，凭证内容只写不读：按版本存在状态目录下的私有文件，库、执行记录、cmd 的返回和错误里都没有内容。
// credential.list/add/update/delete 是设置类 cmd，只给 user。
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import type { Register } from './index.ts';
import type { Mailbox } from './mailbox.ts';
import { appTargetId, type CredentialRef } from './apps.ts';
import { ensurePrivateDir, writePrivate } from './state.ts';
import { credentialTypes, type Credential, type App, type Store } from './store.ts';

export type CredentialType = typeof credentialTypes[number];
// 一个版本的凭证内容：secret 是密码、令牌或密钥；headers 只有自定义请求头凭证有。
export type CredentialContent = { secret?: string; headers?: Record<string, string> };
export type RevealedCredential =
  | { id: string; type: 'headers'; headers: Record<string, string> }
  | { id: string; type: Exclude<CredentialType, 'headers'>; secret: string };

const legacyHeaderSchema = z.strictObject({ name: z.string(), value: z.string() });
const contentSchema = z.strictObject({
  secret: z.string().optional(),
  headers: z.union([z.record(z.string(), z.string()), z.array(legacyHeaderSchema)]).optional(),
}).transform(({ secret, headers }): CredentialContent => ({
  ...(secret === undefined ? {} : { secret }),
  ...(headers === undefined ? {} : {
    headers: Array.isArray(headers) ? Object.fromEntries(headers.map(h => [h.name, h.value])) : headers,
  }),
}));

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
// 对象的键排序后再算指纹：重试时键的顺序不同、内容相同，指纹也相同。数组保持顺序。
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : isObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;

// 密文目录 <状态目录>/credentials/<记录 ID>/v<版本>.json，目录 700、文件 600。替换只写新版本文件：已有连接用旧版本直到关闭（第 7 节）。
// fingerprint.key 是本机的随机密钥，只用来给执行记录里的凭证参数算指纹：同一内容的重试指纹相同，只拿到库也推不出内容。
export function openCredentialSecrets(dir: string) {
  const root = join(dir, 'credentials');
  ensurePrivateDir(root);
  const keyFile = join(root, 'fingerprint.key');
  if (!existsSync(keyFile)) writePrivate(keyFile, randomBytes(32).toString('hex'));
  chmodSync(keyFile, 0o600);
  const key = readFileSync(keyFile, 'utf8');
  const file = (id: string, version: number) => join(root, id, `v${version}.json`);
  return {
    fingerprint: (value: unknown) => `hmac-sha256:${createHmac('sha256', key).update(String(JSON.stringify(canonical(value)))).digest('hex').slice(0, 32)}`,
    write(id: string, version: number, content: CredentialContent) {
      ensurePrivateDir(join(root, id));
      writePrivate(file(id, version), JSON.stringify(content));
    },
    // 只给替换部分内容时合并旧版本，以及交给程序用；不经任何 cmd 返回。
    read: (id: string, version: number): CredentialContent => contentSchema.parse(JSON.parse(readFileSync(file(id, version), 'utf8'))),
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
  token: z.strictObject({}),
  key: z.strictObject({ username: plain('用户名').optional() }),
  headers: z.strictObject({}),
} satisfies Record<CredentialType, z.ZodType>;

const FIELD_KEYS = new Map(Object.entries(FIELDS).map(([type, schema]) => [type, new Set(Object.keys(schema.shape))]));
const ALL_FIELD_KEYS = new Set([...FIELD_KEYS.values()].flatMap(keys => [...keys]));
const WRITES = new Set(['credential.add', 'credential.update']);
const ACCOUNT_SECRET_CMDS = new Set(['account.create', 'account.update', 'account.fetch_models']);

// 执行记录里的参数（mailbox 的 redact）：凭证内容、自定义请求头和提供商 API 密钥换成指纹。参数在校验前就进记录，
// fields 里不是该类型字段的键（误把密码填进 fields）也只记指纹；update 不带类型，按所有类型的字段算。
export function redactCredentialArgs(secrets: Pick<CredentialSecrets, 'fingerprint'>) {
  return (name: string, args: unknown) => {
    if (/^(?:connector\.(?:read|install|update)|fetch\.(?:get|page))$/.test(name)) return { fingerprint: secrets.fingerprint(args) };
    if (name === 'user.set_password') return { fingerprint: secrets.fingerprint(args) };
    if (ACCOUNT_SECRET_CMDS.has(name)) {
      if (!isObject(args)) return { fingerprint: secrets.fingerprint(args) };
      const out = { ...args };
      if (Object.hasOwn(out, 'api_key')) out.api_key = secrets.fingerprint(out.api_key);
      return out;
    }
    if (!WRITES.has(name) || !isObject(args)) return args;
    const out = { ...args };
    for (const key of ['secret', 'headers']) if (Object.hasOwn(out, key)) out[key] = secrets.fingerprint(out[key]);
    if (isObject(out.fields)) {
      const known = (typeof out.type === 'string' ? FIELD_KEYS.get(out.type) : undefined) ?? ALL_FIELD_KEYS;
      out.fields = Object.fromEntries(Object.entries(out.fields).map(([key, value]) => [key, known.has(key) ? value : secrets.fingerprint(value)]));
    }
    return out;
  };
}

function parseFields(type: CredentialType, input: Record<string, unknown>): Credential['fields'] {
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

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const RESERVED_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection',
  'keep-alive', 'proxy-connection', 'te', 'trailer', 'upgrade',
]);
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
export function credentialReader(store: Pick<Store, 'getCredential'>, secrets: Pick<CredentialSecrets, 'read'>, types: readonly string[]) {
  return (ref: CredentialRef) => {
    const found = store.getCredential(ref.id);
    if (!found || !types.includes(found.type)) throw new Error(`凭证不存在或类型不支持：${ref.id}`);
    return { type: found.type, fields: found.fields, ...secrets.read(ref.id, ref.version) };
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
  return { id: found.id, type: found.type, secret: content.secret ?? '' };
}

export function registerCredentialCmds(add: Register, { store, secrets, mailbox, now = () => new Date(), onCredentialChange }: {
  store: Store;
  secrets: CredentialSecrets;
  mailbox: Pick<Mailbox, 'expireTarget' | 'redact'>;
  now?: () => Date;
  onCredentialChange?: (apps: string[]) => void;
}) {
  // 不靠组装处记得给 createMailbox 传 redact：凭证内容会原样进执行记录时直接启动失败。
  const probe = `probe-${randomBytes(8).toString('hex')}`;
  for (const name of WRITES) {
    const recorded = mailbox.redact(name, { type: 'headers', fields: { password: probe }, secret: probe, headers: { 'X-Probe': probe } });
    if (JSON.stringify(recorded).includes(probe)) throw new Error(`${name} 的凭证内容会写进执行记录：createMailbox 要传 redact: redactCredentialArgs(secrets)`);
  }

  function view(c: Credential, apps: App[]) {
    return {
      id: c.id,
      name: c.name,
      type: c.type,
      fields: c.fields,
      has_secret: c.has_secret,
      header_names: c.header_names,
      version: c.version,
      status: c.status,
      last_used_at: c.last_used_at,
      created_at: c.created_at,
      updated_at: c.updated_at,
      used_by: apps.filter(s => s.credential === c.id).map(s => s.name),
    };
  }

  add({
    name: 'credential.list',
    description: '列出凭证：名称、类型、字段、版本、状态、最近使用时间及引用该凭证的服务列表。不含凭证密文内容。',
    schema: z.strictObject({}),
    roles: ['user'], risk: 'read',
    execute() {
      const apps = store.listApps();
      return { credentials: store.listCredentials().map(c => view(c, apps)) };
    },
  });

  add({
    name: 'credential.add',
    description: '添加一条纯认证凭证（password、token、key 或 headers）。凭证是全局的，不含目标地址，供服务按需绑定。\n'
      + 'password 填 fields.username 和 secret；token 填 secret；key 填 secret 及可选 fields.username；headers 填 headers（请求头键值映射）。\n'
      + '凭证内容只写不读，保存后任何 cmd 都不返回。新记录状态为未检查。',
    schema: z.strictObject({
      name: nameSchema,
      type: z.enum(credentialTypes),
      fields: z.record(z.string(), z.unknown()).default({}),
      secret: secretSchema.optional(),
      headers: headersAddSchema.optional(),
    }),
    roles: ['user'], risk: 'internal',
    execute({ name, type, fields: input, secret, headers }) {
      const fields = parseFields(type, input);
      let content: CredentialContent;
      let has_secret = false;
      let header_names: string[] = [];
      if (type === 'headers') {
        if (secret !== undefined) throw new CmdError('INVALID_ARGUMENTS', '自定义请求头凭证不填 secret');
        if (headers === undefined) throw new CmdError('INVALID_ARGUMENTS', '请填写自定义请求头（headers）');
        const validated = validateHeaderEntries(headers);
        content = { headers: validated };
        header_names = Object.keys(validated);
      } else {
        if (headers !== undefined) throw new CmdError('INVALID_ARGUMENTS', '只有自定义请求头凭证可以填 headers');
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
      };
      try {
        store.transaction(() => {
          if (store.credentialByName(name)) throw new CmdError('INVALID_ARGUMENTS', `已有同名凭证：${name}`);
          secrets.write(id, 1, content);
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
    description: '编辑一条凭证。支持修改名称、字段和密文，不支持修改类型。不传的项不变。\n'
      + '更新字段（如用户名）或密文（secret / headers）时版本加一、状态变为未检查，并清理引用该凭证的服务上的确认规则、worker 目标授权及等待中的审批。',
    schema: z.strictObject({
      id: z.string().min(1),
      name: nameSchema.optional(),
      fields: z.record(z.string(), z.unknown()).optional(),
      secret: secretSchema.optional(),
      headers: headersUpdateSchema.optional(),
    }),
    roles: ['user'], risk: 'internal',
    execute({ id, name, fields: input, secret, headers }) {
      const found = store.getCredential(id);
      if (!found) throw new CmdError('INVALID_ARGUMENTS', `凭证不存在：${id}`);
      const nextName = name ?? found.name;
      if (nextName !== found.name) {
        const conflict = store.credentialByName(nextName);
        if (conflict && conflict.id !== id) throw new CmdError('INVALID_ARGUMENTS', `已有同名凭证：${nextName}`);
      }
      const nextFields = input === undefined ? found.fields : parseFields(found.type, input);
      const fieldsChanged = !isDeepStrictEqual(nextFields, found.fields);
      let nextContent: CredentialContent | undefined;
      let has_secret = found.has_secret;
      let header_names = found.header_names;
      if (found.type === 'headers') {
        if (secret !== undefined) throw new CmdError('INVALID_ARGUMENTS', '自定义请求头凭证不填 secret');
        if (headers !== undefined) {
          const prev = Object.values(headers).some(v => v === null) ? secrets.read(found.id, found.version).headers : undefined;
          const validated = validateHeaderEntries(headers, prev);
          nextContent = { headers: validated };
          header_names = Object.keys(validated);
          has_secret = false;
        }
      } else {
        if (headers !== undefined) throw new CmdError('INVALID_ARGUMENTS', '只有自定义请求头凭证可以填 headers');
        if (secret !== undefined) {
          validateSecretValue(found.type, secret);
          nextContent = { secret };
          has_secret = true;
          header_names = [];
        }
      }
      const authChanged = fieldsChanged || nextContent !== undefined;
      const version = authChanged ? found.version + 1 : found.version;
      if (authChanged) {
        const contentToWrite = nextContent ?? secrets.read(found.id, found.version);
        secrets.write(found.id, version, contentToWrite);
      }
      const affected = authChanged ? store.listApps().filter(s => s.credential === id).map(s => s.name) : [];
      const afterHooks: (() => void)[] = [];
      const expiredIds: number[] = [];
      const { rules_removed } = store.transaction(() => {
        if (nextName !== found.name) {
          const conflict = store.credentialByName(nextName);
          if (conflict && conflict.id !== id) throw new CmdError('INVALID_ARGUMENTS', `已有同名凭证：${nextName}`);
        }
        store.updateCredential(id, {
          name: nextName,
          fields: nextFields,
          version,
          has_secret,
          header_names,
          status: authChanged ? 'unchecked' : found.status,
          updated_at: now().toISOString(),
        });
        if (!authChanged) return { rules_removed: 0 };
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
    name: 'credential.delete',
    description: '删除一条未被任何应用引用的凭证及其全部密文版本。',
    schema: z.strictObject({ id: z.string().min(1) }),
    roles: ['user'], risk: 'internal',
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
