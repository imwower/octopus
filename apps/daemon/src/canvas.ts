// Gen UI 场景 2：对话生成的动态交互 UI 与沙盒画布（canvas.*）命令、校验、隔离文档渲染与受控直调引擎。见 docs/design.md 第 5.8 节。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { z } from 'zod';
import { CmdError, type CatalogScope, type ExecuteResult, type Failure } from '@octopus/catalog';
import { agentAddress, callerOf, canvasCaller, parseCanvas, userAccountOf } from './address.ts';
import { appOfCmd, type Risk } from './approval.ts';
import type { UiSpec } from './gen-ui.ts';
import type { Register } from './index.ts';
import type { Mailbox } from './mailbox.ts';
import { canvasKinds, type CanvasDetail, type CanvasGrant, type CanvasGrantScope, type CanvasKind, type Store } from './store.ts';
import type { UiBridge } from './ui-copilot.ts';

export const MAX_CANVAS_HTML_BYTES = 262_144; // 256 KiB
export const CANVAS_TITLE_MAX = 120;
export const CANVAS_SUMMARY_MAX = 400;
export const CANVAS_BATCH_MAX = 5;
export const CANVAS_MAX_CONCURRENCY = 6;
export const CANVAS_APPROVAL_TIMEOUT_MS = 120_000;
export const CANVAS_DATA_SOURCES = ['projects', 'channels', 'schedules', 'approvals', 'overview'] as const;
export type CanvasDataSource = typeof CANVAS_DATA_SOURCES[number];

export const CANVAS_BUILTIN_READ_ALLOWLIST = new Set<string>([
  'artifact.list',
  'artifact.get',
  'schedule.list',
  'schedule.get',
  'canvas.list',
  'canvas.get',
]);

const CANVAS_PERMANENT_DENY_EXACT = new Set<string>([
  'log.read',
  'system.alerts',
  'artifact.save',
  'artifact.delete',
  'schedule.create',
  'schedule.update',
  'schedule.delete',
  'schedule.run_now',
  'canvas.create',
  'canvas.update',
  'canvas.rollback',
  'canvas.pin',
  'canvas.approve',
  'canvas.grant_list',
  'canvas.grant_revoke',
  'agent.interrupt',
]);

const CANVAS_PERMANENT_DENY_PREFIXES = [
  'peer.',
  'log.',
  'system.',
  'credential.',
  'account.',
  'provider.',
  'user.',
  'token.',
  'node.',
  'role.',
  'connector.',
  'app.',
  'project.',
  'channel.',
  'worker.',
  'agent.',
  'rule.',
  'approval.',
  'ui.',
  'event.',
  'desktop.',
  'conn.',
  'inbox.',
  'outbox.',
  'message.',
  'history.',
  'browsers.',
  'browser.',
  'asset.',
  'fs.',
  'shell.',
  'target.',
] as const;

export const CANVAS_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; frame-ancestors 'self'; base-uri 'none'";

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => (item === undefined ? null : canonicalizeValue(item)));
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (record[key] !== undefined) out[key] = canonicalizeValue(record[key]);
  }
  return out;
}

export function canonicalArgsHash(args: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalizeValue(args ?? {}))).digest('hex');
}

export function isCanvasPermanentlyDenied(name: string, policy?: { risk?: Risk; hostOnly?: boolean }): boolean {
  if (CANVAS_PERMANENT_DENY_EXACT.has(name)) return true;
  if (CANVAS_PERMANENT_DENY_PREFIXES.some(prefix => name.startsWith(prefix))) return true;
  if (policy?.risk === 'interrupt' || policy?.hostOnly === true) return true;
  return false;
}

export function isCanvasReadWhitelisted(name: string, policy?: { risk?: Risk; hostOnly?: boolean; canvasReadable?: boolean }): boolean {
  if (isCanvasPermanentlyDenied(name, policy)) return false;
  if (CANVAS_BUILTIN_READ_ALLOWLIST.has(name)) return true;
  return policy?.risk === 'read' && policy?.canvasReadable === true;
}

// 桥接脚本与沙盒文档渲染单一来源：直接加载 apps/web/canvas.js，杜绝双端手工漂移。
const canvasBridgeSourceUrl = new URL('../../web/canvas.js', import.meta.url);
interface CanvasJsRuntime {
  buildBridgeScript: (canvasId: string, version: number, mode: 'inline' | 'full') => string;
  buildPrototypeSandboxDoc: (input: {
    canvasId: string;
    version: number;
    title: string;
    kind: CanvasKind;
    html: string;
    mode: 'inline' | 'full';
  }) => string;
}
let cachedCanvasRuntime: CanvasJsRuntime | null = null;
function loadCanvasRuntime(): CanvasJsRuntime {
  if (!cachedCanvasRuntime) {
    const src = readFileSync(canvasBridgeSourceUrl, 'utf8');
    const sandbox: { window: Record<string, unknown> } = { window: {} };
    vm.runInNewContext(src, sandbox, { filename: 'apps/web/canvas.js' });
    const runtime = sandbox.window.OCTO_CANVAS as Partial<CanvasJsRuntime> | undefined;
    if (typeof runtime?.buildBridgeScript !== 'function' || typeof runtime?.buildPrototypeSandboxDoc !== 'function') {
      throw new Error('apps/web/canvas.js 缺少 OCTO_CANVAS 渲染函数');
    }
    cachedCanvasRuntime = {
      buildBridgeScript: runtime.buildBridgeScript,
      buildPrototypeSandboxDoc: runtime.buildPrototypeSandboxDoc,
    };
  }
  return cachedCanvasRuntime;
}
export function buildBridgeScript(canvasId: string, version: number, mode: 'inline' | 'full'): string {
  return loadCanvasRuntime().buildBridgeScript(canvasId, version, mode);
}

export interface CanvasUpdatedEvent {
  project: string;
  channel: string;
  canvas_id: string;
  version: number;
  action: 'created' | 'updated' | 'rolled_back' | 'pinned' | 'unpinned';
  title: string;
  summary: string;
  pinned: boolean;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const text = z.string().trim().min(1);
const canvasIdSchema = text.max(80);
const canvasKindSchema = z.enum(canvasKinds);
const dataSourceSchema = z.enum(CANVAS_DATA_SOURCES);

function validateTitle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new CmdError('INVALID_ARGUMENTS', '画布标题不能为空');
  if (trimmed.length > CANVAS_TITLE_MAX) throw new CmdError('INVALID_ARGUMENTS', `画布标题长度不能超过 ${CANVAS_TITLE_MAX} 字符`);
  if (CONTROL_CHARS.test(trimmed)) throw new CmdError('INVALID_ARGUMENTS', '画布标题不能包含控制字符');
  return trimmed;
}

