// 聊天内声明式交互块（Gen UI Phase 1）：白名单 Schema 校验、交互能力检测与作答校验。见 docs/design.md 第 5.6 节。
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';

export const UI_MAX_BYTES = 16 * 1024;
export const UI_RESPONSE_MAX_BYTES = UI_MAX_BYTES;
export const UI_MAX_NODES = 40;
export const UI_MAX_DEPTH = 5;
export const UI_MAX_SHORT = 200;
export const UI_MAX_LONG = 2000;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const JS_PROTO = /javascript\s*:/i;
export const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const uiTextTone = z.enum(['default', 'muted', 'accent', 'danger']);
export const uiMetricTone = z.enum(['default', 'good', 'warn', 'danger']);
export const uiChartTone = z.enum(['accent', 'good', 'warn', 'danger', 'muted']);
export const uiActionStyle = z.enum(['primary', 'default', 'danger']);
export const uiFieldType = z.enum(['text', 'textarea', 'select', 'radio', 'checkbox']);

export type UiTextTone = z.infer<typeof uiTextTone>;
export type UiMetricTone = z.infer<typeof uiMetricTone>;
export type UiChartTone = z.infer<typeof uiChartTone>;
export type UiActionStyle = z.infer<typeof uiActionStyle>;
export type UiFieldType = z.infer<typeof uiFieldType>;

export interface UiCardBlock { type: 'card'; title?: string; badge?: string; blocks: UiBlock[]; }
export interface UiStackBlock { type: 'stack'; direction?: 'vertical' | 'horizontal'; blocks: UiBlock[]; }
export interface UiTextBlock { type: 'text'; content: string; tone?: UiTextTone; }
export interface UiKvBlock { type: 'kv'; items: { label: string; value: string }[]; }
export interface UiMetricsBlock { type: 'metrics'; items: { label: string; value: string; delta?: string; tone?: UiMetricTone }[]; }
export interface UiChartBlock { type: 'chart'; kind: 'bar' | 'donut'; title?: string; items: { label: string; value: number; unit?: string; tone?: UiChartTone }[]; }
export interface UiActionItem { id: string; label: string; value?: string; style?: UiActionStyle; exec?: UiExec; }
export interface UiActionsBlock { type: 'actions'; items: UiActionItem[]; }
export interface UiFormOption { label: string; value: string; }
export interface UiFormField { name: string; label: string; type: UiFieldType; required?: boolean; placeholder?: string; options?: UiFormOption[]; default?: string | boolean; }
export interface UiFormBlock { type: 'form'; id?: string; fields: UiFormField[]; submit_label?: string; exec?: UiExec; }

export type UiBlock =
  | UiCardBlock
  | UiStackBlock
  | UiTextBlock
  | UiKvBlock
  | UiMetricsBlock
  | UiChartBlock
  | UiActionsBlock
  | UiFormBlock;

export const UI_EXEC_ALLOWLIST = ['ui.version_publish', 'ui.version_discard', 'ui.version_rollback', 'ui.version_reset', 'ui.capability_decide', 'schedule.update', 'canvas.rollback', 'canvas.approve'] as const;
const uiExecCommand = z.enum(UI_EXEC_ALLOWLIST);
export const uiExec = z.strictObject({
  cmd: uiExecCommand,
  args: z.record(z.string(), z.unknown()).optional(),
  include_values: z.boolean().optional(),
});
export const uiConfirmExec = uiExec.extend({
  draft_id: z.string().trim().min(1).max(80).optional(),
  expected_draft_rev: z.number().int().positive().optional(),
  version_id: z.string().trim().min(1).max(80).optional(),
});
export type UiExec = z.infer<typeof uiExec>;
export type UiExecution = { mode: 'reply_only' } | {
  mode: 'executed'; cmd: UiExec['cmd']; status: 'ok'; summary: string;
  version?: number; version_id?: string; draft_id?: string; canvas_id?: string;
  result?: { id: string; enabled: boolean };
};

export interface UiSpec {
  version: 1;
  title?: string;
  blocks: UiBlock[];
  _exec_user?: string;
  _system_i18n?: boolean;
}

export type UiFormValues = Record<string, string | boolean>;

export type UiResponse = { execution?: UiExecution } & (
  | { message_id: number; kind: 'action'; action_id: string; label: string; value?: string }
  | { message_id: number; kind: 'form'; form_id?: string; values: UiFormValues });

export interface UiAnswer {
  reply_id: number;
  answered_by: string;
  answered_at: string;
  kind: 'action' | 'form';
  action_id?: string;
  label?: string;
  value?: string;
  form_id?: string;
  values?: UiFormValues;
  summary: string;
  execution?: UiExecution;
}

