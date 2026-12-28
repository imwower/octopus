// 系统 UI 共驾协议、千人千面 SystemUiSpec v1 校验、双向 /ws UI Bridge 与命令注册。见 docs/design.md 第 5.7 节。
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { callerOf, parseAgent, RESTRICTED_TRIGGERER, roleOf, userCaller } from './address.ts';
import { distributeEvent } from './events.ts';
import {
  assertNoPrototypePollution, checkBlockTreeLimits, parseWithCmdError, UI_EXEC_ALLOWLIST, UI_MAX_LONG,
  uiActionStyle, uiChartItemSchema, uiConfirmExec, uiFormFieldsSchema, uiKvItemSchema, uiMetricsItemSchema,
  uiMetricTone, uiString, uiTextBlockSchema, validateUiSpec,
  type UiActionItem, type UiActionStyle, type UiChartTone, type UiExec, type UiFormField, type UiMetricTone, type UiSpec, type UiTextTone,
} from './gen-ui.ts';
import type { Register } from './index.ts';
import type { Mailbox } from './mailbox.ts';
import type { Turns } from './runner.ts';
import type { Row, Store, UiVersion, UiVersionState } from './store.ts';

export const SYSTEM_UI_MAX_BYTES = 64 * 1024;
export const SYSTEM_UI_CUSTOM_CSS_MAX_BYTES = 12 * 1024;
export const SYSTEM_UI_SANDBOX_HTML_MAX_BYTES = 32 * 1024;
export const SYSTEM_UI_MAX_TOKENS = 64;
export const SYSTEM_UI_MAX_VIEWS = 8;
export const SYSTEM_UI_MAX_WIDGETS = 6;
export const SYSTEM_UI_MAX_PRESETS = 20;
export const SYSTEM_UI_MAX_SCOPE_ITEMS = 32;
export const SYSTEM_UI_MAX_DATA_SOURCES = 8;
export const SYSTEM_UI_MAX_VIEW_BLOCKS = 120;
export const SYSTEM_UI_MAX_VIEW_DEPTH = 6;
const MAX_LONG = UI_MAX_LONG;