function validateSummary(raw: string | undefined): string {
  if (raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed.length > CANVAS_SUMMARY_MAX) throw new CmdError('INVALID_ARGUMENTS', `画布摘要长度不能超过 ${CANVAS_SUMMARY_MAX} 字符`);
  if (trimmed.includes('\u0000')) throw new CmdError('INVALID_ARGUMENTS', '画布摘要不能包含空字符');
  return trimmed;
}

function validateHtml(raw: string): string {
  if (!raw.trim()) throw new CmdError('INVALID_ARGUMENTS', '画布内容不能为空');
  if (raw.includes('\u0000')) throw new CmdError('INVALID_ARGUMENTS', '画布内容不能包含空字符');
  if (Buffer.byteLength(raw, 'utf8') > MAX_CANVAS_HTML_BYTES) {
    throw new CmdError('INVALID_ARGUMENTS', `画布内容体积不能超过 ${MAX_CANVAS_HTML_BYTES} 字节（256 KiB）`);
  }
  return raw;
}

function normalizeDataSources(sources: readonly CanvasDataSource[] | undefined): CanvasDataSource[] | undefined {
  if (sources === undefined) return undefined;
  return [...new Set(sources)];
}

export function renderCanvasSandboxDocument(input: {
  canvasId: string;
  version: number;
  title: string;
  kind: CanvasKind;
  html: string;
  mode: 'inline' | 'full';
}): string {
  return loadCanvasRuntime().buildPrototypeSandboxDoc(input);
}

export function canvasDownloadDisposition(title: string, canvasId: string, kind: CanvasKind, version: number): string {
  const ext = kind === 'svg' ? 'svg' : 'html';
  const cleaned = title
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '')
    .slice(0, 64);
  const baseName = cleaned || canvasId;
  const fullUtf8 = `${baseName}-v${version}.${ext}`;
  const asciiBase = baseName.replace(/[^A-Za-z0-9._-]/g, '_') || canvasId;
  const asciiName = `${asciiBase}-v${version}.${ext}`;
  const encoded = encodeURIComponent(fullUtf8.toWellFormed()).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiName}"; filename*=UTF-8''${encoded}`;
}

function omitCanvasHtml(detail: CanvasDetail): Omit<CanvasDetail, 'html'> {
  const { html: _html, ...rest } = detail;
  return rest;
}

function listUserCanvasGrants(
  store: Store,
  mailbox: Pick<Mailbox, 'canRead'>,
  { userId, canvasId, activeOnly = true, version }: { userId: string; canvasId: string; activeOnly?: boolean; version?: number },
): { canvas_id: string; current_version: number; grants: CanvasGrant[] } {
  const existing = store.getCanvas(canvasId);
  if (!existing) throw new CmdError('NOT_FOUND', '画布不存在');
  const ch = store.getChannel(existing.channel);
  if (!ch || ch.project !== existing.project || !mailbox.canRead(userId, ch.id)) {
    throw new CmdError('FORBIDDEN', '无权读取该画布');
  }
  const targetVersion = version ?? existing.current_version;
  const grants = store.listCanvasGrants({
    userId,
    canvasId: existing.id,
    activeOnly,
    ...(activeOnly ? { canvasVersion: targetVersion } : {}),
  });
  return { canvas_id: existing.id, current_version: existing.current_version, grants };
}

function revokeUserCanvasGrant(
  store: Store,
  mailbox: Pick<Mailbox, 'canRead'>,
  { userId, grantId, now }: { userId: string; grantId: string; now: string },
): CanvasGrant {
  const existing = store.getCanvasGrant(grantId);
  if (!existing || existing.user_id !== userId) throw new CmdError('NOT_FOUND', '授权记录不存在');
  const base = store.getCanvas(existing.canvas_id);
  const ch = base ? store.getChannel(base.channel) : null;
  if (!base || !ch || ch.project !== base.project || !mailbox.canRead(userId, ch.id)) {
    throw new CmdError('FORBIDDEN', '无权管理该画布授权');
  }
  const revoked = store.revokeCanvasGrant({ id: grantId, userId, now });
  if (!revoked) throw new CmdError('NOT_FOUND', '授权记录不存在');
  return revoked;
}

function persistApprovedCanvasGrants(
  store: Store,
  {
    userId,
    project,
    channel,
    canvasId,
    canvasVersion,
    decision,
    items,
    usedAt,
    now,
  }: {
    userId: string;
    project: string;
    channel: string;
    canvasId: string;
    canvasVersion: number;
    decision: 'once' | 'canvas_version';
    items: ReadonlyArray<{ cmd: string; target: string; risk: Risk; argsHash: string }>;
    usedAt: string | null;
    now: string;
  },
): void {
  for (const item of items) {
    if (decision === 'canvas_version' && item.risk !== 'external') {
      const existing = store.findActiveCanvasVersionGrant({
        userId,
        project,
        channel,
        canvasId,
        canvasVersion,
        cmd: item.cmd,
        target: item.target,
      });
      if (!existing) {
        store.createCanvasGrant({
          userId,
          project,
          channel,
          canvasId,
          canvasVersion,
          cmd: item.cmd,
          target: item.target,
          scope: 'canvas_version',
          argsHash: null,
          now,
        });
      }
    } else {
      store.createCanvasGrant({
        userId,
        project,
        channel,
        canvasId,
        canvasVersion,
        cmd: item.cmd,
        target: item.target,
        scope: 'once',
        argsHash: item.argsHash,
        usedAt,
        now,
      });
    }
  }
}