function fail(message: string): never {
  throw new CmdError('INVALID_ARGUMENTS', message);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 递归检查原型污染键（包括 JSON.parse 生成的自有 "__proto__" 属性）。
export function assertNoPrototypePollution(value: unknown, path: string, depth = 0): void {
  if (depth > 20) fail(`${path} 嵌套层级过深`);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertNoPrototypePollution(value[i], `${path}[${i}]`, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (RESERVED_KEYS.has(key)) fail(`${path} 包含禁止使用的保留键：${key}`);
    assertNoPrototypePollution(value[key], `${path}.${key}`, depth + 1);
  }
}

export function uiString({ max = UI_MAX_SHORT, allowEmpty = false, id = false } = {}) {
  return z.string({ error: '必须是字符串' }).transform((raw, ctx) => {
    const text = id ? raw.trim() : raw;
    if (!allowEmpty && !text.trim()) { ctx.addIssue({ code: 'custom', message: '不能为空' }); return z.NEVER; }
    if (text.length > max) { ctx.addIssue({ code: 'custom', message: `长度不能超过 ${max} 个字符` }); return z.NEVER; }
    if (id && CONTROL_CHARS.test(text)) { ctx.addIssue({ code: 'custom', message: '不能包含控制字符' }); return z.NEVER; }
    if (JS_PROTO.test(text)) { ctx.addIssue({ code: 'custom', message: '包含不允许的协议' }); return z.NEVER; }
    return text;
  });
}

function formatIssuePath(root: string, path: readonly PropertyKey[]): string {
  let out = root;
  for (const seg of path) out += typeof seg === 'number' ? `[${seg}]` : `.${String(seg)}`;
  return out;
}

export function parseWithCmdError<T>(schema: z.ZodType<T>, input: unknown, rootPath: string): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  if (!issue) fail(`${rootPath} 格式无效`);
  const path = formatIssuePath(rootPath, issue.path);
  if (issue.code === 'unrecognized_keys') fail(`${path} 包含不支持的字段：${issue.keys.join(', ')}`);
  if (issue.code === 'invalid_union' && issue.discriminator === 'type') fail(`${path}.type 不在白名单内`);
  fail(`${path} ${issue.message}`);
}

export const uiTextBlockSchema = z.strictObject({
  type: z.literal('text'),
  content: uiString({ max: UI_MAX_LONG }),
  tone: uiTextTone.optional(),
});

export const uiKvItemSchema = z.strictObject({
  label: uiString(),
  value: uiString({ max: UI_MAX_LONG }),
});

export const uiMetricsItemSchema = z.strictObject({
  label: uiString(),
  value: uiString(),
  delta: uiString().optional(),
  tone: uiMetricTone.optional(),
});

export function uiChartItemSchema(nonNegative: boolean, unitMax = UI_MAX_SHORT) {
  return z.strictObject({
    label: uiString(),
    value: nonNegative
      ? z.number({ error: '必须是非负有限数字' }).finite('必须是非负有限数字').min(0, '必须是非负有限数字')
      : z.number({ error: '必须是有限数字' }).finite('必须是有限数字'),
    unit: uiString({ max: unitMax }).optional(),
    tone: uiChartTone.optional(),
  });
}

export function uiActionItemSchema(allowExec: boolean): z.ZodType<UiActionItem> {
  const fields = {
    id: uiString({ id: true }),
    label: uiString(),
    value: uiString({ max: UI_MAX_LONG }).optional(),
    style: uiActionStyle.optional(),
  };
  return allowExec
    ? z.strictObject({ ...fields, exec: uiExec.optional() }).superRefine((item, ctx) => {
      if (item.exec?.include_values) {
        ctx.addIssue({ code: 'custom', path: ['exec', 'include_values'], message: '仅适用于表单' });
      }
    })
    : z.strictObject(fields);
}

