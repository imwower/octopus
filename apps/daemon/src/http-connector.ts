// http 程序（进程内第一版，docs/design.md 第 6.1.1、6.2.1 节）：按服务配置的 base_url 发请求，并按绑定的纯凭证类型拼装认证头。
// 固定 cmd http.get、http.post；从接口文档（JSON 的 OpenAPI 3）读出扩展程序的命令，执行时按读到的方法和路径拼请求。
// 只有 GET、HEAD 跟随跳转，且只跟到服务的地址范围内；超时 30 秒；响应上限 2 MiB。
// 错误只回传限长、脱敏的 JSON 摘要。响应里回显的令牌、密码和请求头的值换掉。SSRF 防护和“允许内网地址”推后（第 6.1.1 节）。
import { createHash } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { posix } from 'node:path';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { encodeAppOptions, MAX_OPTIONS_HEADER_BYTES, parseHttpUrl, type CmdSnapshot, type ConfigValue, type Connector, type ConnectorCall, type TargetSnapshot } from './connector.ts';
import type { credentialReader } from './credential.ts';
import type { CredentialRefresher, PreparedToken } from './credential-refresh.ts';
import type { ConnectorEvent } from './events.ts';
import type { CredentialRef } from './apps.ts';
import type { Log } from './log.ts';
import { createWsTransport, WsInterrupted } from './ws-transport.ts';

const isLoopback = (endpoint: URL) => ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname);
const MANAGED_UNIX_NAME = /^[a-z0-9-]+$/;
export const managedUnixName = (endpoint: URL): string | undefined =>
  endpoint.protocol === 'unix:' && MANAGED_UNIX_NAME.test(endpoint.pathname) ? endpoint.pathname : undefined;

const INFERRED_CREDENTIAL_TYPES = ['token', 'password', 'headers'] as const;
const HTTP_CREDENTIAL_TYPES = [...INFERRED_CREDENTIAL_TYPES, 'key'] as const;

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
type Method = typeof METHODS[number];
const opOf = z.tuple([z.enum(METHODS), z.string()]);
// 只有这两种跟随跳转；也只有这两种出错时确定对方没改动什么，其余方法出错记结果不明，不重放（第 4.6 节）。
const SAFE = new Set<Method>(['GET', 'HEAD']);
export const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_ERROR_BYTES = 16 * 1024;
const MAX_ERROR_FIELD = 400;
// 接口文档的上限（第 6.1.1 节）：操作数超过的整份不读；单条 cmd 带上引用的定义后超过的标为不支持。
// 不设上限时 2 MiB 以内的文档就能让每个操作各复制一份大定义，把 daemon 同步卡住、占满内存。
const MAX_OPERATIONS = 500;
export const MAX_SCHEMA_BYTES = 64 * 1024;
export const MIN_OPERATION_TIMEOUT_MS = 1_000;
export const MAX_OPERATION_TIMEOUT_MS = 300_000;

export function clampOperationTimeoutMs(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) return undefined;
  return Math.min(MAX_OPERATION_TIMEOUT_MS, Math.max(MIN_OPERATION_TIMEOUT_MS, raw));
}
// 对方在响应里回显的令牌和自定义请求头的值换成这个字样，不交给 Agent、不进执行记录。
const HIDDEN = '[已隐去]';
const MIN_HIDDEN = 8;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);


// 以下几个 http、mcp 共用。

export type CredentialAuthOverride = {
  token?: string;
  headerName?: string;
  extraSecrets?: readonly string[];
};

// 纯凭证的认证请求头与密文隐去列表（第 6.1.1 节）：token 默认按 Bearer（自动刷新配置了 header_name 时按自定义请求头），password 按 Basic，headers 按自定义请求头原样带上；无凭证则空。只在程序里用。
export function credentialAuth(
  read: ReturnType<typeof credentialReader>,
  ref: Parameters<ReturnType<typeof credentialReader>>[0] | null,
  endpoint?: URL,
  override?: CredentialAuthOverride,
) {
  if (ref === null) return { auth: {} as Record<string, string>, secrets: [] as string[] };
  const credential = read(ref);
  const auth: Record<string, string> = {};
  const secrets: string[] = [];
  if (credential.type === 'token') {
    const token = override?.token ?? credential.secret;
    if (!token) throw new CmdError('INVALID_ARGUMENTS', '令牌凭证缺少内容');
    const refreshCfg = isRecord(credential.fields.refresh) ? credential.fields.refresh : undefined;
    const headerName = typeof override?.headerName === 'string' && override.headerName
      ? override.headerName
      : typeof refreshCfg?.header_name === 'string' && refreshCfg.header_name
        ? refreshCfg.header_name
        : undefined;
    if (headerName) {
      auth[headerName] = token;
    } else {
      auth.authorization = `Bearer ${token}`;
      secrets.push(auth.authorization);
    }
    secrets.push(token);
    if (isRecord(credential.refresh_secrets)) {
      for (const value of Object.values(credential.refresh_secrets)) {
        if (typeof value === 'string' && value) secrets.push(value);
      }
    }
    if ('runtime' in credential && credential.runtime) {
      if (credential.runtime.rotated_refresh_token) secrets.push(credential.runtime.rotated_refresh_token);
      for (const prev of credential.runtime.previous_tokens ?? []) {
        if (prev) secrets.push(prev);
      }
    }
    if (override?.extraSecrets) {
      for (const extra of override.extraSecrets) {
        if (extra) secrets.push(extra);
      }
    }
  } else if (credential.type === 'password') {
    const username = typeof credential.fields.username === 'string' ? credential.fields.username : '';
    if (!username || username.includes(':')) throw new CmdError('INVALID_ARGUMENTS', '密码凭证的用户名无效');
    if (!credential.secret) throw new CmdError('INVALID_ARGUMENTS', '密码凭证缺少内容');
    const basic = Buffer.from(`${username}:${credential.secret}`).toString('base64');
    auth.authorization = `Basic ${basic}`;
    secrets.push(credential.secret, basic, auth.authorization);
  } else if (credential.type === 'key' && endpoint) {
    if (endpoint.protocol !== 'https:' && !isLoopback(endpoint) && !managedUnixName(endpoint)) {
      throw new CmdError('INVALID_ARGUMENTS', '私钥凭证只能发送到 HTTPS 或本机回环地址');
    }
    if (!credential.secret) throw new CmdError('INVALID_ARGUMENTS', '私钥凭证缺少内容');
    auth['x-octopus-auth-type'] = 'key';
    auth['x-octopus-auth-key'] = Buffer.from(credential.secret).toString('base64');
    const username = credential.fields.username;
    if (typeof username === 'string' && username) auth['x-octopus-auth-username'] = username;
    secrets.push(credential.secret, ...credential.secret.split(/\r?\n/).filter(line => line.length >= 16), auth['x-octopus-auth-key']);
  } else if (credential.type === 'headers') {
    for (const [name, value] of new Headers(credential.headers ?? {})) {
      if (name === 'x-octopus-auth-key' || name === 'x-octopus-auth-passphrase') {
        if (!endpoint || (endpoint.protocol !== 'https:' && !isLoopback(endpoint))) {
          throw new CmdError('INVALID_ARGUMENTS', '私钥凭证只能发送到 HTTPS 或本机回环地址');
        }
        const decoded = Buffer.from(value, 'base64').toString('utf8');
        secrets.push(decoded, ...decoded.split(/\r?\n/).filter(line => line.length >= 16));
      }
      auth[name] = value;
      if (value) secrets.push(value);
      const authorization = name === 'authorization' ? /^(?:Basic|Bearer) (.+)$/i.exec(value) : null;
      if (authorization) secrets.push(authorization[1]);
      if (authorization && /^Basic /i.test(value)) {
        const decoded = Buffer.from(authorization[1], 'base64').toString('utf8');
        const colon = decoded.indexOf(':');
        if (colon !== -1) secrets.push(decoded.slice(colon + 1));
      }
    }
  } else {
    throw new CmdError('INVALID_ARGUMENTS', `不支持的凭证类型：${credential.type}`);
  }
  return { auth, secrets: [...new Set(secrets)] };
}