export function registerCanvasCmds(
  register: Register,
  {
    store,
    mailbox,
    emitCanvas,
    uiBridge,
    now = () => new Date(),
  }: {
    store: Store;
    mailbox: Pick<Mailbox, 'canRead'>;
    emitCanvas?: (event: CanvasUpdatedEvent) => void;
    uiBridge?: Pick<UiBridge, 'emitPresence' | 'onlineUserIds'>;
    now?: () => Date;
  },
) {
  function notifyCanvas(
    canvas: CanvasDetail,
    action: CanvasUpdatedEvent['action'],
    afterCommit?: (notify: () => void) => void,
    presence?: { agent: string; role: 'main' | 'worker'; at: string },
  ) {
    const notify = () => {
      emitCanvas?.({
        project: canvas.project,
        channel: canvas.channel,
        canvas_id: canvas.id,
        version: canvas.current_version,
        action,
        title: canvas.title,
        summary: canvas.summary,
        pinned: canvas.pinned,
      });
      if (uiBridge && presence && (action === 'created' || action === 'updated')) {
        const presenceAction = action === 'created' ? 'canvas_create' : 'canvas_update';
        const label = canvas.title || canvas.summary || (action === 'created' ? '创建画布' : '更新画布');
        for (const userId of uiBridge.onlineUserIds()) {
          if (!mailbox.canRead(userId, canvas.channel)) continue;
          uiBridge.emitPresence(userId, {
            agent: presence.agent,
            role: presence.role,
            channel_id: canvas.channel,
            state: 'generating',
            phase: 'generating',
            action: presenceAction,
            target: 'canvas',
            canvas_id: canvas.id,
            rev: canvas.current_version,
            label,
            at: presence.at,
          });
        }
      }
    };
    if (!emitCanvas && !(uiBridge && presence && (action === 'created' || action === 'updated'))) return;
    if (afterCommit) afterCommit(notify);
    else notify();
  }

  function resolveUserChannel(caller: string, project: string | undefined, channel: string | undefined, requireProject: boolean) {
    if (requireProject && !project) throw new CmdError('INVALID_ARGUMENTS', '用户创建画布须指定 project 和 channel');
    if (!channel) throw new CmdError('INVALID_ARGUMENTS', '须指定 channel');
    const found = store.getChannel(channel);
    if (!found || (project !== undefined && found.project !== project)) {
      throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${channel}`);
    }
    if (!mailbox.canRead(caller, found.id)) {
      throw new CmdError('FORBIDDEN', '无权访问该频道');
    }
    return { project: found.project, channel: found.id };
  }

  function assertCanvasAccess(caller: string, existing: CanvasDetail | null, actionLabel: string): CanvasDetail {
    if (!existing) throw new CmdError('NOT_FOUND', '画布不存在');
    const cv = parseCanvas(caller);
    if (cv) {
      if (existing.project !== cv.project || existing.channel !== cv.channel) {
        throw new CmdError('FORBIDDEN', `只能${actionLabel}当前所在频道的画布`);
      }
      return existing;
    }
    const me = callerOf(store, caller);
    if (me === 'user') {
      const ch = store.getChannel(existing.channel);
      if (!ch || ch.project !== existing.project || !mailbox.canRead(caller, ch.id)) {
        throw new CmdError('FORBIDDEN', `无权${actionLabel}该画布`);
      }
      return existing;
    }
    if (existing.project !== me.project || existing.channel !== me.channel) {
      throw new CmdError('FORBIDDEN', `只能${actionLabel}当前所在频道的画布`);
    }
    return existing;
  }

  register({
    name: 'canvas.create',
    transactional: true,
    description: '在当前频道创建交互式沙盒画布（HTML/CSS/JS 或 SVG）并生成 v1 版本。Agent 自动绑定自身所在频道（忽略外部 project/channel）；user 须指定 project 和 channel。',
    schema: z.strictObject({
      project: text.optional(),
      channel: text.optional(),
      title: z.string(),
      kind: canvasKindSchema.default('html'),
      summary: z.string().optional(),
      html: z.string(),
      data_sources: z.array(dataSourceSchema).max(CANVAS_DATA_SOURCES.length).optional(),
    }),
    roles: ['main', 'worker', 'user'],
    risk: 'internal',
    execute({ project, channel, title, kind, summary, html, data_sources }, { caller, afterCommit }) {
      const me = callerOf(store, caller);
      const scope = me === 'user'
        ? resolveUserChannel(caller, project, channel, true)
        : { project: me.project, channel: me.channel };
      if (store.getChannel(scope.channel)?.archived_at !== null) {
        throw new CmdError('CONFLICT', '频道已归档，无法创建画布');
      }
      const cleanTitle = validateTitle(title);
      const cleanSummary = validateSummary(summary);
      const cleanHtml = validateHtml(html);
      const cleanSources = normalizeDataSources(data_sources) ?? [];
      const at = now().toISOString();
      const canvas = store.createCanvas({
        project: scope.project,
        channel: scope.channel,
        title: cleanTitle,
        kind,
        summary: cleanSummary,
        html: cleanHtml,
        dataSources: cleanSources,
        createdBy: caller,
        now: at,
      });
      notifyCanvas(
        canvas,
        'created',
        afterCommit,
        me !== 'user' ? { agent: caller, role: me.role, at } : undefined,
      );
      return { canvas };
    },
  });

  register({
    name: 'canvas.update',
    transactional: true,
    description: '更新指定画布内容，自动递增版本号并切换当前生效版本。仅允许操作调用者所在频道的画布。',
    schema: z.strictObject({
      canvas_id: canvasIdSchema,
      title: z.string().optional(),
      summary: z.string().optional(),
      html: z.string(),
      data_sources: z.array(dataSourceSchema).max(CANVAS_DATA_SOURCES.length).optional(),
    }),
    roles: ['main', 'worker', 'user'],
    risk: 'internal',
    execute({ canvas_id, title, summary, html, data_sources }, { caller, afterCommit }) {
      const existing = assertCanvasAccess(caller, store.getCanvas(canvas_id), '更新');
      if (store.getChannel(existing.channel)?.archived_at !== null) {
        throw new CmdError('CONFLICT', '频道已归档，画布仅可只读查看');
      }
      const me = parseCanvas(caller) ? null : callerOf(store, caller);
      const cleanTitle = title !== undefined ? validateTitle(title) : undefined;
      const cleanSummary = validateSummary(summary);
      const cleanHtml = validateHtml(html);
      const cleanSources = normalizeDataSources(data_sources);
      const at = now().toISOString();
      const updated = store.updateCanvas({
        canvasId: existing.id,
        project: existing.project,
        channel: existing.channel,
        title: cleanTitle,
        summary: cleanSummary,
        html: cleanHtml,
        dataSources: cleanSources,
        createdBy: caller,
        now: at,
      });
      if (!updated) throw new CmdError('NOT_FOUND', '画布不存在');
      notifyCanvas(
        updated,
        'updated',
        afterCommit,
        me && me !== 'user' ? { agent: caller, role: me.role, at } : undefined,
      );
      return { canvas: updated };
    },
  });

  register({
    name: 'canvas.list',
    description: '列出当前频道的沙盒画布摘要列表（按更新时间倒序，不含 html 正文）。Agent 自动查所在频道；user 可传 channel 查单频道，或传 project 与 pinned_only: true 查项目下已固定画布。',
    schema: z.strictObject({
      project: text.optional(),
      channel: text.optional(),
      pinned_only: z.boolean().optional(),
    }),
    roles: ['main', 'worker', 'user'],
    risk: 'read',
    execute({ project, channel, pinned_only = false }, { caller }) {
      const cv = parseCanvas(caller);
      if (cv) {
        if ((project !== undefined && project !== cv.project) || (channel !== undefined && channel !== cv.channel)) {
          throw new CmdError('FORBIDDEN', '画布调用不能访问其他项目或频道');
        }
        const raw = store.listCanvases(cv.project, cv.channel);
        const canvases = pinned_only ? raw.filter(c => c.pinned) : raw;
        return { project: cv.project, channel: cv.channel, canvases };
      }
      const me = callerOf(store, caller);
      if (me === 'user' && !channel && project && pinned_only) {
        if (!store.getProject(project) || !store.canUserSeeProject(caller, project)) {
          throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${project}`);
        }
        const canvases = store.listPinnedCanvases(project).filter(c => mailbox.canRead(caller, c.channel));
        return { project, channel: null, canvases };
      }
      const scope = me === 'user'
        ? resolveUserChannel(caller, project, channel, false)
        : { project: me.project, channel: me.channel };
      const raw = store.listCanvases(scope.project, scope.channel);
      const canvases = pinned_only ? raw.filter(c => c.pinned) : raw;
      return { project: scope.project, channel: scope.channel, canvases };
    },
  });

  register({
    name: 'canvas.get',
    description: '获取指定画布的元数据、全量版本列表及可选的 html 正文（默认包含，传 include_html: false 可省略正文）。',
    schema: z.strictObject({
      canvas_id: canvasIdSchema,
      version: z.int().positive().optional(),
      include_html: z.boolean().default(true),
    }),
    roles: ['main', 'worker', 'user'],
    risk: 'read',
    execute({ canvas_id, version, include_html }, { caller }) {
      const base = assertCanvasAccess(caller, store.getCanvas(canvas_id), '读取');
      const target = version === undefined ? base : store.getCanvas(canvas_id, version);
      if (!target) throw new CmdError('NOT_FOUND', `画布版本不存在：v${version}`);
      return { canvas: include_html ? target : omitCanvasHtml(target) };
    },
  });

  register({
    name: 'canvas.rollback',
    transactional: true,
    description: '将画布切换/回滚到指定历史版本（不删除任何历史版本，支持随时前后切换）。仅限已登录用户执行。',
    schema: z.strictObject({
      canvas_id: canvasIdSchema,
      version: z.int().positive(),
    }),
    roles: ['user'],
    risk: 'internal',
    execute({ canvas_id, version }, { caller, afterCommit }) {
      const existing = assertCanvasAccess(caller, store.getCanvas(canvas_id), '回滚');
      if (store.getChannel(existing.channel)?.archived_at !== null) {
        throw new CmdError('CONFLICT', '频道已归档，画布仅可只读查看');
      }
      const result = store.rollbackCanvas({
        canvasId: existing.id,
        project: existing.project,
        channel: existing.channel,
        version,
        now: now().toISOString(),
      });
      if (!result) throw new CmdError('NOT_FOUND', `画布版本不存在：v${version}`);
      if (result.changed) {
        notifyCanvas(result.canvas, 'rolled_back', afterCommit);
      }
      return { canvas: result.canvas, changed: result.changed };
    },
  });

  register({
    name: 'canvas.pin',
    transactional: true,
    description: '固定或取消固定指定画布到所属项目侧边栏（Gen UI 个人微应用）。仅限有权访问该频道的用户或项目内授权角色，禁止沙盒画布自身调用。',
    schema: z.strictObject({ canvas_id: canvasIdSchema, pinned: z.boolean() }),
    roles: ['user', 'main'],
    risk: 'internal',
    execute({ canvas_id, pinned }, { caller, afterCommit }) {
      if (parseCanvas(caller)) {
        throw new CmdError('FORBIDDEN', '画布调用不能修改固定状态');
      }
      const existing = assertCanvasAccess(caller, store.getCanvas(canvas_id), pinned ? '固定' : '取消固定');
      if (store.getChannel(existing.channel)?.archived_at !== null) {
        throw new CmdError('CONFLICT', '频道已归档，画布仅可只读查看');
      }
      const result = store.pinCanvas({
        canvasId: existing.id,
        project: existing.project,
        channel: existing.channel,
        pinned,
        now: now().toISOString(),
      });
      if (!result) throw new CmdError('NOT_FOUND', '画布不存在');
      if (result.changed) {
        notifyCanvas(result.canvas, pinned ? 'pinned' : 'unpinned', afterCommit);
      }
      return { canvas: result.canvas, changed: result.changed };
    },
  });

  register({
    name: 'canvas.grant_list',
    description: '列出当前用户在指定画布上的动态授权记录（默认只返回当前生效的版本授权）。仅限已登录用户执行。',
    schema: z.strictObject({
      canvas_id: canvasIdSchema,
      active_only: z.boolean().default(true),
      version: z.int().positive().optional(),
    }),
    roles: ['user'],
    risk: 'read',
    execute({ canvas_id, active_only, version }, { caller }) {
      return listUserCanvasGrants(store, mailbox, { userId: caller, canvasId: canvas_id, activeOnly: active_only, version });
    },
  });

  register({
    name: 'canvas.grant_revoke',
    transactional: true,
    description: '撤销当前用户在画布上签发的指定动态授权。仅限已登录用户执行。',
    schema: z.strictObject({
      grant_id: text.max(80),
    }),
    roles: ['user'],
    risk: 'internal',
    execute({ grant_id }, { caller }) {
      return { grant: revokeUserCanvasGrant(store, mailbox, { userId: caller, grantId: grant_id, now: now().toISOString() }) };
    },
  });
}

