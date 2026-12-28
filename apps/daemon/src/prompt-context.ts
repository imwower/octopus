// 动态应用摘要索引：为 main / worker 的系统提示生成当前项目与频道已启用应用的精简索引与调用指南。
import type { Agent } from './address.ts';
import { sanitizeApprovalText } from './approval.ts';
import { builtinAppSchemas, isAppConfigValid, PEER_CONNECTOR, type AppSchema, type ConfigValue } from './connector.ts';
import { connectorEventDetails } from './events.ts';
import { fetchOptions } from './fetch-app.ts';
import { DEFAULT_PROJECT_APPS, type App, type Store } from './store.ts';

export const MAX_APP_INDEX_BYTES = 8 * 1024;
export const MAX_SKILL_INDEX_BYTES = 4 * 1024;
export const SAFE_OPTION_ALLOWLIST: ReadonlySet<string> = new Set([
  'repos',
  'allow_domains',
  'deny_domains',
  'default_branch',
  'timeout_sec',
  'max_kb',
]);

const BUILTIN_ORDER = ['daemon', 'artifact', 'ui', 'canvas', 'schedules', 'fs', 'shell', 'browser', 'fetch'] as const;
const BUILTIN_SET = new Set<string>(DEFAULT_PROJECT_APPS);
const FETCH_CMDS = ['fetch.get', 'fetch.page'] as const;

const MAX_NAME_CHARS = 48;
const MAX_DESC_CHARS = 80;
const MAX_CMD_NAME_CHARS = 48;
const MAX_EVENT_NAME_CHARS = 48;
const MAX_EVENT_DESC_CHARS = 28;
const MAX_VALUE_CHARS = 120;
const MAX_LIST_ITEMS = 5;
const MAX_OPTIONS_FIELDS = 4;
const MAX_OPTIONS_CHARS = 160;
const MAX_SAMPLE_CMDS = 3;
const MAX_EVENTS = 5;
const MAX_APP_LINE_CHARS = 360;