const IDENT_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const TOKEN_KEY_RE = /^(?:--)?[a-z][a-z0-9-]{0,47}$/;
const TOKEN_VALUE_FORBIDDEN = /(@import\b|url\s*\(|(?:-webkit-)?image-set\s*\(|expression\s*\(|behavior\s*:|-moz-binding\s*:|<\/style|javascript\s*:|[;{}]|\/\*|\*\/|[\u0000-\u001f\u007f])/i;
const CUSTOM_CSS_FORBIDDEN = /(@import\b|(?:-webkit-)?image-set\s*\(|expression\s*\(|behavior\s*:|-moz-binding\s*:|<\/style|javascript\s*:|\u0000)/i;
const STRICT_CAP_ORIGIN_RE = /^https?:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:]+\])(?::[0-9]{1,5})?$/;
const SAFE_STATIC_MEDIA_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'bmp', 'woff', 'woff2', 'ttf', 'otf']);
const FORBIDDEN_MEDIA_EXT_RE = /\.(?:svgz?|html?|xhtml|xml|m?js|cjs|css|php|jsp)(?:$|[/?#])/i;
const PROTECTED_SELECTOR_RE = /(#copilot-dock\b|#copilot-layer\b|#copilot-spotlight\b|#copilot-aura\b|#copilot-live-pill\b|data-ui-escape|data-ui-host-safe)/i;
export const SYSTEM_UI_MAX_CAPABILITIES = 16;

export const SAFE_CLICK_KINDS = [
  'open_form',
  'switch_tab',
  'filter',
  'select_option',
  'view_detail',
  'expand',
  'close_panel',
] as const;
export type SafeClickKind = typeof SAFE_CLICK_KINDS[number];
const SAFE_CLICK_KIND_SET = new Set<string>(SAFE_CLICK_KINDS);
const SAFE_CLICK_ROLE_SET = new Set<string>(['tab', 'radio', 'option', 'switch']);
export const UI_ACT_FORM_MAX_STEPS = 20;
export const UI_ACT_WAIT_MAX_MS = 3000;

// 服务端拦截明显属于 human-only 或敏感密码的目标，要求由用户自行操作或改走 ui.confirm。
const SENSITIVE_TARGET_RE = /(password|passwd|pw[A-Z_.-]|secret|token|passphrase|private[-_.]?key|api[-_.]?key|sensitive|(?:^|[._-])key$)/i;
const HUMAN_ONLY_TARGET_RE = /(submit|delete|remove|publish|rollback|reset|approve|reject|confirm|password|credential|token|revoke|uninstall|logout|emergency|stop-all|human-only|schedules\.toggle|schedule[-_.]?(?:toggle|run|delete)|settings\.role\.(?:model|effort)|project\.auto_run$|project\.apps\.toggle|project\.skills\.toggle|project\.role\.(?:model|effort)|project\.channel\.(?:pin|archive|unarchive|rename_save)|channel\.settings\.member_add|settings\.users\.(?:disable|enable)|\.save$|\.is_owner$)/i;
// 服务端与前端共用的破坏性/提交类按钮文案黑名单（ZH/EN/JA）。
export const DESTRUCTIVE_CLICK_LABEL_RE = /(保存|提交|删除|移除|清空|确认|批准|同意|拒绝|发布|部署|重置|吊销|退出|撤销|停止|送信|削除|クリア|確認|承認|却下|公開|デプロイ|リセット|失効|ログアウト|\b(?:save|submit|delete|remove|clear|confirm|approve|reject|publish|deploy|reset|revoke|logout|sign\s*out|uninstall|stop)\b)/i;

export const HOST_PROTECTED_SELECTORS = [
  '#copilot-dock',
  '#copilot-layer',
  '#copilot-spotlight',
  '#copilot-aura',
  '#copilot-live-pill',
  '[data-ui-escape]',
  '[data-ui-host-safe]',
] as const;

export const UI_TARGET_REGISTRY = {
  routes: {
    '#channel': {
      safe_clicks: ['sidebar.new_channel', 'channel.activity', 'activity.close', 'activity.tab.*', 'activity.role.*', 'modal.cancel', 'modal.close'],
      modals: {
        newch: {
          trigger: 'sidebar.new_channel',
          fields: ['modal.newch.name'],
          confirm_target: 'modal.newch.submit',
        },
      },
    },
    '#approvals': {
      safe_clicks: ['nav.approvals', 'approvals.tab.pending', 'approvals.tab.rules', 'approvals.item.*', 'approvals.back'],
      human_only: ['approvals.once', 'approvals.grant_user', 'approvals.grant_channel', 'approvals.deny', 'approvals.rule_revoke'],
    },
    '#schedules': {
      safe_clicks: ['nav.schedules', 'schedules.item.*', 'schedules.run_toggle.*'],
      human_only: ['schedules.toggle.*'],
    },
    '#settings/general': {
      safe_clicks: ['nav.settings', 'settings.general', 'settings.theme.*'],
      fields: ['settings.lang'],
    },
    '#settings/roles': {
      safe_clicks: ['settings.roles', 'settings.role.toggle.*', 'settings.role.edit.*'],
      human_only: ['settings.role.model.*', 'settings.role.effort.*'],
    },
    '#settings/providers': {
      safe_clicks: ['settings.providers', 'settings.providers.add', 'settings.providers.add_empty', 'settings.providers.edit.*', 'modal.provider.select_all', 'modal.provider.select_none', 'modal.provider.add_model', 'modal.cancel', 'modal.close'],
      human_only: ['settings.providers.toggle.*', 'modal.provider.save', 'modal.provider.delete', 'modal.provider.delete_confirm'],
      modals: {
        provider: {
          trigger: 'settings.providers.add',
          fields: ['modal.provider.name', 'modal.provider.url', 'modal.provider.filter'],
          sensitive_fields: ['modal.provider.key'],
          confirm_target: 'modal.provider.save',
        },
      },
    },
    '#settings/apps': {
      safe_clicks: ['settings.apps', 'settings.apps.add', 'settings.apps.add_empty', 'settings.apps.edit', 'settings.apps.item.*', 'settings.apps.tab.*', 'modal.app.more', 'modal.app.step.*', 'modal.app.next', 'modal.cancel', 'modal.close'],
      fields: ['settings.apps.search', 'settings.apps.cmd_search', 'modal.app.name', 'modal.app.description', 'modal.app.connector', 'modal.app.credential', 'modal.app.config.*'],
      human_only: ['settings.apps.toggle', 'settings.apps.delete', 'modal.app.save'],
      modals: {
        app: {
          trigger: 'settings.apps.add',
          fields: ['modal.app.name', 'modal.app.description', 'modal.app.connector', 'modal.app.credential', 'modal.app.config.*'],
          confirm_target: 'modal.app.save',
        },
      },
    },
    '#project-settings': {
      safe_clicks: [
        'project.back',
        'project.auto_run.info',
        'project.tab.*',
        'project.channels.new',
        'project.channel.rename.*',
        'project.channel.rename_cancel',
        'project.apps.add',
        'project.apps.options.*',
        'project.resources.kind.*',
        'project.resources.more',
        'project.role.prompt_toggle.*',
        'project.role.prompt_edit.*',
        'project.role.models_toggle',
        'project.records.kind.*',
        'project.records.detail.*',
        'modal.newproj.tab.*',
        'channel.settings.tab.*',
        'channel.settings.back',
        'channel.settings.member_new',
        'channel.settings.member_grants.*',
        'channel.settings.request_grant',
        'channel.settings.request_grant.*',
        'csqcpg.preset.*',
        'csqcpg.toggle',
        'csmgpg.preset.*',
        'csmgpg.toggle',
        'modal.cancel',
        'modal.close',
      ],
      fields: [
        'project.channel.rename_input',
        'project.resources.search',
        'project.records.channel',
        'project.records.result',
        'modal.newproj.name',
        'modal.newproj.app.*',
        'modal.newproj.role.*.model',
        'modal.newproj.role.*.prompt',
        'modal.psvc.pick.*',
        'modal.project_options.*',
        'channel.settings.member_pick',
        'channel.settings.role.model.*',
        'channel.settings.role.effort.*',
        'channel.settings.qc.account',
        'channel.settings.qc.display_name',
        'channel.settings.rg.target',
        'channel.settings.rg.level',
        'channel.settings.rg.reason',
        'csqcpg.app.*',
        'csqcpg.special.channel_create',
        'csmgpg.app.*',
        'csmgpg.special.channel_create',
      ],
      human_only: [
        'project.auto_run',
        'project.delete',
        'project.channel.rename_save',
        'project.channel.pin.*',
        'project.channel.archive.*',
        'project.channel.unarchive.*',
        'project.apps.toggle.*',
        'project.apps.remove.*',
        'project.skills.toggle.*',
        'project.uicap.revoke.*',
        'project.role.model.*',
        'project.role.effort.*',
        'modal.newproj.submit',
        'modal.auto.confirm',
        'modal.scope_delete.confirm',
        'modal.psvc.submit',
        'modal.project_options.save',
        'channel.settings.save',
        'channel.settings.member_add',
        'channel.settings.member_remove.*',
        'channel.settings.qc.submit',
        'channel.settings.grants.save',
        'channel.settings.grants.revoke.*',
        'channel.settings.rg.submit',
      ],
      modals: {
        newproj: {
          fields: ['modal.newproj.name', 'modal.newproj.app.*', 'modal.newproj.role.*.model', 'modal.newproj.role.*.prompt'],
          confirm_target: 'modal.newproj.submit',
        },
        channel_settings: {
          fields: ['channel.settings.member_pick', 'channel.settings.role.model.*', 'channel.settings.role.effort.*', 'channel.settings.qc.account', 'channel.settings.qc.display_name'],
          sensitive_fields: ['channel.settings.qc.password'],
          confirm_target: 'channel.settings.save',
        },
      },
    },
    '#settings/users': {
      safe_clicks: [
        'settings.users',
        'settings.users.add',
        'settings.users.detail.*',
        'ucpg.preset.*',
        'ucpg.toggle',
        'udpg.preset.*',
        'udpg.toggle',
        'modal.cancel',
        'modal.close',
      ],
      fields: [
        'modal.user.account',
        'modal.user.display_name',
        'modal.user.allow_create_project',
        'modal.user_detail.display_name',
        'modal.user_detail.allow_create_project',
        'ucpg.app.*',
        'ucpg.special.channel_create',
        'udpg.app.*',
        'udpg.special.channel_create',
      ],
      human_only: [
        'settings.users.reset_pw.*',
        'settings.users.disable.*',
        'settings.users.enable.*',
        'modal.user.is_owner',
        'modal.user.create_submit',
        'modal.user_reset.submit',
        'modal.user_detail.is_owner',
        'modal.user_detail.revoke.*',
        'modal.user_detail.save',
      ],
      modals: {
        user_create: {
          trigger: 'settings.users.add',
          fields: ['modal.user.account', 'modal.user.display_name', 'modal.user.allow_create_project', 'ucpg.app.*', 'ucpg.special.channel_create'],
          sensitive_fields: ['modal.user.password'],
          confirm_target: 'modal.user.create_submit',
        },
        user_detail: {
          fields: ['modal.user_detail.display_name', 'modal.user_detail.allow_create_project', 'udpg.app.*', 'udpg.special.channel_create'],
          confirm_target: 'modal.user_detail.save',
        },
        user_reset: {
          fields: [],
          sensitive_fields: ['modal.user_reset.password', 'modal.user_reset.password_confirm'],
          confirm_target: 'modal.user_reset.submit',
        },
      },
    },
  },
} as const;

// 与 apps/web/kit.css 真实主题变量保持 1:1 一致。
export const HOST_THEME_TOKENS = [
  '--bg', '--surface', '--raised', '--knob', '--sunken', '--hover',
  '--line', '--line-strong',
  '--ink', '--muted', '--faint',
  '--accent', '--accent-text', '--accent-ink', '--accent-soft',
  '--ok', '--ok-soft',
  '--warn', '--warn-soft', '--warn-line',
  '--bad', '--bad-soft',
  '--me', '--me-ink', '--me-line',
  '--scrim', '--shadow', '--sans', '--mono', '--ring', '--lift', '--seg-lift',
  '--ctrl-h', '--ctrl-h-sm', '--r-sm', '--r-md', '--r-lg', '--t-fast', '--t-mid', '--ease',
] as const;

export const ALLOWED_SYSTEM_ROUTES = [
  '#channel',
  '#approvals',
  '#rules',
  '#schedules',
  '#project-settings',
  '#system',
  '#agents',
  '#logs',
  '#projects',
  '#roles',
  '#config',
  '#apps',
  '#connectors',
  '#credentials',
  '#accounts',
  '#about',
] as const;

export const ALLOWED_HIDDEN_SECTIONS = [
  'system.charts',
  'system.recent_logs',
  'channel.activity_drawer',
  'sidebar.schedules',
  'sidebar.approvals',
  'sidebar.projects',
] as const;

export const ALLOWED_NAV_ITEMS = [
  'approvals',
  'schedules',
  'project-settings',
  'channels',
  'settings',
] as const;

export const ALLOWED_WIDGET_SLOTS = [
  'project.top',
  'channel.top',
  'schedules.top',
  'approvals.top',
  'system.top',
] as const;

export const ALLOWED_DATA_SOURCE_KINDS = [
  'projects',
  'channels',
  'schedules',
  'approvals',
  'messages',
  'apps',
  'peers',
  'records',
] as const;

export const ALLOWED_VIEW_ICONS = [
  'spark', 'grid', 'chart', 'bolt', 'layers', 'compass', 'inbox', 'calendar', 'terminal', 'star',
] as const;

export const ALLOWED_CHANNEL_SCOPE_KINDS = ['normal', 'peer'] as const;

export const ALLOWED_AURA_EFFECT_STYLES = ['aurora', 'neon', 'pulse', 'prism', 'minimal', 'none'] as const;
export const ALLOWED_BACKDROP_EFFECT_STYLES = ['none', 'aurora-mesh', 'grid-glow', 'spotlight', 'vignette'] as const;
export const ALLOWED_MOTION_INTENSITIES = ['calm', 'normal', 'vivid'] as const;

export const SYSTEM_UI_EFFECTS_BOUNDS = {
  glass_opacity: { min: 0.45, max: 0.98 },
  glass_blur: { min: 0, max: 32 },
  scrim_opacity: { min: 0.15, max: 0.85 },
  aura_opacity: { min: 0.2, max: 1.0 },
  backdrop_opacity: { min: 0.08, max: 0.65 },
  aura_colors_min: 1,
  aura_colors_max: 3,
  color_max_length: 80,
} as const;

const SYSTEM_ROUTE_SET = new Set<string>(ALLOWED_SYSTEM_ROUTES);
const SYSTEM_VIEW_RESERVED_IDS = new Set(ALLOWED_SYSTEM_ROUTES.map(r => r.slice(1)));
const HIDDEN_SECTION_SET = new Set<string>(ALLOWED_HIDDEN_SECTIONS);
const NAV_ITEM_SET = new Set<string>(ALLOWED_NAV_ITEMS);

export type DataSourceKind = typeof ALLOWED_DATA_SOURCE_KINDS[number];
export type WidgetSlot = typeof ALLOWED_WIDGET_SLOTS[number];
export type ViewIcon = typeof ALLOWED_VIEW_ICONS[number];
export type ChannelScopeKind = typeof ALLOWED_CHANNEL_SCOPE_KINDS[number];
export type AuraEffectStyle = typeof ALLOWED_AURA_EFFECT_STYLES[number];
export type BackdropEffectStyle = typeof ALLOWED_BACKDROP_EFFECT_STYLES[number];
export type MotionIntensity = typeof ALLOWED_MOTION_INTENSITIES[number];

export interface SystemUiEffects {
  /** 玻璃/浮层表面不透明度 (clamped 0.45..0.98) */
  glass_opacity?: number;
  /** 玻璃模糊强度 px (clamped 0..32) */
  glass_blur?: number;
  /** 弹窗/抽屉蒙板颜色 (validated safe CSS color: hex/rgb/rgba/hsl/hsla/oklch/color-mix) */
  scrim_color?: string;
  /** 弹窗/抽屉蒙板不透明度 (clamped 0.15..0.85) */
  scrim_opacity?: number;
  /** 边缘氛围光特效风格 */
  aura_style?: AuraEffectStyle;
  /** 边缘氛围光不透明度 (clamped 0.2..1.0) */
  aura_opacity?: number;
  /** 自定义特效配色 (1-3 validated safe CSS colors, e.g. ["#38bdf8", "#a855f7", "#ec4899"]) */
  aura_colors?: string[];
  /** 全局环境背景光效 (pointer-events: none, respects reduced-motion) */
  backdrop_effect?: BackdropEffectStyle;
  /** 环境光效不透明度 (clamped 0.08..0.65) */
  backdrop_opacity?: number;
  /** 全站动效张力 */
  motion_intensity?: MotionIntensity;
}

export interface UiPresenceFx {
  aura_style?: AuraEffectStyle;
  aura_opacity?: number;
  aura_colors?: string[];
}

export function channelSourceKind(channel: { source?: { kind?: string } | null } | null | undefined): ChannelScopeKind {
  return channel?.source?.kind === 'peer' ? 'peer' : 'normal';
}

export interface SystemUiViewScope {
  projects?: string[];
}

export interface SystemUiWidgetScope {
  projects?: string[];
  channels?: string[];
  channel_kinds?: ChannelScopeKind[];
}

export type SystemUiActionTarget = 'ui_copilot' | 'current_channel' | { channel: string };

export interface SystemUiActionItem extends UiActionItem {
  target?: SystemUiActionTarget;
  action_type?: 'chat' | 'apply_preset';
  preset_id?: string | null;
}

export interface SystemUiTheme {
  mode?: 'auto' | 'light' | 'dark';
  accent?: string;
  density?: 'comfortable' | 'compact' | 'spacious';
  radius?: 'sharp' | 'default' | 'rounded' | 'pill';
  sidebar_width?: number;
  font_scale?: 'sm' | 'md' | 'lg';
  surface?: 'default' | 'warm' | 'cool' | 'glass';
  tokens?: Record<string, string>;
  effects?: SystemUiEffects;
  custom_css?: string;
}

export interface SystemUiLayout {
  hidden_sections?: string[];
  nav_order?: string[];
  sidebar_collapsed?: boolean;
  default_route?: string;
}

export interface SystemUiPreset {
  id: string;
  label: string;
  description?: string;
  theme?: SystemUiTheme;
  layout?: SystemUiLayout;
}

export interface SystemUiDataSource {
  id: string;
  kind: DataSourceKind;
  project?: string;
  channel?: string;
  limit?: number;
}

export type SystemUiViewBlock =
  | { type: 'card'; title?: string; badge?: string; blocks: SystemUiViewBlock[] }
  | { type: 'stack'; direction?: 'vertical' | 'horizontal'; blocks: SystemUiViewBlock[] }
  | { type: 'grid'; columns?: 1 | 2 | 3 | 4; gap?: 'sm' | 'md' | 'lg'; blocks: SystemUiViewBlock[] }
  | { type: 'split'; ratio?: '1:1' | '1:2' | '2:1' | '1:3' | '3:1'; left: SystemUiViewBlock[]; right: SystemUiViewBlock[] }
  | { type: 'tabs'; items: { id: string; label: string; blocks: SystemUiViewBlock[] }[] }
  | { type: 'hero'; title: string; subtitle?: string; badge?: string; tone?: 'default' | 'accent' | 'muted'; actions?: SystemUiActionItem[] }
  | { type: 'text'; content: string; tone?: UiTextTone }
  | { type: 'kv'; items: { label: string; value: string }[] }
  | { type: 'metrics'; items: { label: string; value: string; delta?: string; tone?: UiMetricTone }[] }
  | { type: 'chart'; kind: 'bar' | 'donut' | 'line'; title?: string; items: { label: string; value: number; unit?: string; tone?: UiChartTone }[] }
  | { type: 'table'; title?: string; source?: string; columns: { key: string; label: string; align?: 'left' | 'right' }[]; rows?: Record<string, string | number | boolean>[]; empty_text?: string }
  | { type: 'list'; title?: string; source?: string; items?: { title: string; subtitle?: string; badge?: string; meta?: string; tone?: UiMetricTone }[]; empty_text?: string }
  | { type: 'steps'; title?: string; items: { title: string; description?: string; status: 'done' | 'active' | 'pending' | 'error' }[] }
  | { type: 'actions'; items: SystemUiActionItem[] }
  | { type: 'form'; id?: string; fields: UiFormField[]; submit_label?: string }
  | { type: 'sandbox_html'; id: string; title?: string; html: string; height?: number | 'viewport'; sources?: string[] };

export interface SystemUiView {
  id: string;
  title: string;
  icon?: ViewIcon;
  description?: string;
  scope?: SystemUiViewScope;
  data_sources?: SystemUiDataSource[];
  blocks: SystemUiViewBlock[];
}

export interface SystemUiWidget {
  id: string;
  slot: WidgetSlot;
  title?: string;
  scope?: SystemUiWidgetScope;
  data_sources?: SystemUiDataSource[];
  ui?: UiSpec;
  blocks?: SystemUiViewBlock[];
}

export interface SystemUiSpec {
  version: 1;
  theme?: SystemUiTheme;
  layout?: SystemUiLayout;
  shell?: { mode: 'default' | 'replace'; view_id?: string };
  presets?: SystemUiPreset[];
  views?: SystemUiView[];
  widgets?: SystemUiWidget[];
}

export function resolveEffectiveSystemUiSpec(
  spec: SystemUiSpec | null | undefined,
  activePresetId: string | null | undefined,
): SystemUiSpec | null {
  if (!spec) return null;
  if (!activePresetId || !Array.isArray(spec.presets)) return spec;
  const preset = spec.presets.find(p => p.id === activePresetId);
  if (!preset) return spec;
  let nextTheme = spec.theme;
  if (preset.theme) {
    const baseTheme = spec.theme ?? {};
    const merged: SystemUiTheme = { ...baseTheme, ...preset.theme };
    if (baseTheme.tokens || preset.theme.tokens) {
      merged.tokens = { ...(baseTheme.tokens ?? {}), ...(preset.theme.tokens ?? {}) };
    }
    if (baseTheme.effects || preset.theme.effects) {
      merged.effects = { ...(baseTheme.effects ?? {}), ...(preset.theme.effects ?? {}) };
    }
    const cssParts = [baseTheme.custom_css, preset.theme.custom_css].filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
    if (cssParts.length > 0) merged.custom_css = cssParts.join('\n');
    nextTheme = merged;
  }
  const nextLayout = preset.layout ? { ...(spec.layout ?? {}), ...preset.layout } : spec.layout;
  return {
    ...spec,
    ...(nextTheme !== undefined ? { theme: nextTheme } : {}),
    ...(nextLayout !== undefined ? { layout: nextLayout } : {}),
  };
}

function fail(message: string): never {
  throw new CmdError('INVALID_ARGUMENTS', message);
}

function readCssTokenValue(value: unknown, path: string): string {
  if (typeof value !== 'string') fail(`${path} 必须是字符串`);
  const trimmed = value.trim();
  if (!trimmed) fail(`${path} 不能为空`);
  if (trimmed.length > 240) fail(`${path} 长度不能超过 240 个字符`);
  if (TOKEN_VALUE_FORBIDDEN.test(trimmed)) fail(`${path} 包含不允许的 CSS 语法或危险片段`);
  return trimmed;
}

const EFFECT_COLOR_FORBIDDEN_RE = /[;{}\r\n\u0000-\u001f\u007f]|url\s*\(|expression\s*\(|var\s*\(|<\//i;
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const NUM_RE = '(?:\\d+(?:\\.\\d+)?|\\.\\d+)';
const RGB_COLOR_RE = new RegExp(
  `^rgba?\\(\\s*${NUM_RE}%?\\s*(?:,\\s*|\\s+)${NUM_RE}%?\\s*(?:,\\s*|\\s+)${NUM_RE}%?(?:\\s*(?:,|\\/)\\s*${NUM_RE}%?)?\\s*\\)$`,
  'i',
);
const HSL_COLOR_RE = new RegExp(
  `^hsla?\\(\\s*-?${NUM_RE}(?:deg|rad|grad|turn)?\\s*(?:,\\s*|\\s+)${NUM_RE}%\\s*(?:,\\s*|\\s+)${NUM_RE}%(?:\\s*(?:,|\\/)\\s*${NUM_RE}%?)?\\s*\\)$`,
  'i',
);
const OKLCH_COLOR_RE = new RegExp(
  `^oklch\\(\\s*${NUM_RE}%?\\s+${NUM_RE}%?\\s+-?${NUM_RE}(?:deg|rad|grad|turn)?(?:\\s*\\/\\s*${NUM_RE}%?)?\\s*\\)$`,
  'i',
);
const COLOR_MIX_SPACE_RE = /^in\s+(?:srgb|oklch|oklab|hsl|lab)$/i;
const COLOR_MIX_PCT_RE = new RegExp(`^(${NUM_RE})%$`);

function isSafeAtomicCssColor(trimmed: string): boolean {
  return HEX_COLOR_RE.test(trimmed)
    || RGB_COLOR_RE.test(trimmed)
    || HSL_COLOR_RE.test(trimmed)
    || OKLCH_COLOR_RE.test(trimmed);
}

function splitTopLevelArgs(inner: string): string[] | null {
  const parts: string[] = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) return null;
    } else if (ch === ',' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (depth !== 0) return null;
  parts.push(cur.trim());
  return parts;
}

function isSafeColorMixComponent(part: string): boolean {
  if (!part) return false;
  let colorToken = part;
  const lastSpace = part.lastIndexOf(' ');
  if (lastSpace > 0) {
    const maybePct = part.slice(lastSpace + 1).trim();
    if (COLOR_MIX_PCT_RE.test(maybePct)) {
      colorToken = part.slice(0, lastSpace).trim();
    }
  }
  if (colorToken.toLowerCase() === 'transparent') return true;
  return isSafeAtomicCssColor(colorToken);
}

export function isSafeEffectCssColor(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > SYSTEM_UI_EFFECTS_BOUNDS.color_max_length) return false;
  if (EFFECT_COLOR_FORBIDDEN_RE.test(trimmed)) return false;
  if (isSafeAtomicCssColor(trimmed)) return true;
  if (/^color-mix\(/i.test(trimmed) && trimmed.endsWith(')')) {
    const inner = trimmed.slice(trimmed.indexOf('(') + 1, -1).trim();
    const parts = splitTopLevelArgs(inner);
    if (!parts || parts.length !== 3) return false;
    if (!COLOR_MIX_SPACE_RE.test(parts[0])) return false;
    return isSafeColorMixComponent(parts[1]) && isSafeColorMixComponent(parts[2]);
  }
  return false;
}

function stripCssComments(raw: string, path: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  while (i < raw.length) {
    const ch = raw[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < raw.length) {
        out += raw[++i];
      } else if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      const end = raw.indexOf('*/', i + 2);
      if (end === -1) fail(`${path} 包含未闭合的 CSS 注释`);
      i = end + 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function decodeCssEscapes(css: string): string {
  return css
    .replace(/\\([0-9a-fA-F]{1,6})[\t \r\n\f]?/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '�';
      return String.fromCodePoint(code);
    })
    .replace(/\\([^\r\n\f0-9a-fA-F])/g, '$1');
}

function splitTopLevelSelectors(selectorList: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let paren = 0;
  let bracket = 0;
  let quote: string | null = null;
  for (let i = 0; i < selectorList.length; i++) {
    const ch = selectorList[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < selectorList.length) cur += selectorList[++i];
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(') { paren++; cur += ch; continue; }
    if (ch === ')') { paren = Math.max(0, paren - 1); cur += ch; continue; }
    if (ch === '[') { bracket++; cur += ch; continue; }
    if (ch === ']') { bracket = Math.max(0, bracket - 1); cur += ch; continue; }
    if (ch === ',' && paren === 0 && bracket === 0) {
      parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function scopeSelector(selector: string, path: string): string {
  const s = selector.trim();
  if (!s) return '';
  const decoded = decodeCssEscapes(s).trim();
  if (/^[~+>]/.test(s) || /^[~+>]/.test(decoded)) {
    fail(`${path} 禁止以组合符开头的越界选择器：${s}`);
  }
  const normalize = (raw: string): string => {
    if (/^(?::root|html|body)$/i.test(raw)) return '#root';
    if (/^(?::root|html|body)(?=[\s>+~.:[#])/i.test(raw)) {
      return raw.replace(/^(?::root|html|body)/i, '#root');
    }
    if (/^#root(?=$|[\s>+~.:[#])/i.test(raw)) return raw;
    return `#root ${raw}`;
  };
  const scoped = normalize(s);
  const scopedDecoded = normalize(decoded);
  if (/(?:^|[\s(])#root(?:[^,\s>+~()]*)\s*[~+]/i.test(scoped) || /(?:^|[\s(])#root(?:[^,\s>+~()]*)\s*[~+]/i.test(scopedDecoded)) {
    fail(`${path} 禁止穿透 #root 作用域的兄弟选择器：${s}`);
  }
  return scoped;
}

function scopeCssBlock(css: string, path: string): string {
  let out = '';
  let i = 0;
  const len = css.length;

  function findMatchingBrace(openIdx: number): number {
    let depth = 0;
    let quote: string | null = null;
    for (let j = openIdx; j < len; j++) {
      const ch = css[j];
      if (quote) {
        if (ch === '\\' && j + 1 < len) j++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return j;
      }
    }
    fail(`${path} 包含未闭合的大括号`);
  }

  while (i < len) {
    while (i < len && /\s/.test(css[i])) i++;
    if (i >= len) break;
    let headerEnd = i;
    let quote: string | null = null;
    let found: '{' | ';' | '}' | null = null;
    while (headerEnd < len) {
      const ch = css[headerEnd];
      if (quote) {
        if (ch === '\\' && headerEnd + 1 < len) headerEnd++;
        else if (ch === quote) quote = null;
        headerEnd++;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; headerEnd++; continue; }
      if (ch === '{' || ch === ';' || ch === '}') { found = ch; break; }
      headerEnd++;
    }
    if (found === '}') fail(`${path} 包含多余的右大括号`);
    const header = css.slice(i, headerEnd).trim();
    if (!found) {
      if (header) fail(`${path} 包含不完整的 CSS 规则`);
      break;
    }
    if (found === ';') {
      if (header.startsWith('@')) {
        // 仅允许无块的安全 at-rule（@import 已在上游拦截）
        if (/^@(?:charset|namespace)\b/i.test(header)) fail(`${path} 不允许使用 ${header.split(/\s+/)[0]}`);
      }
      i = headerEnd + 1;
      continue;
    }
    const closeIdx = findMatchingBrace(headerEnd);
    const body = css.slice(headerEnd + 1, closeIdx);
    if (header.startsWith('@')) {
      const lower = header.toLowerCase();
      if (/^@(?:media|supports|container|layer)\b/.test(lower)) {
        out += `${header} {\n${scopeCssBlock(body, path)}\n}\n`;
      } else if (/^@(?:-webkit-)?keyframes\b/.test(lower)) {
        out += `${header} {${body}}\n`;
      } else {
        fail(`${path} 包含不允许的 CSS 指令：${header.split(/[\s(]+/)[0]}`);
      }
    } else {
      const scoped = splitTopLevelSelectors(header).map(sel => scopeSelector(sel, path)).filter(Boolean).join(', ');
      if (scoped) out += `${scoped} {${body}}\n`;
    }
    i = closeIdx + 1;
  }
  return out.trim();
}

export function scopeCustomCss(raw: string, path = 'theme.custom_css'): string {
  const withoutComments = stripCssComments(raw, path);
  return scopeCssBlock(withoutComments, path);
}

export function isAllowedSameOriginArtifactUrl(raw: string): boolean {
  let s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (!s || s.length > 512) return false;
  if (/[\s"'`\\?#\u0000-\u001f\u007f]/.test(s)) return false;
  if (!s.startsWith('/assets/') || s.startsWith('//') || s.includes('..')) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(s.slice('/assets/'.length));
  } catch {
    return false;
  }
  if (!decoded.startsWith('artifact:')) return false;
  if (/[\s"'`\\?#\u0000-\u001f\u007f]/.test(decoded) || decoded.includes('..') || decoded.includes('://')) return false;
  if (FORBIDDEN_MEDIA_EXT_RE.test(s) || FORBIDDEN_MEDIA_EXT_RE.test(decoded)) return false;
  const rest = decoded.slice('artifact:'.length);
  if (!rest) return false;
  const segments = rest.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) return false;
  for (const seg of segments) {
    const dot = seg.lastIndexOf('.');
    if (dot > 0) {
      const ext = seg.slice(dot + 1).toLowerCase();
      if (!SAFE_STATIC_MEDIA_EXTS.has(ext)) return false;
    }
  }
  return true;
}

function validateCssUrls(withoutComments: string, decoded: string, path: string): void {
  const extractUrls = (css: string): string[] => {
    const urls: string[] = [];
    const re = /\burl\s*\(/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(css)) !== null) {
      const start = match.index + match[0].length;
      const close = css.indexOf(')', start);
      if (close === -1) fail(`${path} 包含未闭合的 url() 表达式`);
      const inner = css.slice(start, close);
      if (inner.includes('(') || inner.includes('\\')) {
        fail(`${path} 包含不允许的 url() 写法`);
      }
      urls.push(inner);
      re.lastIndex = close + 1;
    }
    return urls;
  };
  const rawUrls = extractUrls(withoutComments);
  const decodedUrls = extractUrls(decoded);
  if (rawUrls.length !== decodedUrls.length) {
    fail(`${path} 禁止通过 CSS 转义混淆 url()`);
  }
  for (let i = 0; i < rawUrls.length; i++) {
    if (!isAllowedSameOriginArtifactUrl(rawUrls[i]) || !isAllowedSameOriginArtifactUrl(decodedUrls[i])) {
      fail(`${path} 包含不允许的 url()：仅允许引用同源静态媒体 /assets/artifact:...（禁止 HTML、SVG、外域 URL 或脚本协议）`);
    }
  }
}

function validateCustomCss(raw: unknown, path: string): string {
  if (typeof raw !== 'string') fail(`${path} 必须是字符串`);
  if (Buffer.byteLength(raw, 'utf8') > SYSTEM_UI_CUSTOM_CSS_MAX_BYTES) {
    fail(`${path} 体积不能超过 ${SYSTEM_UI_CUSTOM_CSS_MAX_BYTES} 字节`);
  }
  if (raw.includes('\u0000')) fail(`${path} 包含不允许的控制字符`);
  const withoutComments = stripCssComments(raw, path);
  const decoded = decodeCssEscapes(withoutComments);
  if (CUSTOM_CSS_FORBIDDEN.test(withoutComments) || CUSTOM_CSS_FORBIDDEN.test(decoded)) {
    fail(`${path} 包含不允许的 CSS 指令（禁止 @import、image-set()、expression()、behavior、-moz-binding、</style、javascript:）`);
  }
  validateCssUrls(withoutComments, decoded, path);
  if (PROTECTED_SELECTOR_RE.test(withoutComments) || PROTECTED_SELECTOR_RE.test(decoded)) {
    fail(`${path} 禁止触碰宿主安全壳选择器（#copilot-dock、#copilot-layer、data-ui-escape、data-ui-host-safe）`);
  }
  return scopeCssBlock(withoutComments, path);
}

function findSandboxInBlocks(blocks: readonly SystemUiViewBlock[] | undefined, blockId: string): { id: string; html: string; title?: string } | null {
  if (!blocks) return null;
  for (const b of blocks) {
    if (b.type === 'sandbox_html' && b.id === blockId) {
      return { id: b.id, html: b.html, ...(b.title ? { title: b.title } : {}) };
    }
    if ('blocks' in b && Array.isArray(b.blocks)) {
      const hit = findSandboxInBlocks(b.blocks, blockId);
      if (hit) return hit;
    }
    if (b.type === 'split') {
      const hit = findSandboxInBlocks(b.left, blockId) ?? findSandboxInBlocks(b.right, blockId);
      if (hit) return hit;
    }
    if (b.type === 'tabs') {
      for (const tab of b.items) {
        const hit = findSandboxInBlocks(tab.blocks, blockId);
        if (hit) return hit;
      }
    }
  }
  return null;
}

export function findSandboxBlock(
  spec: SystemUiSpec | null | undefined,
  { viewId, widgetId, blockId }: { viewId?: string; widgetId?: string; blockId: string },
): { id: string; html: string; title?: string } | null {
  if (!spec || !blockId) return null;
  if (viewId) {
    const view = spec.views?.find(v => v.id === viewId);
    return view ? findSandboxInBlocks(view.blocks, blockId) : null;
  }
  if (widgetId) {
    const widget = spec.widgets?.find(w => w.id === widgetId);
    return widget && 'blocks' in widget ? findSandboxInBlocks(widget.blocks, blockId) : null;
  }
  return null;
}

export function parseUiCapability(raw: unknown): string {
  if (typeof raw !== 'string') fail('capabilities 项必须是字符串');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    fail(`界面能力声明格式无效：${String(raw).slice(0, 80)}`);
  }
  if (trimmed === 'js' || trimmed === 'runtime:wasm') return trimmed;
  const match = /^(asset|connect):(.+)$/.exec(trimmed);
  if (!match) {
    fail(`不支持的界面能力：${trimmed}（仅支持 js、runtime:wasm、asset:<exact-origin>、connect:<exact-origin>）`);
  }
  const [, kind, originPart] = match;
  if (/[\s;,'"`*@?#\\\u0000-\u001f\u007f]/.test(originPart)) {
    fail(`外域能力禁止通配符、分隔符、引号、凭证或路径参数：${trimmed}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(originPart);
  } catch {
    fail(`外域能力源地址无效：${trimmed}`);
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
    || parsed.pathname !== '/'
    || originPart !== parsed.origin
    || !STRICT_CAP_ORIGIN_RE.test(parsed.origin)
  ) {
    fail(`外域能力必须为精确 http/https origin（不含路径、参数或通配符）：${trimmed}`);
  }
  return `${kind}:${parsed.origin}`;
}

export function normalizeUiCapabilities(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) fail('capabilities 必须是字符串数组');
  if (raw.length > SYSTEM_UI_MAX_CAPABILITIES) fail(`单次最多申请 ${SYSTEM_UI_MAX_CAPABILITIES} 项界面能力`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const normalized = parseUiCapability(item);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function synthesizeSandboxCsp(approvedCapabilities: readonly string[] = []): string {
  const safeCaps: string[] = [];
  const seen = new Set<string>();
  for (const raw of approvedCapabilities) {
    try {
      const cap = parseUiCapability(raw);
      if (!seen.has(cap)) {
        seen.add(cap);
        safeCaps.push(cap);
      }
    } catch {
      // 忽略无效或含通配符的历史记录，严防注入 CSP
    }
  }
  const hasJs = seen.has('js');
  const hasWasm = seen.has('runtime:wasm');
  const assetOrigins = safeCaps
    .filter(c => c.startsWith('asset:'))
    .map(c => c.slice('asset:'.length))
    .filter(o => STRICT_CAP_ORIGIN_RE.test(o));
  const connectOrigins = safeCaps
    .filter(c => c.startsWith('connect:'))
    .map(c => c.slice('connect:'.length))
    .filter(o => STRICT_CAP_ORIGIN_RE.test(o));
  const scriptSrc = hasJs ? (hasWasm ? "'unsafe-inline' blob: 'wasm-unsafe-eval'" : "'unsafe-inline' blob:") : "'none'";
  const styleSrcAttr = hasJs ? "'unsafe-inline'" : "'none'";
  const imgSrc = ['data:', ...(hasJs ? ['blob:'] : []), ...assetOrigins].join(' ');
  const fontSrc = ['data:', ...(hasJs ? ['blob:'] : []), ...assetOrigins].join(' ');
  const mediaTokens = [...(hasJs ? ['blob:'] : []), ...assetOrigins];
  const mediaSrc = mediaTokens.length ? mediaTokens.join(' ') : "'none'";
  const connectSrc = connectOrigins.length ? connectOrigins.join(' ') : "'none'";
  const sandboxDirective = hasJs ? 'sandbox allow-scripts' : 'sandbox';
  return `default-src 'none'; script-src ${scriptSrc}; style-src 'unsafe-inline'; style-src-attr ${styleSrcAttr}; img-src ${imgSrc}; font-src ${fontSrc}; media-src ${mediaSrc}; connect-src ${connectSrc}; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; ${sandboxDirective}`;
}

export const SYSTEM_UI_SANDBOX_CSP = synthesizeSandboxCsp();

const sandboxBootstrap = `<script>(() => {
  const proto = typeof HTMLCanvasElement === 'function' && HTMLCanvasElement.prototype;
  if (proto && typeof proto.getContext === 'function') {
    const orig = proto.getContext;
    proto.getContext = function(type, attrs) {
      if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
        if (!attrs || typeof attrs !== 'object') attrs = { preserveDrawingBuffer: true };
        else if (attrs.preserveDrawingBuffer === undefined) attrs = Object.assign({}, attrs, { preserveDrawingBuffer: true });
      }
      return orig.call(this, type, attrs);
    };
  }
  const captureViewport = async () => {
    const W = Math.max(1, Math.round(window.innerWidth || document.documentElement?.clientWidth || 0));
    const H = Math.max(1, Math.round(window.innerHeight || document.documentElement?.clientHeight || 0));
    const dpr = window.devicePixelRatio || 1;
    const liveCanvases = [...document.querySelectorAll('canvas')];
    const canvasPngs = new Map();
    for (const c of liveCanvases) {
      let png = '';
      if (c.width && c.height) {
        try { png = c.toDataURL('image/png'); } catch {}
      }
      canvasPngs.set(c, png);
    }
    const drawFallback = () => {
      if (!liveCanvases.length) return '';
      const out = document.createElement('canvas');
      out.width = Math.round(W * dpr);
      out.height = Math.round(H * dpr);
      const ctx = out.getContext('2d');
      if (!ctx) return '';
      const bg = document.body ? getComputedStyle(document.body).backgroundColor : '';
      if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') {
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, out.width, out.height);
      }
      let drew = false;
      for (const c of liveCanvases) {
        if (!c.width || !c.height) continue;
        const r = c.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        try {
          ctx.drawImage(c, r.left * dpr, r.top * dpr, r.width * dpr, r.height * dpr);
          drew = true;
        } catch {}
      }
      return drew ? out.toDataURL('image/png') : '';
    };
    try {
      const root = document.documentElement;
      const clone = root.cloneNode(true);
      const copies = clone.querySelectorAll('*');
      const scrollOffsets = new Map();
      const replaceNode = (el, copy, png) => {
        const rep = document.createElement(png ? 'img' : 'div');
        for (const attr of copy.attributes) if (attr.name !== 'src') rep.setAttribute(attr.name, attr.value);
        const cs = getComputedStyle(el);
        Object.assign(rep.style, { width: cs.width, height: cs.height, display: cs.display, objectFit: cs.objectFit });
        if (png) { rep.src = png; rep.alt = ''; }
        copy.replaceWith(rep);
        return rep;
      };
      root.querySelectorAll('*').forEach((el, i) => {
        let copy = copies[i];
        switch (el.localName) {
          case 'input':
            if (el.type !== 'file') copy.setAttribute('value', el.type === 'password' ? '•'.repeat(el.value.length) : el.value);
            if (el.type === 'checkbox' || el.type === 'radio') copy.toggleAttribute('checked', el.checked);
            break;
          case 'textarea': copy.textContent = el.value; break;
          case 'option': copy.toggleAttribute('selected', el.selected); break;
          case 'canvas': copy = replaceNode(el, copy, canvasPngs.get(el) || ''); break;
          case 'iframe': case 'frame': case 'object': case 'embed': case 'video': copy = replaceNode(el, copy, ''); break;
          case 'script': case 'link': case 'style': case 'source': copy.remove(); return;
        }
        if (el.scrollLeft || el.scrollTop) scrollOffsets.set(copy, [el.scrollLeft, el.scrollTop]);
      });
      if (root.scrollLeft || root.scrollTop) scrollOffsets.set(clone.querySelector('body'), [root.scrollLeft, root.scrollTop]);
      for (const [copy, [x, y]] of scrollOffsets) {
        if (!copy) continue;
        for (const child of copy.children) child.style.translate = \`\${-x}px \${-y}px\`;
      }
      Object.assign(clone.style, { width: \`\${W}px\`, height: \`\${H}px\`, overflow: 'hidden' });
      const snapStyle = document.createElement('style');
      snapStyle.textContent = [...document.styleSheets].map(sheet => {
        if (sheet.disabled) return '';
        let rules;
        try { rules = [...sheet.cssRules]; } catch { return ''; }
        const css = rules.map(r => r.cssText).join('\\n');
        const media = sheet.media.mediaText;
        return media && media !== 'all' ? \`@media \${media}{\${css}}\` : css;
      }).join('\\n');
      (clone.querySelector('head') || clone).append(snapStyle);
      const xhtml = new XMLSerializer().serializeToString(clone);
      const svg = \`<svg xmlns="http://www.w3.org/2000/svg" width="\${W}" height="\${H}"><foreignObject width="100%" height="100%">\${xhtml}</foreignObject></svg>\`;
      const img = new Image();
      img.src = \`data:image/svg+xml;charset=utf-8,\${encodeURIComponent(svg)}\`;
      await img.decode();
      const out = document.createElement('canvas');
      out.width = Math.round(W * dpr);
      out.height = Math.round(H * dpr);
      const ctx = out.getContext('2d');
      const bg = document.body ? getComputedStyle(document.body).backgroundColor : '';
      if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') {
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, out.width, out.height);
      }
      ctx.drawImage(img, 0, 0, out.width, out.height);
      return out.toDataURL('image/png');
    } catch {
      return drawFallback();
    }
  };
  const ownedBlobUrls = new Set();
  const pendingAssets = new Map();
  const pendingBuffers = new Map();
  let assetSeq = 0;
  const revokeAsset = u => {
    if (typeof u !== 'string' || !ownedBlobUrls.has(u)) return;
    ownedBlobUrls.delete(u);
    try { URL.revokeObjectURL(u); } catch {}
  };
  const revokeAllAssets = () => {
    for (const u of [...ownedBlobUrls]) revokeAsset(u);
  };
  addEventListener('pagehide', revokeAllAssets);
  addEventListener('unload', revokeAllAssets);
  window.OCTO_SANDBOX = {
    requestAsset(url) {
      return new Promise(resolve => {
        const request_id = 'asset_' + (++assetSeq);
        pendingAssets.set(request_id, resolve);
        parent.postMessage({ type: 'ui.asset_request', request_id, url: String(url || '') }, '*');
      });
    },
    requestAssetBuffer(url) {
      return new Promise((resolve, reject) => {
        const request_id = 'buf_' + (++assetSeq);
        pendingBuffers.set(request_id, { resolve, reject });
        parent.postMessage({ type: 'ui.asset_buffer_request', request_id, url: String(url || '') }, '*');
      });
    },
    revokeAsset,
    revokeAllAssets,
  };
  addEventListener('message', event => {
    const d = event.data;
    if (event.source !== parent || !d || typeof d !== 'object') return;
    if (d.type === 'octopus.canvas.capture' && typeof d.requestId === 'string' && d.requestId) {
      captureViewport().then(
        png => parent.postMessage({ type: 'octopus.canvas.capture.result', requestId: d.requestId, png: png || '' }, '*'),
        () => parent.postMessage({ type: 'octopus.canvas.capture.result', requestId: d.requestId, png: '' }, '*'),
      );
      return;
    }
    if (d.type === 'ui.asset_response' && typeof d.request_id === 'string') {
      const resolve = pendingAssets.get(d.request_id);
      if (!resolve) return;
      pendingAssets.delete(d.request_id);
      if (d.ok && d.blob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        try {
          const blob_url = URL.createObjectURL(d.blob);
          ownedBlobUrls.add(blob_url);
          resolve({ ok: true, url: d.url, blob: d.blob, blob_url, content_type: d.content_type || '' });
        } catch {
          resolve({ ok: false, error_code: 'BLOB_URL_FAILED', error: '无法创建本地资源地址' });
        }
      } else {
        resolve(d);
      }
      return;
    }
    if (d.type === 'ui.asset_buffer_response' && typeof d.request_id === 'string') {
      const entry = pendingBuffers.get(d.request_id);
      if (!entry) return;
      pendingBuffers.delete(d.request_id);
      const isBuf = d.buffer && (d.buffer instanceof ArrayBuffer || Object.prototype.toString.call(d.buffer) === '[object ArrayBuffer]');
      if (d.ok && isBuf) {
        entry.resolve({ buffer: d.buffer, mimeType: String(d.mimeType || '') });
      } else {
        const err = new Error(String(d.error || d.error_code || '资源读取失败'));
        err.code = String(d.error_code || 'ASSET_ERROR');
        entry.reject(err);
      }
    }
  });
  const token = location.hash.slice(1);
  if (!/^[0-9a-f]{32}$/.test(token)) return;
  const send = type => parent.postMessage({type, token}, '*');
  addEventListener('error', event => { if (event instanceof ErrorEvent) send('ui.runtime_error'); });
  addEventListener('unhandledrejection', () => send('ui.runtime_error'));
  addEventListener('webglcontextlost', () => send('ui.webgl_context_lost'), true);
  addEventListener('message', event => {
    if (event.source === parent && event.data?.type === 'ui.probe') send('ui.ready');
  });
})();</script>`;

export function renderSandboxDocument(html: string): string {
  const trimmed = html.trimStart();
  const prefix = /^(?:<!doctype\s+html[^>]*>\s*)?(?:<html\b[^>]*>\s*)?(?:<head\b[^>]*>\s*)?/i.exec(trimmed)?.[0] ?? '';
  if (prefix) return prefix + sandboxBootstrap + trimmed.slice(prefix.length);
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${sandboxBootstrap}</head><body>${html}</body></html>`;
}

const identString = uiString({ id: true }).refine(id => IDENT_RE.test(id), '格式无效');
const uniqueBy = <T>(key: (item: T) => string, field: string) => (items: T[], ctx: z.RefinementCtx) => {
  const seen = new Set<string>();
  items.forEach((item, i) => {
    const k = key(item);
    if (seen.has(k)) ctx.addIssue({ code: 'custom', path: [i, field], message: `重复：${k}` });
    seen.add(k);
  });
};

const effectFiniteRange = (field: string, min: number, max: number) => z.number({
  error: `${field} 必须是有限数字（范围 ${min}..${max}）`,
}).finite(`${field} 必须是有限数字（范围 ${min}..${max}）`).min(min, `${field} 不能小于 ${min}（允许范围 ${min}..${max}）`).max(max, `${field} 不能大于 ${max}（允许范围 ${min}..${max}）`);

const auraStyleSchema = z.enum(ALLOWED_AURA_EFFECT_STYLES, {
  error: `aura_style 仅允许：${ALLOWED_AURA_EFFECT_STYLES.join(' / ')}`,
});
const backdropEffectSchema = z.enum(ALLOWED_BACKDROP_EFFECT_STYLES, {
  error: `backdrop_effect 仅允许：${ALLOWED_BACKDROP_EFFECT_STYLES.join(' / ')}`,
});
const motionIntensitySchema = z.enum(ALLOWED_MOTION_INTENSITIES, {
  error: `motion_intensity 仅允许：${ALLOWED_MOTION_INTENSITIES.join(' / ')}`,
});
const effectColorString = (path: string) => z.string({
  error: `${path} 必须是合法 CSS 颜色字符串`,
}).trim().min(1, `${path} 不能为空`).max(
  SYSTEM_UI_EFFECTS_BOUNDS.color_max_length,
  `${path} 长度不能超过 ${SYSTEM_UI_EFFECTS_BOUNDS.color_max_length} 个字符`,
).refine(
  isSafeEffectCssColor,
  `${path} 必须为安全 CSS 色值（hex / rgb / rgba / hsl / hsla / oklch / color-mix，禁止 url()/var()/expression()/分号/花括号）`,
);

const auraColorsSchema = (path: string) => z.array(effectColorString(`${path}[]`))
  .min(SYSTEM_UI_EFFECTS_BOUNDS.aura_colors_min, `${path} 至少包含 ${SYSTEM_UI_EFFECTS_BOUNDS.aura_colors_min} 个颜色`)
  .max(SYSTEM_UI_EFFECTS_BOUNDS.aura_colors_max, `${path} 最多包含 ${SYSTEM_UI_EFFECTS_BOUNDS.aura_colors_max} 个颜色`);

const systemUiEffectsSchema: z.ZodType<SystemUiEffects> = z.strictObject({
  glass_opacity: effectFiniteRange('theme.effects.glass_opacity', SYSTEM_UI_EFFECTS_BOUNDS.glass_opacity.min, SYSTEM_UI_EFFECTS_BOUNDS.glass_opacity.max).optional(),
  glass_blur: effectFiniteRange('theme.effects.glass_blur', SYSTEM_UI_EFFECTS_BOUNDS.glass_blur.min, SYSTEM_UI_EFFECTS_BOUNDS.glass_blur.max).optional(),
  scrim_color: effectColorString('theme.effects.scrim_color').optional(),
  scrim_opacity: effectFiniteRange('theme.effects.scrim_opacity', SYSTEM_UI_EFFECTS_BOUNDS.scrim_opacity.min, SYSTEM_UI_EFFECTS_BOUNDS.scrim_opacity.max).optional(),
  aura_style: auraStyleSchema.optional(),
  aura_opacity: effectFiniteRange('theme.effects.aura_opacity', SYSTEM_UI_EFFECTS_BOUNDS.aura_opacity.min, SYSTEM_UI_EFFECTS_BOUNDS.aura_opacity.max).optional(),
  aura_colors: auraColorsSchema('theme.effects.aura_colors').optional(),
  backdrop_effect: backdropEffectSchema.optional(),
  backdrop_opacity: effectFiniteRange('theme.effects.backdrop_opacity', SYSTEM_UI_EFFECTS_BOUNDS.backdrop_opacity.min, SYSTEM_UI_EFFECTS_BOUNDS.backdrop_opacity.max).optional(),
  motion_intensity: motionIntensitySchema.optional(),
});

const uiPresenceFxSchema: z.ZodType<UiPresenceFx> = z.strictObject({
  aura_style: auraStyleSchema.optional(),
  aura_opacity: effectFiniteRange('fx.aura_opacity', SYSTEM_UI_EFFECTS_BOUNDS.aura_opacity.min, SYSTEM_UI_EFFECTS_BOUNDS.aura_opacity.max).optional(),
  aura_colors: auraColorsSchema('fx.aura_colors').optional(),
});

function normalizePresenceFx(fx: UiPresenceFx | undefined): UiPresenceFx | undefined {
  if (!fx) return undefined;
  const out: UiPresenceFx = {};
  if (fx.aura_style !== undefined) out.aura_style = fx.aura_style;
  if (fx.aura_opacity !== undefined) out.aura_opacity = fx.aura_opacity;
  if (fx.aura_colors !== undefined) out.aura_colors = fx.aura_colors;
  return Object.keys(out).length > 0 ? out : undefined;
}

const systemUiThemeSchema = z.strictObject({
  mode: z.enum(['auto', 'light', 'dark']).optional(),
  accent: z.unknown().transform(v => readCssTokenValue(v, 'theme.accent')).optional(),
  density: z.enum(['comfortable', 'compact', 'spacious']).optional(),
  radius: z.enum(['sharp', 'default', 'rounded', 'pill']).optional(),
  sidebar_width: z.number().int().min(180).max(420).optional(),
  font_scale: z.enum(['sm', 'md', 'lg']).optional(),
  surface: z.enum(['default', 'warm', 'cool', 'glass']).optional(),
  tokens: z.record(z.string(), z.unknown()).transform(raw => {
    const entries = Object.entries(raw);
    if (entries.length > SYSTEM_UI_MAX_TOKENS) fail(`theme.tokens 最多支持 ${SYSTEM_UI_MAX_TOKENS} 项`);
    const out: Record<string, string> = {};
    for (const [k, v] of entries) {
      if (!TOKEN_KEY_RE.test(k)) fail(`theme.tokens 变量名无效：${k}`);
      const normalized = k.startsWith('--') ? k : `--${k}`;
      if (normalized.startsWith('--fx-')) fail(`theme.tokens 禁止直接设置 ${normalized}，请使用 theme.effects 声明视觉特效`);
      out[normalized] = readCssTokenValue(v, `theme.tokens[${k}]`);
    }
    return out;
  }).optional(),
  effects: systemUiEffectsSchema.optional(),
  custom_css: z.unknown().transform(v => validateCustomCss(v, 'theme.custom_css')).optional(),
});

const systemUiDataSourcesSchema = z.array(z.strictObject({
  id: identString,
  kind: z.enum(ALLOWED_DATA_SOURCE_KINDS),
  project: uiString({ id: true }).optional(),
  channel: uiString({ id: true }).optional(),
  limit: z.number().int().min(1).max(100).optional(),
})).max(SYSTEM_UI_MAX_DATA_SOURCES, `最多绑定 ${SYSTEM_UI_MAX_DATA_SOURCES} 个数据源`).superRefine(uniqueBy(d => d.id, 'id'));

const systemActionTargetSchema = z.union([
  z.enum(['ui_copilot', 'current_channel']),
  z.strictObject({ channel: uiString({ id: true, max: 80 }) }),
]);

const systemActionItemSchema: z.ZodType<SystemUiActionItem> = z.strictObject({
  id: uiString({ id: true }),
  label: uiString(),
  value: uiString({ max: MAX_LONG }).optional(),
  style: uiActionStyle.optional(),
  target: systemActionTargetSchema.optional(),
  action_type: z.enum(['chat', 'apply_preset']).optional(),
  preset_id: identString.nullable().optional(),
}).superRefine((item, ctx) => {
  if (item.action_type === 'apply_preset') {
    if (item.preset_id === undefined) {
      ctx.addIssue({ code: 'custom', path: ['preset_id'], message: 'apply_preset 必须指定 preset_id（预设 ID 或 null）' });
    }
  } else if (item.preset_id !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['preset_id'], message: '仅适用于 action_type 为 apply_preset 的按钮' });
  }
});

const systemActionItemsSchema = z.array(systemActionItemSchema).min(1).max(8);

const scopeIdListSchema = (field: string) => z.array(uiString({ id: true, max: 80 }))
  .max(SYSTEM_UI_MAX_SCOPE_ITEMS, `${field} 最多 ${SYSTEM_UI_MAX_SCOPE_ITEMS} 项`)
  .superRefine(uniqueBy(s => s, field));

const systemUiViewScopeSchema = z.strictObject({
  projects: scopeIdListSchema('projects').optional(),
});

const systemUiWidgetScopeSchema = z.strictObject({
  projects: scopeIdListSchema('projects').optional(),
  channels: scopeIdListSchema('channels').optional(),
  channel_kinds: z.array(z.enum(ALLOWED_CHANNEL_SCOPE_KINDS))
    .min(1, 'channel_kinds 不能为空')
    .max(ALLOWED_CHANNEL_SCOPE_KINDS.length)
    .superRefine(uniqueBy(k => k, 'channel_kinds'))
    .optional(),
});

const systemUiLayoutSchema = z.strictObject({
  hidden_sections: z.array(uiString({ id: true }).refine(id => HIDDEN_SECTION_SET.has(id), '包含不允许隐藏的区域')).superRefine(uniqueBy(s => s, 'hidden_sections')).optional(),
  nav_order: z.array(uiString({ id: true })).max(20).superRefine(uniqueBy(s => s, 'nav_order')).optional(),
  sidebar_collapsed: z.boolean().optional(),
  default_route: uiString({ id: true }).optional(),
});

const systemUiPresetSchema = z.strictObject({
  id: identString,
  label: uiString({ max: 80 }),
  description: uiString({ max: 240 }).optional(),
  theme: systemUiThemeSchema.optional(),
  layout: systemUiLayoutSchema.optional(),
}).refine(p => p.theme !== undefined || p.layout !== undefined, '预设须至少包含 theme 或 layout 之一');

const systemUiViewBlockSchema: z.ZodType<SystemUiViewBlock> = z.lazy(() => z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('card'), title: uiString().optional(), badge: uiString().optional(), blocks: z.array(systemUiViewBlockSchema).min(1) }),
  z.strictObject({ type: z.literal('stack'), direction: z.enum(['vertical', 'horizontal']).optional(), blocks: z.array(systemUiViewBlockSchema).min(1) }),
  z.strictObject({ type: z.literal('grid'), columns: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(), gap: z.enum(['sm', 'md', 'lg']).optional(), blocks: z.array(systemUiViewBlockSchema).min(1) }),
  z.strictObject({ type: z.literal('split'), ratio: z.enum(['1:1', '1:2', '2:1', '1:3', '3:1']).optional(), left: z.array(systemUiViewBlockSchema).min(1), right: z.array(systemUiViewBlockSchema).min(1) }),
  z.strictObject({
    type: z.literal('tabs'),
    items: z.array(z.strictObject({ id: uiString({ id: true }), label: uiString(), blocks: z.array(systemUiViewBlockSchema).min(1) })).min(1).max(8).superRefine(uniqueBy(t => t.id, 'id')),
  }),
  z.strictObject({ type: z.literal('hero'), title: uiString(), subtitle: uiString({ max: MAX_LONG }).optional(), badge: uiString().optional(), tone: z.enum(['default', 'accent', 'muted']).optional(), actions: systemActionItemsSchema.optional() }),
  uiTextBlockSchema,
  z.strictObject({ type: z.literal('kv'), items: z.array(uiKvItemSchema).min(1).max(24) }),
  z.strictObject({ type: z.literal('metrics'), items: z.array(uiMetricsItemSchema).min(1).max(12) }),
  z.strictObject({ type: z.literal('chart'), kind: z.enum(['bar', 'donut', 'line']), title: uiString().optional(), items: z.array(uiChartItemSchema(false, 32)).min(1).max(24) }),
  z.strictObject({
    type: z.literal('table'),
    title: uiString().optional(),
    source: uiString({ id: true }).optional(),
    columns: z.array(z.strictObject({ key: uiString({ id: true }), label: uiString(), align: z.enum(['left', 'right']).optional() })).min(1).max(12),
    rows: z.array(z.record(z.string(), z.union([uiString({ max: MAX_LONG, allowEmpty: true }), z.number().finite(), z.boolean()]))).max(100).optional(),
    empty_text: uiString().optional(),
  }),
  z.strictObject({
    type: z.literal('list'),
    title: uiString().optional(),
    source: uiString({ id: true }).optional(),
    items: z.array(z.strictObject({ title: uiString(), subtitle: uiString({ max: MAX_LONG }).optional(), badge: uiString().optional(), meta: uiString().optional(), tone: uiMetricTone.optional() })).max(50).optional(),
    empty_text: uiString().optional(),
  }),
  z.strictObject({
    type: z.literal('steps'),
    title: uiString().optional(),
    items: z.array(z.strictObject({ title: uiString(), description: uiString({ max: MAX_LONG }).optional(), status: z.enum(['done', 'active', 'pending', 'error']) })).min(1).max(20),
  }),
  z.strictObject({ type: z.literal('actions'), items: systemActionItemsSchema }),
  z.strictObject({ type: z.literal('form'), id: uiString({ id: true }).optional(), fields: uiFormFieldsSchema(16, 30, MAX_LONG), submit_label: uiString().optional() }),
  z.strictObject({
    type: z.literal('sandbox_html'),
    id: identString,
    title: uiString().optional(),
    html: z.string().refine(s => s.trim().length > 0, '必须是非空字符串').refine(s => Buffer.byteLength(s, 'utf8') <= SYSTEM_UI_SANDBOX_HTML_MAX_BYTES, `体积不能超过 ${SYSTEM_UI_SANDBOX_HTML_MAX_BYTES} 字节`),
    height: z.union([z.number().int().min(120).max(900), z.literal('viewport')]).optional(),
    sources: z.array(uiString({ id: true })).optional(),
  }),
]));

const systemUiViewSchema = z.strictObject({
  id: identString.refine(id => !SYSTEM_VIEW_RESERVED_IDS.has(id), '不能与系统内置路由冲突'),
  title: uiString({ max: 80 }),
  icon: z.enum(ALLOWED_VIEW_ICONS).optional(),
  description: uiString({ max: 240 }).optional(),
  scope: systemUiViewScopeSchema.optional(),
  data_sources: systemUiDataSourcesSchema.optional(),
  blocks: z.array(systemUiViewBlockSchema).min(1),
});

const systemUiWidgetSchema = z.strictObject({
  id: identString,
  slot: z.enum(ALLOWED_WIDGET_SLOTS),
  title: uiString({ max: 80 }).optional(),
  scope: systemUiWidgetScopeSchema.optional(),
  data_sources: systemUiDataSourcesSchema.optional(),
  ui: z.unknown().transform(v => validateUiSpec(v)).optional(),
  blocks: z.array(systemUiViewBlockSchema).min(1).optional(),
}).refine(w => (w.ui !== undefined) !== (w.blocks !== undefined), '须提供 ui 或 blocks 之一');

const systemUiSpecSchema = z.strictObject({
  version: z.literal(1, { error: '目前仅支持 1' }).default(1),
  theme: systemUiThemeSchema.optional(),
  shell: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('default'), view_id: identString.optional() }),
    z.strictObject({ mode: z.literal('replace'), view_id: identString }),
  ]).optional(),
  layout: systemUiLayoutSchema.optional(),
  presets: z.array(systemUiPresetSchema).max(SYSTEM_UI_MAX_PRESETS, `最多定义 ${SYSTEM_UI_MAX_PRESETS} 个预设`).superRefine(uniqueBy(p => p.id, 'id')).optional(),
  views: z.array(systemUiViewSchema).max(SYSTEM_UI_MAX_VIEWS).superRefine(uniqueBy(v => v.id, 'id')).optional(),
  widgets: z.array(systemUiWidgetSchema).max(SYSTEM_UI_MAX_WIDGETS).superRefine(uniqueBy(w => w.id, 'id')).optional(),
});

function validateLayoutReferences(layout: SystemUiLayout | undefined, viewIds: ReadonlySet<string>, prefix: string): void {
  if (layout?.nav_order) {
    for (const id of layout.nav_order) {
      if (!NAV_ITEM_SET.has(id) && !(id.startsWith('view:') && viewIds.has(id.slice(5)))) {
        fail(`${prefix}.nav_order 包含无效导航项：${id}`);
      }
    }
  }
  if (layout?.default_route) {
    const route = layout.default_route;
    if (!SYSTEM_ROUTE_SET.has(route) && !(route.startsWith('#view/') && viewIds.has(route.slice(6)))) {
      fail(`${prefix}.default_route 不在允许的路由白名单中：${route}`);
    }
  }
}

function validateBlockPresetReferences(blocks: readonly SystemUiViewBlock[], presetIds: ReadonlySet<string>, pathPrefix: string): void {
  const walk = (list: readonly SystemUiViewBlock[], prefix: string) => {
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      const p = `${prefix}[${i}]`;
      if (b.type === 'actions' || (b.type === 'hero' && Array.isArray(b.actions))) {
        const items = b.type === 'actions' ? b.items : b.actions!;
        for (let j = 0; j < items.length; j++) {
          const item = items[j];
          if (item.action_type === 'apply_preset' && item.preset_id !== null && item.preset_id !== undefined && !presetIds.has(item.preset_id)) {
            fail(`${p}.${b.type === 'actions' ? 'items' : 'actions'}[${j}].preset_id 未在 presets 中声明：${item.preset_id}`);
          }
        }
      } else if ('blocks' in b && Array.isArray(b.blocks)) {
        walk(b.blocks, `${p}.blocks`);
      } else if (b.type === 'split') {
        walk(b.left, `${p}.left`);
        walk(b.right, `${p}.right`);
      } else if (b.type === 'tabs') {
        b.items.forEach((tab, idx) => walk(tab.blocks, `${p}.items[${idx}].blocks`));
      }
    }
  };
  walk(blocks, `${pathPrefix}.blocks`);
}

export function validateSystemUiSpec(raw: unknown): SystemUiSpec {
  assertNoPrototypePollution(raw, 'spec');
  const spec = parseWithCmdError(systemUiSpecSchema, raw, 'spec') as SystemUiSpec;
  const viewIds = new Set((spec.views ?? []).map(v => v.id));
  const presetIds = new Set((spec.presets ?? []).map(p => p.id));

  const shellId = spec.shell?.mode === 'replace' ? spec.shell.view_id : undefined;
  if (shellId && !viewIds.has(shellId)) fail('shell.view_id 必须引用当前 spec 中已声明的视图');

  spec.views?.forEach((v, i) => {
    checkBlockTreeLimits(v.blocks as unknown as Record<string, unknown>[], {
      pathPrefix: `views[${i}]`,
      allowViewport: v.id === shellId,
      maxDepth: SYSTEM_UI_MAX_VIEW_DEPTH,
      maxNodes: SYSTEM_UI_MAX_VIEW_BLOCKS,
      sourceIds: new Set((v.data_sources ?? []).map(d => d.id)),
    });
    validateBlockPresetReferences(v.blocks, presetIds, `views[${i}]`);
  });
  spec.widgets?.forEach((w, i) => {
    if (!w.blocks) return;
    checkBlockTreeLimits(w.blocks as unknown as Record<string, unknown>[], {
      pathPrefix: `widgets[${i}]`,
      maxDepth: SYSTEM_UI_MAX_VIEW_DEPTH,
      maxNodes: SYSTEM_UI_MAX_VIEW_BLOCKS,
      sourceIds: new Set((w.data_sources ?? []).map(d => d.id)),
    });
    validateBlockPresetReferences(w.blocks, presetIds, `widgets[${i}]`);
  });
  validateLayoutReferences(spec.layout, viewIds, 'layout');
  spec.presets?.forEach((p, i) => {
    validateLayoutReferences(p.layout, viewIds, `presets[${i}].layout`);
  });
  const bytes = Buffer.byteLength(JSON.stringify(spec), 'utf8');
  if (bytes > SYSTEM_UI_MAX_BYTES) {
    fail(`SystemUiSpec 序列化体积 ${bytes} 字节超过上限 ${SYSTEM_UI_MAX_BYTES} 字节`);
  }
  return spec;
}

// ---------------------------------------------------------------------------
// 双向 /ws 浏览器共驾桥（UiBridge）
// ---------------------------------------------------------------------------

export type UiControlOwner = 'agent' | 'user';

export interface UiControlState {
  owner: UiControlOwner;
  session_id: string | null;
  channel_id: string | null;
  at: string | null;
}

export interface UiSessionInfo {
  connection_id: string;
  session_id: string;
  user_id: string;
  route: string;
  rev: number;
  copilot_active: boolean;
  focused: boolean;
  control_owner: UiControlOwner;
  control_updated_at: string | null;
  control_channel_id: string | null;
  connected_at: string;
  last_seen_at: string;
}

export interface UiPresenceEvent {
  agent?: string;
  role?: 'user' | 'main' | 'worker';
  channel_id: string | null;
  state: 'navigating' | 'acting' | 'confirming' | 'generating' | 'idle';
  phase?: 'generating' | 'idle';
  action?: string;
  stage?: string;
  target?: string;
  route?: string;
  label?: string;
  rev?: number;
  canvas_id?: string;
  fx?: UiPresenceFx;
  reason?: 'done' | 'interrupted' | 'taken_over' | 'timeout';
  at?: string;
}

export interface UiPresenceClearOptions {
  user_id?: string;
  channel_id?: string | null;
  agent?: string;
  role?: 'user' | 'main' | 'worker';
  reason?: 'done' | 'interrupted' | 'taken_over';
  visible?: (userId: string) => boolean;
}

interface BridgeConn {
  connectionId: string;
  userId: string;
  send: (text: string) => boolean;
  sessionId: string;
  route: string;
  rev: number;
  copilotActive: boolean;
  focused: boolean;
  controlOwner: UiControlOwner;
  controlUpdatedAt: string | null;
  controlChannelId: string | null;
  connectedAt: string;
  lastSeenMs: number;
}

interface PendingRpc {
  connectionId: string;
  userId: string;
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export const USER_TAKEN_OVER_MESSAGE = 'USER_TAKEN_OVER: 用户已接管当前界面控制权，请暂停页面操作并等待用户完成或交还控制权';
const WRITE_RPC_METHODS = new Set(['ui.navigate', 'ui.act']);

const clientMsgSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ui.hello'),
    session_id: z.string().trim().min(1).max(128),
    route: z.string().max(256).default('#channel'),
    rev: z.int().nonnegative().default(0),
    copilot_active: z.boolean().default(false),
    focused: z.boolean().default(true),
  }),
  z.object({
    type: z.literal('ui.state'),
    session_id: z.string().trim().min(1).max(128).optional(),
    route: z.string().max(256).optional(),
    rev: z.int().nonnegative().optional(),
    copilot_active: z.boolean().optional(),
    focused: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('ui.control'),
    session_id: z.string().trim().min(1).max(128).optional(),
    owner: z.enum(['user', 'agent']),
    channel_id: z.string().trim().min(1).max(128).nullable().optional(),
  }),
  z.object({
    type: z.literal('ui.rpc.result'),
    rpc_id: z.string().trim().min(1).max(128),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.object({ code: z.string().optional(), message: z.string() }).optional(),
  }),
]);

interface CachedSnapshotControl {
  id: string;
  tag?: string;
  type?: string;
  role?: string;
  label?: string;
  disabled?: boolean;
  human_only?: boolean;
  safe_click?: string;
  sensitive?: boolean;
  duplicate?: boolean;
  options?: Array<{ value: string; label?: string }>;
}

interface CachedUiSnapshot {
  rev: number | null;
  controls: Map<string, CachedSnapshotControl>;
  at: number;
}

export function createUiBridge({ now = () => Date.now() }: { now?: () => number } = {}) {
  const connections = new Map<string, BridgeConn>();
  const pending = new Map<string, PendingRpc>();
  const lastSnapshots = new Map<string, CachedUiSnapshot>();

  function cacheSnapshotFromResult(userId: string, result: unknown) {
    if (!result || typeof result !== 'object') return;
    const obj = result as Record<string, unknown>;
    if (!Array.isArray(obj.controls)) return;
    const controls = new Map<string, CachedSnapshotControl>();
    for (const raw of obj.controls) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      const id = typeof item.id === 'string' ? item.id : '';
      if (!id) continue;
      const options = Array.isArray(item.options)
        ? item.options
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object' && typeof (o as Record<string, unknown>).value === 'string'))
          .map(o => ({ value: String(o.value), ...(typeof o.label === 'string' ? { label: o.label } : {}) }))
        : undefined;
      controls.set(id, {
        id,
        ...(typeof item.tag === 'string' ? { tag: item.tag } : {}),
        ...(typeof item.type === 'string' ? { type: item.type } : {}),
        ...(typeof item.role === 'string' ? { role: item.role } : {}),
        ...(typeof item.label === 'string' ? { label: item.label } : {}),
        ...(typeof item.disabled === 'boolean' ? { disabled: item.disabled } : {}),
        ...(typeof item.human_only === 'boolean' ? { human_only: item.human_only } : {}),
        ...(typeof item.safe_click === 'string' ? { safe_click: item.safe_click } : {}),
        ...(typeof item.sensitive === 'boolean' ? { sensitive: item.sensitive } : {}),
        ...(typeof item.duplicate === 'boolean' ? { duplicate: item.duplicate } : {}),
        ...(options ? { options } : {}),
      });
    }
    const rev = typeof obj.rev === 'number' && Number.isInteger(obj.rev) ? obj.rev : null;
    lastSnapshots.set(userId, { rev, controls, at: now() });
  }

  function toInfo(conn: BridgeConn): UiSessionInfo {
    return {
      connection_id: conn.connectionId,
      session_id: conn.sessionId,
      user_id: conn.userId,
      route: conn.route,
      rev: conn.rev,
      copilot_active: conn.copilotActive,
      focused: conn.focused,
      control_owner: conn.controlOwner,
      control_updated_at: conn.controlUpdatedAt,
      control_channel_id: conn.controlChannelId,
      connected_at: conn.connectedAt,
      last_seen_at: new Date(conn.lastSeenMs).toISOString(),
    };
  }

  function selectSession(userId: string): BridgeConn | undefined {
    let best: BridgeConn | undefined;
    for (const conn of connections.values()) {
      if (conn.userId !== userId) continue;
      if (!best) {
        best = conn;
        continue;
      }
      if (conn.focused !== best.focused) {
        if (conn.focused) best = conn;
      } else if (conn.lastSeenMs > best.lastSeenMs) {
        best = conn;
      }
    }
    return best;
  }

  function sendToUser(userId: string, payload: unknown): number {
    const frame = JSON.stringify(payload);
    let sent = 0;
    for (const conn of connections.values()) {
      if (conn.userId !== userId) continue;
      if (conn.send(frame)) sent++;
    }
    return sent;
  }

  function getControlState(userId?: string): UiControlState {
    let holder: BridgeConn | undefined;
    let latest: BridgeConn | undefined;
    for (const conn of connections.values()) {
      if (userId !== undefined && conn.userId !== userId) continue;
      if (!latest || conn.lastSeenMs > latest.lastSeenMs) latest = conn;
      if (conn.controlOwner === 'user') {
        if (!holder || (conn.controlUpdatedAt ?? '') > (holder.controlUpdatedAt ?? '') || conn.lastSeenMs > holder.lastSeenMs) {
          holder = conn;
        }
      }
    }
    if (holder) {
      return {
        owner: 'user',
        session_id: holder.sessionId,
        channel_id: holder.controlChannelId,
        at: holder.controlUpdatedAt,
      };
    }
    return {
      owner: 'agent',
      session_id: latest?.sessionId ?? null,
      channel_id: latest?.controlChannelId ?? null,
      at: latest?.controlUpdatedAt ?? null,
    };
  }

  function clearPresence(opts?: UiPresenceClearOptions): number {
    const payload: { type: 'ui.presence' } & UiPresenceEvent = {
      type: 'ui.presence',
      state: 'idle',
      phase: 'idle',
      channel_id: opts?.channel_id ?? null,
      ...(opts?.agent !== undefined ? { agent: opts.agent } : {}),
      ...(opts?.role !== undefined ? { role: opts.role } : {}),
      ...(opts?.reason !== undefined ? { reason: opts.reason } : {}),
      at: new Date(now()).toISOString(),
    };
    if (opts?.user_id !== undefined) {
      return sendToUser(opts.user_id, payload);
    }
    const frame = JSON.stringify(payload);
    let sent = 0;
    for (const conn of connections.values()) {
      if (opts?.visible && !opts.visible(conn.userId)) continue;
      if (conn.send(frame)) sent++;
    }
    return sent;
  }

  return {
    onConnect(connectionId: string, userId: string, send: (text: string) => boolean) {
      const ts = now();
      connections.set(connectionId, {
        connectionId,
        userId,
        send,
        sessionId: connectionId,
        route: '#channel',
        rev: 0,
        copilotActive: false,
        focused: true,
        controlOwner: 'agent',
        controlUpdatedAt: null,
        controlChannelId: null,
        connectedAt: new Date(ts).toISOString(),
        lastSeenMs: ts,
      });
    },

    onMessage(connectionId: string, rawText: string) {
      const conn = connections.get(connectionId);
      if (!conn) return;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        return;
      }
      const parsed = clientMsgSchema.safeParse(parsedJson);
      if (!parsed.success) return;
      const msg = parsed.data;
      const ts = now();
      conn.lastSeenMs = ts;

      if (msg.type === 'ui.hello') {
        conn.sessionId = msg.session_id;
        conn.route = msg.route;
        conn.rev = msg.rev;
        conn.copilotActive = msg.copilot_active;
        conn.focused = msg.focused;
        const control = getControlState(conn.userId);
        conn.send(JSON.stringify({
          type: 'ui.control.updated',
          owner: control.owner,
          session_id: control.session_id ?? conn.sessionId,
          channel_id: control.channel_id,
          at: control.at,
        }));
        return;
      }
      if (msg.type === 'ui.state') {
        if (msg.session_id !== undefined) conn.sessionId = msg.session_id;
        if (msg.route !== undefined) conn.route = msg.route;
        if (msg.rev !== undefined) conn.rev = msg.rev;
        if (msg.copilot_active !== undefined) conn.copilotActive = msg.copilot_active;
        if (msg.focused !== undefined) conn.focused = msg.focused;
        return;
      }
      if (msg.type === 'ui.control') {
        if (msg.session_id !== undefined) conn.sessionId = msg.session_id;
        const at = new Date(ts).toISOString();
        const channelId = msg.channel_id ?? null;
        if (msg.owner === 'agent') {
          for (const item of connections.values()) {
            if (item.userId !== conn.userId) continue;
            item.controlOwner = 'agent';
            item.controlUpdatedAt = at;
            item.controlChannelId = channelId;
          }
        } else {
          conn.controlOwner = 'user';
          conn.controlUpdatedAt = at;
          conn.controlChannelId = channelId;
        }
        sendToUser(conn.userId, {
          type: 'ui.control.updated',
          owner: msg.owner,
          session_id: conn.sessionId,
          channel_id: channelId,
          at,
        });
        if (msg.owner === 'user') {
          for (const [rpcId, waiter] of [...pending.entries()]) {
            if (waiter.userId !== conn.userId || !WRITE_RPC_METHODS.has(waiter.method)) continue;
            pending.delete(rpcId);
            clearTimeout(waiter.timer);
            waiter.reject(new CmdError('CONFLICT', USER_TAKEN_OVER_MESSAGE));
          }
          clearPresence({
            user_id: conn.userId,
            channel_id: channelId,
            reason: 'taken_over',
          });
        }
        return;
      }
      const waiter = pending.get(msg.rpc_id);
      if (!waiter || waiter.connectionId !== connectionId) return;
      pending.delete(msg.rpc_id);
      clearTimeout(waiter.timer);
      if (msg.ok) {
        if (waiter.method === 'ui.snapshot' || waiter.method === 'ui.navigate') {
          cacheSnapshotFromResult(waiter.userId, msg.result);
        } else if (waiter.method === 'ui.act' && msg.result && typeof msg.result === 'object') {
          const nextRev = (msg.result as Record<string, unknown>).rev;
          const snap = lastSnapshots.get(waiter.userId);
          if (snap && typeof nextRev === 'number' && Number.isInteger(nextRev)) {
            snap.rev = nextRev;
          }
        }
        waiter.resolve(msg.result);
      } else {
        const code = msg.error?.code === 'CONFLICT'
          ? 'CONFLICT'
          : msg.error?.code === 'FORBIDDEN'
            ? 'FORBIDDEN'
            : msg.error?.code === 'INVALID_ARGUMENTS'
              ? 'INVALID_ARGUMENTS'
              : 'EXECUTION_FAILED';
        waiter.reject(new CmdError(code, msg.error?.message ?? '浏览器页面操作执行失败'));
      }
    },

    onDisconnect(connectionId: string) {
      const removed = connections.get(connectionId);
      connections.delete(connectionId);
      for (const [rpcId, waiter] of pending) {
        if (waiter.connectionId !== connectionId) continue;
        pending.delete(rpcId);
        clearTimeout(waiter.timer);
        waiter.reject(new CmdError('CONFLICT', '浏览器页面协助连接已断开'));
      }
      if (removed && removed.controlOwner === 'user') {
        const stillTakenOver = [...connections.values()].some(
          conn => conn.userId === removed.userId && conn.controlOwner === 'user',
        );
        if (!stillTakenOver) {
          const at = new Date(now()).toISOString();
          for (const conn of connections.values()) {
            if (conn.userId !== removed.userId) continue;
            conn.controlOwner = 'agent';
            conn.controlUpdatedAt = at;
            conn.controlChannelId = null;
          }
          sendToUser(removed.userId, {
            type: 'ui.control.updated',
            owner: 'agent',
            session_id: removed.sessionId,
            channel_id: removed.controlChannelId,
            at,
          });
        }
      }
    },

    callClient(userId: string, method: string, params: Record<string, unknown>, timeoutMs = 8000): Promise<unknown> {
      const target = selectSession(userId);
      if (!target) {
        return Promise.reject(new CmdError('CONFLICT', '当前用户没有活跃的浏览器界面连接'));
      }
      const rpcId = `rpc_${randomBytes(8).toString('hex')}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(rpcId);
          reject(new CmdError('EXECUTION_FAILED', `浏览器页面操作调用 ${method} 超时`));
        }, timeoutMs);
        timer.unref();
        pending.set(rpcId, { connectionId: target.connectionId, userId, method, resolve, reject, timer });
        const ok = target.send(JSON.stringify({ type: 'ui.rpc', rpc_id: rpcId, method, params }));
        if (!ok) {
          pending.delete(rpcId);
          clearTimeout(timer);
          reject(new CmdError('CONFLICT', '浏览器页面协助连接已断开'));
        }
      });
    },

    emitPresence(userId: string, event: UiPresenceEvent): number {
      return sendToUser(userId, {
        type: 'ui.presence',
        ...event,
        at: event.at ?? new Date(now()).toISOString(),
      });
    },

    clearPresence,

    getControlState,

    isUserTakenOver(userId?: string): boolean {
      return getControlState(userId).owner === 'user';
    },

    emitVersionUpdated(
      userId: string,
      state: UiVersionState,
      action?: 'rollback' | 'capability_revoke' | 'preset',
      meta?: { revoked_project?: string; revoked_capability?: string },
    ): number {
      return sendToUser(userId, {
        type: 'ui.version.updated',
        user_id: userId,
        state,
        action,
        ...(meta?.revoked_project ? { revoked_project: meta.revoked_project } : {}),
        ...(meta?.revoked_capability ? { revoked_capability: meta.revoked_capability } : {}),
        draft_rev: state.draft?.rev ?? null,
        updated_at: state.draft?.updated_at ?? state.draft?.created_at ?? null,
        active_preset_id: state.active_preset_id,
      });
    },

    getCachedSnapshot(userId: string): CachedUiSnapshot | null {
      return lastSnapshots.get(userId) ?? null;
    },

    listSessions(userId: string): UiSessionInfo[] {
      const result: UiSessionInfo[] = [];
      for (const conn of connections.values()) {
        if (conn.userId === userId) result.push(toInfo(conn));
      }
      return result;
    },

    onlineUserIds(): string[] {
      return [...new Set([...connections.values()].map(c => c.userId))];
    },
  };
}

export type UiBridge = ReturnType<typeof createUiBridge>;

// ---------------------------------------------------------------------------
// ui.manifest：前端开发契约（按需读取，不占常规 Prompt 上下文）
// ---------------------------------------------------------------------------

export function buildUiManifest() {
  return {
    version: 1,
    limits: {
      spec_max_bytes: SYSTEM_UI_MAX_BYTES,
      custom_css_max_bytes: SYSTEM_UI_CUSTOM_CSS_MAX_BYTES,
      sandbox_html_max_bytes: SYSTEM_UI_SANDBOX_HTML_MAX_BYTES,
      max_tokens: SYSTEM_UI_MAX_TOKENS,
      max_views: SYSTEM_UI_MAX_VIEWS,
      max_widgets: SYSTEM_UI_MAX_WIDGETS,
      max_presets: SYSTEM_UI_MAX_PRESETS,
      max_scope_items: SYSTEM_UI_MAX_SCOPE_ITEMS,
      max_data_sources_per_view: SYSTEM_UI_MAX_DATA_SOURCES,
      max_view_blocks: SYSTEM_UI_MAX_VIEW_BLOCKS,
      max_view_depth: SYSTEM_UI_MAX_VIEW_DEPTH,
    },
    host_theme_tokens: [...HOST_THEME_TOKENS],
    effects_schema: {
      path: 'theme.effects',
      merge_note: '支持 ui.draft_save({ merge: true }) 深度合并；单个子字段传 null 可恢复默认，effects: null 可清空整组特效。',
      presence_fx: 'ui.navigate / ui.act / ui.draft_save / ui.confirm 支持可选 fx: { aura_style?, aura_opacity?, aura_colors? }，在本次动作期间临时覆写氛围光并在 idle/接管时自动清除。',
      fields: {
        glass_opacity: { type: 'number', min: SYSTEM_UI_EFFECTS_BOUNDS.glass_opacity.min, max: SYSTEM_UI_EFFECTS_BOUNDS.glass_opacity.max, desc: '玻璃/浮层表面不透明度' },
        glass_blur: { type: 'number', min: SYSTEM_UI_EFFECTS_BOUNDS.glass_blur.min, max: SYSTEM_UI_EFFECTS_BOUNDS.glass_blur.max, unit: 'px', desc: '玻璃模糊强度' },
        scrim_color: { type: 'css_color', max_length: SYSTEM_UI_EFFECTS_BOUNDS.color_max_length, desc: '弹窗/抽屉蒙板颜色（hex / rgb / rgba / hsl / hsla / oklch / color-mix）' },
        scrim_opacity: { type: 'number', min: SYSTEM_UI_EFFECTS_BOUNDS.scrim_opacity.min, max: SYSTEM_UI_EFFECTS_BOUNDS.scrim_opacity.max, desc: '弹窗/抽屉蒙板不透明度' },
        aura_style: { type: 'enum', values: [...ALLOWED_AURA_EFFECT_STYLES], desc: '边缘氛围光特效风格' },
        aura_opacity: { type: 'number', min: SYSTEM_UI_EFFECTS_BOUNDS.aura_opacity.min, max: SYSTEM_UI_EFFECTS_BOUNDS.aura_opacity.max, desc: '边缘氛围光不透明度' },
        aura_colors: { type: 'css_color[]', min_items: SYSTEM_UI_EFFECTS_BOUNDS.aura_colors_min, max_items: SYSTEM_UI_EFFECTS_BOUNDS.aura_colors_max, desc: '自定义氛围光配色（1–3 个安全 CSS 色值）' },
        backdrop_effect: { type: 'enum', values: [...ALLOWED_BACKDROP_EFFECT_STYLES], desc: '全局非阻塞环境背景光效' },
        backdrop_opacity: { type: 'number', min: SYSTEM_UI_EFFECTS_BOUNDS.backdrop_opacity.min, max: SYSTEM_UI_EFFECTS_BOUNDS.backdrop_opacity.max, desc: '环境背景光效不透明度' },
        motion_intensity: { type: 'enum', values: [...ALLOWED_MOTION_INTENSITIES], desc: '全站动效张力（遵守 prefers-reduced-motion）' },
      },
      example: {
        theme: {
          effects: {
            glass_opacity: 0.78,
            glass_blur: 20,
            scrim_color: '#0f172a',
            scrim_opacity: 0.55,
            aura_style: 'neon',
            aura_opacity: 0.85,
            aura_colors: ['#38bdf8', '#a855f7', '#ec4899'],
            backdrop_effect: 'aurora-mesh',
            backdrop_opacity: 0.28,
            motion_intensity: 'vivid',
          },
        },
      },
    },
    protected_selectors: [...HOST_PROTECTED_SELECTORS],
    safe_click_kinds: [...SAFE_CLICK_KINDS],
    form_max_steps: UI_ACT_FORM_MAX_STEPS,
    wait_max_ms: UI_ACT_WAIT_MAX_MS,
    target_registry: UI_TARGET_REGISTRY,
    routes: [...ALLOWED_SYSTEM_ROUTES, '#view/<view_id>'],
    hidden_sections_whitelist: [...ALLOWED_HIDDEN_SECTIONS],
    nav_items_whitelist: [...ALLOWED_NAV_ITEMS, 'view:<view_id>'],
    widget_slots: [...ALLOWED_WIDGET_SLOTS],
    view_icons: [...ALLOWED_VIEW_ICONS],
    config_anchors: [
      'nav.approvals', 'nav.schedules', 'nav.project-settings', 'nav.settings',
      'settings.system', 'settings.roles', 'settings.providers', 'settings.apps', 'settings.connectors', 'settings.credentials', 'settings.accounts',
      'channel.composer', 'channel.activity', 'channel.settings',
    ],
    shell: { modes: ['default', 'replace'], replace_requires: 'view_id in views', sandbox_height: { local: [120, 900], replace_view: 'viewport' } },
    staged_preview: {
      tip: '复杂 Gen UI 建议分 2–3 个可验证阶段调用 ui.draft_save（theme -> layout/views -> shell），后续阶段传 merge: true 原地增量合并草稿，并附 stage 与 target 驱动协作光标实时跟随预览。',
      stages: ['theme', 'layout', 'views', 'shell', 'polish'],
      targets: ['theme', 'sidebar', 'main', 'shell'],
    },
    data_sources: {
      projects: { fields: ['id', 'name', 'kind', 'auto_run', 'created_at'] },
      channels: { fields: ['id', 'project', 'name', 'unread', 'source_kind', 'archived_at', 'pinned_at'] },
      schedules: { fields: ['id', 'name', 'trigger_kind', 'enabled', 'next_run_at', 'last_status', 'channel_id'] },
      approvals: { fields: ['id', 'project', 'channel', 'cmd', 'status', 'state', 'target', 'created_at'] },
      apps: { fields: ['id', 'name', 'kind', 'builtin', 'enabled'] },
      peers: { fields: ['id', 'name', 'kind', 'builtin', 'enabled'] },
      records: { fields: ['id', 'channel', 'kind', 'outcome', 'created_at'] },
      messages: { fields: ['id', 'channel', 'from', 'origin', 'body', 'created_at'] },
    },
    scope: {
      view: '{ projects?: string[] }（省略时在所有项目侧栏可见）',
      widget: '{ projects?: string[], channels?: string[], channel_kinds?: ("normal" | "peer")[] }',
      channel_top_default: 'channel.top 插槽省略 scope.channel_kinds 时默认仅挂载于普通频道（["normal"]），自动排除跨节点协作频道（source_kind === "peer"）；如需挂载到协作频道须显式声明 channel_kinds 含 "peer"。',
    },
    presets: {
      schema: 'presets?: [{ id, label, description?, theme?, layout? }]（最多 20 项，沿用与 theme/layout 相同的严格 CSS、token 与同源静态媒体校验）',
      cmd: 'ui.preset_apply({ preset_id: string | null })（确定性切换并持久化当前用户激活预设，传 null 恢复基础配置；零 LLM 调用、不向任何频道发消息）',
      declarative_action: '{ id, label, action_type: "apply_preset", preset_id: string | null }（按钮自动反映激活态）',
      guidance: '壁纸、主题、密度、布局等确定性外观切换优先用 presets + apply_preset（ui.preset_apply），不要通过聊天发 [视图操作] 让 Agent 改草稿。',
    },
    action_targets: {
      default: 'ui_copilot',
      values: ['ui_copilot', 'current_channel', '{ channel: "<channel_id>" }'],
      rules: 'ui_copilot 仅路由到当前有效且非协作频道（source_kind !== "peer"）的小窗频道 -> 当前项目默认普通频道 -> 当前活跃普通频道，绝不静默回退到协作频道或任意首频道；无法解析时明确报错。',
    },
    capabilities: { can_act: 'boolean', requires_human_confirm: 'boolean', disabled_reason: 'optional string code' },
    sandbox_html_bridge: {
      iframe_sandbox: 'allow-scripts',
      capabilities: {
        default_allowed: ['same-origin /assets/artifact:... static media (images/fonts)'],
        requestable: ['js', 'runtime:wasm', 'asset:<exact-origin>', 'connect:<exact-origin>'],
        notes: '在 ui.draft_save 的 capabilities[] 中声明。js 开启沙盒脚本与有界 resize；runtime:wasm 与 js 配合在 script-src 追加 wasm-unsafe-eval（永不开启 unsafe-eval）。外域能力禁止 * 通配符。',
      },
      asset_bridge: {
        requestAsset: 'window.OCTO_SANDBOX.requestAsset(url) -> Promise<{ ok, blob, blob_url, content_type }>（图片/字体静态媒体）',
        requestAssetBuffer: 'window.OCTO_SANDBOX.requestAssetBuffer(url) -> Promise<{ buffer: ArrayBuffer, mimeType: string }>（通过 Transferable 零拷贝传递 .wasm/.spz/.glb 等二进制产物，最大 100 MiB，拦截 HTML/SVG/XML/JS）',
      },
      rendering_guidance: {
        standard_ui: '常规表单、看板、工作台与对话界面直接使用标准 HTML/CSS（零审批、即时加载）。',
        heavy_graphics: '3D、Gaussian Splatting、粒子或重型图形场景采用混合架构：全屏 <canvas>（单线程 WebGL2，按需配合 capabilities: ["js", "runtime:wasm"] 与 OCTO_SANDBOX.requestAssetBuffer 读取 .wasm/.spz/.glb 产物）+ 轻量 HTML HUD 浮层承载清晰文字、对话与中文 IME 输入。',
        lan_http_compat: '始终保持局域网非 localhost HTTP 可用，禁止将 WebGPU 或 SharedArrayBuffer 作为唯一渲染路径。',
      },
      host_to_sandbox: {
        types: ['ui.snapshot', 'ui.patch'],
        payload: '{ owner, spec_version, data_revision, route, sources, theme }; patch replaces changed sources, null clears a source',
      },
      sandbox_to_host: {
        type: 'ui.intent',
        payload: '{ owner, spec_version, request_id, kind: "navigate" | "open_modal" | "apply_preset" | "chat" | "confirm", route?, modal?, params?, preset_id?, text?, label?, value?, target? }',
        routes: [...ALLOWED_SYSTEM_ROUTES, '#view/<view_id>', '#channel/<channel_id>', '#schedules/<project_id>', '#project-settings/<project_id>[/app|role|rec]'],
        modals: { approval: '{ id: number }', delete_project: '{ id: string }', delete_app: '{ id: string }' },
        apply_preset: '{ kind: "apply_preset", preset_id: string | null }（亦兼容旧 octopus:intent 的 { type: "apply_preset", preset_id }，直调 ui.preset_apply 不发聊天）',
        result: '{ type: "ui.intent_result", request_id, ok, route?, active_preset_id?, channel?, error_code?, error? }',
      },
    },
    confirmation: {
      cmd: 'ui.confirm',
      actions: '{ id, label, tone?, exec?: { cmd, args?, draft_id?, version_id? } }，最多 4 项',
      allowed_commands: UI_EXEC_ALLOWLIST,
      channel_post: '在 actions.items[].exec 或 form.exec 设置 { cmd, args?, include_values? }。表单可将校验后的字段传给命令，固定 args 不可覆盖。',
      cancel_action: ['none', 'ui.version_discard', 'ui.version_rollback', 'ui.version_reset'],
      default_publish_actions: ['确认保存新版 UI', '撤回草稿', '暂不发布'],
      execution: '带 exec 的按钮和表单由系统先执行再回传 ui_answer。收到 execution.mode=executed 后无需再次调用对应命令（包括 ui.version_*）。reply_only 仅记录作答。',
    },
    examples: {
      theme_and_view_draft: {
        cmd: 'ui.draft_save',
        arguments: {
          title: '深海玻璃工作台',
          summary: '自定义深色主题变量并新增实时值班看板视图',
          spec: {
            version: 1,
            theme: {
              mode: 'dark',
              surface: 'glass',
              tokens: { '--accent': 'oklch(0.72 0.16 230)', '--r-lg': '18px' },
              custom_css: '.card { backdrop-filter: blur(12px); }',
            },
            views: [
              {
                id: 'ops-board',
                title: '值班看板',
                icon: 'chart',
                data_sources: [{ id: 'pending', kind: 'approvals', limit: 20 }],
                blocks: [
                  { type: 'hero', title: '今日值班总览', subtitle: '绑定真实只读审批与计划数据' },
                  { type: 'table', title: '待审批', source: 'pending', columns: [{ key: 'cmd', label: '指令' }, { key: 'status', label: '状态' }] },
                ],
              },
            ],
          },
        },
      },
      confirm_before_publish: {
        cmd: 'ui.confirm',
        arguments: {
          title: '确认发布新界面版本',
          summary: '草稿已在当前浏览器预览，请点击下方按钮固化为新版本或撤回。',
          confirm_action: 'ui.version_publish',
          confirm_label: '固化为新版本',
          cancel_label: '暂不发布',
        },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// 注册全部系统 UI 共驾与版本管理命令
// ---------------------------------------------------------------------------

const DRAFT_STAGE_LABELS: Record<string, string> = {
  theme: '配置主题配色',
  layout: '搭建界面布局',
  views: '更新界面视图',
  shell: '构建界面壳层',
  polish: '打磨界面细节',
};

const DRAFT_TARGET_RE = /^(?:theme|sidebar|main|shell|[a-zA-Z0-9_.:-]{1,64}|\[data-(?:slot|view)="[a-zA-Z0-9_.:-]{1,64}"\])$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mergeById(base: unknown[], incoming: unknown[]): unknown[] {
  const result = base.slice();
  const indexById = new Map<string, number>();
  result.forEach((item, idx) => {
    if (isPlainRecord(item) && typeof item.id === 'string') indexById.set(item.id, idx);
  });
  for (const item of incoming) {
    if (isPlainRecord(item) && typeof item.id === 'string' && indexById.has(item.id)) {
      result[indexById.get(item.id)!] = item;
    } else {
      if (isPlainRecord(item) && typeof item.id === 'string') indexById.set(item.id, result.length);
      result.push(item);
    }
  }
  return result;
}

function mergeThemeEffects(baseEffects: unknown, incomingEffects: unknown): unknown {
  if (incomingEffects === null || incomingEffects === undefined) return undefined;
  if (!isPlainRecord(incomingEffects)) return incomingEffects;
  const next: Record<string, unknown> = isPlainRecord(baseEffects) ? { ...baseEffects } : {};
  for (const [ek, ev] of Object.entries(incomingEffects)) {
    if (ev === null || ev === undefined) delete next[ek];
    else next[ek] = ev;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function mergeSystemUiSpec(base: unknown, incoming: unknown): unknown {
  assertNoPrototypePollution(incoming, 'spec');
  if (!isPlainRecord(base) || !isPlainRecord(incoming)) return incoming;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(incoming)) {
    if (key === 'theme' && isPlainRecord(val) && isPlainRecord(base.theme)) {
      const mergedTheme: Record<string, unknown> = { ...base.theme, ...val };
      if (isPlainRecord(val.tokens) && isPlainRecord(base.theme.tokens)) {
        mergedTheme.tokens = { ...base.theme.tokens, ...val.tokens };
      }
      if ('effects' in val) {
        const nextEffects = mergeThemeEffects(base.theme.effects, val.effects);
        if (nextEffects !== undefined) mergedTheme.effects = nextEffects;
        else delete mergedTheme.effects;
      }
      merged.theme = mergedTheme;
    } else if (key === 'theme' && isPlainRecord(val) && 'effects' in val) {
      const mergedTheme: Record<string, unknown> = { ...val };
      const nextEffects = mergeThemeEffects(undefined, val.effects);
      if (nextEffects !== undefined) mergedTheme.effects = nextEffects;
      else delete mergedTheme.effects;
      merged.theme = mergedTheme;
    } else if (key === 'layout' && isPlainRecord(val) && isPlainRecord(base.layout)) {
      merged.layout = { ...base.layout, ...val };
    } else if ((key === 'views' || key === 'widgets' || key === 'presets') && Array.isArray(val) && Array.isArray(base[key])) {
      merged[key] = mergeById(base[key] as unknown[], val);
    } else if (key === 'shell' && (val === null || val === undefined)) {
      delete merged.shell;
    } else {
      merged[key] = val;
    }
  }
  if (merged.version === undefined) merged.version = 1;
  return merged;
}

function resolveDraftStageLabel(stage: string | undefined, spec: unknown): string {
  if (stage) {
    const key = stage.trim().toLowerCase();
    return DRAFT_STAGE_LABELS[key] ?? stage.trim();
  }
  if (isPlainRecord(spec)) {
    if (spec.shell) return DRAFT_STAGE_LABELS.shell;
    if (Array.isArray(spec.views) && spec.views.length > 0) return DRAFT_STAGE_LABELS.views;
    if (spec.layout) return DRAFT_STAGE_LABELS.layout;
    if (spec.theme) return DRAFT_STAGE_LABELS.theme;
  }
  return '更新界面草稿';
}

function resolveDraftTarget(target: string | undefined, stage: string | undefined, spec: unknown): string {
  if (target) return target;
  const key = stage?.trim().toLowerCase();
  if (key === 'shell') return 'shell';
  if (key === 'layout') return 'sidebar';
  if (key === 'views') return 'main';
  if (key === 'theme') return 'theme';
  if (isPlainRecord(spec)) {
    if (spec.shell) return 'shell';
    if (Array.isArray(spec.views) && spec.views.length > 0) return 'main';
    if (spec.layout) return 'sidebar';
    if (spec.theme) return 'theme';
  }
  return 'main';
}

function isAllowedNavigateRoute(route: string): boolean {
  const trimmed = route.trim();
  if (!trimmed.startsWith('#')) return false;
  const base = `#${trimmed.slice(1).split('/')[0]}`;
  if (SYSTEM_ROUTE_SET.has(base)) return true;
  if (trimmed.startsWith('#view/')) {
    const viewId = trimmed.slice(6);
    return IDENT_RE.test(viewId);
  }
  return false;
}

export function registerUiCopilotCmds(
  register: Register,
  { store, mailbox, bridge, turns, now = () => new Date(), rpcTimeoutMs = 8000 }: {
    store: Store;
    mailbox: Mailbox;
    bridge: UiBridge;
    turns?: Pick<Turns, 'users'> & Partial<Pick<Turns, 'triggeredBy'>>;
    now?: () => Date;
    rpcTimeoutMs?: number;
  },
) {
  const text = z.string().trim().min(1);
  const versionId = text.max(80);
  const draftRev = z.number().int().positive();
  const draftConflict = () => new CmdError('CONFLICT', '草稿已变更，请刷新后重新确认。');
  const notifyVersion = (
    userId: string,
    state: UiVersionState,
    afterCommit?: (notify: () => void) => void,
    report?: Row | null,
    action?: 'rollback' | 'capability_revoke' | 'preset',
    meta?: { revoked_project?: string; revoked_capability?: string },
  ) => {
    const notify = () => {
      bridge.emitVersionUpdated(userId, state, action, meta);
      if (report) mailbox.publish(report);
    };
    if (afterCommit) afterCommit(notify);
    else notify();
  };
  type UiVersionEventType = 'ui.version.discarded' | 'ui.version.published' | 'ui.version.rolled_back' | 'ui.version.reset' | 'ui.version.deleted';
  function toUiVersionMeta(v: UiVersion) {
    return {
      id: v.id,
      user_id: v.user_id,
      version: v.version,
      status: v.status,
      title: v.title,
      summary: v.summary,
      active: v.active,
      created_by: v.created_by,
      created_at: v.created_at,
      updated_at: v.updated_at,
      rev: v.rev,
      published_at: v.published_at,
      discarded_at: v.discarded_at,
    };
  }
  function resolveEventChannel(userId: string, ...candidates: (Pick<UiVersion, 'source_project' | 'source_channel'> | null | undefined)[]): { project: string; channel: string } | null {
    for (const item of candidates) {
      if (!item?.source_channel) continue;
      const found = store.getChannel(item.source_channel);
      if (found && (!item.source_project || found.project === item.source_project)) {
        if (store.lastChannelUser(found.id) !== userId) continue;
        return { project: found.project, channel: found.id };
      }
    }
    return null;
  }
  function recordUiVersionEvent(
    type: UiVersionEventType,
    body: string,
    object: string,
    payload: Record<string, string | number | boolean | null>,
    target: { project: string; channel: string } | null,
    meta: { caller: string; request_id?: string; deliver: boolean; at: string },
  ): Row | null {
    if (target && meta.deliver) {
      return mailbox.systemEvent(target.channel, body, {
        type,
        object,
        deliver: true,
        caller: meta.caller,
        request_id: meta.request_id ?? null,
        payload,
      });
    }
    store.events.append(type, { ...payload, object, body }, {
      ...(target ? { project: target.project, channel: target.channel } : {}),
      at: meta.at,
      origin: { caller: meta.caller, request_id: meta.request_id ?? null, cause_id: null },
    });
    return null;
  }

  // 严格解析目标 user_id，防止跨用户越权：
  // - user 角色恒为自身 caller（user:<account>）
  // - Agent 角色优先使用当前轮次可信上下文绑定的触发用户；若当前轮次含多位用户则直接拒绝
  // - 无轮次绑定时退回频道用户解析；在 strictMultiUser 模式下，多用户频道拒绝猜测归属。
  function resolveTargetUser(caller: string, options?: { strictMultiUser?: boolean }): { userId: string; channelId: string | null; role: 'user' | 'main' | 'worker' } {
    const role = roleOf(caller);
    if (!role) throw new CmdError('FORBIDDEN', '无法识别调用者身份');
    if (role === 'user') return { userId: caller, channelId: null, role };
    const agent = parseAgent(caller);
    if (!agent) throw new CmdError('FORBIDDEN', '非法 Agent 地址');
    const turnTriggeredBy = turns?.triggeredBy?.(caller);
    if (turnTriggeredBy === RESTRICTED_TRIGGERER) {
      throw new CmdError('FORBIDDEN', '当前轮次包含多位用户的消息，无法唯一确认页面协助所属用户');
    }
    if (turnTriggeredBy) {
      const acct = store.getUser(turnTriggeredBy)?.account ?? turnTriggeredBy;
      return { userId: userCaller(acct), channelId: agent.channel, role };
    }
    const turnUsers = turns?.users(caller);
    if (turnUsers && turnUsers.length === 1) {
      return { userId: turnUsers[0], channelId: agent.channel, role };
    }
    if (turnUsers && turnUsers.length > 1) {
      throw new CmdError('FORBIDDEN', '当前轮次包含多位用户的消息，无法唯一确认页面协助所属用户');
    }
    const channelUsers = store.channelUsers(agent.channel);
    const memberCount = store.channelMemberCount(agent.channel);
    if (channelUsers.length === 0) {
      throw new CmdError('FORBIDDEN', '无法确定当前页面协助所属用户，请先由用户在频道发起指令');
    }
    if (options?.strictMultiUser && (memberCount > 1 || channelUsers.length > 1)) {
      throw new CmdError('FORBIDDEN', '多用户频道缺乏当前轮次用户绑定，禁止跨用户操作或读取其他用户的界面状态');
    }
    const channelUser = store.lastChannelUser(agent.channel);
    if (channelUser) return { userId: channelUser, channelId: agent.channel, role };
    throw new CmdError('FORBIDDEN', '无法确定当前页面协助所属用户，请先由用户在频道发起指令');
  }

  function assertAgentUiControl(userId: string, role: 'user' | 'main' | 'worker') {
    if (role !== 'user' && bridge.isUserTakenOver(userId)) {
      throw new CmdError('CONFLICT', USER_TAKEN_OVER_MESSAGE);
    }
  }

  register({
    name: 'ui.manifest',
    description: '读取 Octopus 前端开发与页面协助契约（宿主 CSS 主题变量清单、安全壳保护选择器、站内路由、插槽、只读数据源结构、分阶段预览提示与 SystemUiSpec 示例）。复杂 Gen UI 可按 theme -> layout/views -> shell 分 2–3 阶段调用 ui.draft_save（附 merge: true、stage、target）实现光标跟随实时预览。',
    schema: z.strictObject({}),
    roles: ['user', 'main', 'worker'],
    risk: 'read',
    execute(_args, { caller }) {
      if (roleOf(caller) !== 'user') {
        try {
          const { userId, channelId, role } = resolveTargetUser(caller, { strictMultiUser: true });
          if (!bridge.isUserTakenOver(userId)) {
            bridge.emitPresence(userId, {
              agent: caller,
              role,
              channel_id: channelId,
              state: 'generating',
              phase: 'generating',
              action: 'manifest',
              target: 'main',
              label: '读取界面结构',
              at: now().toISOString(),
            });
          }
        } catch {
          // 无法唯一解析目标用户时保持纯只读行为，不阻断 ui.manifest，也不向共享频道广播光标。
        }
      }
      return buildUiManifest();
    },
  });

  register({
    name: 'ui.version_list',
    description: '读取目标用户的界面定制状态、版本历史与最近已丢弃草稿元数据（active、draft、versions、recent_discarded，严格按 user_id 隔离；Agent 角色仅返回元数据不含 spec）。',
    schema: z.strictObject({}),
    roles: ['user', 'main', 'worker'],
    risk: 'read',
    execute(_args, { caller }) {
      const { userId, role } = resolveTargetUser(caller, { strictMultiUser: true });
      const state = store.getUiState(userId);
      if (role === 'user') return state;
      return {
        active: state.active ? toUiVersionMeta(state.active) : null,
        draft: state.draft ? toUiVersionMeta(state.draft) : null,
        versions: state.versions.map(toUiVersionMeta),
        recent_discarded: state.recent_discarded,
        active_preset_id: state.active_preset_id,
      };
    },
  });

  function describeCapability(cap: string): string {
    if (cap === 'js') return '沙盒脚本（js）';
    if (cap === 'runtime:wasm') return '高性能渲染与计算（runtime:wasm）';
    if (cap.startsWith('asset:')) return `外域静态资源（${cap.slice('asset:'.length)}）`;
    if (cap.startsWith('connect:')) return `外域网络请求（${cap.slice('connect:'.length)}）`;
    return cap;
  }

  function buildCapabilityApprovalCard(input: {
    approvalId: string;
    userId: string;
    draftTitle: string;
    capabilities: string[];
  }): UiSpec {
    const items = input.capabilities.map(cap => ({ label: cap, value: describeCapability(cap) }));
    return {
      version: 1,
      _exec_user: input.userId,
      _system_i18n: true,
      blocks: [
        {
          type: 'card',
          title: '界面能力授权确认',
          blocks: [
            {
              type: 'text',
              content: `界面草稿「${input.draftTitle}」申请以下能力（共 ${input.capabilities.length} 项），请一次性确认授权范围：`,
            },
            { type: 'kv', items },
            {
              type: 'actions',
              items: [
                {
                  id: 'once',
                  label: '仅本次允许',
                  style: 'primary',
                  exec: { cmd: 'ui.capability_decide', args: { approval_id: input.approvalId, decision: 'once' } },
                },
                {
                  id: 'project',
                  label: '本项目允许',
                  style: 'default',
                  exec: { cmd: 'ui.capability_decide', args: { approval_id: input.approvalId, decision: 'project' } },
                },
                {
                  id: 'deny',
                  label: '拒绝',
                  style: 'danger',
                  exec: { cmd: 'ui.capability_decide', args: { approval_id: input.approvalId, decision: 'deny' } },
                },
              ],
            },
          ],
        },
      ],
    };
  }

  register({
    name: 'ui.draft_save',
    description: '校验并保存当前用户的系统界面改造草稿（SystemUiSpec v1），同步推送到该用户浏览器进入右下角对话小窗实时预览。支持可选 merge（原地合并既有活动草稿，可附 draft_id / expected_rev 并发校验）、stage 与 target 驱动生成期协作光标跟随；可通过 capabilities 声明所需额外界面能力（js、runtime:wasm、asset:<exact-origin>、connect:<exact-origin>），未批准项将合并为单张频道审批卡由真人确认。草稿不会自动固化为正式版本，须由真人在界面审批发布。',
    schema: z.strictObject({
      title: text.max(120),
      summary: text.max(500),
      spec: z.unknown(),
      merge: z.boolean().optional(),
      draft_id: versionId.optional(),
      expected_rev: draftRev.optional(),
      stage: text.max(40).optional(),
      target: text.max(80).regex(DRAFT_TARGET_RE, 'target 必须为预设区域或安全的 data-slot/data-view 标识').optional(),
      fx: uiPresenceFxSchema.optional(),
      capabilities: z.array(z.string()).max(SYSTEM_UI_MAX_CAPABILITIES).optional(),
      project: text.max(80).optional(),
    }),
    roles: ['user', 'main', 'worker'],
    risk: 'internal',
    execute({ title, summary, spec, merge = false, draft_id, expected_rev, stage, target, fx, capabilities, project }, { caller }) {
      const { userId, channelId, role } = resolveTargetUser(caller, merge ? { strictMultiUser: true } : undefined);
      assertAgentUiControl(userId, role);
      const source = channelId ? store.getChannel(channelId) : undefined;
      if (project !== undefined) {
        if (source && project !== source.project) {
          throw new CmdError('FORBIDDEN', '不能跨项目保存界面草稿或申请界面能力');
        }
        if (!store.getProject(project)) {
          throw new CmdError('NOT_FOUND', `项目不存在：${project}`);
        }
      }
      const targetProject = source?.project ?? project ?? null;
      const requested = normalizeUiCapabilities(capabilities);
      if (requested.length > 0 && !targetProject) {
        throw new CmdError('INVALID_ARGUMENTS', '申请界面能力须关联具体项目');
      }
      const ts = now();
      const at = ts.toISOString();
      const tsMs = ts.getTime();
      const { draft, granted, pending, approvalMessage } = store.transaction(() => {
        let saved: UiVersion;
        if (merge) {
          const existingDraft = store.getUiState(userId).draft;
          if (!existingDraft) throw draftConflict();
          if (draft_id !== undefined && existingDraft.id !== draft_id) throw draftConflict();
          if (expected_rev !== undefined && existingDraft.rev !== expected_rev) throw draftConflict();
          const validated = validateSystemUiSpec(mergeSystemUiSpec(existingDraft.spec, spec));
          const updated = store.updateUiDraftInPlace(userId, {
            draftId: existingDraft.id,
            expectedRev: existingDraft.rev,
            title,
            summary,
            spec: validated,
            createdBy: caller,
            sourceProject: targetProject,
            sourceChannel: source?.id ?? null,
            now: at,
          });
          if (!updated) throw draftConflict();
          saved = updated;
        } else {
          const validated = validateSystemUiSpec(spec);
          saved = store.saveUiDraft(userId, {
            title,
            summary,
            spec: validated,
            createdBy: caller,
            sourceProject: targetProject,
            sourceChannel: source?.id ?? null,
            now: at,
          });
        }
        const granted: string[] = [];
        const pending: string[] = [];
        if (targetProject) {
          for (const cap of requested) {
            if (store.hasActiveUiCapability(targetProject, cap)) granted.push(cap);
            else pending.push(cap);
          }
        }
        let approvalMessage: Row | null = null;
        if (pending.length > 0 && targetProject) {
          const targetChannelId = source?.id ?? store.listChannels(targetProject)[0]?.id;
          if (!targetChannelId) {
            throw new CmdError('INVALID_ARGUMENTS', '项目缺少可用频道，无法发起界面能力审批卡');
          }
          const approvalId = `uicap_${randomBytes(8).toString('hex')}`;
          const card = buildCapabilityApprovalCard({
            approvalId,
            userId,
            draftTitle: title,
            capabilities: pending,
          });
          const msgRow = store.insert({
            project: targetProject,
            channel: targetChannelId,
            from: caller,
            to: 'channel',
            kind: 'message',
            body: `界面草稿「${title}」申请能力：${pending.join('、')}`,
            status: 'done',
            request_id: null,
            chain_id: null,
            hops: 0,
            created_at: at,
            origin: 'system',
            reply_to: null,
            attachments: null,
            ui: card,
          });
          approvalMessage = msgRow;
          store.setUiVersionCapabilityMsgId(userId, saved.id, String(msgRow.id));
          store.createUiCapabilityApproval({
            id: approvalId,
            userId,
            project: targetProject,
            channel: targetChannelId,
            draftVersionId: saved.id,
            msgId: msgRow.id,
            capabilities: pending,
            now: tsMs,
          });
        }
        return { draft: saved, granted, pending, approvalMessage };
      });
      if (approvalMessage) mailbox.publishMessage(approvalMessage);
      const approvalMessageId = approvalMessage?.id ?? null;
      const state = store.getUiState(userId);
      const resolvedTarget = resolveDraftTarget(target, stage, spec);
      const resolvedLabel = resolveDraftStageLabel(stage, spec);
      if (role !== 'user') {
        const presenceFx = normalizePresenceFx(fx);
        bridge.emitPresence(userId, {
          agent: caller,
          role,
          channel_id: channelId,
          state: 'generating',
          phase: 'generating',
          action: 'draft_save',
          ...(stage !== undefined ? { stage } : {}),
          target: resolvedTarget,
          label: resolvedLabel,
          rev: (state.draft ?? draft).rev,
          ...(presenceFx ? { fx: presenceFx } : {}),
          at,
        });
      }
      bridge.emitVersionUpdated(userId, state);
      const capSummary = {
        requested,
        granted,
        pending,
        approval_message_id: approvalMessageId,
      };
      if (role !== 'user') {
        const latestDraft = state.draft ?? draft;
        return {
          draft: {
            ...toUiVersionMeta(latestDraft),
            source_project: latestDraft.source_project,
            source_channel: latestDraft.source_channel,
            stage: stage ?? null,
            target: resolvedTarget,
          },
          state: {
            active: state.active ? toUiVersionMeta(state.active) : null,
            draft: state.draft ? toUiVersionMeta(state.draft) : null,
            versions: state.versions.map(toUiVersionMeta),
            recent_discarded: state.recent_discarded,
            active_capabilities: state.active_capabilities,
            active_preset_id: state.active_preset_id,
          },
          capabilities: capSummary,
        };
      }
      return {
        draft: state.draft ?? draft,
        state,
        capabilities: capSummary,
      };
    },
  });

  register({
    name: 'ui.capability_decide',
    transactional: true,
    description: '由频道审批卡触发的界面能力授权处理命令（仅本次允许 / 本项目允许 / 拒绝）。仅限登录用户经由 channel.ui_respond 执行。',
    schema: z.strictObject({
      approval_id: text.max(80),
      decision: z.enum(['once', 'project', 'deny']),
    }),
    roles: ['user'],
    risk: 'internal',
    execute({ approval_id, decision }, { caller, request_id, afterCommit, fromUiRespond, uiRespondChannel, uiRespondMessageId }) {
      if (fromUiRespond !== true) {
        throw new CmdError('FORBIDDEN', '界面能力授权只能通过频道审批卡片触发');
      }
      const pending = store.getUiCapabilityApproval(approval_id);
      if (!pending || pending.decided_at !== null) {
        throw new CmdError('CONFLICT', '该界面能力授权请求已处理或已失效');
      }
      if (pending.user_id !== caller) {
        throw new CmdError('FORBIDDEN', '只能处理属于当前用户的界面能力授权请求');
      }
      if (uiRespondChannel !== pending.channel || uiRespondMessageId !== pending.msg_id) {
        throw new CmdError('FORBIDDEN', '界面能力授权消息与审批请求不匹配');
      }
      const grantedList: string[] = [];
      const ts = now();
      const at = ts.toISOString();
      const tsMs = ts.getTime();
      if (!store.decideUiCapabilityApproval(approval_id, decision, tsMs)) {
        throw new CmdError('CONFLICT', '该界面能力授权请求已处理或已失效');
      }
      if (decision === 'once' || decision === 'project') {
        for (const cap of pending.capabilities) {
          store.grantUiCapability({
            project: pending.project,
            capability: cap,
            scope: decision,
            grantedByMsgId: String(pending.msg_id),
            now: tsMs,
          });
          grantedList.push(cap);
        }
        const written = store.events.append('ui.capability.granted', {
          project: pending.project,
          draft_id: pending.draft_version_id,
          scope: decision,
          capabilities: grantedList,
          granted_by_msg_id: String(pending.msg_id),
        }, {
          project: pending.project,
          channel: pending.channel,
          at,
          origin: { caller, request_id: request_id ?? null, cause_id: null },
        });
        if (!written.duplicate) {
          mailbox.schedules.receive(written.event);
          distributeEvent(store, written.event, () => {});
        }
      } else {
        const written = store.events.append('ui.capability.denied', {
          project: pending.project,
          draft_id: pending.draft_version_id,
          capabilities: pending.capabilities,
          msg_id: String(pending.msg_id),
        }, {
          project: pending.project,
          channel: pending.channel,
          at,
          origin: { caller, request_id: request_id ?? null, cause_id: null },
        });
        if (!written.duplicate) {
          mailbox.schedules.receive(written.event);
          distributeEvent(store, written.event, () => {});
        }
      }
      const state = store.getUiState(caller);
      if (grantedList.length > 0) {
        notifyVersion(caller, state, afterCommit);
      }
      const summary = decision === 'once'
        ? `仅本次允许界面能力：${grantedList.join('、')}`
        : decision === 'project'
          ? `本项目允许界面能力：${grantedList.join('、')}`
          : `已拒绝界面能力申请：${pending.capabilities.join('、')}`;
      return { approval_id, decision, granted: grantedList, state, summary };
    },
  });

  register({
    name: 'ui.capability_list',
    description: '列出指定项目的已批准界面能力清单。仅限登录用户执行。',
    schema: z.strictObject({
      project: text.max(80),
      include_revoked: z.boolean().optional(),
    }),
    roles: ['user'],
    risk: 'read',
    execute({ project, include_revoked = false }, { caller }) {
      if (!store.getProject(project) || !store.canUserSeeProject(caller, project)) {
        throw new CmdError('NOT_FOUND', `项目不存在：${project}`);
      }
      const capabilities = store.listUiCapabilities(project, { activeOnly: !include_revoked });
      return { project, capabilities };
    },
  });

  register({
    name: 'ui.capability_revoke',
    transactional: true,
    description: '立即撤销指定项目的单条已批准界面能力，并推送最新 UI 状态使打开的页面即时降级。仅限管理员执行。',
    schema: z.strictObject({
      id: text.max(80),
      project: text.max(80).optional(),
    }),
    roles: ['user'],
    ownerOnly: true,
    risk: 'internal',
    execute({ id, project }, { caller, request_id, afterCommit }) {
      const { revoked, capability, state } = store.transaction(() => {
        const existing = store.getUiCapability(id);
        if (!existing || (project !== undefined && existing.project !== project) || !store.canUserSeeProject(caller, existing.project)) {
          throw new CmdError('NOT_FOUND', '界面能力授权记录不存在');
        }
        if (existing.revoked_at !== null) {
          return { revoked: false, capability: existing, state: store.getUiState(caller) };
        }
        const ts = now();
        const updated = store.revokeUiCapability(id, project, ts.getTime());
        if (!updated) {
          throw new CmdError('NOT_FOUND', '界面能力授权记录不存在');
        }
        const written = store.events.append('ui.capability.revoked', {
          id: updated.id,
          project: updated.project,
          capability: updated.capability,
          scope: updated.scope,
          revoked_at: updated.revoked_at,
        }, {
          project: updated.project,
          at: ts.toISOString(),
          origin: { caller, request_id: request_id ?? null, cause_id: null },
        });
        if (!written.duplicate) {
          mailbox.schedules.receive(written.event);
          distributeEvent(store, written.event, () => {});
        }
        return { revoked: true, capability: updated, state: store.getUiState(caller) };
      });
      if (revoked) {
        notifyVersion(caller, state, afterCommit, null, 'capability_revoke', {
          revoked_project: capability.project,
          revoked_capability: capability.capability,
        });
      }
      return { revoked, capability, state };
    },
  });

  register({
    name: 'ui.version_publish',
    transactional: true,
    description: '将当前登录用户的界面草稿固化为新版本并立即生效，须携带 draft_id（可选 expected_draft_rev 校验草稿修订号）。仅限登录用户执行。',
    schema: z.strictObject({
      draft_id: versionId,
      expected_draft_id: versionId.optional(),
      expected_draft_rev: draftRev.optional(),
    }),
    roles: ['user'], risk: 'internal',
    execute({ draft_id, expected_draft_id, expected_draft_rev }, { caller, request_id, afterCommit, fromUiRespond }) {
      const { version, state, report } = store.transaction(() => {
        const at = now().toISOString();
        if (expected_draft_id !== undefined && expected_draft_id !== draft_id) throw draftConflict();
        const version = store.publishUiDraft(caller, draft_id, at, expected_draft_rev);
        if (!version) throw draftConflict();
        const target = resolveEventChannel(caller, version);
        const report = recordUiVersionEvent(
          'ui.version.published',
          `用户已发布界面版本 v${version.version}「${version.title}」`,
          `ui_version:${version.id}`,
          {
            user_id: caller,
            action: 'publish',
            draft_id: version.id,
            version_id: version.id,
            version: version.version,
            title: version.title,
            summary: version.summary,
            status: 'published',
          },
          target,
          { caller, request_id, deliver: !fromUiRespond, at },
        );
        return { version, state: store.getUiState(caller), report };
      });
      notifyVersion(caller, state, afterCommit, report);
      return { version, state };
    },
  });

  register({
    name: 'ui.version_discard',
    transactional: true,
    description: '撤回当前登录用户的未发布界面草稿。审批卡必须绑定 draft_id 与修订号。',
    schema: z.strictObject({
      draft_id: versionId.optional(),
      expected_draft_id: versionId.nullable().optional(),
      expected_draft_rev: draftRev.nullable().optional(),
    }),
    roles: ['user'], risk: 'internal',
    execute({ draft_id, expected_draft_id, expected_draft_rev }, { caller, request_id, afterCommit, fromUiRespond }) {
      const { discarded, state, report } = store.transaction(() => {
        const at = now().toISOString();
        const prevDraft = store.getUiState(caller).draft;
        if (draft_id && prevDraft?.id !== draft_id) throw draftConflict();
        if (expected_draft_id !== undefined && (prevDraft?.id ?? null) !== expected_draft_id) throw draftConflict();
        if (expected_draft_rev !== undefined && (prevDraft?.rev ?? null) !== expected_draft_rev) throw draftConflict();
        const discarded = store.discardUiDraft(caller, draft_id ?? prevDraft?.id, at, expected_draft_rev ?? undefined);
        if ((draft_id || expected_draft_id || expected_draft_rev) && !discarded) throw draftConflict();
        const report = discarded && prevDraft
          ? recordUiVersionEvent(
            'ui.version.discarded',
            `用户已撤回界面草稿「${prevDraft.title}」`,
            `ui_version:${prevDraft.id}`,
            {
              user_id: caller,
              action: 'discard',
              draft_id: prevDraft.id,
              version_id: prevDraft.id,
              version: prevDraft.version,
              title: prevDraft.title,
              summary: prevDraft.summary,
              status: 'discarded',
            },
            resolveEventChannel(caller, prevDraft),
            { caller, request_id, deliver: !fromUiRespond, at },
          )
          : null;
        return { discarded, state: store.getUiState(caller), report };
      });
      if (discarded) notifyVersion(caller, state, afterCommit, report);
      return { discarded, state };
    },
  });

  register({
    name: 'ui.version_rollback',
    transactional: true,
    description: '将当前登录用户的界面回滚到指定历史版本，同时清除未提交草稿。仅限登录用户执行。',
    schema: z.strictObject({
      version_id: versionId,
      draft_id: versionId.optional(),
      expected_draft_id: versionId.nullable().optional(),
      expected_draft_rev: draftRev.nullable().optional(),
    }),
    roles: ['user'], risk: 'internal',
    execute({ version_id, draft_id, expected_draft_id, expected_draft_rev }, { caller, request_id, afterCommit, fromUiRespond }) {
      const { version, changed, state, report } = store.transaction(() => {
        const at = now().toISOString();
        const before = store.getUiState(caller);
        if (draft_id && before.draft?.id !== draft_id) throw draftConflict();
        if (expected_draft_id !== undefined && (before.draft?.id ?? null) !== expected_draft_id) throw draftConflict();
        if (expected_draft_rev !== undefined && (before.draft?.rev ?? null) !== expected_draft_rev) throw draftConflict();
        const rolled = store.rollbackUiVersion(caller, version_id, at);
        if (!rolled) throw new CmdError('NOT_FOUND', '版本不存在，请刷新后重新确认。');
        const { version, changed } = rolled;
        const target = changed ? resolveEventChannel(caller, before.draft, before.active, version) : null;
        const report = changed
          ? recordUiVersionEvent(
            'ui.version.rolled_back',
            `用户已将界面回滚至 v${version.version}「${version.title}」`,
            `ui_version:${version.id}`,
            {
              user_id: caller,
              action: 'rollback',
              version_id: version.id,
              version: version.version,
              title: version.title,
              summary: version.summary,
              discarded_draft_id: before.draft?.id ?? null,
              status: 'published',
            },
            target,
            { caller, request_id, deliver: !fromUiRespond, at },
          )
          : null;
        return { version, changed, state: store.getUiState(caller), report };
      });
      if (changed) notifyVersion(caller, state, afterCommit, report, 'rollback');
      return { version, changed, state };
    },
  });

  register({
    name: 'ui.version_reset',
    transactional: true,
    description: '将当前登录用户恢复为 Octopus 出厂默认界面，清除生效版本与未发布草稿。仅限登录用户执行。',
    schema: z.strictObject({
      draft_id: versionId.optional(),
      expected_draft_id: versionId.nullable().optional(),
      expected_draft_rev: draftRev.nullable().optional(),
    }),
    roles: ['user'], risk: 'internal',
    execute({ draft_id, expected_draft_id, expected_draft_rev }, { caller, request_id, afterCommit, fromUiRespond }) {
      const { result, state, report } = store.transaction(() => {
        const at = now().toISOString();
        const before = store.getUiState(caller);
        if (draft_id && before.draft?.id !== draft_id) throw draftConflict();
        if (expected_draft_id !== undefined && (before.draft?.id ?? null) !== expected_draft_id) throw draftConflict();
        if (expected_draft_rev !== undefined && (before.draft?.rev ?? null) !== expected_draft_rev) throw draftConflict();
        const result = store.resetUiDefault(caller, at);
        const changed = result.hadActive || result.hadDraft;
        const target = changed ? resolveEventChannel(caller, before.draft, before.active) : null;
        const report = changed
          ? recordUiVersionEvent(
            'ui.version.reset',
            '用户已恢复系统默认界面',
            `ui_version:${before.draft?.id ?? before.active?.id ?? 'default'}`,
            {
              user_id: caller,
              action: 'reset',
              had_active: result.hadActive,
              had_draft: result.hadDraft,
              previous_active_id: before.active?.id ?? null,
              previous_active_version: before.active?.version ?? null,
              discarded_draft_id: before.draft?.id ?? null,
              status: 'default',
            },
            target,
            { caller, request_id, deliver: !fromUiRespond, at },
          )
          : null;
        return { result, state: store.getUiState(caller), report };
      });
      notifyVersion(caller, state, afterCommit, report);
      return { ...result, state };
    },
  });

  register({
    name: 'ui.version_delete',
    transactional: true,
    description: '删除当前登录用户的指定非生效历史界面版本。仅限登录用户执行。',
    schema: z.strictObject({ id: versionId }),
    roles: ['user'], risk: 'internal',
    execute({ id }, { caller, request_id, afterCommit, fromUiRespond }) {
      const { deleted, state, report } = store.transaction(() => {
        const at = now().toISOString();
        const res = store.deleteUiVersion(caller, id);
        if (res.status === 'not_found') throw new CmdError('NOT_FOUND', '版本不存在，请刷新后重试。');
        if (res.status === 'active') throw new CmdError('CONFLICT', '当前生效的界面版本不能删除，请先切换为其他版本或系统默认。');
        const deleted = res.version;
        const target = resolveEventChannel(caller, deleted);
        const report = recordUiVersionEvent(
          'ui.version.deleted',
          `用户已删除界面版本 v${deleted.version}「${deleted.title}」`,
          `ui_version:${deleted.id}`,
          {
            user_id: caller,
            action: 'delete',
            version_id: deleted.id,
            version: deleted.version,
            title: deleted.title,
            summary: deleted.summary,
            status: 'deleted',
          },
          target,
          { caller, request_id, deliver: !fromUiRespond, at },
        );
        return { deleted, state: store.getUiState(caller), report };
      });
      notifyVersion(caller, state, afterCommit, report);
      return { deleted, state };
    },
  });

  register({
    name: 'ui.preset_apply',
    transactional: true,
    description: '确定性切换并持久化当前登录用户生效/预览界面中的命名预设（传 preset_id: null 恢复基础配置），立即向该用户全部在线会话广播最新 UI 状态，不触发 LLM 且不向任何频道发消息。仅限登录用户执行。',
    schema: z.strictObject({
      preset_id: z.string().regex(IDENT_RE, '预设 ID 格式无效').nullable(),
    }),
    roles: ['user'],
    risk: 'internal',
    execute({ preset_id }, { caller, afterCommit }) {
      const state = store.setActiveUiPreset(caller, preset_id, now().toISOString());
      if (!state) {
        throw new CmdError('INVALID_ARGUMENTS', `当前界面未定义预设：${preset_id}`);
      }
      notifyVersion(caller, state, afterCommit, null, 'preset');
      return { active_preset_id: state.active_preset_id, state };
    },
  });

  register({
    name: 'ui.snapshot',
    description: '获取当前用户活跃浏览器页面的语义快照（路由、乐观锁 rev、控件清单、焦点与 IME 组字状态、校验提示）。',
    schema: z.strictObject({
      include_elements: z.boolean().optional(),
    }),
    roles: ['user', 'main', 'worker'],
    risk: 'read',
    async execute({ include_elements = true }, { caller }) {
      const { userId } = resolveTargetUser(caller, { strictMultiUser: true });
      return await bridge.callClient(userId, 'ui.snapshot', { include_elements }, rpcTimeoutMs);
    },
  });

  register({
    name: 'ui.navigate',
    description: '在当前用户活跃浏览器中导航到站内白名单路由（含个人专属视图 #view/<id>）或打开受控弹窗，自动切入右下角对话小窗并显示 Agent 呼吸灯光标，返回新页面快照。',
    schema: z.strictObject({
      route: text.max(200),
      modal: text.max(80).optional(),
      label: text.max(120).optional(),
      fx: uiPresenceFxSchema.optional(),
    }),
    roles: ['user', 'main', 'worker'],
    risk: 'internal',
    async execute({ route, modal, label, fx }, { caller }) {
      if (!isAllowedNavigateRoute(route)) throw new CmdError('INVALID_ARGUMENTS', `不允许导航到非白名单路由：${route}`);
      const { userId, channelId, role } = resolveTargetUser(caller, { strictMultiUser: true });
      if (channelId !== null && route.startsWith('#channel/')) {
        const targetCh = route.slice('#channel/'.length).split('/')[0];
        const me = callerOf(store, caller);
        if (me !== 'user') {
          if (me.role === 'main') {
            if (store.getChannel(targetCh)?.project !== me.project) {
              throw new CmdError('FORBIDDEN', '不允许跨项目导航到无关频道');
            }
          } else if (targetCh !== me.channel) {
            throw new CmdError('FORBIDDEN', '不允许导航到无关频道');
          }
        }
      }
      assertAgentUiControl(userId, role);
      const presenceFx = normalizePresenceFx(fx);
      bridge.emitPresence(userId, {
        agent: caller,
        role,
        channel_id: channelId,
        state: 'navigating',
        action: 'navigate',
        route,
        ...(modal !== undefined ? { target: `modal:${modal}` } : {}),
        label: label ?? `前往 ${route}`,
        ...(presenceFx ? { fx: presenceFx } : {}),
        at: now().toISOString(),
      });
      return await bridge.callClient(userId, 'ui.navigate', {
        route,
        ...(modal !== undefined ? { modal } : {}),
        agent: caller,
        role,
        channel_id: channelId,
      }, rpcTimeoutMs);
    },
  });

  const uiActStepSchema = z.strictObject({
    action: z.enum(['focus', 'fill', 'select', 'toggle', 'click']),
    target: text.max(160),
    value: z.union([z.string().max(MAX_LONG), z.boolean()]).optional(),
    label: text.max(120).optional(),
    instant: z.boolean().optional(),
  });

  function validateUiActStep(
    step: { target: string; action: 'focus' | 'fill' | 'select' | 'toggle' | 'click'; value?: string | boolean; label?: string },
    cached: CachedUiSnapshot | null,
  ) {
    const { target, action, value, label } = step;
    const ctrl = cached?.controls.get(target);
    if (action !== 'focus' && (ctrl?.sensitive === true || ctrl?.type === 'password' || SENSITIVE_TARGET_RE.test(target))) {
      throw new CmdError('FORBIDDEN', `目标 ${target} 为敏感或密码字段，禁止 AI 写入或操作，请由用户自行填写`);
    }
    if (action !== 'focus' && (HUMAN_ONLY_TARGET_RE.test(target) || ctrl?.human_only === true)) {
      throw new CmdError('FORBIDDEN', `目标 ${target} 属于真人审批门禁操作，请改用 ui.confirm 交由用户确认`);
    }
    if (action === 'click') {
      if ((label && DESTRUCTIVE_CLICK_LABEL_RE.test(label)) || (ctrl?.label && DESTRUCTIVE_CLICK_LABEL_RE.test(ctrl.label))) {
        throw new CmdError('FORBIDDEN', `目标 ${target} 命中高危或提交类文案拦截规则，禁止 AI 点击`);
      }
      if (ctrl) {
        if (ctrl.type === 'submit') {
          throw new CmdError('FORBIDDEN', `目标 ${target} 为提交按钮，禁止 AI 点击，请由用户确认`);
        }
        const safeByAttr = typeof ctrl.safe_click === 'string' && SAFE_CLICK_KIND_SET.has(ctrl.safe_click);
        const safeByRole = typeof ctrl.role === 'string' && SAFE_CLICK_ROLE_SET.has(ctrl.role) && ctrl.human_only !== true;
        if (!safeByAttr && !safeByRole) {
          throw new CmdError('FORBIDDEN', `目标 ${target} 未声明安全点击白名单，仅允许点击安全交互控件`);
        }
        if (ctrl.duplicate === true) {
          throw new CmdError('CONFLICT', `目标 ${target} 存在多个同名控件，已阻止歧义点击`);
        }
        if (ctrl.disabled === true) {
          throw new CmdError('CONFLICT', `目标 ${target} 当前已禁用，无法点击`);
        }
      }
    }
    if (action === 'select' && ctrl?.options && ctrl.options.length > 0 && value !== undefined) {
      const strVal = String(value);
      const allowed = ctrl.options.map(o => o.value);
      if (!allowed.includes(strVal)) {
        const preview = allowed.slice(0, 8).join(', ');
        throw new CmdError('INVALID_ARGUMENTS', `目标 ${target} 的下拉值 "${strVal}" 不在可选项内（可选：${preview}）`);
      }
    }
  }

  register({
    name: 'ui.act',
    description: '在当前用户活跃浏览器中执行白名单页面操作（focus/fill/select/toggle/click/fill_form），须携带 base_rev 供前端 CAS 乐观锁与 Focus/IME 锁校验。click 仅允许显式声明安全白名单的控件；禁止绕过真人执行高危提交类动作（请改用 confirm_target 或 ui.confirm）。',
    schema: z.strictObject({
      target: text.max(160).optional(),
      action: z.enum(['focus', 'fill', 'select', 'toggle', 'click', 'fill_form']),
      value: z.union([z.string().max(MAX_LONG), z.boolean()]).optional(),
      steps: z.array(uiActStepSchema).min(1).max(UI_ACT_FORM_MAX_STEPS).optional(),
      confirm_target: text.max(160).optional(),
      instant: z.boolean().optional(),
      wait_ms: z.int().min(0).max(UI_ACT_WAIT_MAX_MS).optional(),
      base_rev: z.int().nonnegative(),
      label: text.max(120).optional(),
      human_only: z.boolean().optional(),
      fx: uiPresenceFxSchema.optional(),
    }),
    roles: ['user', 'main', 'worker'],
    risk: 'internal',
    async execute({ target, action, value, steps, confirm_target, instant, wait_ms, base_rev, label, human_only, fx }, { caller }) {
      if (human_only === true) {
        throw new CmdError('FORBIDDEN', `目标 ${target ?? 'fill_form'} 属于真人审批门禁操作，请改用 ui.confirm 交由用户确认`);
      }
      if (action === 'fill_form') {
        if (!steps || steps.length === 0) {
          throw new CmdError('INVALID_ARGUMENTS', 'fill_form 必须提供非空 steps 列表');
        }
      } else if (!target) {
        throw new CmdError('INVALID_ARGUMENTS', `操作 ${action} 必须提供 target`);
      }
      const { userId, channelId, role } = resolveTargetUser(caller, { strictMultiUser: true });
      assertAgentUiControl(userId, role);
      const cached = bridge.getCachedSnapshot(userId);
      if (cached && cached.rev !== null && base_rev < cached.rev) {
        throw new CmdError('CONFLICT', `页面状态已更新（期望 rev=${base_rev}，已知最新 rev=${cached.rev}），请重新获取快照`);
      }
      if (action === 'fill_form' && steps) {
        for (const step of steps) validateUiActStep(step, cached);
      } else if (target) {
        validateUiActStep({ target, action: action as 'focus' | 'fill' | 'select' | 'toggle' | 'click', value, label }, cached);
      }
      const presenceFx = normalizePresenceFx(fx);
      const primaryTarget = action === 'fill_form' ? (steps?.[0]?.target ?? confirm_target ?? 'form') : target!;
      bridge.emitPresence(userId, {
        agent: caller,
        role,
        channel_id: channelId,
        state: 'acting',
        action,
        target: primaryTarget,
        label: label ?? (action === 'fill_form' ? `填写表单（${steps?.length ?? 0} 步）` : `${action} ${primaryTarget}`),
        ...(presenceFx ? { fx: presenceFx } : {}),
        at: now().toISOString(),
      });
      const callTimeoutMs = action === 'fill_form' && rpcTimeoutMs >= 1000
        ? Math.max(rpcTimeoutMs, Math.min(30000, 6000 + (steps?.length ?? 1) * 1800))
        : rpcTimeoutMs;
      return await bridge.callClient(userId, 'ui.act', {
        ...(target !== undefined ? { target } : {}),
        action,
        ...(value !== undefined ? { value } : {}),
        ...(steps !== undefined ? { steps } : {}),
        ...(confirm_target !== undefined ? { confirm_target } : {}),
        ...(instant !== undefined ? { instant } : {}),
        ...(wait_ms !== undefined ? { wait_ms } : {}),
        ...(label !== undefined ? { label } : {}),
        base_rev,
        agent: caller,
        role,
        channel_id: channelId,
      }, callTimeoutMs);
    },
  });

  register({
    name: 'ui.confirm',
    description: '高亮页面目标区域，并在当前频道（右下角对话小窗实时展示）发布一条结构化真人审批确认卡（复用 channel.ui_respond 原子防重放锁定），由用户点击拍板。',
    schema: z.strictObject({
      channel: text.max(80).optional(),
      title: text.max(120),
      summary: text.max(MAX_LONG),
      target: text.max(160).optional(),
      confirm_action: text.max(120).optional(),
      draft_id: text.max(80).optional(),
      expected_draft_rev: draftRev.optional(),
      confirm_label: text.max(60).optional(),
      cancel_label: text.max(60).optional(),
      version_id: text.max(80).optional(),
      cancel_action: z.enum(['none', 'ui.version_discard', 'ui.version_rollback', 'ui.version_reset']).optional(),
      actions: z.array(z.strictObject({
        id: text.max(80),
        label: text.max(60),
        tone: z.enum(['primary', 'danger', 'default']).optional(),
        exec: uiConfirmExec.optional(),
      })).min(1).max(4).optional(),
      danger: z.boolean().optional(),
      fx: uiPresenceFxSchema.optional(),
    }),
    roles: ['main', 'worker'],
    risk: 'internal',
    execute({ channel, title, summary, target, confirm_action, draft_id, expected_draft_rev, version_id, actions, cancel_action, confirm_label, cancel_label, danger = false, fx }, { caller }) {
      const me = callerOf(store, caller);
      if (me === 'user') throw new CmdError('FORBIDDEN', 'ui.confirm 仅由 Agent 发起并交由真人审批');
      const targetChannel = channel ?? me.channel;
      if (targetChannel !== me.channel) {
        if (me.role !== 'main') throw new CmdError('FORBIDDEN', '只能向当前所在频道发送确认卡');
        const targetChannelRow = store.getChannel(targetChannel);
        if (!targetChannelRow || targetChannelRow.project !== me.project) {
          throw new CmdError('FORBIDDEN', '不能向其他项目的频道发送确认卡');
        }
      }
      const { userId, role } = resolveTargetUser(caller, { strictMultiUser: true });
      if (targetChannel !== me.channel) {
        const targetChannelUser = store.lastChannelUser(targetChannel);
        if (targetChannelUser && targetChannelUser !== userId) {
          throw new CmdError('FORBIDDEN', '目标频道属于其他用户，禁止跨用户发送确认卡');
        }
      }
      const legacyExec = UI_EXEC_ALLOWLIST.find(cmd => cmd === confirm_action && cmd.startsWith('ui.version_'));
      const defaultPublish = confirm_action === 'ui.version_publish' && cancel_action === undefined;
      const buttons: (Omit<UiActionItem, 'style' | 'exec'> & { tone?: UiActionStyle; exec?: z.infer<typeof uiConfirmExec> })[] = actions ?? [
        { id: 'confirm', label: confirm_label ?? (defaultPublish ? '确认保存新版 UI' : '确认执行'), tone: danger ? 'danger' : 'primary',
          value: confirm_action ?? 'confirm', exec: legacyExec ? { cmd: legacyExec } : undefined },
        ...(defaultPublish ? [{ id: 'discard', label: '撤回草稿', tone: 'danger' as const, exec: { cmd: 'ui.version_discard' as const } }] : []),
        { id: 'cancel', label: defaultPublish ? '暂不发布' : (cancel_label ?? '取消'), tone: cancel_action && cancel_action !== 'none' ? 'danger' : 'default',
          value: 'cancel', exec: cancel_action && cancel_action !== 'none' ? { cmd: cancel_action } : undefined },
      ];
      const ui: UiSpec = {
        version: 1,
        title,
        blocks: [
          { type: 'text', content: summary },
          { type: 'actions', items: buttons.map(item => {
            const exec: z.infer<typeof uiConfirmExec> | undefined = item.exec;
            const args = exec ? { ...exec.args } : undefined;
            if (exec && args && exec.cmd !== 'schedule.update' && exec.cmd !== 'canvas.rollback') {
              const draft = exec.draft_id ?? args.draft_id ?? draft_id;
              const draftRevArg = exec.expected_draft_rev ?? args.expected_draft_rev ?? expected_draft_rev;
              const version = exec.version_id ?? args.version_id ?? version_id;
              if (draft !== undefined) args.draft_id = draft;
              if (draftRevArg !== undefined) args.expected_draft_rev = draftRevArg;
              if (version !== undefined && exec.cmd === 'ui.version_rollback') args.version_id = version;
            }
            const binding: UiExec | undefined = exec ? { cmd: exec.cmd, args, include_values: exec.include_values } : undefined;
            return {
              id: item.id, label: item.label, style: item.tone ?? 'default',
              ...('value' in item && typeof item.value === 'string' ? { value: item.value } : {}),
              ...(binding ? { exec: binding } : {}),
            };
          }) },
        ],
      };
      const message = mailbox.postUiConfirm(caller, targetChannel, `${title}：${summary}`, ui, userId);
      const presenceFx = normalizePresenceFx(fx);
      bridge.emitPresence(userId, {
        agent: caller,
        role,
        channel_id: targetChannel,
        state: 'confirming',
        action: 'confirm',
        ...(target !== undefined ? { target } : {}),
        label: title,
        ...(presenceFx ? { fx: presenceFx } : {}),
        at: now().toISOString(),
      });
      return { message, highlighted_target: target ?? null };
    },
  });
}
