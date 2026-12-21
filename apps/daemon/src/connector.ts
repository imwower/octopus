// 程序（docs/design.md 第 6、6.1.1、6.2、6.3 节）：程序接口（进程内第一版）、基础程序的注册表、声明的固定 cmd，
// 以及建在 http、mcp 上的扩展程序：读接口文档或工具列表得到命令，存在库里，按名字解析进目录。
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { eventName, isReservedSystemEvent, systemTypes } from './events.ts';
import { type Daemon, type Register } from './index.ts';
import type { Mailbox } from './mailbox.ts';
import type { CredentialRef, Apps } from './apps.ts';
import { credentialTypes, connectorProtocols, type App, type Connector as StoredConnector, type ConnectorCmd, type Store } from './store.ts';
import { GRANTS } from './worker.ts';
import type { ManagedConnectors } from './managed-connectors.ts';

// 程序声明的一条固定 cmd。名称以程序名作前缀；targeted 的 cmd 参数里另加 host 指目标，daemon 解析成凭证记录交给程序。
export interface DriverCommand {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  risk: 'read' | 'recoverable' | 'external';
  reason?: string;
  targeted: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const fieldValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);
export type ConfigValue = z.infer<typeof fieldValue>;
const serviceFieldInput = z.strictObject({
  name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/).refine(name => !RESERVED_KEYS.has(name)), label: z.string().min(1), type: z.enum(['text', 'url', 'number', 'boolean', 'select', 'list']),
  required: z.boolean().optional(), default: fieldValue.optional(), options: z.array(z.string()).optional(),
  pattern: z.string().max(200).optional(), min: z.number().optional(), max: z.number().optional(),
});
const serviceAuthInput = z.strictObject({
  mode: z.enum(['required', 'optional', 'none']),
  types: z.array(z.enum(credentialTypes)).optional(),
});
export type AppFieldSchema = z.infer<typeof serviceFieldInput>;
export type AppAuthSchema = z.infer<typeof serviceAuthInput>;
function isWsPath(path: string): boolean {
  try {
    const decoded = decodeURIComponent(path);
    return path.startsWith('/') && !decoded.startsWith('//') && !decoded.includes('://')
      && !/[\\\s\x00-\x1f\x7f?#]/.test(decoded);
  } catch {
    return false;
  }
}

const wsTransportInput = z.strictObject({
  path: z.string().refine(isWsPath),
  protocol: z.literal('octopus-http-ws-v1'),
});
const eventDefinition = z.strictObject({
  name: eventName,
  description: z.string().trim().max(512).optional(),
  payload_schema: z.custom<Record<string, unknown>>(isRecord).transform((schema, ctx) => {
    let json: string | undefined;
    try { json = JSON.stringify(schema); } catch (error) {
      if (!(error instanceof RangeError || error instanceof TypeError)) throw error;
    }
    if (json === undefined || Buffer.byteLength(json) > 8192) {
      ctx.addIssue({ code: 'custom', message: '事件数据结构无效或超过大小限制' });
      return z.NEVER;
    }
    const clean: Record<string, unknown> = JSON.parse(json);
    stripSchemaPatterns(clean);
    return clean;
  }).optional(),
});
export const projectOptionValues = z.record(z.string(), fieldValue);
const projectOptionField = serviceFieldInput.extend({ options_source: z.string().min(1).optional() });
const serviceSchemaInput = z.strictObject({
  auth: serviceAuthInput,
  fields: z.array(serviceFieldInput).optional(),
  project_options: z.array(projectOptionField).optional(),
  ws: wsTransportInput.optional(),
  workspace: z.literal(true).optional(),
  events: z.array(z.union([eventName, eventDefinition])).max(100).optional(),
}).transform(({ events, ...schema }) => {
  const event_defs = events?.flatMap(entry => typeof entry === 'string' ? [] : [entry]);
  return { ...schema,
    ...(events ? { events: events.map(entry => typeof entry === 'string' ? entry : entry.name) } : {}),
    ...(event_defs?.length ? { event_defs } : {}),
  };
});
export type AppSchema = z.infer<typeof serviceSchemaInput>;

export function parseHttpUrl(raw: string, label = '服务地址'): URL {
  const trimmed = raw.trim();
  const url = URL.parse(trimmed);
  if (!/^https?:\/\//i.test(trimmed) || !url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new CmdError('INVALID_ARGUMENTS', `${label}必须是 http:// 或 https:// 开头的完整地址`);
  }
  if (url.username || url.password) {
    throw new CmdError('INVALID_ARGUMENTS', `${label}不能包含用户名或密码，请通过凭证提供`);
  }
  return url;
}

export function parseAppBaseUrl(raw: string, label = '服务地址'): URL {
  const url = parseHttpUrl(raw, label);
  if (/[?#]/.test(url.href)) throw new CmdError('INVALID_ARGUMENTS', `${label}不能包含查询串或片段`);
  return url;
}

function validField(field: AppFieldSchema, value: unknown): boolean {
  switch (field.type) {
    case 'url': {
      if (typeof value !== 'string') return false;
      const url = URL.parse(value);
      return url !== null && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
    }
    case 'list': return Array.isArray(value) && value.every(item => typeof item === 'string');
    case 'text': return typeof value === 'string' && (field.pattern === undefined || (value.length <= 2000 && safePattern(field.pattern)?.test(value) === true));
    case 'number': return typeof value === 'number' && Number.isFinite(value)
      && (field.min === undefined || value >= field.min) && (field.max === undefined || value <= field.max);
    case 'boolean': return typeof value === 'boolean';
    case 'select': return typeof value === 'string' && field.options?.includes(value) === true;
  }
}

export function safePattern(pattern: string): RegExp | undefined {
  if (pattern.length > 200) return undefined;
  // 只允许一个可变长度重复。有限的可选项和分支另外限制，避免组合回溯。
  let variable = 0;
  let choices = 0;
  let previous = '';
  for (const [token] of pattern.matchAll(/\[(?:\\.|[^\\\]])*\]|\\.|\(\?:|\{\d+(?:,\d*)?\}|[^]/gs)) {
    if (/^\\(?:[1-9]|k)$/.test(token) || (token === '?' && previous === '(')) return undefined;
    if (token === '|') choices++;
    if (token === '?' || token === '+' || token === '*' || (token.length > 1 && token.startsWith('{'))) {
      if (previous === ')') return undefined;
      if (token === '?') choices++;
      else if (token === '+' || token === '*') variable++;
      else {
        const [min, max = min] = token.slice(1, -1).split(',');
        if (Number(min) > 200 || Number(max) > 200) return undefined;
        if (max === '' || Number(min) !== Number(max)) variable++;
      }
    }
    previous = token;
  }
  if (variable > 1 || choices > 4) return undefined;
  try { return new RegExp(pattern, 'u'); }
  catch { return undefined; }
}

export function validateAppSchema(input: unknown, allowedTypes: readonly (typeof credentialTypes[number])[]): AppSchema {
  const result = serviceSchemaInput.safeParse(input);
  if (!result.success) throw new CmdError('INVALID_ARGUMENTS', '服务声明格式无效');
  const { auth } = result.data;
  if (auth.mode === 'none') {
    if (auth.types !== undefined) throw new CmdError('INVALID_ARGUMENTS', '无凭证服务不能声明凭证类型');
  } else {
    const types = [...new Set(auth.types ?? [...allowedTypes])];
    if (!types.length || types.some(type => !allowedTypes.includes(type))) throw new CmdError('INVALID_ARGUMENTS', '服务凭证类型不受基础程序支持');
    auth.types = types;
  }
  const names = new Set<string>();
  for (const field of result.data.fields ?? []) {
    if (names.has(field.name)) throw new CmdError('INVALID_ARGUMENTS', `配置字段重复：${field.name}`);
    names.add(field.name);
    if (/(?:^|_)(?:password|passwd|secret|token|authorization|cookie|credentials?|api_?key|access_?key|private_?key|headers?)(?:_|$)/i.test(field.name.replace(/([a-z0-9])([A-Z])/g, '$1_$2'))) {
      throw new CmdError('INVALID_ARGUMENTS', '认证材料必须通过凭证配置');
    }
    if (field.pattern !== undefined && (field.type !== 'text' || !safePattern(field.pattern))) {
      throw new CmdError('INVALID_ARGUMENTS', `配置字段正则无效：${field.name}`);
    }
    if (field.type === 'select' && !field.options?.length) throw new CmdError('INVALID_ARGUMENTS', `配置字段缺少选项：${field.name}`);
    if (field.default !== undefined && !validField(field, field.default)) throw new CmdError('INVALID_ARGUMENTS', `配置字段默认值无效：${field.name}`);
  }
  for (const field of result.data.project_options ?? []) {
    if (field.options_source !== undefined && field.type !== 'select') throw new CmdError('INVALID_ARGUMENTS', '动态选项仅支持下拉字段');
    if (field.pattern !== undefined && (field.type !== 'text' || !safePattern(field.pattern))) throw new CmdError('INVALID_ARGUMENTS', '项目选项正则无效');
  }
  return result.data;
}

export const MAX_OPTIONS_HEADER_BYTES = 8192;

export function encodeAppOptions(config: Record<string, ConfigValue>): string | undefined {
  const active = Object.fromEntries(Object.entries(config).filter(([key, value]) =>
    key !== 'base_url' && (Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== '')));
  if (!Object.keys(active).length) return undefined;
  return Buffer.from(JSON.stringify(active), 'utf8').toString('base64url');
}

export function validateAppConfig(schema: AppSchema, config: Record<string, ConfigValue>) {
  const fields = new Map((schema.fields ?? []).map(field => [field.name, field]));
  for (const name of Object.keys(config)) if (!fields.has(name)) throw new CmdError('INVALID_ARGUMENTS', `未知配置字段：${name}`);
  const entries: [string, ConfigValue][] = [];
  for (const [name, field] of fields) {
    const value = Object.hasOwn(config, name) ? config[name] : field.default;
    if (value === undefined) {
      if (field.required) throw new CmdError('INVALID_ARGUMENTS', `请填写配置字段：${name}`);
    } else {
      if (!validField(field, value)) throw new CmdError('INVALID_ARGUMENTS', `配置字段值无效：${name}`);
      entries.push([name, value]);
    }
  }
  const validated = Object.fromEntries(entries);
  const encoded = encodeAppOptions(validated);
  if (encoded && Buffer.byteLength(encoded) > MAX_OPTIONS_HEADER_BYTES) {
    throw new CmdError('INVALID_ARGUMENTS', `应用配置项总大小超过上限（${MAX_OPTIONS_HEADER_BYTES} 字节）`);
  }
  return validated;
}

export function matchCredentialAuth(auth: AppAuthSchema, credential: { type: typeof credentialTypes[number] }): boolean {
  return auth.mode !== 'none' && auth.types?.includes(credential.type) === true;
}

export const PEER_CONNECTOR = 'peer';
export const peerCommands = ['peer.delegate', 'peer.status', 'peer.cancel'] as const;
export const builtinAppSchemas: Readonly<Record<string, AppSchema>> = {
  peer: {
    auth: { mode: 'required', types: ['token'] },
    fields: [{ name: 'endpoints', label: '节点地址', type: 'list', required: true }, { name: 'inbound_grant', label: '本机令牌编号', type: 'text' }],
    project_options: [{ name: 'target_project', label: '目标项目', type: 'select', options_source: 'projects' }],
  },
  http: {
    auth: { mode: 'optional', types: ['token', 'password', 'headers'] },
    fields: [{ name: 'base_url', label: '服务地址', type: 'url', required: true }],
  },
  mcp: {
    auth: { mode: 'optional', types: ['token', 'headers'] },
    fields: [{ name: 'base_url', label: '服务地址', type: 'url', required: true }],
  },
  browser: {
    auth: { mode: 'none' },
    fields: [
      { name: 'allow_domains', label: '允许域名', type: 'list' },
      { name: 'deny_domains', label: '禁止域名', type: 'list' },
    ],
  },
};

export interface Manifest {
  name: string;
  version: string;
  // 支持的凭证类型，即连接方式（第 6 节）
  credential_types: (typeof credentialTypes[number])[];
  // 配置项，用户添加程序时填写
  config: { name: string; label: string; required: boolean }[];
  cmds: DriverCommand[];
  // 能否读接口文档或工具列表，给扩展程序用（第 6.1.1 节）
  reads_target: boolean;
}

// 读到的一条 cmd，name 不带前缀（不合格式的由 daemon 规范化）。op 是 HTTP 的方法和路径或 MCP 的工具名，执行时交回程序。
// supported 为 false 是程序认不了的操作（如 HTTP 的请求体不是 JSON），记为不支持；不填按 schema 判断。
export interface CmdSnapshot { name: string; description: string; input_schema: Record<string, unknown>; op: string; supported?: boolean; read_only?: boolean; canvas_readable?: boolean; timeout_ms?: number }
export interface TargetSnapshot { suggested_name?: string; version?: string; description?: string; cmds: CmdSnapshot[]; options_schema?: unknown }

// credential_ref 是目标的凭证记录 ID 和这次用的版本，没有目标的 cmd 为空；程序用 credential.ts 的 credentialReader 按它读字段和内容。
// op 是扩展程序的命令读到的操作，固定 cmd 没有。caller 由 daemon 认定，程序不从参数读身份（第 6.3 节）。
// 出错时抛 CmdError，措辞固定，不带请求头、令牌和响应体：它的 message 会进返回和执行记录。
export interface ConnectorCall {
  cmd: string;
  app?: string;
  arguments: unknown;
  op?: string;
  timeout_ms?: number;
  endpoint?: URL;
  credential_ref: CredentialRef | null;
  options?: Record<string, ConfigValue>;
  caller: string;
  request_id?: string;
  signal?: AbortSignal;
  http_workspace?: true;
  event_context?: { chain_id: string; depth: number };
  http_ws?: { app: string; config: NonNullable<AppSchema['ws']>; read_only: boolean; events?: boolean };
}

// 进程内实现和以后的容器协议是同一组方法。
export interface Connector {
  manifest(): Manifest;
  health(): Promise<{ status: 'running' | 'unavailable'; message?: string }>;
  // 读扩展程序的命令与自动提取的服务声明：spec 是接口文档路径（MCP 是服务器地址）；credential_ref 是读取时选的凭证，不选为空（第 6.1.1 节）。
  read_target(credential_ref: CredentialRef | null, spec?: string): Promise<TargetSnapshot>;
  execute(call: ConnectorCall): Promise<unknown>;
  close(connection_id: string): Promise<void>;
}

export const sources = ['builtin', 'preset', 'custom'] as const;
export type Source = typeof sources[number];

const record = z.record(z.string(), z.unknown());

// 值是“名字 → schema”的关键字，名字本身不是关键字；值是数据的关键字不往下看。
const SCHEMA_MAPS = ['properties', '$defs', 'definitions', 'dependentSchemas'];
const DATA = ['enum', 'const', 'default', 'examples'];

function walkSchema(root: unknown, visit: (node: Record<string, unknown>) => boolean | void, { skipDefs = false, includeDependencies = false } = {}): boolean {
  const pending: unknown[] = [root];
  while (pending.length) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      for (const child of node) pending.push(child);
    } else if (isRecord(node)) {
      if (visit(node) === true) return true;
      for (const [key, value] of Object.entries(node)) {
        if (DATA.includes(key) || (skipDefs && (key === '$defs' || key === 'definitions'))) continue;
        if ((SCHEMA_MAPS.includes(key) || (includeDependencies && key === 'dependencies')) && isRecord(value)) {
          for (const child of Object.values(value)) pending.push(child);
        } else pending.push(value);
      }
    }
  }
  return false;
}

const stripSchemaPatterns = (schema: Record<string, unknown>) => {
  walkSchema(schema, node => { delete node.pattern; delete node.patternProperties; }, { includeDependencies: true });
};

const hasPattern = (node: unknown) => walkSchema(node, rec => Object.hasOwn(rec, 'pattern') || Object.hasOwn(rec, 'patternProperties'));

// 一个子 schema 自己（不含它的 $defs/definitions）引用的 $ref。
function refsIn(node: unknown): string[] {
  const out: string[] = [];
  walkSchema(node, rec => { if (typeof rec.$ref === 'string') out.push(rec.$ref); }, { skipDefs: true });
  return out;
}

// 从根出发沿 $ref 走，回到走过的路上就是成环。指向和 zod 一样只认 #、#/$defs/名字、#/definitions/名字，指不到的也算不支持。
function hasRefCycle(root: Record<string, unknown>): boolean {
  const resolve = (ref: string): unknown => {
    if (!ref.startsWith('#')) return undefined;
    const [defs, name, ...rest] = ref.slice(1).split('/').filter(Boolean);
    if (defs === undefined) return root;
    const map = root[defs];
    if ((defs !== '$defs' && defs !== 'definitions') || name === undefined || rest.length || !isRecord(map)) return undefined;
    return map[name.replaceAll('~1', '/').replaceAll('~0', '~')];
  };
  const done = new Set<string>();
  const visit = (ref: string, path: string[]): boolean => {
    if (path.includes(ref)) return true;
    if (done.has(ref)) return false;
    const node = resolve(ref);
    if (node === undefined) return true;
    if (refsIn(node).some(next => visit(next, [...path, ref]))) return true;
    done.add(ref);
    return false;
  };
  return visit('#', []);
}

// 对方给的 JSON Schema 转成 zod。含正则（pattern、patternProperties）的不支持：zod 同步校验，回溯严重的正则会卡死 daemon；
// $ref 成环的也不支持：转换或校验时栈溢出。zod 转换不了的同样不支持。
export function convertSchema(input_schema: Record<string, unknown>): z.ZodType | undefined {
  if (hasPattern(input_schema) || hasRefCycle(input_schema)) return undefined;
  try {
    return z.fromJSONSchema(input_schema);
  } catch {
    return undefined;
  }
}

// 目标上的 cmd 的参数里另加 host 指目标。对方的 schema 不是对象、自己带 host 参数，或转换不了时不支持（不可启用、不能调用）。
// described 是 describe 返回的（含 host），schema 校验去掉 host 后的参数。
export function targetSchema(input_schema: Record<string, unknown>) {
  const properties = record.optional().safeParse(input_schema.properties);
  if (input_schema.type !== 'object' || !properties.success || (properties.data !== undefined && 'host' in properties.data)) return undefined;
  const required = z.array(z.string()).safeParse(input_schema.required);
  const described: Record<string, unknown> = {
    ...input_schema,
    properties: { host: { type: 'string', description: '目标名，见 target.list' }, ...properties.data },
    required: ['host', ...(required.success ? required.data : [])],
  };
  const schema = convertSchema(described);
  return schema && { schema, described };
}

export const NAME = /^[a-z][a-z0-9_]*$/;

// 对方给的 cmd 名只当数据（第 6.1.1 节）：不合名称格式的规范化（驼峰拆开、转小写、其余字符换成 _，不以字母开头的加 cmd_），
// 同一份文档里撞名的依次加 _2、_3，不让一条名字让整批读取失败。本来合格的原名先占位，文档里插进新操作时不会把它挤走。
function cmdNames(raw: string[]) {
  const kept = new Set<string>();
  const used = new Set(raw.filter(name => NAME.test(name)));
  return raw.map(name => {
    if (NAME.test(name) && !kept.has(name)) {
      kept.add(name);
      return name;
    }
    const plain = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const base = NAME.test(name) ? name : /^[a-z]/.test(plain) ? plain : `cmd_${plain}`;
    let out = base;
    for (let i = 2; used.has(out); i += 1) out = `${base}_${i}`;
    used.add(out);
    return out;
  });
}

function buildConnectorCmds(connector: string, protocol: StoredConnector['protocol'], rawCmds: CmdSnapshot[]): ConnectorCmd[] {
  const names = cmdNames(rawCmds.map(cmd => cmd.name));
  return rawCmds.map((cmd, i) => {
    const supported = cmd.supported !== false && targetSchema(cmd.input_schema) !== undefined;
    const read_only = cmd.read_only ?? (protocol === 'http' && /^(GET|HEAD) /.test(cmd.op));
    return {
      name: `${connector}.${names[i]}`,
      connector,
      description: cmd.description,
      input_schema: supported ? cmd.input_schema : {},
      op: cmd.op,
      supported,
      read_only,
      canvas_readable: Boolean(read_only && cmd.canvas_readable),
      timeout_ms: cmd.timeout_ms ?? null,
    };
  });
}

function retireConnectorCmd(
  store: Store,
  mailbox: Pick<Mailbox, 'retireApprovals'> | undefined,
  cmd: string,
  reason: string,
  published: (() => void)[],
) {
  const count = store.deleteRulesForCmd(cmd);
  if (mailbox) published.push(mailbox.retireApprovals(cmd, reason));
  return count;
}

function saveConnectorCmds(
  store: Store,
  mailbox: Pick<Mailbox, 'retireApprovals'> | undefined,
  name: string,
  fresh: ConnectorCmd[],
  published: (() => void)[],
  protocolChanged: boolean,
) {
  const saved = new Map(store.listConnectorCmds(name).map(cmd => [cmd.name, cmd]));
  let removed = 0;
  for (const old of saved.values()) {
    if (fresh.some(cmd => cmd.name === old.name)) continue;
    removed += retireConnectorCmd(store, mailbox, old.name, '连接器已移除此指令', published);
    store.deleteConnectorCmd(old.name);
  }
  for (const cmd of fresh) {
    const old = saved.get(cmd.name);
    if (old && (protocolChanged || old.op !== cmd.op || old.read_only !== cmd.read_only || (old.supported && !cmd.supported))) {
      removed += retireConnectorCmd(store, mailbox, cmd.name, '连接器指令的操作或授权要求已变更', published);
    }
    store.putConnectorCmd(cmd);
  }
  return removed;
}

export function syncConnector({
  store,
  apps,
  mailbox,
  name,
  spec,
  protocol,
  version,
  description,
  options_schema,
  rawCmds,
  at,
  caller,
  request_id,
  beforeUpdate,
}: {
  store: Store;
  apps?: Pick<Apps, 'snapshotConnector' | 'reconcileConnector'>;
  mailbox?: Pick<Mailbox, 'retireApprovals' | 'connectorUpdated'>;
  name: string;
  spec: string;
  protocol: StoredConnector['protocol'];
  version: string;
  description: string;
  options_schema: AppSchema;
  rawCmds: CmdSnapshot[];
  at: string;
  caller?: string;
  request_id?: string | null;
  beforeUpdate?: (current: StoredConnector) => void;
}) {
  const cmds = buildConnectorCmds(name, protocol, rawCmds);
  const published: (() => void)[] = [];
  const rules_removed = store.transaction(() => {
    const current = store.getConnector(name);
    if (!current) {
      store.addConnector({ name, spec, protocol, version, description, options_schema, created_at: at, updated_at: at, read_at: at });
      for (const cmd of cmds) store.putConnectorCmd(cmd);
      return 0;
    }
    beforeUpdate?.(current);
    const bindings = apps?.snapshotConnector(name);
    const changed = current.version !== version || current.protocol !== protocol
      || JSON.stringify(current.options_schema.events) !== JSON.stringify(options_schema.events)
      || JSON.stringify(current.options_schema.event_defs) !== JSON.stringify(options_schema.event_defs)
      || JSON.stringify(store.listConnectorCmds(name).map(publicCmd)) !== JSON.stringify([...cmds].sort((a, b) => a.name.localeCompare(b.name)).map(publicCmd));
    const retired = saveConnectorCmds(store, mailbox, name, cmds, published, current.protocol !== protocol);
    store.updateConnector(name, { spec, protocol, version, description, options_schema, updated_at: at, read_at: at });
    const reconciled = apps && bindings ? apps.reconcileConnector(name, bindings, published) : 0;
    if (changed && mailbox && caller) {
      published.push(mailbox.connectorUpdated(name, version, caller, request_id ?? null));
    }
    return retired + reconciled;
  });
  published.forEach(done => done());
  return rules_removed;
}

export function createConnectors(list: { program: Connector; source: Source }[]) {
  const drivers = new Map(list.map(({ program }) => [program.manifest().name, { program, manifest: program.manifest() }]));
  return { get: (protocol: string) => drivers.get(protocol) };
}

export type Connectors = ReturnType<typeof createConnectors>;
export const connectorRisk = (cmd: ConnectorCmd) => cmd.read_only ? 'read' as const : 'external' as const;

const RESERVED = new Set([PEER_CONNECTOR, 'http', 'mcp', 'browser', 'fetch', 'artifact', 'daemon', 'ui', 'fs', 'program', 'service']);
const connectorName = z.string().trim().regex(NAME, '连接器名称只能用小写字母、数字和下划线，以字母开头').max(64);
const specInput = z.string().trim().max(2048);
const credentialInput = z.string().trim().min(1).optional();
export const publicConnectorCmd = ({ connector, ...cmd }: ConnectorCmd) => ({ ...cmd, summary: cmd.description.split('\n')[0] });
const publicCmd = publicConnectorCmd;

export function registerConnectors(add: Register, { connectors, apps, store, mailbox, cmds, managed, now = () => new Date() }: {
  connectors: Connectors;
  apps: Pick<Apps, 'snapshotConnector' | 'reconcileConnector'>;
  store: Store;
  mailbox: Pick<Mailbox, 'retireApprovals' | 'connectorUpdated'>;
  cmds: Daemon['cmds'];
  managed?: ManagedConnectors;
  now?: () => Date;
}) {
  const usedBy = (name: string) => store.listApps().filter(app => app.connector === name).map(app => app.name);
  const view = (entry: StoredConnector) => ({ ...entry, used_by: usedBy(entry.name), cmds: store.listConnectorCmds(entry.name).map(publicCmd) });
  function installed(name: string) {
    const entry = store.getConnector(name);
    if (!entry) throw new CmdError('INVALID_ARGUMENTS', `连接器不存在：${name}`);
    return entry;
  }
  function checkName(name: string) {
    if (RESERVED.has(name) || managed?.isManaged(name) || GRANTS.some(g => g === name) || store.getConnector(name) || cmds().some(c => c.name.startsWith(`${name}.`))) {
      throw new CmdError('INVALID_ARGUMENTS', `连接器名称已使用：${name}`);
    }
  }
  async function probe(spec: string, credential: string | undefined, name?: string) {
    const url = parseHttpUrl(spec, '接口文档地址');
    const record = credential === undefined ? undefined : store.getCredential(credential) ?? store.credentialByName(credential);
    if (credential !== undefined && !record) throw new CmdError('INVALID_ARGUMENTS', '读取凭证不存在');
    let failure: CmdError | undefined;
    for (const protocol of connectorProtocols) {
      const driver = connectors.get(protocol);
      if (!driver || (record && !driver.manifest.credential_types.includes(record.type))) continue;
      let snapshot: TargetSnapshot;
      try {
        snapshot = await driver.program.read_target(record ? { id: record.id, version: record.version } : null, url.href);
      } catch (error) {
        if (error instanceof CmdError) { failure = error; continue; }
        throw error;
      }
      const suggested_name = cmdNames([snapshot.suggested_name?.trim() || 'connector'])[0].slice(0, 64);
      const connector = name ?? suggested_name;
      const options_schema = validateAppSchema(snapshot.options_schema ?? builtinAppSchemas[protocol], driver.manifest.credential_types);
      const events = options_schema.events;
      if (events?.length && (protocol !== 'http' || new Set(events).size !== events.length ||
          events.some(type => !type.startsWith(`${connector}.`) || isReservedSystemEvent(type)))) {
        throw new CmdError('INVALID_ARGUMENTS', '事件类型须唯一且属于连接器命名空间');
      }
      const cmds = buildConnectorCmds(connector, protocol, snapshot.cmds);
      return { protocol, suggested_name, version: snapshot.version ?? '', description: snapshot.description ?? '', options_schema, cmds, rawCmds: snapshot.cmds };
    }
    throw new CmdError('EXECUTION_FAILED', `无法读取 OpenAPI 3 或 MCP 连接器${failure ? `：${failure.message}` : '，请检查地址和读取凭证'}`);
  }
  add({ name: 'connector.list', description: '列出已安装的连接器，可包含内置连接器。', schema: z.strictObject({ include_builtin: z.boolean().optional() }), roles: ['user'], ownerOnly: true, risk: 'read',
    execute: ({ include_builtin }) => ({ connectors: [
      ...store.listConnectors().filter(entry => !managed?.isManaged(entry.name)).map(view),
      ...(include_builtin && cmds().some(cmd => cmd.name === 'peer.delegate') ? [{
        name: PEER_CONNECTOR, label: '节点', builtin: true, protocol: 'peer', options_schema: { ...builtinAppSchemas.peer, events: [...systemTypes] }, used_by: usedBy(PEER_CONNECTOR),
        cmds: cmds().filter(cmd => (peerCommands as readonly string[]).includes(cmd.name)),
      }] : []),
      ...(include_builtin && managed ? managed.listViews() : []),
    ] }),
  });
  add({ name: 'connector.read', description: '探测连接器并预览指令和配置。', roles: ['user'], ownerOnly: true, risk: 'read',
    schema: z.strictObject({ spec: specInput, credential: credentialInput, existing_name: connectorName.optional() }),
    async execute({ spec, credential, existing_name }) {
      const existing = existing_name === undefined ? undefined : installed(existing_name);
      const { cmds, rawCmds: _, ...metadata } = await probe(spec, credential, existing_name);
      if (!existing) return { ...metadata, cmds: cmds.map(publicCmd) };
      const saved = new Map(store.listConnectorCmds(existing.name).map(cmd => [cmd.name, cmd]));
      return { ...metadata, cmds: cmds.map(cmd => {
        const old = saved.get(cmd.name);
        const op_changed = old !== undefined && (old.op !== cmd.op || existing.protocol !== metadata.protocol);
        return { ...publicCmd(cmd), change: !old ? 'added' : JSON.stringify(publicCmd(old)) !== JSON.stringify(publicCmd(cmd)) ? 'changed' : null, op_changed };
      }), removed: [...saved.keys()].filter(name => !cmds.some(cmd => cmd.name === name)) };
    },
  });
  add({ name: 'connector.install', description: '安装 OpenAPI 或 MCP 连接器。', roles: ['user'], ownerOnly: true, risk: 'internal',
    schema: z.strictObject({ name: connectorName, spec: specInput, credential: credentialInput }),
    async execute({ name, spec, credential }) {
      checkName(name);
      const { cmds, rawCmds: _, suggested_name, ...metadata } = await probe(spec, credential, name);
      const at = now().toISOString();
      return store.transaction(() => {
        checkName(name);
        store.addConnector({ name, spec, ...metadata, created_at: at, updated_at: at, read_at: at });
        for (const cmd of cmds) store.putConnectorCmd(cmd);
        return view(installed(name));
      });
    },
  });
  add({ name: 'connector.update', description: '重新读取并更新已安装的连接器。', roles: ['user'], ownerOnly: true, risk: 'internal',
    schema: z.strictObject({ name: connectorName, spec: specInput.optional(), credential: credentialInput }),
    async execute({ name, spec, credential }, { caller, request_id }) {
      if (managed?.isManaged(name)) throw new CmdError('FORBIDDEN', '官方托管连接器请使用启停管理');
      const before = installed(name);
      const nextSpec = spec ?? before.spec;
      const { rawCmds, cmds: _, suggested_name, ...metadata } = await probe(nextSpec, credential, name);
      const at = now().toISOString();
      const rules_removed = syncConnector({
        store, apps, mailbox, name, spec: nextSpec, ...metadata, rawCmds, at, caller, request_id,
        beforeUpdate(current) {
          if (current.created_at !== before.created_at || current.updated_at !== before.updated_at) {
            throw new CmdError('INVALID_ARGUMENTS', '连接器已变更，请重新读取');
          }
        },
      });
      return { ...view(installed(name)), rules_removed };
    },
  });
  add({ name: 'connector.uninstall', description: '卸载未被应用引用的连接器。', roles: ['user'], ownerOnly: true, risk: 'internal',
    schema: z.strictObject({ name: connectorName }),
    execute({ name }) {
      if (managed?.isManaged(name)) throw new CmdError('FORBIDDEN', '官方托管连接器不可卸载');
      return store.transaction(() => {
        installed(name);
        const used = usedBy(name);
        if (used.length) throw new CmdError('INVALID_ARGUMENTS', `连接器正被应用使用：${used.join('、')}`, { used_by: used });
        store.deleteConnector(name);
        return { deleted: name };
      });
    },
  });
  if (managed) {
    add({ name: 'connector.start', description: '启动官方托管连接器。', roles: ['user'], ownerOnly: true, risk: 'internal',
      schema: z.strictObject({ name: connectorName }),
      execute: ({ name }, { caller, request_id }) => managed.start(name, { caller, request_id }),
    });
    add({ name: 'connector.stop', description: '停止官方托管连接器。', roles: ['user'], ownerOnly: true, risk: 'internal',
      schema: z.strictObject({ name: connectorName }),
      execute: ({ name }) => managed.stop(name),
    });
  }
}

const ENDPOINT_PROTOCOLS = new Set(['http', 'mcp']);
const MANAGED_UNIX_SPEC = /^unix:[a-z0-9-]+$/;

export function resolveAppEndpoint(base: string, spec: string | null, config: App['config'], schema: AppSchema): URL | undefined {
  if (!ENDPOINT_PROTOCOLS.has(base)) return undefined;
  if (typeof config.base_url === 'string') {
    if (base === 'mcp') return parseHttpUrl(config.base_url);
    return parseAppBaseUrl(config.base_url, '服务地址');
  }
  const declaresBaseUrl = (schema.fields ?? []).some(f => f.name === 'base_url');
  if (!declaresBaseUrl && spec) {
    if (base === 'http' && MANAGED_UNIX_SPEC.test(spec)) {
      return new URL(spec);
    }
    const url = parseHttpUrl(spec, '服务地址');
    return base === 'http' ? new URL(url.origin) : url;
  }
  throw new CmdError('INVALID_ARGUMENTS', '服务需要 HTTP 或 HTTPS 地址（base_url）');
}

export function validateProjectOptions(store: Store, app: App, values: Record<string, ConfigValue>) {
  const fields = appSchemaOf(store, app.connector ?? app.name)?.project_options ?? [];
  return validateAppConfig({ auth: { mode: 'none' }, fields: fields.map(field => field.options_source && field.type === 'select' ? { ...field, type: 'text' } : field) }, values);
}

export function appSchemaOf(store: Store, program: string): AppSchema | undefined {
  const extension = store.getConnector(program);
  const base = extension?.protocol ?? program;
  return extension?.options_schema ?? (Object.hasOwn(builtinAppSchemas, base) ? builtinAppSchemas[base] : undefined);
}

export function isAppConfigValid(store: Store, service: App, connectors?: Connectors): boolean {
  if (service.kind === 'node') return false;
  const program = service.connector ?? service.name;
  const schema = appSchemaOf(store, program);
  if (!schema) return false;
  const extension = store.getConnector(program);
  if (service.credential === null) {
    if (schema.auth.mode === 'required') return false;
  } else {
    const record = store.getCredential(service.credential);
    if (!record) return false;
    if (connectors && extension && !connectors.get(extension.protocol)?.manifest.credential_types.includes(record.type)) return false;
    if (!matchCredentialAuth(schema.auth, record)) return false;
  }
  let config: App['config'];
  try {
    config = validateAppConfig(schema, service.config);
  } catch {
    return false;
  }
  const base = extension?.protocol ?? program;
  if (ENDPOINT_PROTOCOLS.has(base)) {
    try { resolveAppEndpoint(base, extension?.spec ?? null, config, schema); }
    catch { return false; }
  }
  return true;
}