export function uiFormFieldSchema(maxOptions: number, optValueMax: number) {
  const optionSchema = z.strictObject({
    label: uiString(),
    value: uiString({ max: optValueMax }),
  });
  return z.strictObject({
    name: uiString({ id: true }),
    label: uiString(),
    type: uiFieldType,
    required: z.boolean().optional(),
    placeholder: uiString().optional(),
    options: z.array(optionSchema).min(1, 'options 不能为空').max(maxOptions, `options 最多 ${maxOptions} 项`).optional(),
    default: z.union([z.string(), z.boolean()]).optional(),
  }).superRefine((field, ctx) => {
    if (RESERVED_KEYS.has(field.name)) {
      ctx.addIssue({ code: 'custom', path: ['name'], message: `不能使用保留字段名：${field.name}` });
    }
    if (field.type === 'select' || field.type === 'radio') {
      if (!field.options?.length) {
        ctx.addIssue({ code: 'custom', path: ['options'], message: `须提供 1..${maxOptions} 个 options` });
      } else {
        const seen = new Set<string>();
        field.options.forEach((opt, i) => {
          if (seen.has(opt.value)) ctx.addIssue({ code: 'custom', path: ['options', i, 'value'], message: `重复：${opt.value}` });
          seen.add(opt.value);
        });
      }
    } else if (field.options !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: '仅适用于 select 或 radio 字段' });
    }
    if (field.default !== undefined) {
      if (field.type === 'checkbox') {
        if (typeof field.default !== 'boolean') ctx.addIssue({ code: 'custom', path: ['default'], message: '必须是布尔值' });
      } else {
        if (typeof field.default !== 'string') ctx.addIssue({ code: 'custom', path: ['default'], message: '必须是字符串' });
        else if (field.default.length > UI_MAX_LONG) ctx.addIssue({ code: 'custom', path: ['default'], message: `长度不能超过 ${UI_MAX_LONG}` });
        else if (JS_PROTO.test(field.default)) ctx.addIssue({ code: 'custom', path: ['default'], message: '包含不允许的协议' });
        else if (field.options && field.default !== '' && !field.options.some(o => o.value === field.default)) {
          ctx.addIssue({ code: 'custom', path: ['default'], message: '不在 options 中' });
        }
      }
    }
  });
}

export function uiFormFieldsSchema(maxFields: number, maxOptions: number, optValueMax: number) {
  return z.array(uiFormFieldSchema(maxOptions, optValueMax)).min(1, `须包含 1..${maxFields} 个字段`).max(maxFields, `须包含 1..${maxFields} 个字段`).superRefine((fields, ctx) => {
    const seen = new Set<string>();
    fields.forEach((f, i) => {
      if (seen.has(f.name)) ctx.addIssue({ code: 'custom', path: [i, 'name'], message: `重复：${f.name}` });
      seen.add(f.name);
    });
  });
}

const uiBlockSchema: z.ZodType<UiBlock> = z.lazy(() => z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('card'), title: uiString().optional(), badge: uiString().optional(), blocks: z.array(uiBlockSchema).min(1) }),
  z.strictObject({ type: z.literal('stack'), direction: z.enum(['vertical', 'horizontal']).optional(), blocks: z.array(uiBlockSchema).min(1) }),
  uiTextBlockSchema,
  z.strictObject({ type: z.literal('kv'), items: z.array(uiKvItemSchema).min(1).max(20) }),
  z.strictObject({ type: z.literal('metrics'), items: z.array(uiMetricsItemSchema).min(1).max(12) }),
  z.strictObject({ type: z.literal('chart'), kind: z.enum(['bar', 'donut']), title: uiString().optional(), items: z.array(uiChartItemSchema(true)).min(1).max(12) }),
  z.strictObject({ type: z.literal('actions'), items: z.array(uiActionItemSchema(true)).min(1).max(8) }),
  z.strictObject({ type: z.literal('form'), id: uiString({ id: true }).optional(), fields: uiFormFieldsSchema(12, 20, UI_MAX_SHORT), submit_label: uiString().optional(), exec: uiExec.optional() }),
]));

const uiSpecSchema = z.strictObject({
  version: z.literal(1, { error: '仅支持 1' }).default(1),
  title: uiString().optional(),
  blocks: z.array(uiBlockSchema).min(1, '必须是非空数组'),
});