// 常见短词只在对应请求头字段或整份纯文本响应中匹配。
const commonShortValue = /^(?:\d{1,2}|a|i|ok|true|false|null|yes|no|none|on|off)$/i;
function redactor(secrets: string[], strict = false) {
  const exact = new Set(secrets.filter(Boolean));
  const long = [...exact].filter(value => strict || value.length >= MIN_HIDDEN).sort((a, b) => b.length - a.length);
  const short = [...exact].filter(value => !strict && value.length < MIN_HIDDEN && !commonShortValue.test(value));
  const escaped = short.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const words = escaped.length ? new RegExp(`(?<![\\p{L}\\p{N}_])(?:${escaped.join('|')})(?![\\p{L}\\p{N}_])`, 'gu') : undefined;
  return (text: string, header = false) => {
    if (exact.has(text) && (header || !commonShortValue.test(text))) return HIDDEN;
    const redacted = long.reduce((out, secret) => out.replaceAll(secret, HIDDEN), text);
    return words ? redacted.replaceAll(words, HIDDEN) : redacted;
  };
}

function hide(text: string, secrets: string[], auth: Record<string, string>) {
  const redact = redactor(secrets);
  return redact(text, true).split(/(\r?\n)/).map(line => {
    const field = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*)$/.exec(line);
    return field && Object.hasOwn(auth, field[1].toLowerCase()) ? `${field[1]}: ${redact(field[2].trim(), true)}` : redact(line);
  }).join('');
}

export function parseHidden(text: string, secrets: string[], auth: Record<string, string> = {}): unknown {
  const redact = redactor(secrets);
  function visit(value: unknown, field = ''): unknown {
    const isHeader = Object.hasOwn(auth, field.toLowerCase());
    if (typeof value === 'string') {
      const isAuth = Object.hasOwn(auth, 'authorization') && /^(auth|token|password|secret)$/i.test(field);
      return redact(value, isHeader || isAuth);
    }
    if (isHeader && typeof value === 'number' && auth[field.toLowerCase()] === String(value)) return HIDDEN;
    if (Array.isArray(value)) return value.map(item => visit(item, field));
    if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), visit(item, key)]));
    return value;
  }
  return visit(JSON.parse(text));
}