export interface CanvasDirectPolicy {
  exists: boolean;
  risk?: Risk;
  ownerOnly?: boolean;
  hostOnly?: boolean;
  canvasReadable?: boolean;
  enabled: (caller: string, host?: string) => boolean;
}

export interface CanvasDirectCallInput {
  userId: string;
  canvasId: string;
  version?: number;
  requestId?: string;
  mode: 'single' | 'batch';
  cmd?: string;
  args?: Record<string, unknown>;
  items?: ReadonlyArray<{ id: string; cmd: string; args?: Record<string, unknown> }>;
  waitForApproval?: boolean;
  signal?: AbortSignal;
}

export interface CanvasDirectResponse {
  status: number;
  body: Record<string, unknown>;
}

interface PreparedCanvasItem {
  id: string;
  cmd: string;
  lockedArgs: Record<string, unknown>;
  target: string;
  risk: Risk;
  argsHash: string;
  auth: 'read' | 'canvas_version' | 'once_candidate' | 'needs_approval';
  grantId?: string;
}

interface PendingCanvasApproval {
  id: string;
  userId: string;
  project: string;
  channel: string;
  canvasId: string;
  canvasVersion: number;
  canvasTitle: string;
  messageId?: number;
  hasExternal: boolean;
  mode: 'waiting' | 'non_blocking';
  items: ReadonlyArray<{ id: string; cmd: string; target: string; risk: Risk; argsHash: string }>;
  decided: boolean;
  resolve?: (decision: 'once' | 'canvas_version' | 'reject') => void;
}