// 遍历块树校验深度、节点总数与跨块唯一性（Gen UI 与 SystemUi 共用）。
export function checkBlockTreeLimits(
  blocks: readonly Record<string, unknown>[],
  opts: {
    pathPrefix: string;
    maxDepth: number;
    maxNodes: number;
    maxForms?: number;
    sourceIds?: ReadonlySet<string>;
    allowViewport?: boolean;
  },
) {
  let nodes = 0;
  let forms = 0;
  const actionIds = new Set<string>();
  const sandboxIds = new Set<string>();

  const walk = (list: readonly Record<string, unknown>[], depth: number, prefix: string) => {
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      const p = `${prefix}[${i}]`;
      if (depth > opts.maxDepth) fail(`${p} 嵌套深度超过上限 ${opts.maxDepth}`);
      nodes += 1;
      if (nodes > opts.maxNodes) fail(`${opts.pathPrefix} 节点总数超过上限 ${opts.maxNodes}`);
      const type = b.type as string;
      if (type === 'actions' || (type === 'hero' && Array.isArray(b.actions))) {
        const items = (type === 'actions' ? b.items : b.actions) as { id: string }[];
        for (let j = 0; j < items.length; j++) {
          if (actionIds.has(items[j].id)) fail(`${p}.${type === 'actions' ? 'items' : 'actions'}[${j}].id 重复：${items[j].id}`);
          actionIds.add(items[j].id);
        }
      } else if (type === 'form') {
        forms += 1;
        if (opts.maxForms !== undefined && forms > opts.maxForms) fail(`单条消息最多包含 ${opts.maxForms} 个 form 块`);
      } else if (type === 'sandbox_html') {
        if (b.height === 'viewport' && !opts.allowViewport) fail(`${p}.height 的 viewport 仅用于替换壳视图`);
        const id = b.id as string;
        if (sandboxIds.has(id)) fail(`${p}.id 重复：${id}`);
        sandboxIds.add(id);
        if (Array.isArray(b.sources) && opts.sourceIds) {
          for (let j = 0; j < b.sources.length; j++) {
            const sid = b.sources[j] as string;
            if (!opts.sourceIds.has(sid)) fail(`${p}.sources[${j}] 未在 data_sources 中声明：${sid}`);
          }
        }
      } else if ((type === 'table' || type === 'list') && typeof b.source === 'string' && opts.sourceIds) {
        if (!opts.sourceIds.has(b.source)) fail(`${p}.source 未在 data_sources 中声明：${b.source}`);
      }
      if (Array.isArray(b.blocks)) walk(b.blocks as Record<string, unknown>[], depth + 1, `${p}.blocks`);
      if (Array.isArray(b.left)) walk(b.left as Record<string, unknown>[], depth + 1, `${p}.left`);
      if (Array.isArray(b.right)) walk(b.right as Record<string, unknown>[], depth + 1, `${p}.right`);
      if (type === 'tabs' && Array.isArray(b.items)) {
        (b.items as { blocks: Record<string, unknown>[] }[]).forEach((tab, j) => {
          walk(tab.blocks, depth + 1, `${p}.items[${j}].blocks`);
        });
      }
    }
  };
  walk(blocks, 1, `${opts.pathPrefix}.blocks`);
}

export function bindUiExec(spec: UiSpec, resolveUser: () => string, bind: (exec: UiExec, userId: string) => UiExec): UiSpec {
  let userId: string | undefined;
  const attach = (exec: UiExec) => bind(exec, userId ??= resolveUser());
  const walk = (block: UiBlock): UiBlock => {
    if (block.type === 'actions') return { ...block, items: block.items.map(item => item.exec ? { ...item, exec: attach(item.exec) } : item) };
    if (block.type === 'form' && block.exec) return { ...block, exec: attach(block.exec) };
    if (block.type === 'card' || block.type === 'stack') return { ...block, blocks: block.blocks.map(walk) };
    return block;
  };
  const blocks = spec.blocks.map(walk);
  return { ...spec, blocks, ...(userId ? { _exec_user: userId } : {}) };
}

export function checkUiResponseSize(response: UiResponse) {
  if (Buffer.byteLength(JSON.stringify(response), 'utf8') > UI_RESPONSE_MAX_BYTES) {
    fail(`ui_response 序列化体积超过上限 ${UI_RESPONSE_MAX_BYTES} 字节`);
  }
}

export function uiForDisplay({ _exec_user, ...spec }: UiSpec): UiSpec {
  const strip = (block: UiBlock): UiBlock => {
    if (block.type === 'actions') return { ...block, items: block.items.map(({ exec, ...item }) => item) };
    if (block.type === 'form') { const { exec, ...form } = block; return form; }
    if (block.type === 'card' || block.type === 'stack') return { ...block, blocks: block.blocks.map(strip) };
    return block;
  };
  return _exec_user ? { ...spec, blocks: spec.blocks.map(strip) } : spec;
}

export function validateUiSpec(input: unknown): UiSpec {
  if (!isRecord(input)) fail('ui 必须是对象');
  let serialized: string;
  try {
    serialized = JSON.stringify(input);
  } catch {
    fail('ui 无法序列化为 JSON');
  }
  if (Buffer.byteLength(serialized, 'utf8') > UI_MAX_BYTES) {
    fail(`ui 序列化体积超过上限 ${UI_MAX_BYTES} 字节`);
  }
  assertNoPrototypePollution(input, 'ui');
  const spec = parseWithCmdError(uiSpecSchema, input, 'ui') as UiSpec;
  checkBlockTreeLimits(spec.blocks as unknown as Record<string, unknown>[], {
    pathPrefix: 'ui',
    maxDepth: UI_MAX_DEPTH,
    maxNodes: UI_MAX_NODES,
    maxForms: 1,
  });
  return spec;
}