// 错误体也可能含对端自己的凭证。只放行约定的文本字段，先脱敏再压缩和截断。
function upstreamError(status: number, text: string, secrets: string[]) {
  const base = `对方返回 ${status}`;
  const fail = (detail = '') => new CmdError('EXECUTION_FAILED', detail ? `${base}：${detail}` : base, { upstreamStatus: status });
  if (!text || Buffer.byteLength(text) > MAX_ERROR_BYTES) return fail();
  let body: unknown;
  try { body = JSON.parse(text); }
  catch { return fail(); }
  if (!isRecord(body)) return fail();
  const redact = redactor(secrets, true);
  const safe = (value: unknown) => {
    if (typeof value !== 'string') return '';
    const summary = redact(value
      .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, HIDDEN)
      .replace(/\b[a-z][a-z\d+.-]{0,31}:\/\/[^\s<>"'`]+/gi, HIDDEN)
      .replace(/\b(?:authorization|proxy-authorization|cookie|set-cookie|x-octopus-auth-key)['"]?\s*[:=][^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/gi, HIDDEN)
      .replace(/\b(?:Bearer|Basic|Token)[ \t]+\S+/gi, HIDDEN)
      .replace(/\b(?:sk-|gh[pousr]_|github_pat_|ntk_|oct_|eyJ|AKIA)\S+/gi, HIDDEN)
      .replace(/\b(?:password|passwd|secret|token|api[_-]?key|x-auth-token|x-access-token|(?:x-amz-)?signature)['"]?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, HIDDEN)
      .replace(/[\p{Cc}\p{Cf}]/gu, ' '), true).replace(/\s+/g, ' ').trim();
    return summary.length > MAX_ERROR_FIELD ? `${summary.slice(0, MAX_ERROR_FIELD).toWellFormed()}…` : summary;
  };
  const error = safe(body.error);
  if (status !== 422) return fail(error);
  const stderr = safe(body.stderr);
  const stdout = safe(body.stdout);
  return fail([
    Number.isSafeInteger(body.exit_code) ? `退出码 ${body.exit_code}` : '',
    error, stderr && `stderr ${stderr}`, stdout && `stdout ${stdout}`,
  ].filter(Boolean).join('，'));
}

async function readTextStream(
  body: AsyncIterable<Uint8Array> | null,
  { limit, status, uncertain, strict = true }: { limit: number; status: number; uncertain: boolean; strict?: boolean },
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of body ?? []) {
      size += chunk.byteLength;
      if (size > limit) {
        if (strict) throw new CmdError('EXECUTION_FAILED', `响应超过 2 MiB（状态码 ${status}）`, { uncertain });
        return '';
      }
      chunks.push(chunk);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch (error) {
    if (!strict) return '';
    if (error instanceof CmdError) throw error;
    if (error instanceof TypeError) {
      throw new CmdError('EXECUTION_FAILED', `响应不是有效的 UTF-8 文本（状态码 ${status}）`, { uncertain });
    }
    throw error;
  }
}

async function errorText(response: Response) {
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel().catch(() => {});
    return '';
  }
  return readTextStream(response.body, { limit: MAX_ERROR_BYTES, status: response.status, uncertain: false, strict: false });
}

// 请求没走完（超时、断开、调用方取消）时的固定措辞；有意抛的 CmdError 原样返回。
export function requestFailure(e: unknown, deadline: AbortSignal, timeoutMs: number, uncertain: boolean) {
  if (e instanceof CmdError) return e;
  if (deadline.aborted) return new CmdError('EXECUTION_FAILED', `${timeoutMs / 1000} 秒内没有响应`, { uncertain });
  const code = z.object({ cause: z.object({ code: z.string() }) }).safeParse(e);
  return new CmdError('EXECUTION_FAILED', `请求没有完成${code.success ? `（${code.data.cause.code}）` : ''}`, { uncertain });
}

// 逐块读响应体，累计超过 2 MiB 就停。
export async function* chunksOf(response: Response, uncertain: boolean) {
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new CmdError('EXECUTION_FAILED', `响应超过 2 MiB（状态码 ${response.status}）`, { uncertain });
    yield chunk;
  }
}

export function textOf(response: Response, uncertain: boolean) {
  return readTextStream(response.body, { limit: MAX_BYTES, status: response.status, uncertain });
}

// 在凭证的地址范围内：同一个源，路径在凭证地址的路径之下。
function within(base: URL, url: URL) {
  if (url.origin !== base.origin) return false;
  try {
    const root = posix.normalize(decodeURIComponent(base.pathname).replaceAll('\\', '/')).replace(/\/$/, '');
    const pathname = posix.normalize(decodeURIComponent(url.pathname).replaceAll('\\', '/'));
    return root === '' || pathname === root || pathname.startsWith(`${root}/`);
  } catch {
    return false;
  }
}

export function urlOf(base: URL, relative: string) {
  if (!relative.startsWith('/')) throw new CmdError('INVALID_ARGUMENTS', '路径须以 / 开头');
  const parts = /^([^?#]*)(\?[^#]*)?(#.*)?$/s.exec(relative);
  if (!parts) throw new CmdError('INVALID_ARGUMENTS', '路径格式无效');
  const url = new URL(base);
  url.pathname = base.pathname.replace(/\/$/, '') + parts[1];
  url.search = parts[2] ?? '';
  url.hash = parts[3] ?? '';
  if (!within(base, url)) throw new CmdError('INVALID_ARGUMENTS', '路径超出了凭证的地址范围');
  return url;
}

// 接口文档里的 #/... 引用。
function lookup(doc: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined;
  return ref.slice(2).split('/').reduce<unknown>((node, key) => isRecord(node) ? node[key.replaceAll('~1', '/').replaceAll('~0', '~')] : undefined, doc);
}

const rewrite = (node: unknown) => JSON.stringify(node).replaceAll('"#/components/schemas/', '"#/$defs/');
const refsIn = (text: string) => [...text.matchAll(/"#\/\$defs\/([^"]+)"/g)].map(([, name]) => name);

// 参数 schema 里的 #/components/schemas/X 改写成 #/$defs/X，并带上用到的（含间接用到的）定义，daemon 的 schema 转换只认 $defs。
// def 给出改写后的定义文本（同一文档里按名字只改写一次）；带上定义后超过上限时返回 undefined。
function withDefs(schema: Record<string, unknown>, def: (name: string) => string | undefined) {
  const root = rewrite(schema);
  let size = Buffer.byteLength(root);
  const defs = new Map<string, string>();
  const pending = refsIn(root);
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    const text = defs.has(name) ? undefined : def(name);
    if (text === undefined) continue;
    size += Buffer.byteLength(text);
    if (size > MAX_SCHEMA_BYTES) return undefined;
    defs.set(name, text);
    pending.push(...refsIn(text));
  }
  const parsed: Record<string, unknown> = JSON.parse(root);
  return defs.size ? { ...parsed, $defs: Object.fromEntries([...defs].map(([name, text]) => [name, JSON.parse(text)])) } : parsed;
}

const OPERATIONS = ['get', 'head', 'post', 'put', 'patch', 'delete'] as const;

// OpenAPI 3 的常见子集（第 6.1.1 节）：路径和查询参数成为同名参数，JSON 请求体成为 body 参数。认不了的操作标为不支持：
// 必填的请求头或 cookie 参数、不是 JSON 的请求体、路径里有没声明的占位、参数和 body 重名。选填的请求头、cookie 参数不传。
// 不看 servers：路径接在凭证地址后面，基础路径写进凭证地址。
export function openApiCmds(doc: Record<string, unknown>): CmdSnapshot[] {
  const resolve = (node: unknown) => isRecord(node) && typeof node.$ref === 'string' ? lookup(doc, node.$ref) : node;
  const components = isRecord(doc.components) && isRecord(doc.components.schemas) ? doc.components.schemas : {};
  const rewritten = new Map<string, string>();
  const def = (name: string) => {
    if (!Object.hasOwn(components, name) || !isRecord(components[name])) return undefined;
    const text = rewritten.get(name) ?? rewrite(components[name]);
    rewritten.set(name, text);
    return text;
  };
  const paths = Object.entries(isRecord(doc.paths) ? doc.paths : {});
  const count = paths.reduce((n, [, item]) => n + (isRecord(item) ? OPERATIONS.filter(method => isRecord(item[method])).length : 0), 0);
  if (count > MAX_OPERATIONS) throw new CmdError('EXECUTION_FAILED', `接口文档过大：超过 ${MAX_OPERATIONS} 个操作`);
  const out: CmdSnapshot[] = [];
  for (const [template, item] of paths) {
    if (!isRecord(item)) continue;
    for (const method of OPERATIONS) {
      const operation = item[method];
      if (!isRecord(operation)) continue;
      const op = `${method.toUpperCase()} ${template}`;
      let supported = true;
      // 操作上的参数覆盖路径上同名同位置的。
      const params = new Map<string, Record<string, unknown>>();
      for (const raw of [item.parameters, operation.parameters].flatMap(list => Array.isArray(list) ? list : [])) {
        const p = resolve(raw);
        if (isRecord(p) && typeof p.name === 'string' && typeof p.in === 'string') params.set(`${p.in}:${p.name}`, p);
        else supported = false;
      }
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const p of params.values()) {
        const name = String(p.name);
        if (p.in !== 'path' && p.in !== 'query') {
          if (p.required === true) supported = false;
          continue;
        }
        if (name === 'body' || Object.hasOwn(properties, name)) supported = false;
        properties[name] = { ...(isRecord(p.schema) ? p.schema : { type: 'string' }), ...(typeof p.description === 'string' ? { description: p.description } : {}) };
        if (p.in === 'path' || p.required === true) required.push(name);
      }
      if ([...template.matchAll(/\{([^}]+)\}/g)].some(([, name]) => !params.has(`path:${name}`))) supported = false;
      const body = resolve(operation.requestBody);
      if (body !== undefined) {
        const json = isRecord(body) && isRecord(body.content) ? body.content['application/json'] : undefined;
        if (isRecord(json)) {
          properties.body = isRecord(json.schema) ? json.schema : {};
          if (isRecord(body) && body.required === true) required.push('body');
        } else supported = false;
      }
      const text = [operation.description, operation.summary].find((s): s is string => typeof s === 'string' && s.trim() !== '');
      const input_schema = withDefs({ type: 'object', properties, required, additionalProperties: false }, def);
      const opMeta = isRecord(operation['x-octopus']) ? operation['x-octopus'] : undefined;
      const canvasReadable = opMeta?.canvasReadable === true || operation['x-octopus-canvas-readable'] === true;
      const opTimeoutMs = clampOperationTimeoutMs(opMeta?.timeout_ms);
      out.push({
        name: typeof operation.operationId === 'string' ? operation.operationId : `${method}_${template}`,
        description: text ?? op,
        // 过大的不存原 schema，只留空对象占位，标为不支持。
        input_schema: input_schema ?? { type: 'object', properties: {}, additionalProperties: false },
        op,
        ...(canvasReadable ? { canvas_readable: true } : {}),
        ...(opTimeoutMs !== undefined ? { timeout_ms: opTimeoutMs } : {}),
        ...(supported && input_schema ? {} : { supported: false }),
      });
    }
  }
  return out;
}

// 显式声明与推导结果都由 connector.read 的服务声明入口校验。
export function openApiOptionsSchema(doc: Record<string, unknown>): unknown {
  const schema = openApiAppSchema(doc);
  const metadata = doc['x-octopus'];
  if (!isRecord(schema) || !isRecord(metadata)) return schema;
  return { ...schema,
    ...(Object.hasOwn(metadata, 'ws') ? { ws: metadata.ws } : {}),
    ...(Object.hasOwn(metadata, 'events') ? { events: metadata.events } : {}),
    ...(Object.hasOwn(metadata, 'workspace') ? { workspace: metadata.workspace } : {}),
  };
}

function openApiAppSchema(doc: Record<string, unknown>): unknown {
  const metadata = doc['x-octopus'];
  if (isRecord(metadata) && Object.hasOwn(metadata, 'options_schema')) return metadata.options_schema ?? {};
  if (Object.hasOwn(doc, 'x-octopus-service-schema')) return doc['x-octopus-service-schema'] ?? {};
  const rawServer = Array.isArray(doc.servers) && isRecord(doc.servers[0]) && typeof doc.servers[0].url === 'string'
    ? doc.servers[0].url.trim() : undefined;
  const parsedServer = rawServer && /^https?:\/\//i.test(rawServer) && !/[{}?#]/.test(rawServer)
    ? URL.parse(rawServer) : null;
  const defaultUrl = parsedServer && ['http:', 'https:'].includes(parsedServer.protocol) && !parsedServer.username && !parsedServer.password
    ? rawServer : undefined;

  const schemes = isRecord(doc.components) && isRecord(doc.components.securitySchemes) ? doc.components.securitySchemes : {};
  const rootSecurity = Array.isArray(doc.security) ? doc.security : undefined;
  const opSecurities: (unknown[] | undefined)[] = [];
  for (const [, item] of Object.entries(isRecord(doc.paths) ? doc.paths : {})) {
    if (!isRecord(item)) continue;
    for (const method of OPERATIONS) {
      const operation = item[method];
      if (!isRecord(operation)) continue;
      opSecurities.push(Array.isArray(operation.security) ? operation.security : rootSecurity);
    }
  }
  const lists = opSecurities.length ? opSecurities : [rootSecurity];
  let hasAuth = false;
  let hasOpen = false;
  const mappedTypes = new Set<typeof HTTP_CREDENTIAL_TYPES[number]>();
  let unmapped = false;
  for (const list of lists) {
    if (!list || !list.length) {
      hasOpen = true;
      continue;
    }
    let opHasAuth = false;
    let opHasEmpty = false;
    for (const entry of list) {
      if (!isRecord(entry)) {
        opHasAuth = true;
        unmapped = true;
        continue;
      }
      const names = Object.keys(entry);
      if (!names.length) {
        opHasEmpty = true;
        continue;
      }
      opHasAuth = true;
      if (names.length > 1) {
        unmapped = true;
        continue;
      }
      const name = names[0];
      const scheme = Object.hasOwn(schemes, name) && isRecord(schemes[name]) ? schemes[name] : undefined;
      if (!scheme) {
        unmapped = true;
        continue;
      }
      const type = typeof scheme.type === 'string' ? scheme.type.toLowerCase() : '';
      const httpScheme = typeof scheme.scheme === 'string' ? scheme.scheme.toLowerCase() : '';
      const schemeIn = typeof scheme.in === 'string' ? scheme.in.toLowerCase() : '';
      if (type === 'http' && httpScheme === 'bearer') mappedTypes.add('token');
      else if (type === 'http' && httpScheme === 'basic') mappedTypes.add('password');
      else if (type === 'apikey' && schemeIn === 'header') mappedTypes.add('headers');
      else unmapped = true;
    }
    if (opHasAuth) hasAuth = true;
    if (opHasEmpty) hasOpen = true;
  }
  const baseUrlField = {
    name: 'base_url', label: '服务地址', type: 'url' as const, required: true,
    ...(defaultUrl ? { default: defaultUrl } : {}),
  };
  if (!hasAuth) {
    return { auth: { mode: 'none' }, fields: [baseUrlField] };
  }
  const mode = hasOpen ? 'optional' : 'required';
  const types = !unmapped && mappedTypes.size
    ? INFERRED_CREDENTIAL_TYPES.filter(t => mappedTypes.has(t))
    : [...INFERRED_CREDENTIAL_TYPES];
  return {
    auth: { mode, types },
    fields: [baseUrlField],
  };
}

type EventPeer = { app: string; endpoint: URL; credential_ref: CredentialRef | null; config: NonNullable<ConnectorCall['http_ws']>['config']; options?: Record<string, ConfigValue> };

export type HttpConnector = Connector & {
  followEvents(bindings: () => EventPeer[]): void;
  read_managed(name: string, opts?: { quiet?: boolean }): Promise<TargetSnapshot>;
  close(): Promise<void>;
};

export function createHttpConnector({ read, refresher, timeoutMs = 30_000, log, ensureWorkspace, workspaceAuth, receiveEvent, resolveManagedSocket, managedWorkspaceToken }: {
  read: ReturnType<typeof credentialReader>;
  refresher?: CredentialRefresher;
  timeoutMs?: number;
  log?: Pick<Log, 'write'>;
  ensureWorkspace?: (caller: string) => Promise<string>;
  receiveEvent?: (app: string, frame: ConnectorEvent) => void;
  workspaceAuth?: { origins: readonly string[]; token: string };
  resolveManagedSocket?: (name: string) => string | undefined;
  managedWorkspaceToken?: (name: string) => string | undefined;
}): HttpConnector {
  const transport = createWsTransport(MAX_BYTES + 256, () => {
    if (log) log.write('error', 'events', 'WebSocket 事件连接初始化失败');
    else console.error('WebSocket 事件连接初始化失败');
  });
  let eventBindings: (() => EventPeer[]) | undefined;
  let eventTimer: NodeJS.Timeout | undefined;
  const keyFor = (base: URL, credential: CredentialRef | null, encodedOptions?: string, token?: string) => {
    const baseKey = createHash('sha256').update(JSON.stringify([base.href, credential, encodedOptions ?? null])).digest('hex');
    return token ? `${baseKey}:${createHash('sha256').update(token).digest('hex').slice(0, 16)}` : baseKey;
  };
  // 事件长连接与命令调用共用同一套选项编码与上限检查。
  const encodeCheckedOptions = (options: Record<string, ConfigValue> | undefined): { encoded?: string; oversized: boolean } => {
    const encoded = options ? encodeAppOptions(options) : undefined;
    if (encoded && Buffer.byteLength(encoded) > MAX_OPTIONS_HEADER_BYTES) {
      return { encoded: undefined, oversized: true };
    }
    return { encoded, oversized: false };
  };
  const socketUrl = (base: URL, path: string) => {
    const url = new URL(base.origin);
    url.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = path;
    return url;
  };
  const handler = (app: string, url: URL, key: string, auth: Record<string, string>, secrets: string[]) => receiveEvent && ((frame: ConnectorEvent) => {
    const current = eventBindings?.().find(binding => binding.app === app);
    if (eventBindings && (!current || socketUrl(current.endpoint, current.config.path).href !== url.href)) {
      return { ok: false, retire: true };
    }
    const currentOptions = current ? encodeCheckedOptions(current.options).encoded : undefined;
    if (eventBindings && current && current.credential_ref?.id !== undefined) {
      // 凭证版本或引用变更时停止旧连接；令牌刷新由 followEvents 轮询平滑切换。
      const expectedKey = keyFor(current.endpoint, current.credential_ref, currentOptions);
      if (!key.startsWith(expectedKey) && key !== expectedKey) return { ok: false, retire: true };
    } else if (eventBindings && current && key !== keyFor(current.endpoint, current.credential_ref, currentOptions)) {
      return { ok: false, retire: true };
    }
    try {
      const payload = z.record(z.string(), z.json()).parse(parseHidden(JSON.stringify(frame.payload), secrets, auth));
      receiveEvent(app, { ...frame, payload });
      return { ok: true };
    } catch (error) {
      if (error instanceof CmdError) return { ok: false, retire: true };
      if (log) log.write('error', 'events', 'WebSocket 事件入站写入失败');
      else console.error('WebSocket 事件入站写入失败');
      return { ok: false, retire: false };
    }
  });

  function upstreamLogLevel(status: number): 'warn' | 'error' {
    return status >= 400 && status < 500 && status !== 401 && status !== 403 ? 'warn' : 'error';
  }

  async function udsRequest({ socketPath, path, method, headers, body, signal, uncertain }: {
    socketPath: string; path: string; method: Method; headers: Record<string, string>; body?: string; signal: AbortSignal; uncertain: boolean;
  }): Promise<{ status: number; content_type: string | null; text: string }> {
    const res = await new Promise<IncomingMessage>((resolvePromise, reject) => {
      const req = httpRequest({ socketPath, path, method, headers, signal }, resolvePromise);
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
    const status = res.statusCode ?? 0;
    const content_type = typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : null;
    const ok = status >= 200 && status < 300;
    if (!ok && !/^application\/json(?:\s*;|$)/i.test(content_type ?? '')) {
      res.resume();
      return { status, content_type, text: '' };
    }
    const text = await readTextStream(res, { limit: ok ? MAX_BYTES : MAX_ERROR_BYTES, status, uncertain, strict: ok });
    return { status, content_type, text };
  }

  async function request({ base, auth, secrets, method, url, body, signal, ws, eventContext, label, socketPath, quiet, refreshAuth, timeoutMs: requestTimeoutMs = timeoutMs }: {
    base: URL; auth: Record<string, string>; secrets: string[]; method: Method; url: URL; body?: unknown; signal?: AbortSignal;
    ws?: NonNullable<ConnectorCall['http_ws']> & { credKey: string };
    eventContext?: ConnectorCall['event_context'];
    label: string;
    socketPath?: string;
    quiet?: boolean;
    refreshAuth?: () => Promise<{ auth: Record<string, string>; secrets: string[]; credKey?: string } | null>;
    timeoutMs?: number;
  }) {
    const uncertain = !SAFE.has(method) || ws?.read_only === false;
    const deadline = AbortSignal.timeout(requestTimeoutMs);
    const abort = ws ? AbortSignal.any(signal ? [signal, deadline, transport.signal] : [deadline, transport.signal])
      : signal ? AbortSignal.any([signal, deadline]) : deadline;
    const payload = body === undefined || SAFE.has(method) ? undefined : JSON.stringify(body);
    let activeAuth = auth;
    let activeSecrets = [...secrets];
    let activeWs = ws;
    let retried = false;
    const initialUrl = url;
    let logged = false;
    try {
      if (socketPath) {
        for (;;) {
          const headers: Record<string, string> = {
            ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
            ...activeAuth,
            ...(eventContext ? { 'x-octopus-event-chain': eventContext.chain_id, 'x-octopus-event-depth': String(eventContext.depth) } : {}),
          };
          const response = await udsRequest({ socketPath, path: `${url.pathname}${url.search}`, method, headers, body: payload, signal: abort, uncertain });
          if (response.status === 401 && !retried && refreshAuth) {
            retried = true;
            const next = await refreshAuth();
            if (next) {
              activeAuth = next.auth;
              activeSecrets = [...new Set([...activeSecrets, ...next.secrets])];
              abort.throwIfAborted();
              continue;
            }
          }
          if (response.status < 200 || response.status >= 300) {
            const error = upstreamError(response.status, response.text, [...activeSecrets, ...Object.values(activeAuth)]);
            logged = true;
            if (!quiet) log?.write(upstreamLogLevel(response.status), 'http-connector', `${label}：对方返回 ${response.status}`);
            throw error;
          }
          return { ...response, auth: activeAuth, secrets: activeSecrets };
        }
      }
      if (activeWs) {
        for (;;) {
          const wsUrl = socketUrl(base, activeWs.config.path);
          const query = new Map<string, string | string[]>();
          for (const [name, value] of url.searchParams) {
            const previous = query.get(name);
            if (Array.isArray(previous)) previous.push(value);
            else query.set(name, previous === undefined ? value : [previous, value]);
          }
          const response = await transport.request({
            app: activeWs.app, url: wsUrl, protocol: activeWs.config.protocol, credKey: activeWs.credKey, auth: activeAuth, signal: abort,
            onEvent: activeWs.events ? handler(activeWs.app, wsUrl, activeWs.credKey, activeAuth, activeSecrets) : undefined,
            frame: { method, path: url.pathname, query: Object.fromEntries(query), body: payload === undefined ? null : body, event_context: eventContext },
          }).catch((error: unknown) => {
            if (!(error instanceof WsInterrupted)) throw error;
            if (activeWs?.read_only && SAFE.has(method) && !abort.aborted) return undefined;
            throw new CmdError('EXECUTION_FAILED', deadline.aborted
              ? `WebSocket 请求在 ${requestTimeoutMs / 1000} 秒内没有收到响应`
              : 'WebSocket 请求已发送，响应未收到', { uncertain });
          });
          if (response) {
            const { status } = response;
            if (status === 401 && !retried && refreshAuth) {
              retried = true;
              const next = await refreshAuth();
              if (next) {
                activeAuth = next.auth;
                activeSecrets = [...new Set([...activeSecrets, ...next.secrets])];
                if (next.credKey) activeWs = { ...activeWs, credKey: next.credKey };
                abort.throwIfAborted();
                continue;
              }
            }
            if (status < 200 || status >= 300) {
              let text: string | undefined;
              try { text = JSON.stringify(response.body); }
              catch { /* 无法序列化的错误体只报告状态码。 */ }
              logged = true;
              log?.write(upstreamLogLevel(status), 'http-connector', `${label}：对方返回 ${status}`);
              throw upstreamError(status, text ?? '', [...activeSecrets, ...Object.values(activeAuth)]);
            }
            const text = method === 'HEAD' || status === 204 || status === 205 || response.body == null ? '' : JSON.stringify(response.body);
            if (Buffer.byteLength(text) > MAX_BYTES) throw new CmdError('EXECUTION_FAILED', `响应超过 2 MiB（状态码 ${status}）`, { uncertain });
            return { status, content_type: text ? 'application/json' : null, text, auth: activeAuth, secrets: activeSecrets };
          }
          abort.throwIfAborted();
          break;
        }
      }
      for (let hops = 0; ; hops += 1) {
        const response = await fetch(url, {
          method, redirect: 'manual', signal: abort,
          headers: { ...(payload === undefined ? {} : { 'content-type': 'application/json' }), ...activeAuth,
            ...(eventContext ? { 'x-octopus-event-chain': eventContext.chain_id, 'x-octopus-event-depth': String(eventContext.depth) } : {}) },
          body: payload,
        });
        const location = response.headers.get('location');
        if (SAFE.has(method) && response.status >= 300 && response.status < 400 && location !== null) {
          await response.body?.cancel();
          const next = new URL(location, url);
          if (hops >= MAX_REDIRECTS || !within(base, next)) throw new CmdError('EXECUTION_FAILED', `跳转超出了凭证的地址范围或次数过多，没有跟随（状态码 ${response.status}）`);
          url = next;
          continue;
        }
        if (response.status === 401 && !retried && refreshAuth) {
          retried = true;
          const text401 = await errorText(response);
          const next = await refreshAuth();
          if (next) {
            activeAuth = next.auth;
            activeSecrets = [...new Set([...activeSecrets, ...next.secrets])];
            url = initialUrl;
            hops = -1;
            abort.throwIfAborted();
            continue;
          }
          const error = upstreamError(response.status, text401, [...activeSecrets, ...Object.values(activeAuth)]);
          logged = true;
          log?.write(upstreamLogLevel(response.status), 'http-connector', `${label}：对方返回 ${response.status}`);
          throw error;
        }
        if (!response.ok) {
          const error = upstreamError(response.status, await errorText(response), [...activeSecrets, ...Object.values(activeAuth)]);
          logged = true;
          log?.write(upstreamLogLevel(response.status), 'http-connector', `${label}：对方返回 ${response.status}`);
          throw error;
        }
        return { status: response.status, content_type: response.headers.get('content-type'), text: await textOf(response, uncertain), auth: activeAuth, secrets: activeSecrets };
      }
    } catch (e) {
      const error = requestFailure(e, deadline, requestTimeoutMs, uncertain);
      if (!logged && !quiet && !(signal?.aborted && !deadline.aborted)) log?.write('error', 'http-connector', `${label}：${error.message}`);
      throw error;
    }
  }

  // 返回给 Agent 的：状态码、内容类型和响应体（JSON 解析后给出），不含响应头。
  async function call(input: Parameters<typeof request>[0]) {
    const { status, content_type, text, secrets, auth } = await request(input);
    const safeType = content_type === null ? null : redactor(secrets)(content_type);
    if (text === '' || !/json/i.test(content_type ?? '')) return { status, content_type: safeType, body: text === '' ? null : hide(text, secrets, auth) };
    try {
      return { status, content_type: safeType, body: parseHidden(text, secrets, auth) };
    } catch {
      throw new CmdError('EXECUTION_FAILED', `响应不是有效的 JSON（状态码 ${status}）`, { uncertain: !SAFE.has(input.method) });
    }
  }

  // 按读到的操作拼请求：路径占位换成同名参数，body 是 JSON 请求体，其余参数进查询串（数组重复同名参数）。
  function operation(op: string, args: Record<string, unknown>) {
    const [method, template] = opOf.parse(op.split(' '));
    const used = new Set<string>();
    const filled = template.replace(/\{([^}]+)\}/g, (_, name: string) => {
      used.add(name);
      const value = String(args[name]);
      // encodeURIComponent 不编码 .，规范化时 . 和 .. 会变成本级、上一级，改调同一范围里的另一个接口。
      if (value === '' || value === '.' || value === '..') throw new CmdError('INVALID_ARGUMENTS', `路径参数 ${name} 不能为空、. 或 ..`);
      return encodeURIComponent(value);
    });
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(args)) {
      if (name === 'body' || used.has(name) || value === undefined) continue;
      for (const item of Array.isArray(value) ? value : [value]) query.append(name, typeof item === 'object' ? JSON.stringify(item) : String(item));
    }
    return { method, path: query.size ? `${filled}?${query}` : filled, body: args.body };
  }

  function parseOpenApiDoc(status: number, text: string, secrets: string[], auth: Record<string, string>): TargetSnapshot {
    let doc: unknown;
    try {
      doc = parseHidden(text, secrets, auth);
    } catch {
      throw new CmdError('EXECUTION_FAILED', `接口文档不是有效的 JSON（状态码 ${status}）`);
    }
    if (!isRecord(doc) || typeof doc.openapi !== 'string' || !doc.openapi.startsWith('3.') || !isRecord(doc.paths)) throw new CmdError('EXECUTION_FAILED', '接口文档不是 OpenAPI 3');
    const meta = z.object({
      'x-octopus': z.object({ id: z.string().optional() }).optional(),
      info: z.object({ title: z.string().optional(), version: z.string().optional(), description: z.string().optional() }).optional(),
    }).safeParse(doc).data;
    return { suggested_name: meta?.['x-octopus']?.id ?? meta?.info?.title, version: meta?.info?.version,
      description: meta?.info?.description, cmds: openApiCmds(doc), options_schema: openApiOptionsSchema(doc) };
  }

  return {
    manifest: () => ({ name: 'http', version: '1.0.0', credential_types: [...HTTP_CREDENTIAL_TYPES], config: [], reads_target: true, cmds: [] }),
    health: async () => ({ status: 'running' }),
    // 基于显式完整 http(s):// 地址读取 OpenAPI 3 文档；credential_ref 可选，仅提供认证头（第 6.1.1 节）。
    async read_target(ref, spec) {
      if (spec === undefined) throw new CmdError('INVALID_ARGUMENTS', 'http 的扩展程序须提供完整的接口文档地址');
      const url = parseHttpUrl(spec, '接口文档地址');
      const prepared: PreparedToken | null = ref && refresher ? await refresher.prepare(ref) : null;
      const { auth, secrets } = credentialAuth(read, ref, url, prepared ?? undefined);
      const refreshAuth = ref && refresher && prepared
        ? async () => {
          const next = await refresher.refreshOnUnauthorized(ref, prepared.token);
          if (!next) return null;
          return credentialAuth(read, ref, url, next);
        }
        : undefined;
      const { status, text, secrets: finalSecrets, auth: finalAuth } = await request({
        base: new URL(url.origin), auth, secrets, method: 'GET', url, label: '探测连接器', refreshAuth,
      });
      return parseOpenApiDoc(status, text, finalSecrets, finalAuth);
    },
    // 仅供 daemon 内部 managed-connectors 读取官方托管连接器 UDS 的 OpenAPI 文档。
    async read_managed(name: string, opts?: { quiet?: boolean }) {
      if (!MANAGED_UNIX_NAME.test(name)) throw new CmdError('INVALID_ARGUMENTS', '官方连接器名称无效');
      const socketPath = resolveManagedSocket?.(name);
      if (!socketPath) throw new CmdError('EXECUTION_FAILED', `官方连接器 ${name} 未启动或不可用`);
      const local = new URL('http://localhost/openapi.json');
      const { status, text } = await request({ base: new URL('http://localhost'), auth: {}, secrets: [], method: 'GET', url: local, socketPath, label: `探测官方连接器 ${name}`, quiet: opts?.quiet });
      return parseOpenApiDoc(status, text, [], {});
    },
    async execute({ cmd, app, arguments: args, op, timeout_ms, credential_ref, options, endpoint, caller, signal, http_ws, http_workspace, event_context }: ConnectorCall) {
      if (!endpoint) throw new Error(`${cmd} 没有目标地址`);
      const unixName = managedUnixName(endpoint);
      const socketPath = unixName ? resolveManagedSocket?.(unixName) : undefined;
      if (unixName && !socketPath) {
        throw new CmdError('EXECUTION_FAILED', `官方连接器 ${unixName} 未启动或不可用`);
      }
      const prepared: PreparedToken | null = credential_ref && refresher ? await refresher.prepare(credential_ref, signal) : null;
      const initialCred = credentialAuth(read, credential_ref, endpoint, prepared ?? undefined);
      const base = unixName ? new URL('http://localhost') : endpoint;
      if (!op) throw new Error(`${cmd} 没有读到的操作`);
      const { method, path: relative, body } = operation(op, z.record(z.string(), z.unknown()).parse(args));
      const { encoded: encodedOptions, oversized } = encodeCheckedOptions(options);
      if (oversized) {
        throw new CmdError('INVALID_ARGUMENTS', `应用配置项总大小超过上限（${MAX_OPTIONS_HEADER_BYTES} 字节）`);
      }
      let workspaceKey: string | undefined;
      let workspaceTokenValue: string | undefined;
      if (http_workspace) {
        if (!ensureWorkspace) throw new CmdError('FORBIDDEN', '此连接器需要 worker 工作区');
        workspaceKey = await ensureWorkspace(caller);
        signal?.throwIfAborted();
        if (unixName) {
          workspaceTokenValue = managedWorkspaceToken?.(unixName);
        } else if (workspaceAuth && isLoopback(base) && workspaceAuth.origins.includes(base.origin)) {
          workspaceTokenValue = workspaceAuth.token;
        }
      }
      const applyHeaders = ({ auth, secrets }: { auth: Record<string, string>; secrets: string[] }) => {
        delete auth['x-octopus-options'];
        if (encodedOptions) auth['x-octopus-options'] = encodedOptions;
        if (workspaceKey !== undefined) {
          auth['x-octopus-workspace'] = workspaceKey;
          delete auth['x-octopus-workspace-token'];
          secrets.push(workspaceKey);
          if (workspaceTokenValue) {
            auth['x-octopus-workspace-token'] = workspaceTokenValue;
            secrets.push(workspaceTokenValue);
          }
        }
        return { auth, secrets: [...new Set(secrets)] };
      };
      const { auth, secrets } = applyHeaders(initialCred);
      const ws = !unixName && !http_workspace && http_ws ? {
        ...http_ws,
        credKey: keyFor(base, credential_ref, encodedOptions, prepared?.token),
      } : undefined;
      const refreshAuth = credential_ref && refresher && prepared
        ? async () => {
          const next = await refresher.refreshOnUnauthorized(credential_ref, prepared.token, signal);
          if (!next) return null;
          const rebuilt = applyHeaders(credentialAuth(read, credential_ref, endpoint, next));
          return {
            ...rebuilt,
            ...(ws ? { credKey: keyFor(base, credential_ref, encodedOptions, next.token) } : {}),
          };
        }
        : undefined;
      const target = app ?? http_ws?.app;
      const label = target ? `应用 ${target} 执行 ${cmd}` : `执行 ${cmd}`;
      const requestTimeoutMs = clampOperationTimeoutMs(timeout_ms) ?? timeoutMs;
      return call({ base, auth, secrets, method, url: urlOf(base, relative), body, signal, ws, eventContext: event_context, label, socketPath, refreshAuth, timeoutMs: requestTimeoutMs });
    },
    followEvents(bindings: () => EventPeer[]) {
      if (!receiveEvent || eventBindings) return;
      eventBindings = bindings;
      const oversizedOptions = new Set<string>();
      let reconciling = false;
      const reconcile = async () => {
        if (reconciling || transport.signal.aborted) return;
        reconciling = true;
        try {
          const resolved = [];
          for (const { app, endpoint, credential_ref, config, options } of bindings()) {
            if (transport.signal.aborted) return;
            try {
              const prepared = credential_ref && refresher ? await refresher.prepare(credential_ref, transport.signal) : null;
              if (transport.signal.aborted) return;
              const { auth, secrets } = credentialAuth(read, credential_ref, endpoint, prepared ?? undefined);
              const { encoded: encodedOptions, oversized } = encodeCheckedOptions(options);
              if (oversized && !oversizedOptions.has(app)) log?.write('error', 'events', `应用 ${app} 配置项总大小超过上限，事件连接未携带配置项`);
              if (oversized) oversizedOptions.add(app);
              else oversizedOptions.delete(app);
              delete auth['x-octopus-options'];
              if (encodedOptions) auth['x-octopus-options'] = encodedOptions;
              const url = socketUrl(endpoint, config.path);
              const credKey = keyFor(endpoint, credential_ref, encodedOptions, prepared?.token);
              const onEvent = handler(app, url, credKey, auth, secrets);
              if (onEvent) resolved.push({ app, url, credKey, protocol: config.protocol, auth, onEvent });
            } catch (error) {
              if (transport.signal.aborted) return;
              if (!(error instanceof CmdError)) throw error;
            }
          }
          if (transport.signal.aborted) return;
          transport.follow(resolved);
        } finally {
          reconciling = false;
        }
      };
      void reconcile();
      eventTimer = setInterval(() => { void reconcile(); }, 2000).unref();
    },
    close: async () => { clearInterval(eventTimer); transport.close(); },
  };
}