function assertNoScopeOverride(args: Record<string, unknown>, project: string, channel: string): void {
  for (const key of ['project', 'project_id'] as const) {
    if (args[key] !== undefined && args[key] !== project) {
      throw new CmdError('FORBIDDEN', '画布调用禁止覆盖所属项目');
    }
  }
  for (const key of ['channel', 'channel_id'] as const) {
    if (args[key] !== undefined && args[key] !== channel) {
      throw new CmdError('FORBIDDEN', '画布调用禁止覆盖所属频道');
    }
  }
}

function lockCanvasArgs(store: Store, cmd: string, rawArgs: Record<string, unknown>, canvas: CanvasDetail): Record<string, unknown> {
  assertNoScopeOverride(rawArgs, canvas.project, canvas.channel);
  const args: Record<string, unknown> = { ...rawArgs };
  if (cmd === 'artifact.list' || cmd === 'artifact.get') {
    args.project = canvas.project;
  } else if (cmd === 'canvas.list') {
    args.project = canvas.project;
    args.channel = canvas.channel;
  } else if (cmd === 'canvas.get') {
    const targetId = typeof args.canvas_id === 'string' ? args.canvas_id : '';
    const targetCanvas = targetId ? store.getCanvas(targetId) : null;
    if (targetCanvas && (targetCanvas.project !== canvas.project || targetCanvas.channel !== canvas.channel)) {
      throw new CmdError('FORBIDDEN', '画布调用禁止读取其他频道的画布');
    }
  } else if (cmd === 'schedule.list' || cmd === 'schedule.get' || cmd === 'schedule.delete' || cmd === 'schedule.run_now') {
    args.project_id = canvas.project;
    if (cmd !== 'schedule.list' && typeof args.id === 'string') {
      const sch = store.schedules.get(args.id);
      if (sch && (sch.project_id !== canvas.project || sch.channel_id !== canvas.channel)) {
        throw new CmdError('FORBIDDEN', '画布调用禁止操作其他项目或频道的计划');
      }
    }
  } else if (cmd === 'schedule.create') {
    args.project_id = canvas.project;
    args.channel_id = canvas.channel;
  } else if (cmd === 'schedule.update') {
    args.project_id = canvas.project;
    if (typeof args.id === 'string') {
      const sch = store.schedules.get(args.id);
      if (sch && (sch.project_id !== canvas.project || sch.channel_id !== canvas.channel)) {
        throw new CmdError('FORBIDDEN', '画布调用禁止操作其他项目或频道的计划');
      }
    }
  }
  return args;
}

function targetOfCanvasArgs(args: Record<string, unknown>): string {
  const host = typeof args.host === 'string' ? args.host.trim() : '';
  return host ? `app:${host}` : '';
}

function buildCanvasApprovalCard(pending: PendingCanvasApproval): UiSpec {
  const itemLines = pending.items.map(it => (it.target ? `${it.cmd} (${it.target})` : it.cmd));
  const summaryBody = pending.items.length === 1
    ? `画布「${pending.canvasTitle}」(v${pending.canvasVersion}) 请求执行：${itemLines[0]}`
    : `画布「${pending.canvasTitle}」(v${pending.canvasVersion}) 请求批量执行 ${pending.items.length} 项操作：${itemLines.join('、')}`;
  const actions: Array<{
    id: string;
    label: string;
    style?: 'primary' | 'default' | 'danger';
    exec: { cmd: 'canvas.approve'; args: { approval_id: string; decision: 'once' | 'canvas_version' | 'reject' } };
  }> = [
    {
      id: 'once',
      label: '本次允许',
      style: 'primary',
      exec: { cmd: 'canvas.approve', args: { approval_id: pending.id, decision: 'once' } },
    },
  ];
  if (!pending.hasExternal) {
    actions.push({
      id: 'canvas_version',
      label: '此版本允许',
      style: 'default',
      exec: { cmd: 'canvas.approve', args: { approval_id: pending.id, decision: 'canvas_version' } },
    });
  }
  actions.push({
    id: 'reject',
    label: '拒绝',
    style: 'danger',
    exec: { cmd: 'canvas.approve', args: { approval_id: pending.id, decision: 'reject' } },
  });
  return {
    version: 1,
    _exec_user: pending.userId,
    blocks: [
      {
        type: 'card',
        title: '画布授权确认',
        blocks: [
          { type: 'text', content: summaryBody },
          { type: 'actions', items: actions },
        ],
      },
    ],
  };
}