function collectBlocks(blocks: readonly UiBlock[], out: UiBlock[]) {
  for (const block of blocks) {
    out.push(block);
    if (block.type === 'card' || block.type === 'stack') collectBlocks(block.blocks, out);
  }
}

export function hasInteractiveUi(spec: UiSpec): boolean {
  const flat: UiBlock[] = [];
  collectBlocks(spec.blocks, flat);
  return flat.some(b => b.type === 'actions' || b.type === 'form');
}

export function validateUiResponse(
  spec: UiSpec,
  messageId: number,
  input: { action_id?: string; values?: unknown },
): { summary: string; response: UiResponse; exec?: UiExec } {
  const hasAction = input.action_id !== undefined;
  const hasValues = input.values !== undefined;
  if (hasAction === hasValues) fail('须提供 action_id 或 values 之一');

  const flat: UiBlock[] = [];
  collectBlocks(spec.blocks, flat);

  if (hasAction) {
    const actionId = parseWithCmdError(uiString({ id: true }), input.action_id, 'action_id');
    let matched: UiActionItem | undefined;
    for (const block of flat) {
      if (block.type !== 'actions') continue;
      matched = block.items.find(item => item.id === actionId);
      if (matched) break;
    }
    if (!matched) fail(`未找到对应的操作项：${actionId}`);
    const summary = `已选择：${matched.label}`;
    const response: UiResponse = {
      message_id: messageId,
      kind: 'action',
      action_id: matched.id,
      label: matched.label,
      ...(matched.value !== undefined ? { value: matched.value } : {}),
    };
    checkUiResponseSize(response);
    return { summary, response, exec: matched.exec };
  }

  const form = flat.find((b): b is UiFormBlock => b.type === 'form');
  if (!form) fail('该消息不包含可提交的表单');
  if (!isRecord(input.values)) fail('values 必须是对象');
  const knownFields = new Set(form.fields.map(f => f.name));
  for (const key of Object.keys(input.values)) {
    if (RESERVED_KEYS.has(key)) fail(`表单字段名不能使用保留字：${key}`);
    if (!knownFields.has(key)) fail(`表单不包含字段：${key}`);
  }

  const normalized: UiFormValues = {};
  const parts: string[] = [];
  for (const field of form.fields) {
    const raw = Object.prototype.hasOwnProperty.call(input.values, field.name) ? input.values[field.name] : undefined;
    if (field.type === 'checkbox') {
      const checked = raw === undefined ? false : raw;
      if (typeof checked !== 'boolean') fail(`字段 ${field.name} 必须是布尔值`);
      if (field.required && !checked) fail(`请勾选必填项：${field.label}`);
      normalized[field.name] = checked;
      parts.push(`${field.label}：${checked ? '是' : '否'}`);
      continue;
    }
    const text = raw === undefined ? '' : raw;
    if (typeof text !== 'string') fail(`字段 ${field.name} 必须是字符串`);
    if (field.type === 'select' || field.type === 'radio') {
      if (text.length > UI_MAX_LONG) fail(`字段 ${field.name} 长度超过上限 ${UI_MAX_LONG}`);
      if (field.required && text === '') fail(`请填写必填项：${field.label}`);
      if (text !== '') {
        const opt = field.options?.find(o => o.value === text);
        if (!opt) fail(`字段 ${field.name} 的选项无效`);
        normalized[field.name] = opt.value;
        parts.push(`${field.label}：${opt.label}`);
      } else {
        normalized[field.name] = '';
      }
      continue;
    }
    const trimmed = text.trim();
    if (trimmed.length > UI_MAX_LONG) fail(`字段 ${field.name} 长度超过上限 ${UI_MAX_LONG}`);
    if (field.required && !trimmed) fail(`请填写必填项：${field.label}`);
    normalized[field.name] = trimmed;
    if (trimmed) parts.push(`${field.label}：${trimmed}`);
  }

  const rawSummary = parts.length ? `已提交：${parts.join('；')}` : '已提交表单';
  const summary = rawSummary.length > UI_MAX_LONG ? `${rawSummary.slice(0, UI_MAX_LONG - 1)}…` : rawSummary;
  const response: UiResponse = {
    message_id: messageId,
    kind: 'form',
    ...(form.id ? { form_id: form.id } : {}),
    values: normalized,
  };
  checkUiResponseSize(response);
  return { summary, response, exec: form.exec };
}