const SENSITIVE_VALUE_RE = /https?:\/\/|\b(?:Bearer|Basic|Token)\s+\S+|\b(?:sk-|gh[pousr]_|ntk_|oct_|eyJ|AKIA|xox[baprs]-)\S+|-----BEGIN\s|[a-z0-9+.-]+:\/\/[^\s]*@|\b(?:password|passwd|secret|token|api[_-]?key|authorization)\s*[:=]\s*\S+/i;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const DESC_URL_RE = /(?<![a-zA-Z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>()[\]{}，。；、！？（）【】《》]+|(?<![a-zA-Z0-9._+-])git@[^\s"'`<>()[\]{}，。；、！？（）【】《》]+/gi;
const DESC_TOKEN_SCHEME_RE = /\b(Token)([ \t]+)[\w.~+/-]+=*/gi;
const DESC_EXTRA_SECRET_RE = /\b(?:gh[pousr]_|ntk_|eyJ|AKIA|xox[baprs]-)[\w.~+/-]+|-----BEGIN\b[^\r\n]*/gi;
const PROMPT_MD_PREFIX_RE = /^(?:[#>*`~-]+\s*)+/;

export interface AppAvailability {
  isAppValid?: (service: App) => boolean;
  hasReadyBrowser?: () => boolean;
  hasAppCmds?: (app: string, caller?: string) => boolean;
}

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function firstLine(text: string | null | undefined, max: number): string {
  if (!text) return '';
  const line = text.split('\n').map(s => s.trim()).find(Boolean) ?? '';
  return truncate(line, max);
}

// 统一脱敏应用/连接器说明：去控制字符、取首个非空行、抹除 URL 与常见凭据/令牌并限长。
export function sanitizeAppDescription(raw: string | null | undefined, maxChars: number): string {
  if (!raw) return '';
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(CONTROL_CHARS_RE, '');
  const line = normalized.split('\n').map(s => s.trim()).find(Boolean) ?? '';
  if (!line) return '';
  const redacted = sanitizeApprovalText(line.replace(DESC_URL_RE, '[REDACTED]'))
    .replace(DESC_TOKEN_SCHEME_RE, '$1$2[REDACTED]')
    .replace(DESC_EXTRA_SECRET_RE, '[REDACTED]');
  return truncate(redacted, maxChars);
}

function promptAppDescription(raw: string | null | undefined, maxChars: number): string {
  const clean = sanitizeAppDescription(raw, maxChars)
    .replace(PROMPT_MD_PREFIX_RE, '')
    .replace(/`+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(clean, maxChars);
}

function isSafeString(raw: string): boolean {
  const value = raw.trim();
  return value.length > 0 && value.length <= MAX_VALUE_CHARS && !SENSITIVE_VALUE_RE.test(value);
}

// 默认拒绝 + 显式安全白名单：只放行 SAFE_OPTION_ALLOWLIST 中的非 URL 字段，并对值做凭据/URL/长度校验。
export function safeAppOptions(config: Record<string, ConfigValue>, schema?: AppSchema | null): Record<string, ConfigValue> {
  const urlFields = new Set((schema?.fields ?? []).filter(f => f.type === 'url').map(f => f.name));
  const out: Record<string, ConfigValue> = {};
  for (const [key, value] of Object.entries(config)) {
    if (!SAFE_OPTION_ALLOWLIST.has(key) || urlFields.has(key)) continue;
    if (typeof value === 'boolean') {
      out[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === 'string') {
      if (isSafeString(value)) out[key] = value.trim();
    } else if (Array.isArray(value)) {
      const items = value.filter((item): item is string => typeof item === 'string' && isSafeString(item)).map(item => item.trim());
      if (items.length) out[key] = items;
    }
  }
  return out;
}

function formatSafeOptions(options: Record<string, ConfigValue>): string | null {
  const entries = Object.entries(options).slice(0, MAX_OPTIONS_FIELDS);
  if (!entries.length) return null;
  const parts = entries.map(([key, value]) => {
    if (Array.isArray(value)) {
      const shown = value.slice(0, MAX_LIST_ITEMS).join(', ');
      return `${key}=${value.length > MAX_LIST_ITEMS ? `${shown} 等 ${value.length} 项` : shown}`;
    }
    return `${key}=${String(value)}`;
  });
  return truncate(parts.join('；'), MAX_OPTIONS_CHARS);
}

export function buildAppIndex(store: Store, agent: Agent, availability?: AppAvailability): string {
  const states = store.appStates(agent.project, agent.channel);
  const workerRecord = agent.role === 'worker' ? store.getAgent(agent.address) : undefined;
  const grants = workerRecord?.grants ?? [];
  const targets = workerRecord?.targets ?? [];
  const hasGrant = (prefix: string) => agent.role !== 'worker' || grants.includes('*') || grants.includes(prefix);
  const hasTarget = (name: string) => agent.role !== 'worker' || targets.includes('*') || targets.includes(`app:${name}`);
  const isAppValid = availability?.isAppValid ?? ((service: App) => service.enabled && isAppConfigValid(store, service));

  const lines: string[] = [];
  const disabledEntries: string[] = [];
  const disabledLabel = (globalEnabled: boolean) => (globalEnabled ? '当前项目未开启' : '全局已禁用');
  const pushDisabled = (label: string, globalEnabled: boolean) => {
    disabledEntries.push(`${label}（${disabledLabel(globalEnabled)}）`);
  };
  const globalOn = (name: string) => store.getApp(name)?.enabled ?? true;

  for (const name of BUILTIN_ORDER) {
    const isOn = states.get(name) === true;
    if (name === 'daemon') {
      if (!isOn) {
        pushDisabled(name, globalOn(name));
        continue;
      }
      if (agent.role === 'main') {
        lines.push('- daemon：对话回复、项目调度、成员与目标管理（channel.dialogue、channel.post、channel.members、project.get、project.members、worker.spawn/stop、agent.resume、desktop.*、target.list、agent.sleep、history.*）');
      } else {
        lines.push('- daemon：基础查询（channel.members、project.members、target.list、history.*）');
      }
    } else if (name === 'artifact') {
      if (!isOn) {
        pushDisabled(name, globalOn(name));
        continue;
      }
      const cmds = agent.role === 'main' ? 'artifact.list、artifact.get、artifact.delete' : 'artifact.save';
      lines.push(`- artifact：频道产物管理（${cmds}）`);
    } else if (name === 'ui') {
      if (agent.role === 'worker') continue;
      if (!isOn) {
        pushDisabled(name, globalOn(name));
        continue;
      }
      if (!availability?.hasAppCmds?.('ui', agent.address)) continue;
      lines.push('- ui：页面展示（ui.*）');
    } else if (name === 'canvas') {
      if (!isOn) {
        pushDisabled(name, globalOn(name));
        continue;
      }
      lines.push('- canvas：互动页面画布（canvas.*）');
    } else if (name === 'schedules') {
      if (agent.role === 'worker') continue;
      if (!isOn) {
        pushDisabled(name, globalOn(name));
        continue;
      }
      lines.push('- schedules：项目定时与事件计划（schedule.*）');
    } else if (name === 'fs') {
      if (!hasGrant('fs')) continue;
      if (!isOn) {
        pushDisabled(name, globalOn(name));
        continue;
      }
      lines.push(agent.role === 'worker'
        ? '- fs：桌面工作区文件读写（/home/desktop/workspace，fs.*）'
        : '- fs：工作区文件读写（fs.*，由 worker 执行）');
    } else if (name === 'shell') {
      if (!hasGrant('shell')) continue;
      if (!isOn) {
        pushDisabled(name, globalOn(name));
        continue;
      }
      lines.push(agent.role === 'worker'
        ? '- shell：桌面工作区命令执行（shell.*）'
        : '- shell：工作区命令执行（shell.*，由 worker 执行）');
    } else if (name === 'browser') {
      if (!hasGrant('browser')) continue;
      if (!isOn) {
        pushDisabled(name, globalOn(name));
        continue;
      }
      if (availability?.hasReadyBrowser && !availability.hasReadyBrowser()) continue;
      const browserSwitches = store.listAppCmds('browser');
      if (browserSwitches.length > 0 && browserSwitches.every(c => !c.enabled)) continue;
      const savedBrowser = store.getApp('browser');
      const browserOpts = savedBrowser ? formatSafeOptions(safeAppOptions(savedBrowser.config, builtinAppSchemas.browser)) : null;
      lines.push(truncate(
        (agent.role === 'worker'
          ? '- browser：容器浏览器自动化（browser.*）'
          : '- browser：容器浏览器自动化（browser.*，由 worker 执行）') + (browserOpts ? `；配置：${browserOpts}` : ''),
        MAX_APP_LINE_CHARS,
      ));
    } else if (name === 'fetch') {
      if (!hasGrant('fetch')) continue;
      if (!isOn) {
        pushDisabled(name, globalOn(name));
        continue;
      }
      const fetchSwitches = new Map(store.listAppCmds('fetch').map(c => [c.cmd, c.enabled]));
      const activeFetchCmds = FETCH_CMDS.filter(cmd => fetchSwitches.get(cmd) ?? true);
      if (!activeFetchCmds.length) continue;
      const saved = store.getApp('fetch');
      const opts = saved ? formatSafeOptions(safeAppOptions(saved.config, fetchOptions)) : null;
      lines.push(truncate(`- fetch：网页与接口只读抓取（${activeFetchCmds.join('、')}）${opts ? `；配置：${opts}` : ''}`, MAX_APP_LINE_CHARS));
    }
  }

  const customNames = [...states.keys()]
    .filter(name => !BUILTIN_SET.has(name))
    .sort((a, b) => a.localeCompare(b));
  let projectStates: Map<string, boolean> | undefined;

  for (const name of customNames) {
    const service = store.getApp(name);
    if (!service || service.kind === 'builtin') continue;
    const safeName = truncate(service.name, MAX_NAME_CHARS);
    const on = states.get(name) === true;
    if (service.kind === 'node') continue;
    if (service.connector === PEER_CONNECTOR) {
      if (agent.role !== 'main') continue;
      if (!on) { pushDisabled(safeName, service.enabled); continue; }
      if (!isAppValid(service)) continue;
      const commands = store.listAppCmds(service.name).filter(cmd => cmd.enabled).map(cmd => cmd.cmd);
      const peerDesc = promptAppDescription(service.description, MAX_DESC_CHARS) || '对等节点';
      if (commands.length) lines.push(truncate(`- ${safeName}：说明=${JSON.stringify(peerDesc)}；命令：${commands.join('、')}（host="${safeName}"）`, MAX_APP_LINE_CHARS));
      continue;
    }
    const connectorName = service.connector ?? service.name;
    if (!hasGrant(connectorName) || !hasTarget(service.name)) continue;
    if (!on) {
      pushDisabled(safeName, service.enabled);
      continue;
    }
    if (!isAppValid(service)) continue;
    const switches = new Map(store.listAppCmds(service.name).map(c => [c.cmd, c.enabled]));
    const enabledCmds = store.listConnectorCmds(connectorName)
      .filter(c => c.supported && switches.get(c.name) === true);
    if (!enabledCmds.length) continue;

    const connector = store.getConnector(connectorName);
    const desc = promptAppDescription(service.description, MAX_DESC_CHARS) || promptAppDescription(connector?.description, MAX_DESC_CHARS) || `${connector?.protocol ?? 'connector'} 应用`;
    const safePrefix = truncate(connectorName, MAX_NAME_CHARS);
    const shortSamples = enabledCmds
      .filter(c => c.name.length <= MAX_CMD_NAME_CHARS)
      .slice(0, MAX_SAMPLE_CMDS)
      .map(c => c.name);
    let cmdSummary: string;
    if (shortSamples.length > 0) {
      const sample = shortSamples.join('、');
      cmdSummary = enabledCmds.length <= MAX_SAMPLE_CMDS && shortSamples.length === enabledCmds.length
        ? `${safePrefix}.*（${enabledCmds.length} 条：${sample}；host="${safeName}"）`
        : `${safePrefix}.*（${enabledCmds.length} 条，如 ${sample} 等；host="${safeName}"）`;
    } else {
      cmdSummary = `${safePrefix}.*（${enabledCmds.length} 条；host="${safeName}"）`;
    }

    const opts = formatSafeOptions(safeAppOptions(service.config, connector?.options_schema));
    let eventsSummary: string | null = null;
    if (connector?.protocol === 'http' && connector.options_schema.events?.length) {
      projectStates ??= store.appStates(agent.project);
      const activeEvents = projectStates.get(service.name) === true && service.enabled
        ? connector.options_schema.events
        : [];
      if (activeEvents.length) {
        const shown = activeEvents.slice(0, MAX_EVENTS).map(type => {
          const safeType = truncate(type, MAX_EVENT_NAME_CHARS);
          const detail = connectorEventDetails(connector, type);
          const shortDesc = firstLine(detail.description, MAX_EVENT_DESC_CHARS);
          return shortDesc ? `${safeType}（${shortDesc}）` : safeType;
        }).join('、');
        eventsSummary = activeEvents.length > MAX_EVENTS ? `${shown} 等 ${activeEvents.length} 项` : shown;
      }
    }
    const parts = [`- ${safeName}：说明=${JSON.stringify(desc)}`, `命令：${cmdSummary}`];
    if (opts) parts.push(`配置：${opts}`);
    if (eventsSummary) parts.push(`事件：${eventsSummary}`);
    lines.push(truncate(parts.join('；'), MAX_APP_LINE_CHARS));
  }

  const header = `当前项目（${truncate(agent.project, MAX_NAME_CHARS)}）/ 频道（${truncate(agent.channel, MAX_NAME_CHARS)}）已启用应用索引：`;
  const disabledSummary = disabledEntries.length
    ? [truncate(`已安装但未启用的应用（如需使用可提醒用户开启）：${disabledEntries.join('、')}`, MAX_APP_LINE_CHARS)]
    : [];
  const footer = '系统调用指南：先看上方应用索引确定目标应用，再用 discover（可按应用名或关键词筛选）列出命令，用 describe 现查参数文档与 schema，最后用 execute 执行；有副作用或外部影响的命令会按项目自动执行策略放行或进入审批流程。';

  if (!lines.length) return [header, '- （无已启用应用）', ...disabledSummary, footer].join('\n');

  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const remaining = lines.length - (i + 1);
    const overflow = remaining > 0 ? [`- …（另有 ${remaining} 个已启用应用未展开，请用 discover 查询）`] : [];
    const candidate = [header, ...kept, lines[i], ...overflow, ...disabledSummary, footer].join('\n');
    if (Buffer.byteLength(candidate, 'utf8') <= MAX_APP_INDEX_BYTES) {
      kept.push(lines[i]);
    } else {
      const omitted = lines.length - kept.length;
      kept.push(`- …（另有 ${omitted} 个已启用应用未展开，请用 discover 查询）`);
      break;
    }
  }

  return [header, ...kept, ...disabledSummary, footer].join('\n');
}

export function buildSkillIndex(store: Store, project: string): string {
  const enabled = store.listEnabledProjectSkillSummaries(project);
  if (!enabled.length) return '';

  const header = `当前项目（${truncate(project, MAX_NAME_CHARS)}）已启用技能索引：`;
  const footer = '技能调用指南：仅在当前任务需要某技能时，先通过 execute 调用 skill.read({ id: "<标识>" }) 读取该技能完整正文并按其约束执行，不要一次性预读无关技能。';
  const lines = enabled.map(skill => {
    const safeName = truncate(skill.name, MAX_NAME_CHARS);
    const safeSlug = truncate(skill.slug, MAX_NAME_CHARS);
    const safeDesc = firstLine(skill.description, MAX_DESC_CHARS);
    return safeDesc
      ? `- ${safeName}（标识：${safeSlug}，v${skill.active_revision}）：${safeDesc}`
      : `- ${safeName}（标识：${safeSlug}，v${skill.active_revision}）`;
  });

  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const remaining = lines.length - (i + 1);
    const overflow = remaining > 0 ? [`- …（另有 ${remaining} 个已启用技能未展开）`] : [];
    const candidate = [header, ...kept, lines[i], ...overflow, footer].join('\n');
    if (Buffer.byteLength(candidate, 'utf8') <= MAX_SKILL_INDEX_BYTES) {
      kept.push(lines[i]);
    } else {
      const omitted = lines.length - kept.length;
      kept.push(`- …（另有 ${omitted} 个已启用技能未展开）`);
      break;
    }
  }

  return [header, ...kept, footer].join('\n');
}