export function createCanvasDirect({
  store,
  mailbox,
  policyOf,
  executeCmd,
  now = () => new Date(),
  approvalTimeoutMs = CANVAS_APPROVAL_TIMEOUT_MS,
}: {
  store: Store;
  mailbox: Pick<Mailbox, 'canRead' | 'publishMessage'>;
  policyOf: (name: string) => CanvasDirectPolicy;
  executeCmd: (
    request: { name: string; arguments: Record<string, unknown>; request_id?: string },
    caller: string,
    signal: AbortSignal | undefined,
    scope: CatalogScope,
  ) => Promise<ExecuteResult>;
  now?: () => Date;
  approvalTimeoutMs?: number;
}) {
  const inFlightByCanvas = new Map<string, number>();
  const pendingApprovals = new Map<string, PendingCanvasApproval>();

  function registerApprovalCmd(register: Register) {
    register({
      name: 'canvas.approve',
      transactional: true,
      description: '由频道交互卡片触发的画布直调授权审批处理命令。仅限已登录用户执行。',
      schema: z.strictObject({
        approval_id: text.max(80),
        decision: z.enum(['once', 'canvas_version', 'reject']),
      }),
      roles: ['user'],
      risk: 'internal',
      execute({ approval_id, decision }, { caller, afterCommit, fromUiRespond, uiRespondChannel, uiRespondMessageId }) {
        if (fromUiRespond !== true) {
          throw new CmdError('FORBIDDEN', '画布授权确认只能通过频道审批卡片触发');
        }
        const pending = pendingApprovals.get(approval_id);
        if (!pending || pending.decided) {
          throw new CmdError('CONFLICT', '该画布授权请求已处理或已失效');
        }
        if (pending.userId !== caller) {
          throw new CmdError('FORBIDDEN', '只能处理属于当前用户的画布授权请求');
        }
        if (!mailbox.canRead(caller, pending.channel)) {
          throw new CmdError('FORBIDDEN', '无权访问该画布所属频道');
        }
        if (uiRespondChannel !== pending.channel || pending.messageId === undefined || uiRespondMessageId !== pending.messageId) {
          throw new CmdError('FORBIDDEN', '画布授权确认消息与审批请求不匹配');
        }
        if (decision === 'canvas_version' && pending.hasExternal) {
          throw new CmdError('FORBIDDEN', 'external 风险命令仅允许单次授权（once）');
        }
        pending.decided = true;
        pendingApprovals.delete(approval_id);
        const at = now().toISOString();
        if (pending.mode === 'non_blocking' && decision !== 'reject') {
          persistApprovedCanvasGrants(store, {
            userId: pending.userId,
            project: pending.project,
            channel: pending.channel,
            canvasId: pending.canvasId,
            canvasVersion: pending.canvasVersion,
            decision,
            items: pending.items,
            usedAt: null,
            now: at,
          });
        }
        if (pending.resolve) {
          const resolve = pending.resolve;
          if (afterCommit) afterCommit(() => resolve(decision));
          else resolve(decision);
        }
        const label = decision === 'reject' ? '已拒绝画布调用请求' : decision === 'canvas_version' ? '已允许画布此版本调用' : '已允许画布本次调用';
        return { approval_id, decision, summary: label };
      },
    });
  }

  async function call(input: CanvasDirectCallInput): Promise<CanvasDirectResponse> {
    const rawItems = input.mode === 'batch'
      ? (input.items ?? [])
      : [{ id: 'single', cmd: input.cmd ?? '', args: input.args ?? {} }];
    if (!rawItems.length || rawItems.length > CANVAS_BATCH_MAX) {
      return { status: 400, body: { ok: false, error: { code: 'INVALID_ARGUMENTS', message: `每次须包含 1 至 ${CANVAS_BATCH_MAX} 条命令` } } };
    }
    const seenIds = new Set<string>();
    for (const item of rawItems) {
      if (!item.id?.trim() || !item.cmd?.trim()) {
        return { status: 400, body: { ok: false, error: { code: 'INVALID_ARGUMENTS', message: '每项须提供有效的 id 与 cmd' } } };
      }
      if (seenIds.has(item.id)) {
        return { status: 400, body: { ok: false, error: { code: 'INVALID_ARGUMENTS', message: `批量调用存在重复 id：${item.id}` } } };
      }
      seenIds.add(item.id);
    }

    const activeCount = inFlightByCanvas.get(input.canvasId) ?? 0;
    if (activeCount >= CANVAS_MAX_CONCURRENCY) {
      return {
        status: 429,
        body: { ok: false, error: { code: 'CONCURRENCY_LIMIT', message: `单画布并发请求数已达上限（${CANVAS_MAX_CONCURRENCY}）` } },
      };
    }
    inFlightByCanvas.set(input.canvasId, activeCount + 1);

    try {
      const waitForApproval = input.waitForApproval !== false;
      // 阶段 1（事务内）：校验画布归属、命令白名单/永久禁止名单、防项目/频道越权、原子校验或消费 once grant / 签出待审批卡。
      let phase1:
        | { status: 'authorized'; canvas: CanvasDetail; callerStr: string; items: PreparedCanvasItem[] }
        | { status: 'pending'; canvas: CanvasDetail; callerStr: string; items: PreparedCanvasItem[]; pending: PendingCanvasApproval; messageRow: ReturnType<Store['insert']> };
      try {
        phase1 = store.transaction(() => {
          const base = store.getCanvas(input.canvasId);
          if (!base) throw new CmdError('NOT_FOUND', '画布不存在');
          if (!mailbox.canRead(input.userId, base.channel)) {
            throw new CmdError('FORBIDDEN', '无权访问该画布');
          }
          const canvas = input.version === undefined ? base : store.getCanvas(input.canvasId, input.version);
          if (!canvas) throw new CmdError('NOT_FOUND', '画布版本不存在');
          const callerStr = canvasCaller(canvas.id, canvas.project, canvas.channel);
          const at = now().toISOString();
          const callerIsOwner = store.isOwner(input.userId);
          const memberUserId = callerIsOwner ? null : (userAccountOf(input.userId) ?? null);

          const prepared: PreparedCanvasItem[] = [];
          const claimedOnceIds = new Set<string>();
          for (const raw of rawItems) {
            const cmdName = raw.cmd.trim();
            const policy = policyOf(cmdName);
            if (isCanvasPermanentlyDenied(cmdName, policy)) {
              throw new CmdError('FORBIDDEN', `命令 ${cmdName} 禁止通过画布直调`);
            }
            if (!policy.exists || !policy.risk) {
              throw new CmdError('NOT_FOUND', `未知命令：${cmdName}`);
            }
            if (!callerIsOwner && policy.ownerOnly === true) {
              throw new CmdError('FORBIDDEN', `命令 ${cmdName} 仅限管理员执行`);
            }
            const lockedArgs = lockCanvasArgs(store, cmdName, raw.args ?? {}, canvas);
            const host = typeof lockedArgs.host === 'string' ? lockedArgs.host : undefined;
            if (!policy.enabled(callerStr, host)) {
              throw new CmdError('CMD_DISABLED', `命令 ${cmdName} 在当前频道未启用`);
            }
            const target = targetOfCanvasArgs(lockedArgs);
            const argsHash = canonicalArgsHash(lockedArgs);
            if (!callerIsOwner) {
              const matchedMemberRule = store.matchRule(canvas.project, cmdName, target || null, {
                granteeType: 'member',
                userId: memberUserId,
                channelId: canvas.channel,
                app: appOfCmd(cmdName, target || null),
                isReadOnly: policy.risk === 'read',
                nowIso: at,
              });
              if (!matchedMemberRule) {
                throw new CmdError('PERMISSION_DENIED', `需要管理员授权才能通过画布执行 ${cmdName}`, { can_request: true });
              }
              store.touchRule(matchedMemberRule.id, at);
            }
            if (isCanvasReadWhitelisted(cmdName, policy)) {
              prepared.push({ id: raw.id, cmd: cmdName, lockedArgs, target, risk: policy.risk, argsHash, auth: 'read' });
              continue;
            }
            if (policy.risk !== 'external') {
              const verGrant = store.findActiveCanvasVersionGrant({
                userId: input.userId,
                project: canvas.project,
                channel: canvas.channel,
                canvasId: canvas.id,
                canvasVersion: canvas.version,
                cmd: cmdName,
                target,
              });
              if (verGrant) {
                prepared.push({ id: raw.id, cmd: cmdName, lockedArgs, target, risk: policy.risk, argsHash, auth: 'canvas_version', grantId: verGrant.id });
                continue;
              }
            }
            const onceGrant = store.findUnusedOnceCanvasGrant({
              userId: input.userId,
              project: canvas.project,
              channel: canvas.channel,
              canvasId: canvas.id,
              canvasVersion: canvas.version,
              cmd: cmdName,
              target,
              argsHash,
              excludeIds: claimedOnceIds,
            });
            if (onceGrant) {
              claimedOnceIds.add(onceGrant.id);
              prepared.push({ id: raw.id, cmd: cmdName, lockedArgs, target, risk: policy.risk, argsHash, auth: 'once_candidate', grantId: onceGrant.id });
              continue;
            }
            prepared.push({ id: raw.id, cmd: cmdName, lockedArgs, target, risk: policy.risk, argsHash, auth: 'needs_approval' });
          }

          // 若所有项均已具备有效授权，则原子消费 once 授权（任一并发落空抛 CONFLICT 回滚整个事务）。
          const allAuthorized = prepared.every(item => item.auth !== 'needs_approval');
          if (allAuthorized) {
            for (const item of prepared) {
              if (item.auth === 'once_candidate') {
                if (!item.grantId || !store.consumeOnceCanvasGrantById(item.grantId, at)) {
                  throw new CmdError('CONFLICT', '单次授权已被使用或失效，请重新确认');
                }
              }
            }
            return { status: 'authorized' as const, canvas, callerStr, items: prepared };
          }

          const needItems = prepared.filter(item => item.auth === 'needs_approval');
          const approvalId = `cvap_${randomBytes(8).toString('hex')}`;
          const pending: PendingCanvasApproval = {
            id: approvalId,
            userId: input.userId,
            project: canvas.project,
            channel: canvas.channel,
            canvasId: canvas.id,
            canvasVersion: canvas.version,
            canvasTitle: canvas.title,
            hasExternal: needItems.some(item => item.risk === 'external'),
            mode: waitForApproval ? 'waiting' : 'non_blocking',
            items: needItems.map(item => ({ id: item.id, cmd: item.cmd, target: item.target, risk: item.risk, argsHash: item.argsHash })),
            decided: false,
          };
          const card = buildCanvasApprovalCard(pending);
          const messageRow = store.insert({
            project: canvas.project,
            channel: canvas.channel,
            from: 'daemon',
            to: agentAddress('main', canvas.channel),
            kind: 'message',
            body: `画布「${canvas.title}」(v${canvas.version}) 请求授权执行 ${needItems.map(i => i.cmd).join('、')}`,
            status: 'done',
            request_id: null,
            chain_id: randomUUID(),
            hops: 0,
            created_at: at,
            origin: 'system',
            reply_to: null,
            attachments: null,
            ui: card,
          });
          pending.messageId = messageRow.id;
          pendingApprovals.set(approvalId, pending);
          return { status: 'pending' as const, canvas, callerStr, items: prepared, pending, messageRow };
        });
      } catch (e) {
        if (e instanceof CmdError) {
          const status = e.code === 'NOT_FOUND' ? 404
            : e.code === 'FORBIDDEN' || e.code === 'PERMISSION_DENIED' || e.code === 'CMD_DISABLED' ? 403
            : e.code === 'CONFLICT' ? 409 : 400;
          return {
            status,
            body: {
              ok: false,
              error: {
                code: e.code,
                message: e.message,
                ...(e.can_request !== undefined ? { can_request: e.can_request } : {}),
              },
            },
          };
        }
        throw e;
      }

      let approvedDecision: 'once' | 'canvas_version' | null = null;
      if (phase1.status === 'pending') {
        mailbox.publishMessage(phase1.messageRow);
        if (!waitForApproval) {
          return {
            status: 202,
            body: {
              ok: false,
              pending_approval: {
                approval_id: phase1.pending.id,
                message_id: phase1.messageRow.id,
                has_external: phase1.pending.hasExternal,
                items: phase1.pending.items.map(({ id, cmd, target, risk }) => ({ id, cmd, target, risk })),
              },
            },
          };
        }
        const decision = await new Promise<'once' | 'canvas_version' | 'reject' | 'timeout'>(resolve => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const cleanup = () => {
            if (timer !== undefined) {
              clearTimeout(timer);
              timer = undefined;
            }
            input.signal?.removeEventListener('abort', onAbort);
          };
          const onAbort = () => {
            if (!phase1.pending.decided) {
              phase1.pending.decided = true;
              pendingApprovals.delete(phase1.pending.id);
              cleanup();
              resolve('reject');
            }
          };
          if (input.signal?.aborted) {
            onAbort();
            return;
          }
          input.signal?.addEventListener('abort', onAbort, { once: true });
          if (approvalTimeoutMs > 0) {
            timer = setTimeout(() => {
              if (!phase1.pending.decided) {
                phase1.pending.decided = true;
                pendingApprovals.delete(phase1.pending.id);
                cleanup();
                resolve('timeout');
              }
            }, approvalTimeoutMs);
            timer.unref?.();
          }
          phase1.pending.resolve = d => {
            cleanup();
            resolve(d);
          };
        });
        if (decision === 'timeout') {
          return { status: 408, body: { ok: false, error: { code: 'TIMEOUT', message: '等待画布授权确认超时' } } };
        }
        if (decision === 'reject') {
          return { status: 403, body: { ok: false, error: { code: 'FORBIDDEN', message: '用户已拒绝画布调用请求' } } };
        }
        approvedDecision = decision;

        // 恢复执行前短事务重验频道权限、版本授权未撤销，并原子消费混合批次中的 once_candidate，防双花/重放。
        try {
          store.transaction(() => {
            if (!mailbox.canRead(input.userId, phase1.canvas.channel)) {
              throw new CmdError('FORBIDDEN', '无权访问该画布');
            }
            const recheckAt = now().toISOString();
            const recheckIsOwner = store.isOwner(input.userId);
            const recheckMemberId = recheckIsOwner ? null : (userAccountOf(input.userId) ?? null);
            for (const item of phase1.items) {
              if (!recheckIsOwner) {
                const itemPolicy = policyOf(item.cmd);
                if (itemPolicy.ownerOnly === true) {
                  throw new CmdError('FORBIDDEN', `命令 ${item.cmd} 仅限管理员执行`);
                }
                const matchedGrant = store.matchRule(phase1.canvas.project, item.cmd, item.target || null, {
                  granteeType: 'member',
                  userId: recheckMemberId,
                  channelId: phase1.canvas.channel,
                  app: appOfCmd(item.cmd, item.target || null),
                  isReadOnly: item.risk === 'read',
                  nowIso: recheckAt,
                });
                if (!matchedGrant) {
                  throw new CmdError('PERMISSION_DENIED', `需要管理员授权才能通过画布执行 ${item.cmd}`, { can_request: true });
                }
              }
              if (item.auth === 'canvas_version') {
                const grant = item.grantId ? store.getCanvasGrant(item.grantId) : null;
                if (!grant || grant.revoked_at !== null) {
                  throw new CmdError('CONFLICT', '画布版本授权已撤销，请重新确认');
                }
              } else if (item.auth === 'once_candidate') {
                if (!item.grantId || !store.consumeOnceCanvasGrantById(item.grantId, recheckAt)) {
                  throw new CmdError('CONFLICT', '单次授权已被使用或失效，请重新确认');
                }
              }
            }
          });
        } catch (e) {
          if (e instanceof CmdError) {
            const status = e.code === 'FORBIDDEN' || e.code === 'PERMISSION_DENIED' ? 403 : e.code === 'CONFLICT' ? 409 : 400;
            return {
              status,
              body: {
                ok: false,
                error: {
                  code: e.code,
                  message: e.message,
                  ...(e.can_request !== undefined ? { can_request: e.can_request } : {}),
                },
              },
            };
          }
          throw e;
        }
      }

      // 阶段 2（事务外）：异步执行实际命令，严禁持有 SQLite 事务。
      const { canvas, callerStr, items } = phase1;
      const canvasScope: CatalogScope = {
        allows: name => !isCanvasPermanentlyDenied(name, policyOf(name)),
        enabled: name => policyOf(name).enabled(callerStr),
      };
      const execResults: Array<{ item: PreparedCanvasItem; outcome: ExecuteResult }> = [];
      for (const item of items) {
        const reqId = input.requestId
          ? (input.mode === 'batch' ? `${input.requestId}:${item.id}` : input.requestId)
          : undefined;
        const outcome = await executeCmd(
          { name: item.cmd, arguments: item.lockedArgs, request_id: reqId },
          callerStr,
          input.signal,
          canvasScope,
        );
        execResults.push({ item, outcome });
      }

      // 阶段 3（事务内）：按需落库已批准的 canvas_version 授权或审计用 once 授权。
      if (approvedDecision !== null) {
        const at = now().toISOString();
        const approvedItems = execResults.filter(({ item }) => item.auth === 'needs_approval').map(({ item }) => item);
        store.transaction(() => {
          persistApprovedCanvasGrants(store, {
            userId: input.userId,
            project: canvas.project,
            channel: canvas.channel,
            canvasId: canvas.id,
            canvasVersion: canvas.version,
            decision: approvedDecision,
            items: approvedItems,
            usedAt: at,
            now: at,
          });
        });
      }

      if (input.mode === 'single') {
        const { outcome } = execResults[0];
        if ('error' in outcome) {
          const status = outcome.error.code === 'NOT_FOUND' ? 404
            : outcome.error.code === 'FORBIDDEN' || outcome.error.code === 'CMD_DISABLED' ? 403
            : outcome.error.code === 'CONFLICT' ? 409
            : outcome.error.code === 'INVALID_ARGUMENTS' ? 400 : 500;
          return { status, body: { ok: false, error: outcome.error } };
        }
        return { status: 200, body: { ok: true, data: outcome.result } };
      }

      return {
        status: 200,
        body: {
          ok: true,
          results: execResults.map(({ item, outcome }) => ('error' in outcome
            ? { id: item.id, cmd: item.cmd, ok: false, error: outcome.error }
            : { id: item.id, cmd: item.cmd, ok: true, data: outcome.result })),
        },
      };
    } finally {
      const cur = (inFlightByCanvas.get(input.canvasId) ?? 1) - 1;
      if (cur <= 0) inFlightByCanvas.delete(input.canvasId);
      else inFlightByCanvas.set(input.canvasId, cur);
    }
  }

  return {
    registerApprovalCmd,
    call,
    listGrants(userId: string, canvasId: string, activeOnly = true, version?: number): CanvasGrant[] {
      return listUserCanvasGrants(store, mailbox, { userId, canvasId, activeOnly, version }).grants;
    },
    revokeGrant(userId: string, grantId: string): CanvasGrant {
      return revokeUserCanvasGrant(store, mailbox, { userId, grantId, now: now().toISOString() });
    },
  };
}
