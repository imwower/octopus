import { PeerError } from './peer-rpc.ts';
// 服务（docs/design.md 第 6.2.4 节）：绑定一个程序、配置（含服务地址 base_url）和可选纯凭证；项目和频道限制它的指令和目标。
// 目标统一按服务锚定：普通服务为 app:<服务名>，内置浏览器为 browser:<浏览器名>。
// 这里给出目标的可见范围、要目标的程序命令的可见和开关、扩展程序命令的动态目录、只读谓词、worker 的授予，以及 app.list/add/update/remove。
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { CmdError, type DisabledReason, type Dynamic, type Entry } from '@octopus/catalog';
import { locateAgent, parseAgent, parseCanvas, parseCard } from './address.ts';
import { FORBIDDEN_GRANT_WILDCARD_APPS, type Risk } from './approval.ts';
import { BUILTIN_VERSION, type Register } from './index.ts';
import type { Mailbox } from './mailbox.ts';
import { appSchemaOf, PEER_CONNECTOR, peerCommands, connectorRisk, isAppConfigValid, matchCredentialAuth, NAME, parseAppBaseUrl, resolveAppEndpoint, targetSchema, validateAppConfig, type Connectors } from './connector.ts';
import { READ_ONLY } from './runner.ts';
import { CORE_BUILTIN_APPS, DEFAULT_PROJECT_APPS, TOGGLEABLE_BUILTIN_APPS, type Connector, type ConnectorCmd, type Credential, type Row, type App, type Store } from './store.ts';
import { fetchOptions } from './fetch-app.ts';
import { GRANTS } from './worker.ts';
import type { ManagedConnectors } from './managed-connectors.ts';

// 交给程序的凭证引用：记录 ID 和这次用的版本，程序按它读内容（第 6.2.1、7 节）。
export interface CredentialRef { id: string; version: number }
// resolveTarget 的结果：target_id 用于规则、worker 授权、审批与失效锚定（app:<name> 或 browser:<name>），
// credential 是该服务此刻绑定的纯凭证引用（无凭证服务为 null），endpoint 是节点服务/HTTP/MCP 的地址。
export interface ResolvedTarget {
  target_id: string;
  credential: CredentialRef | null;
  endpoint?: string;
}
// 调用者能看到的一个目标：本项目所选的服务或就绪的内置浏览器。不含凭证内容。
export interface Target {
  id: string;
  name: string;
  type: string;
  connector?: string | null;
  credential_type?: string | null;
  version: number;
  status: Credential['status'];
  engine?: string;
  apps: { name: string; enabled: boolean }[];
}

// 无目标的内置应用（第 6.2.4 节）。核心运行命令独立于应用目录和开关。
const FETCH = 'fetch';
const BROWSER = 'browser';
const BUILTIN = [...CORE_BUILTIN_APPS, ...TOGGLEABLE_BUILTIN_APPS.filter(name => name !== BROWSER && name !== FETCH)];
const TOGGLEABLE_BUILTIN = new Set<string>(TOGGLEABLE_BUILTIN_APPS);
const CORE = new Set(['discover', 'describe', 'execute', 'help', 'sleep', 'inbox', 'outbox', 'history', 'channel', 'agent', 'worker', 'project']);
const CORE_NON_DISABLEABLE = new Set<string>([...CORE_BUILTIN_APPS, ...CORE]);
const appConnector = (app: App) => app.connector ?? app.name;
const programOf = (cmd: string) => cmd.split('.')[0];
export function staticAppOf(cmd: string) {
  const prefix = programOf(cmd);
  if (CORE.has(prefix) || prefix === BROWSER || prefix === FETCH) return undefined;
  if (prefix === 'shell' || prefix === 'conn') return 'shell';
  if (prefix === 'fs') return 'fs';
  if (prefix === 'schedule') return 'schedules';
  if (prefix === 'canvas') return 'canvas';
  if (prefix === 'ui') return 'ui';
  if (prefix === 'artifact') return 'artifact';
  return 'daemon';
}
const APP_PREFIX = 'app:';
export const appTargetId = (name: string) => `${APP_PREFIX}${name}`;
export const isAppTargetId = (id: string | null | undefined) =>
  id?.startsWith(APP_PREFIX) ? id.slice(APP_PREFIX.length) : null;

// 浏览器服务（第 6.2.4 节）：不用凭证，用一个浏览器引擎；browser.* 的目标来自就绪的内置引擎，规则和等待中的请求按 browser:<服务名> 记。
const BROWSER_PREFIX = `${BROWSER}:`;
const isBrowserCmd = (cmd: string) => programOf(cmd) === BROWSER;
export const browserTargetId = (name: string) => `${BROWSER_PREFIX}${name}`;
export const BUILTIN_BROWSERS = [
  { name: 'chrome', label: 'Chrome', engine: 'container:chrome' },
  { name: 'firefox', label: 'Firefox', engine: 'container:firefox' },
] as const;
export type BuiltinBrowserTarget = typeof BUILTIN_BROWSERS[number];
export const builtinBrowserTarget = (name: string) => BUILTIN_BROWSERS.find(target => target.name === name);
export const isBrowserTargetId = (id: string | null | undefined) =>
  id?.startsWith(BROWSER_PREFIX) ? builtinBrowserTarget(id.slice(BROWSER_PREFIX.length))?.name ?? null : null;

const NEEDS_ENDPOINT = new Set(['http', 'mcp']);

export type BrowserEngineStatus = 'ready' | 'not_installed' | 'disabled' | 'installing' | 'unavailable';
const text = z.string().trim().min(1);
const serviceName = z.string().trim().regex(/^[a-z][a-z0-9_-]*$/, '服务名只能用小写字母、数字和 _，以字母开头').max(64);

// cmds 是 daemon 目录里注册的全部 cmd，app.list 列内置服务时用；daemon 在服务之后建，所以按需取。
// browserEngineStatus 给出容器引擎此刻的状态。
export function createApps({ store, connectors, managedConnectors, cmds = () => [], now = () => new Date(), browserEngineStatus, turnChains, peerSummary, peerDiscover, projectOptions }: {
  store: Store; connectors: Connectors; managedConnectors?: Pick<ManagedConnectors, 'isManaged' | 'isRunning'>; cmds?: () => { name: string; summary: string; risk: Risk; ownerOnly?: boolean; userOnly?: boolean }[]; now?: () => Date;
  projectOptions?: Partial<Record<string, (app: App, project: string, signal?: AbortSignal) => Promise<Record<string, { value: string; label: string; recommended?: boolean }[]>>>>;
  peerDiscover?: (name: string, signal?: AbortSignal) => Promise<unknown>;
  peerSummary?: (name: string) => unknown;
  browserEngineStatus?: (engine: string) => BrowserEngineStatus;
  turnChains?: (caller: string) => string[] | undefined;
}) {
  const engineStatus = (engine: string): BrowserEngineStatus => browserEngineStatus?.(engine) ?? 'unavailable';
  const readyBrowsers = () => BUILTIN_BROWSERS.filter(target => engineStatus(target.engine) === 'ready');
  // 等待中的请求失效时要调 mailbox，register 时拿到。
  let expirer: Pick<Mailbox, 'expireWhere' | 'expireTarget'> | undefined;

  type SelectedService = App & { record: Credential | undefined; on: boolean; activeCmds: Set<string> };
  interface ConfigSnapshot {
    version: number;
    connectors: Map<string, Connector>;
    connectorCmds: Map<string, ConnectorCmd>;
    connectorCmdsByConnector: Map<string, ConnectorCmd[]>;
    dynamicList: { name: string; description: string }[];
    apps: Map<string, App>;
    appCmds: Map<string, Map<string, boolean>>;
    credentials: Map<string, Credential>;
    projectApps: Map<string, { apps: string[]; disabled: Set<string>; options: Record<string, App['config']> }>;
    channelApps: Map<string, Record<string, boolean>>;
    appValid: Map<string, boolean>;
    compiledSchemas: Map<string, ReturnType<typeof targetSchema> | undefined>;
    selectedCache: Map<string, SelectedService[]>;
  }

  let cachedSnap: ConfigSnapshot | null = null;
  function snap(): ConfigSnapshot {
    const version = store.configVersion;
    if (cachedSnap && cachedSnap.version === version) return cachedSnap;
    const connectorList = store.listConnectors();
    const connectorMap = new Map<string, Connector>();
    const connectorCmds = new Map<string, ConnectorCmd>();
    const connectorCmdsByConnector = new Map<string, ConnectorCmd[]>();
    const dynamicList: { name: string; description: string }[] = [];
    for (const c of connectorList) {
      connectorMap.set(c.name, c);
      const list = store.listConnectorCmds(c.name);
      connectorCmdsByConnector.set(c.name, list);
      for (const cmd of list) {
        connectorCmds.set(cmd.name, cmd);
        if (cmd.supported) dynamicList.push({ name: cmd.name, description: cmd.description });
      }
    }
    const appList = store.listApps();
    const appMap = new Map<string, App>();
    const appCmds = new Map<string, Map<string, boolean>>();
    for (const a of appList) {
      appMap.set(a.name, a);
      appCmds.set(a.name, new Map(store.listAppCmds(a.name).map(c => [c.cmd, c.enabled])));
    }
    for (const builtin of [BROWSER, FETCH] as const) {
      if (!appCmds.has(builtin)) {
        appCmds.set(builtin, new Map(store.listAppCmds(builtin).map(c => [c.cmd, c.enabled])));
      }
    }
    const credentials = new Map<string, Credential>();
    for (const cred of store.listCredentials()) credentials.set(cred.id, cred);
    const projectApps = new Map<string, { apps: string[]; disabled: Set<string>; options: Record<string, App['config']> }>();
    for (const [project, entry] of store.allProjectApps()) {
      projectApps.set(project, { apps: entry.apps, disabled: new Set(entry.disabled), options: entry.options });
    }
    const channelApps = store.allChannelApps();
    cachedSnap = {
      version,
      connectors: connectorMap,
      connectorCmds,
      connectorCmdsByConnector,
      dynamicList,
      apps: appMap,
      appCmds,
      credentials,
      projectApps,
      channelApps,
      appValid: new Map(),
      compiledSchemas: new Map(),
      selectedCache: new Map(),
    };
    return cachedSnap;
  }

  function snapshotAppStates(s: ConfigSnapshot, project: string, channel?: string | null): Map<string, boolean> {
    const entry = s.projectApps.get(project);
    const appNames = entry?.apps ?? [...DEFAULT_PROJECT_APPS];
    const disabled = entry?.disabled;
    const overrides = channel ? s.channelApps.get(channel) : undefined;
    const states = new Map<string, boolean>();
    for (const name of appNames) {
      const globalOn = s.apps.get(name)?.enabled ?? true;
      const projectOn = disabled ? !disabled.has(name) : true;
      const localOn = overrides && Object.hasOwn(overrides, name) ? overrides[name] : projectOn;
      states.set(name, globalOn && localOn);
    }
    return states;
  }

  const schemaOf = (program: string) => appSchemaOf(store, program);

  const accepts = (program: string, record: Credential) => {
    const schema = schemaOf(program);
    const extension = snap().connectors.get(program);
    if (extension && !connectors.get(extension.protocol)?.manifest.credential_types.includes(record.type)) return false;
    return schema !== undefined && matchCredentialAuth(schema.auth, record);
  };

  function serviceConfig(service: App): App['config'] | undefined {
    const schema = schemaOf(appConnector(service));
    if (!schema) return undefined;
    try {
      return validateAppConfig(schema, service.config);
    } catch {
      return undefined;
    }
  }

  function serviceEndpoint(service: App): URL | undefined {
    const schema = schemaOf(appConnector(service));
    if (!schema) return undefined;
    const config = serviceConfig(service);
    if (!config) return undefined;
    const extension = snap().connectors.get(appConnector(service));
    const base = extension?.protocol ?? appConnector(service);
    try {
      return resolveAppEndpoint(base, extension?.spec ?? null, config, schema);
    } catch {
      return undefined;
    }
  }

  const serviceConfigValid = (service: App, s = snap()) => {
    const existing = s.apps.get(service.name);
    if (existing && existing.updated_at === service.updated_at && existing.credential === service.credential) {
      const cached = s.appValid.get(service.name);
      if (cached !== undefined) return cached;
      const valid = isAppConfigValid(store, existing, connectors);
      s.appValid.set(service.name, valid);
      return valid;
    }
    return isAppConfigValid(store, service, connectors);
  };

  function serviceValid(service: App, s = snap()): boolean {
    return service.enabled && serviceConfigValid(service, s);
  }

  const globalAppEnabled = (name: string, s = snap()) => s.apps.get(name)?.enabled ?? true;
  const projectChannelEnabled = (project: string, channel: string | undefined, name: string, s = snap()) => {
    if (channel) {
      const overrides = s.channelApps.get(channel);
      if (overrides && Object.hasOwn(overrides, name)) return overrides[name];
    }
    return !(s.projectApps.get(project)?.disabled.has(name) ?? false);
  };

  const peerCommandSet = new Set<string>(peerCommands);
  const isPeerOutboundCmd = (cmd: string) => peerCommandSet.has(cmd);
  const managed = (cmd: string, s = snap()) => isBrowserCmd(cmd) || isPeerOutboundCmd(cmd) || s.connectorCmds.has(cmd);
  const browserSwitches = (s = snap()) => new Map(s.appCmds.get(BROWSER) ?? []);
  const browserSwitch = (cmd: string, s = snap()) => s.appCmds.get(BROWSER)?.get(cmd) ?? true;
  const fetchSwitch = (cmd: string, s = snap()) => s.appCmds.get(FETCH)?.get(cmd) ?? true;
  const appOn = (caller: string, name: string) => {
    const agent = locateAgent(store, caller);
    return agent !== undefined && snapshotAppStates(snap(), agent.project, agent.channel).get(name) === true;
  };
  const browserOn = (caller: string) => appOn(caller, BROWSER);

  // 程序在服务里能勾的命令：基础程序声明的、要目标的固定命令，扩展程序读到的命令。
  function programCmds(program: string) {
    if (program === PEER_CONNECTOR) return cmds().filter(c => isPeerOutboundCmd(c.name)).map(c => ({ name: c.name, summary: c.summary, op: null, supported: true, read_only: c.risk === 'read', ...(c.ownerOnly ? { owner_only: true } : {}), ...(c.userOnly ? { user_only: true } : {}) }));
    if (program === BROWSER || program === FETCH) return cmds().filter(c => programOf(c.name) === program).map(c => ({ name: c.name, summary: c.summary, op: null, supported: true, read_only: c.risk === 'read', ...(c.ownerOnly ? { owner_only: true } : {}), ...(c.userOnly ? { user_only: true } : {}) }));
    const s = snap();
    if (s.connectors.has(program)) return (s.connectorCmdsByConnector.get(program) ?? []).map(c => ({ name: c.name, summary: c.description.split('\n')[0], op: c.op, supported: c.supported, read_only: c.read_only }));
    return [];
  }

  // 项目所选的服务和它们的凭证记录、命令开关。on 是服务在项目（带频道时按频道）里的启用状态，禁用的服务照常列出，命令都算停用。
  function selected(project: string, channel?: string, s = snap()): SelectedService[] {
    const key = `${project}\0${channel ?? ''}`;
    const hit = s.selectedCache.get(key);
    if (hit) return hit;
    const states = snapshotAppStates(s, project, channel);
    const out: SelectedService[] = [];
    for (const [name, on] of states) {
      const service = s.apps.get(name);
      if (!service || service.kind === 'builtin') continue;
      const activeCmds = new Set<string>();
      if (on) {
        const switches = s.appCmds.get(name);
        if (switches) {
          for (const [cmd, enabled] of switches) if (enabled) activeCmds.add(cmd);
        }
      }
      out.push({ ...service, record: service.credential === null ? undefined : s.credentials.get(service.credential), on, activeCmds });
    }
    s.selectedCache.set(key, out);
    return out;
  }

  // 本项目所选的有效服务（第 7 节）：每个服务一条目标（id 为 app:<name>，name 为服务名）。内置浏览器目标对所有项目可见。
  function projectTargets(project: string, channel: string): Target[] {
    const out: Target[] = [];
    for (const service of selected(project, channel)) {
      if (!serviceValid(service)) continue;
      const c = service.record;
      out.push({
        id: appTargetId(service.name),
        name: service.name,
        type: 'app',
        connector: service.connector,
        credential_type: c?.type ?? null,
        version: c?.version ?? 0,
        status: c?.status ?? 'ok',
        apps: [{ name: service.name, enabled: service.on }],
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name)).concat((store.appStates(project, channel).get(BROWSER) ? readyBrowsers() : []).map(target => ({
      id: browserTargetId(target.name), name: target.name, type: BROWSER, version: 0,
      engine: target.engine, status: 'ok',
      apps: [{ name: BROWSER, enabled: true }],
    })));
  }

  // target.list 和授予用的范围（第 7 节）：main 是本项目所选的有效服务，只为授予 worker；worker 只有派生时授予的、main 此刻也看得到的，
  // 授予 * 的是 main 此刻可见的全部，每次调用时现算。user 看不到。
  function visibleTargets(caller: string) {
    const agent = locateAgent(store, caller);
    if (!agent) return [];
    const all = projectTargets(agent.project, agent.channel);
    if (agent.role !== 'worker') return all;
    const granted = store.getAgent(caller)?.targets ?? [];
    return granted.includes('*') ? all : all.filter(t => t.type === BROWSER || granted.includes(t.id));
  }

  // 能对它执行的目标：服务目标只给 worker 用（第 6 节）。
  function usableTargets(caller: string): Target[] {
    return parseAgent(caller)?.role === 'worker' ? visibleTargets(caller) : [];
  }

  // 统一解析受管程序命令（固定命令与扩展命令）的调用目标，返回服务绑定的纯凭证引用与目标地址。
  function resolveCall(caller: string, host: string, cmd: string): { service: App; config: App['config']; credential_ref: CredentialRef | null; endpoint?: URL } {
    const program = programOf(cmd);
    const scoped = parseCanvas(caller) ?? parseCard(caller);
    let matched: ReturnType<typeof selected>[number] | undefined;
    if (scoped) {
      matched = selected(scoped.project, scoped.channel).find(app => app.name === host && app.connector === program);
    } else {
      const agent = locateAgent(store, caller);
      const grants = store.getAgent(caller)?.targets ?? [];
      matched = agent?.role === 'worker' && (grants.includes('*') || grants.includes(appTargetId(host)))
        ? selected(agent.project, agent.channel).find(app => app.name === host && app.connector === program)
        : undefined;
    }
    if (!matched) throw new CmdError('INVALID_ARGUMENTS', `目标不存在或这个目标上没有 ${cmd}：${host}`);
    if (managedConnectors?.isManaged(program) && !managedConnectors.isRunning(program)) {
      throw new CmdError('EXECUTION_FAILED', `官方连接器 ${program} 未启动或不可用`);
    }
    if (!matched.enabled) throw new CmdError('CMD_DISABLED', `应用 ${host} 已全局禁用`, { disabled_reason: 'app_disabled' });
    const config = serviceConfigValid(matched) ? serviceConfig(matched) : undefined;
    if (!config) throw new CmdError('CMD_DISABLED', `应用 ${host} 待补充配置，请在应用设置中更新`, { disabled_reason: 'app_disabled' });
    if (!matched.on) throw new CmdError('CMD_DISABLED', `应用 ${host} 在当前项目或频道未开启`, { disabled_reason: 'project_disabled' });
    if (!matched.activeCmds.has(cmd)) throw new CmdError('CMD_DISABLED', `${cmd} 在 ${host} 上已停用`, { disabled_reason: 'cmd_disabled' });
    return {
      service: matched,
      config,
      credential_ref: matched.record ? { id: matched.record.id, version: matched.record.version } : null,
      endpoint: serviceEndpoint(matched),
    };
  }

  function browserApp(caller: string, host: string, cmd: string): BuiltinBrowserTarget {
    const target = builtinBrowserTarget(host);
    if (!target) throw new CmdError('INVALID_ARGUMENTS', `没有这个浏览器：${host}`);
    if (!globalAppEnabled(BROWSER)) throw new CmdError('CMD_DISABLED', `${cmd} 已停用（所属应用已全局禁用）`, { disabled_reason: 'app_disabled' });
    if (!browserOn(caller)) throw new CmdError('CMD_DISABLED', `${cmd} 已停用（所属应用在当前项目或频道未开启）`, { disabled_reason: 'project_disabled' });
    if (!browserSwitch(cmd)) throw new CmdError('CMD_DISABLED', `${cmd} 已停用（该命令开关已关闭）`, { disabled_reason: 'cmd_disabled' });
    const status = engineStatus(target.engine);
    if (status !== 'ready') throw new CmdError('CMD_DISABLED', status === 'disabled' ? `浏览器 ${target.label} 已停用` : `浏览器 ${target.label} 不可用`, { disabled_reason: 'app_disabled' });
    return target;
  }

  // 一次调用写执行记录、找规则、等确认之前先定目标（第 7 节）：受管程序命令目标不对时抛错，不进确认；
  // 其余 cmd 的 host 能解析成调用者能用的服务目标就按 app:<name> 记下，解析不到的不是服务目标（如 local）。
  function resolveTarget(caller: string, cmd: string, host: string): ResolvedTarget | undefined {
    if (isPeerOutboundCmd(cmd)) {
      const agent = locateAgent(store, caller);
      const service = agent && selected(agent.project, agent.channel).find(app => app.name === host && app.connector === PEER_CONNECTOR);
      if (!service) throw new CmdError('FORBIDDEN', '当前频道未选用此节点');
      const reason = disabledReason(cmd, caller, host);
      if (reason) throw new CmdError('CMD_DISABLED', '节点功能已停用', { disabled_reason: reason });
      return { target_id: appTargetId(host), credential: service.record ? { id: service.record.id, version: service.record.version } : null };
    }
    if (isBrowserCmd(cmd)) return { target_id: browserTargetId(browserApp(caller, host, cmd).name), credential: null };
    if (managed(cmd)) {
      const resolved = resolveCall(caller, host, cmd);
      return {
        target_id: appTargetId(resolved.service.name),
        credential: resolved.credential_ref,
        endpoint: resolved.endpoint?.href,
      };
    }
    const found = usableTargets(caller).find(t => t.name === host && t.type !== BROWSER);
    if (!found) return undefined;
    const svc = store.getApp(found.name);
    const record = svc?.credential ? store.getCredential(svc.credential) : undefined;
    return { target_id: found.id, credential: record ? { id: record.id, version: record.version } : null };
  }

  // 程序命令只列本项目所选应用里的程序。内置应用（含 browser）与静态应用命令保留在目录中，由 enabled 与 disabled_reason 显示开关状态。
  function visible(caller: string, name: string) {
    const s = snap();
    if (isBrowserCmd(name)) return true;
    if (!managed(name, s)) return true;
    const agent = locateAgent(store, caller);
    return agent !== undefined && selected(agent.project, agent.channel, s).some(app => appConnector(app) === programOf(name));
  }

  function disabledReasonWith(
    s: ConfigSnapshot,
    name: string,
    callerInfo: { isCanvas: boolean; isAgent: boolean; scope?: { project: string; channel: string; isCanvas: boolean }; selectedApps?: SelectedService[]; hasReadyBrowser?: boolean },
    host?: string,
  ): DisabledReason | undefined {
    if (isBrowserCmd(name)) {
      if (callerInfo.isCanvas) return 'cmd_disabled';
      if (!globalAppEnabled(BROWSER, s)) return 'app_disabled';
      if (callerInfo.isAgent && (!callerInfo.scope || !projectChannelEnabled(callerInfo.scope.project, callerInfo.scope.channel, BROWSER, s))) return 'project_disabled';
      if (!browserSwitch(name, s)) return 'cmd_disabled';
      const target = host === undefined ? undefined : builtinBrowserTarget(host);
      const ready = target ? engineStatus(target.engine) === 'ready' : (callerInfo.hasReadyBrowser ?? readyBrowsers().length > 0);
      if (!ready) return 'app_disabled';
      return undefined;
    }
    const scope = callerInfo.scope;
    if (programOf(name) === FETCH) {
      if (!globalAppEnabled(FETCH, s)) return 'app_disabled';
      if ((callerInfo.isCanvas || callerInfo.isAgent) && (!scope || !projectChannelEnabled(scope.project, scope.channel, FETCH, s))) return 'project_disabled';
      if (!fetchSwitch(name, s)) return 'cmd_disabled';
      return undefined;
    }
    if (!managed(name, s)) {
      const app = staticAppOf(name);
      if (app === undefined || (!callerInfo.isCanvas && !callerInfo.isAgent)) return undefined;
      if (!globalAppEnabled(app, s)) return 'app_disabled';
      if (!scope || !projectChannelEnabled(scope.project, scope.channel, app, s)) return 'project_disabled';
      return undefined;
    }
    if (!scope) return undefined;
    const allSelected = callerInfo.selectedApps ?? selected(scope.project, scope.channel, s);
    const program = programOf(name);
    const onHost = host === undefined
      ? allSelected.filter(app => appConnector(app) === program)
      : allSelected.filter(app => appConnector(app) === program && app.name === host);
    if (host !== undefined && !onHost.length) return scope.isCanvas ? 'project_disabled' : undefined;
    if (onHost.some(app => app.enabled && serviceConfigValid(app, s) && app.on && app.activeCmds.has(name))) return undefined;
    if (onHost.some(app => app.enabled && serviceConfigValid(app, s) && app.on)) return 'cmd_disabled';
    if (onHost.some(app => app.enabled && serviceConfigValid(app, s))) return 'project_disabled';
    return 'app_disabled';
  }

  function resolveCallerInfo(caller: string, s = snap()) {
    const canvas = parseCanvas(caller);
    const card = canvas ? undefined : parseCard(caller);
    const scoped = canvas ?? card;
    if (scoped) {
      const scope = { project: scoped.project, channel: scoped.channel, isCanvas: true };
      return { isCanvas: Boolean(canvas || card), isAgent: false, scope, selectedApps: selected(scope.project, scope.channel, s), hasReadyBrowser: readyBrowsers().length > 0 };
    }
    const parsed = parseAgent(caller);
    const agent = parsed ? locateAgent(store, caller) : undefined;
    const scope = agent ? { project: agent.project, channel: agent.channel, isCanvas: false } : undefined;
    return {
      isCanvas: false,
      isAgent: Boolean(parsed),
      scope,
      selectedApps: scope ? selected(scope.project, scope.channel, s) : undefined,
      hasReadyBrowser: readyBrowsers().length > 0,
    };
  }

  // 禁用层级判定（docs/design.md 第 6.2.4 节）：按 app_disabled → project_disabled → cmd_disabled 返回具体原因，undefined 表示可用。
  function disabledReason(name: string, caller: string, host?: string): DisabledReason | undefined {
    const s = snap();
    return disabledReasonWith(s, name, resolveCallerInfo(caller, s), host);
  }

  // 命令开关（第 6.2 节）：与 disabledReason 保持单一事实来源。
  function enabled(name: string, caller: string, host?: string) {
    return disabledReason(name, caller, host) === undefined;
  }

  // 单次 discover 预解析调用者上下文与已选程序集合，避免每条命令重复查库。
  function discoverScope(caller: string) {
    const s = snap();
    const callerInfo = resolveCallerInfo(caller, s);
    const selectedPrograms = new Set((callerInfo.selectedApps ?? []).map(app => appConnector(app)));
    return {
      visible(name: string) {
        if (isBrowserCmd(name)) return true;
        if (!managed(name, s)) return true;
        return callerInfo.scope !== undefined && selectedPrograms.has(programOf(name));
      },
      disabledReason(name: string) {
        return disabledReasonWith(s, name, callerInfo);
      },
      enabled(name: string) {
        return disabledReasonWith(s, name, callerInfo) === undefined;
      },
    };
  }

  function isCredentialAuthFailure(err: unknown): boolean {
    return err instanceof CmdError
      && err.code === 'EXECUTION_FAILED'
      && (err.upstreamStatus === 401 || err.upstreamStatus === 403);
  }

  // 扩展程序读到的命令（第 6.1.1 节）：不进注册表，按配置版本号缓存编译后的 targetSchema。
  function extensionEntry(name: string): Entry | undefined {
    const s = snap();
    const cmd = s.connectorCmds.get(name);
    const extension = cmd && s.connectors.get(cmd.connector);
    const found = extension && connectors.get(extension.protocol);
    if (!cmd || !extension || !found || !cmd.supported) return undefined;
    let parsed: ReturnType<typeof targetSchema> | undefined;
    if (s.compiledSchemas.has(name)) {
      parsed = s.compiledSchemas.get(name);
    } else {
      parsed = targetSchema(cmd.input_schema);
      s.compiledSchemas.set(name, parsed);
    }
    const schema = parsed?.schema;
    if (!parsed || !schema) return undefined;
    const { workspace, ws, events } = extension.protocol === 'http' ? extension.options_schema : {};
    return {
      name, description: cmd.description, input_schema: parsed.described, schema,
      async execute(args, { caller, request_id, signal }) {
        const { host, ...rest } = z.object({ host: z.string() }).loose().parse(args);
        const { service, config, credential_ref, endpoint } = resolveCall(caller, host, name);
        const options = extension.protocol === 'http'
          ? Object.fromEntries(Object.entries(config).filter(([key]) => key !== 'base_url'))
          : undefined;
        try {
          const result = await found.program.execute({ cmd: name, app: service.name, arguments: rest, op: cmd.op, credential_ref, endpoint, caller, request_id, signal,
            ...(cmd.timeout_ms !== null ? { timeout_ms: cmd.timeout_ms } : {}),
            ...(options && Object.keys(options).length ? { options } : {}),
            ...(extension.protocol === 'http' && events?.length && turnChains ? { event_context: store.events.context((turnChains(caller) ?? []).map(store.schedules.eventChain)) } : {}),
            ...(workspace ? { http_workspace: workspace } : {}),
            ...(ws && !workspace ? { http_ws: { app: service.name, config: ws, read_only: cmd.read_only, events: Boolean(events?.length) } } : {}),
          });
          if (credential_ref) {
            const current = store.getCredential(credential_ref.id);
            const at = now().toISOString();
            if (current && current.version === credential_ref.version) {
              if (current.status === 'unchecked' || current.status === 'down') {
                store.updateCredentialStatusIfVersion(credential_ref.id, credential_ref.version, { status: 'ok', last_used_at: at });
              } else {
                store.updateCredentialStatusIfVersion(credential_ref.id, credential_ref.version, { last_used_at: at });
              }
            }
          }
          return result;
        } catch (err) {
          if (credential_ref && isCredentialAuthFailure(err)) {
            const current = store.getCredential(credential_ref.id);
            if (current && current.version === credential_ref.version && current.status !== 'down') {
              store.updateCredentialStatusIfVersion(credential_ref.id, credential_ref.version, { status: 'down' });
            }
          }
          throw err;
        }
      },
    };
  }

  const dynamic: Dynamic & { risk(name: string): { risk: Risk; reason?: string } | undefined; canvasReadable(name: string): boolean } = {
    list: () => snap().dynamicList,
    get: extensionEntry,
    risk(name) {
      const cmd = snap().connectorCmds.get(name);
      return cmd && { risk: connectorRisk(cmd) };
    },
    canvasReadable(name) {
      const cmd = snap().connectorCmds.get(name);
      return Boolean(cmd && cmd.supported && cmd.read_only && cmd.canvas_readable);
    },
  };

  // 等待中的请求还能不能执行：目标服务在项目/频道里已移除、禁用、失效或对应命令停用时返回 true。
  function unusable(row: Row) {
    const browser = isBrowserTargetId(row.credential_id);
    const cmd = row.cmd;
    if (cmd !== null && !managed(cmd) && (staticAppOf(cmd) !== undefined || programOf(cmd) === FETCH) && !enabled(cmd, row.from)) return true;
    if (browser !== null && row.project !== null && cmd !== null && isBrowserCmd(cmd)) {
      return !enabled(cmd, row.from, browser);
    }
    const serviceNameFromTarget = isAppTargetId(row.credential_id);
    if (serviceNameFromTarget !== null && row.project !== null && cmd !== null && managed(cmd)) {
      return !selected(row.project, row.channel ?? undefined).some(s =>
        s.name === serviceNameFromTarget && appConnector(s) === programOf(cmd) && serviceValid(s) && s.activeCmds.has(cmd));
    }
    return false;
  }

  return {
    dynamic,
    visibleTargets,
    usableTargets,
    resolveCall,
    resolveTarget,
    visible,
    enabled,
    disabledReason,
    discoverScope,
    unusable,
    browserApp,
    hasAppCmds(app: string) {
      const prefix = `${app}.`;
      return cmds().some(c => c.name.startsWith(prefix));
    },
    eventPeers() {
      return store.listApps().flatMap(service => {
        const extension = service.connector && store.getConnector(service.connector);
        if (!extension || extension.protocol !== 'http') return [];
        const { events, ws, workspace } = extension.options_schema;
        if (!events?.length || !ws || workspace || !serviceValid(service) || !store.appProjects(service.name).some(project => !store.disabledApps(project).includes(service.name))) return [];
        const endpoint = serviceEndpoint(service);
        const record = service.credential === null ? undefined : store.getCredential(service.credential);
        const options = serviceConfig(service);
        return endpoint ? [{ app: service.name, endpoint, config: ws, credential_ref: record ? { id: record.id, version: record.version } : null, ...(options ? { options } : {}) }] : [];
      });
    },
    snapshotConnector(program: string) {
      return store.listApps().filter(s => appConnector(s) === program).map(s => ({
        service: s,
        endpoint: serviceEndpoint(s)?.href ?? null,
      }));
    },
    reconcileConnector(program: string, before: { service: App; endpoint: string | null }[], published: (() => void)[]) {
      let rules = 0;
      const reason = `程序 ${program} 的服务要求已变更`;
      for (const entry of before) {
        const s = store.getApp(entry.service.name);
        if (!s || appConnector(s) !== program) continue;
        const afterValid = serviceValid(s);
        const afterEndpoint = serviceEndpoint(s)?.href ?? null;
        if (!afterValid || entry.endpoint !== afterEndpoint) {
          const target = appTargetId(s.name);
          store.revokeTarget(target);
          rules += store.deleteRulesFor(target);
          if (expirer) {
            const expired = expirer.expireTarget(target, reason);
            published.push(expired.after);
          }
        }
      }
      return rules;
    },
    // 浏览器引擎停用或不可用时（第 6.2.4 节）：用它的浏览器服务上等待中的请求都失效，返回失效的请求 id。
    expireBrowserEngine(engine: string) {
      if (!expirer) return [];
      const mailbox = expirer;
      const names = new Set(BUILTIN_BROWSERS.filter(s => s.engine === engine).map(s => s.name));
      const expired = store.transaction(() => mailbox.expireWhere(row => {
        const name = isBrowserTargetId(row.credential_id);
        return name !== null && names.has(name) && row.cmd !== null && isBrowserCmd(row.cmd) ? `浏览器服务 ${name} 的浏览器已停用` : undefined;
      }));
      expired.after();
      return expired.expired;
    },
    // 第 7 节决策表的只读：daemon 的只读清单、程序声明为只读的固定 cmd、扩展程序读到的 GET、HEAD 操作。
    readOnly: (name: string) => READ_ONLY.includes(name) || dynamic.risk(name)?.risk === 'read',
    isAppValid: serviceValid,
    hasReadyBrowser: () => readyBrowsers().length > 0,
    // 所属程序的版本（第 4.3 节）：扩展程序的由 daemon 维护，基础程序的是声明里的，daemon 里的 cmd 随 daemon。
    version(name: string) {
      const program = programOf(name);
      return store.getConnector(program)?.version ?? BUILTIN_VERSION;
    },
    // worker.spawn 除了 daemon 的前缀，还能授予的：程序名（第 7 节，用户 2026-11-20 确认按程序名授予）。
    grantable: () => store.listConnectors().map(e => e.name).filter(name => !GRANTS.some(g => g === name)),
    // main 授予 worker 的目标：只能是 main 自己看得到的，存目标 ID（app:<name> 或 browser:<name>）。
    targetIds(caller: string, names: string[]) {
      const visible = visibleTargets(caller);
      return names.map(name => {
        const found = visible.find(t => t.name === name);
        if (!found) throw new CmdError('INVALID_ARGUMENTS', `目标不存在：${name}；可选：${visible.map(t => t.name).join('、')}`);
        return found.id;
      });
    },

    register(
      add: Register,
      mailbox: Pick<Mailbox, 'expireWhere' | 'expireTarget'>,
      nodeBindingChanged?: (name: string, previousGrant?: string) => void,
      onAppStatusChanged?: (projects: readonly string[] | 'all') => void,
    ) {
      expirer = mailbox;
      function userApp(name: string) {
        const service = store.getApp(name);
        if (!service) throw new CmdError('INVALID_ARGUMENTS', `服务不存在：${name}`);
        return service;
      }

      function credential(id: string) {
        const found = store.getCredential(id);
        if (!found) throw new CmdError('INVALID_ARGUMENTS', `凭证不存在：${id}`);
        return found;
      }

      function plan(program: string, chosen: string[]) {
        const all = programCmds(program);
        if (new Set(chosen).size !== chosen.length) throw new CmdError('INVALID_ARGUMENTS', '命令不能重复');
        for (const name of chosen) {
          const found = all.find(c => c.name === name);
          if (!found?.supported) throw new CmdError('INVALID_ARGUMENTS', `不能启用指令：${name}`);
        }
        return all.map(c => ({ cmd: c.name, enabled: chosen.includes(c.name) }));
      }

      function view(service: App) {
        const record = service.credential === null ? undefined : store.getCredential(service.credential);
        const switches = new Map(store.listAppCmds(service.name).map(c => [c.cmd, c.enabled]));
        const extension = service.connector ? store.getConnector(service.connector) : undefined;
        const schema = extension?.options_schema ?? schemaOf(appConnector(service));
        const valid = serviceConfigValid(service);
        const status = !record && schema?.auth.mode === 'required' ? 'no_credential'
          : record?.status === 'down' ? 'credential_down'
          : !valid ? 'invalid_config'
          : null;
        return {
          name: service.name, builtin: service.kind === 'builtin', kind: service.kind, connector: service.connector, config: service.config, description: service.description, options_schema: schema, needs_config: !valid,
          enabled: service.enabled, toggleable: true,
          grantable: !FORBIDDEN_GRANT_WILDCARD_APPS.has(service.name.toLowerCase()) && !FORBIDDEN_GRANT_WILDCARD_APPS.has(appConnector(service).toLowerCase()),
          credential: record ? { id: record.id, name: record.name, type: record.type, status: record.status } : null,
          status,
          ...(extension?.protocol === 'http' && schema?.events?.length ? { event_ingest_key_set: store.events.hasIngestKey(service.name) } : {}),
          projects: store.appProjects(service.name),
          ...(appConnector(service) === PEER_CONNECTOR ? { connector_label: '节点', project_options: schema?.project_options, capabilities: peerSummary?.(service.name) ?? null } : {}),
          cmds: programCmds(appConnector(service)).map(c => ({ ...c, enabled: switches.get(c.name) ?? false, new: !switches.has(c.name) })),
          created_at: service.created_at, updated_at: service.updated_at,
        };
      }

      const browserView = () => {
        const saved = store.getApp(BROWSER);
        const switches = browserSwitches();
        return {
          name: BROWSER, kind: 'builtin', connector: null, builtin: true, enabled: globalAppEnabled(BROWSER), toggleable: true, grantable: true,
          credential: null, config: saved?.config ?? {}, needs_config: false, options_schema: schemaOf(BROWSER), projects: store.appProjects(BROWSER),
          engines: readyBrowsers().map(({ engine, label }) => ({ engine, label })),
          cmds: programCmds(BROWSER).map(c => ({ ...c, enabled: switches.get(c.name) ?? true })),
        };
      };

      const configInput = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]));
      function validated(program: string, id: string | null, config: App['config'], name?: string) {
        const schema = schemaOf(program);
        if (!schema) throw new CmdError('INVALID_ARGUMENTS', `程序不存在：${program}`);
        if (id === null ? schema.auth.mode === 'required' : !accepts(program, credential(id))) {
          throw new CmdError('INVALID_ARGUMENTS', `凭证不符合程序要求：${program}`);
        }
        const next = validateAppConfig(schema, config);
        if (program === PEER_CONNECTOR) {
          if (!name || !/^[a-z][a-z0-9-]*$/.test(name) || name === 'local') throw new CmdError('INVALID_ARGUMENTS', '节点别名无效');
          const endpoints = z.array(z.string()).min(1).max(8).safeParse(next.endpoints);
          if (!endpoints.success) throw new CmdError('INVALID_ARGUMENTS', '请提供 1 至 8 个节点地址');
          next.endpoints = [...new Set(endpoints.data.map(endpoint => parseAppBaseUrl(endpoint, '节点地址').origin))];
          if (typeof next.inbound_grant === 'string' && store.listApps().some(app => app.name !== name && app.connector === PEER_CONNECTOR && app.config.inbound_grant === next.inbound_grant)) throw new CmdError('CONFLICT', '本机令牌已绑定其他节点');
        }
        const extension = store.getConnector(program);
        const base = extension?.protocol ?? program;
        if (NEEDS_ENDPOINT.has(base)) {
          resolveAppEndpoint(base, extension?.spec ?? null, next, schema);
        }
        return next;
      }

      function setBuiltinEnabled(name: string, nextEnabled: boolean, at: string) {
        const before = store.getApp(name);
        if (before) store.updateApp(name, { enabled: nextEnabled, updated_at: at });
        else store.addApp({ name, kind: 'builtin', connector: null, credential: null, config: {}, enabled: nextEnabled, created_at: at, updated_at: at });
      }

      function fetchView() {
        const saved = store.getApp(FETCH);
        const switches = new Map(store.listAppCmds(FETCH).map(cmd => [cmd.cmd, cmd.enabled]));
        return {
          name: FETCH, kind: 'builtin', builtin: true, enabled: globalAppEnabled(FETCH), toggleable: true, grantable: true, connector: null, credential: null,
          config: saved?.config ?? {}, options_schema: fetchOptions, needs_config: false,
          projects: store.appProjects(FETCH), cmds: programCmds(FETCH).map(cmd => ({ ...cmd, enabled: switches.get(cmd.name) ?? true })),
        };
      }

      function finish<T extends Record<string, unknown>>(
        out: T,
        expired: { expired: number[]; after(): void },
        { node, previousGrant, omitEmptyExpired, appsChanged }: {
          node?: string; previousGrant?: string; omitEmptyExpired?: boolean; appsChanged?: readonly string[] | 'all';
        } = {},
      ) {
        if (node) nodeBindingChanged?.(node, previousGrant);
        expired.after();
        if (appsChanged !== undefined) onAppStatusChanged?.(appsChanged);
        return omitEmptyExpired && !expired.expired.length ? out : { ...out, expired_requests: expired.expired };
      }

      function updateFetch(config: App['config'] | undefined, id: string | null | undefined, chosen: string[] | undefined, nextEnabled: boolean | undefined) {
        if (id != null) throw new CmdError('INVALID_ARGUMENTS', '抓取应用不使用凭证');
        const result = store.transaction(() => {
          const before = store.getApp(FETCH);
          const wasEnabled = before?.enabled ?? true;
          const at = now().toISOString();
          const next = validateAppConfig(fetchOptions, config ?? before?.config ?? {});
          const finalEnabled = nextEnabled ?? wasEnabled;
          if (before) store.updateApp(FETCH, { config: next, enabled: finalEnabled, updated_at: at });
          else store.addApp({ name: FETCH, kind: 'builtin', connector: null, credential: null, config: next, enabled: finalEnabled, created_at: at, updated_at: at });
          if (chosen !== undefined) store.setAppCmds(FETCH, plan(FETCH, chosen));
          const expired = !finalEnabled && wasEnabled
            ? mailbox.expireWhere(row => row.cmd !== null && programOf(row.cmd) === FETCH ? '应用 fetch 已全局禁用' : undefined)
            : { expired: [] as number[], after: () => {} };
          return { view: fetchView(), expired, enabledChanged: finalEnabled !== wasEnabled };
        });
        return finish(result.view, result.expired, { omitEmptyExpired: true, appsChanged: result.enabledChanged ? 'all' : undefined });
      }

      function expire(before: App, projects: string[], reason: string) {
        const target = appTargetId(before.name);
        return mailbox.expireWhere(row => row.project !== null && projects.includes(row.project) && row.credential_id === target
          && row.cmd !== null && appConnector(before) === programOf(row.cmd) && unusable(row) ? reason : undefined);
      }

      const builtinView = (name: string) => ({
        name, builtin: true, kind: 'builtin', enabled: globalAppEnabled(name), toggleable: TOGGLEABLE_BUILTIN.has(name),
        grantable: !FORBIDDEN_GRANT_WILDCARD_APPS.has(name.toLowerCase()),
        connector: null, credential: null, config: {}, options_schema: null, needs_config: false,
        projects: store.appProjects(name),
        cmds: cmds().filter(c => !managed(c.name) && staticAppOf(c.name) === name).map(({ name: cmd, summary, risk, ownerOnly, userOnly }) => ({
          name: cmd,
          summary,
          read_only: risk === 'read',
          ...(ownerOnly ? { owner_only: true } : {}),
          ...(userOnly ? { user_only: true } : {}),
        })),
      });
      add({
        name: 'app.list', description: '列出服务、程序、配置和指令开关。',
        schema: z.strictObject({}), roles: ['user'], ownerOnly: true, risk: 'read',
        execute: () => ({ apps: [...BUILTIN.map(builtinView), browserView(), fetchView(), ...store.listApps().filter(app => app.kind !== 'builtin').map(view)] }),
      });
      add({
        name: 'app.get', description: '查看指定应用的配置和指令开关。',
        schema: z.strictObject({ name: serviceName }), roles: ['user'], ownerOnly: true, risk: 'read',
        execute: async ({ name }, { signal }) => {
          if (name === BROWSER) return browserView();
          if (name === FETCH) return fetchView();
          if (BUILTIN.some(entry => entry === name)) return builtinView(name);
          const service = store.getApp(name);
          if (!service || service.kind === 'builtin') throw new CmdError('NOT_FOUND', '应用不存在');
          if (service.connector === PEER_CONNECTOR && service.enabled && peerDiscover) {
            try { await peerDiscover(name, signal); } catch (error) {
              if (!(error instanceof PeerError)) throw error;
            }
          }
          return view(service);
        },
      });

      add({
        name: 'app.project_options', description: '查看应用在指定项目里的选项和值。',
        schema: z.strictObject({ name: serviceName, project: text }), roles: ['user'], ownerOnly: true, risk: 'read',
        async execute({ name, project }, { signal }) {
          const app = userApp(name);
          if (!store.getProject(project)) throw new CmdError('NOT_FOUND', '项目不存在');
          const fields = schemaOf(appConnector(app))?.project_options ?? [];
          const configured = store.projectOptions(project, name);
          const resolved = await projectOptions?.[appConnector(app)]?.(app, project, signal) ?? {};
          return { fields: fields.map(field => ({ ...field, ...(field.options_source && resolved[field.options_source] ? { options: resolved[field.options_source] } : {}) })), values: configured };
        },
      });

      const MAX_APP_DESCRIPTION_CHARS = 500;
      function normalizeDescription(raw: string | undefined): string | undefined {
        if (raw === undefined) return undefined;
        const trimmed = raw.trim();
        if (trimmed.length > MAX_APP_DESCRIPTION_CHARS) {
          throw new CmdError('INVALID_ARGUMENTS', `应用说明最多 ${MAX_APP_DESCRIPTION_CHARS} 字`);
        }
        return trimmed;
      }

      add({
        name: 'app.add', description: '选择程序，填写配置（含服务地址 base_url），按需绑定纯凭证并保存指令开关。',
        schema: z.strictObject({ name: serviceName, kind: z.literal('connector').default('connector'), connector: text, credential: text.optional(), config: configInput.default({}), description: z.string().optional(), cmds: z.array(text).default([]) }),
        roles: ['user'], ownerOnly: true, risk: 'internal',
        execute({ name, kind, connector, credential: id, config, description, cmds: chosen }) {
          if (DEFAULT_PROJECT_APPS.includes(name)) throw new CmdError('INVALID_ARGUMENTS', '该名称由内置应用使用');
          if (managedConnectors?.isManaged(connector) && !managedConnectors.isRunning(connector)) {
            throw new CmdError('INVALID_ARGUMENTS', '请先启动该官方连接器');
          }
          if (connector !== PEER_CONNECTOR && !store.getConnector(connector)) {
            throw new CmdError('INVALID_ARGUMENTS', '请选择有效的应用来源');
          }
          if (connector !== PEER_CONNECTOR && !NAME.test(name)) throw new CmdError('INVALID_ARGUMENTS', '服务名无效');
          const nextDescription = normalizeDescription(description) ?? '';
          const created = store.transaction(() => {
            if (store.getApp(name)) throw new CmdError('INVALID_ARGUMENTS', `服务已存在：${name}`);
            const next = validated(connector, id ?? null, config, name);
            const at = now().toISOString();
            store.addApp({ name, kind, connector, credential: id ?? null, config: next, description: nextDescription, created_at: at, updated_at: at });
            store.setAppCmds(name, plan(connector, connector === PEER_CONNECTOR && !chosen.length ? [...peerCommands] : chosen));
            return view(userApp(name));
          });
          if (connector === PEER_CONNECTOR) nodeBindingChanged?.(name);
          return created;
        },
      });

      add({
        name: 'app.update', description: '更新应用的启用状态、说明、凭证、配置或整组指令开关。核心调度模块不可禁用。',
        schema: z.strictObject({ name: serviceName, enabled: z.boolean().optional(), credential: text.nullable().optional(), config: configInput.optional(), description: z.string().optional(), cmds: z.array(text).optional() }),
        roles: ['user'], ownerOnly: true, risk: 'internal',
        async execute({ name, enabled: nextEnabled, credential: id, config, description, cmds: chosen }, { signal }) {
          if (CORE_NON_DISABLEABLE.has(name)) {
            throw new CmdError('FORBIDDEN', `核心调度模块 ${name} 不可禁用`);
          }
          if (name === FETCH) {
            if (description !== undefined) throw new CmdError('INVALID_ARGUMENTS', '内置应用不支持修改说明');
            return updateFetch(config, id, chosen, nextEnabled);
          }
          if (name === BROWSER) {
            if (id !== undefined || description !== undefined || (config === undefined && chosen === undefined && nextEnabled === undefined)) {
              throw new CmdError('INVALID_ARGUMENTS', '浏览器服务仅可修改启用状态、配置或指令开关');
            }
            const result = store.transaction(() => {
              const wasEnabled = globalAppEnabled(BROWSER);
              const at = now().toISOString();
              if (nextEnabled !== undefined) setBuiltinEnabled(BROWSER, nextEnabled, at);
              if (config !== undefined) {
                const next = validated(BROWSER, null, config);
                if (store.getApp(BROWSER)) store.updateApp(BROWSER, { config: next, updated_at: at });
                else store.addApp({ name: BROWSER, kind: 'builtin', connector: null, credential: null, config: next, created_at: at, updated_at: at });
              }
              const switches = chosen === undefined ? undefined : plan(BROWSER, chosen);
              const previous = browserSwitches();
              const off = switches?.filter(c => !c.enabled && (previous.get(c.cmd) ?? true)) ?? [];
              if (switches) store.setAppCmds(BROWSER, switches);
              const rules_removed = off.reduce((total, c) => total + store.deleteRulesForCmd(c.cmd), 0);
              const disablingApp = nextEnabled === false && wasEnabled;
              const expired = mailbox.expireWhere(row => {
                if (row.cmd === null) return undefined;
                if (disablingApp && isBrowserCmd(row.cmd)) return '应用 browser 已全局禁用';
                return off.some(c => c.cmd === row.cmd) ? '浏览器指令已停用' : undefined;
              });
              return { rules_removed, expired, enabledChanged: nextEnabled !== undefined && nextEnabled !== wasEnabled };
            });
            return finish({ ...browserView(), rules_removed: result.rules_removed }, result.expired, { appsChanged: result.enabledChanged ? 'all' : undefined });
          }
          if (TOGGLEABLE_BUILTIN.has(name)) {
            if (id !== undefined || config !== undefined || chosen !== undefined || description !== undefined || nextEnabled === undefined) {
              throw new CmdError('INVALID_ARGUMENTS', `内置应用 ${name} 仅支持修改启用状态`);
            }
            const result = store.transaction(() => {
              const wasEnabled = globalAppEnabled(name);
              setBuiltinEnabled(name, nextEnabled, now().toISOString());
              const expired = !nextEnabled && wasEnabled
                ? mailbox.expireWhere(row => row.cmd !== null && staticAppOf(row.cmd) === name ? `应用 ${name} 已全局禁用` : undefined)
                : { expired: [] as number[], after: () => {} };
              return { expired, enabledChanged: nextEnabled !== wasEnabled };
            });
            return finish(builtinView(name), result.expired, { appsChanged: result.enabledChanged ? 'all' : undefined });
          }
          const nextDescription = normalizeDescription(description);
          if ((nextEnabled !== undefined || nextDescription !== undefined) && id === undefined && config === undefined && chosen === undefined) {
            const result = store.transaction(() => {
              const before = userApp(name);
              if (before.kind === 'node') throw new CmdError('INVALID_ARGUMENTS', '旧版节点应用已退役，仅支持删除');
              const finalEnabled = nextEnabled ?? before.enabled;
              const finalDescription = nextDescription ?? before.description;
              const enabledChanged = finalEnabled !== before.enabled;
              const descriptionChanged = finalDescription !== before.description;
              store.updateApp(name, { enabled: finalEnabled, description: finalDescription, updated_at: now().toISOString() });
              const expired = !finalEnabled && before.enabled
                ? mailbox.expireTarget(appTargetId(name), `应用 ${name} 已全局禁用`)
                : { expired: [] as number[], after: () => {} };
              return {
                expired,
                node: appConnector(before) === PEER_CONNECTOR && enabledChanged,
                projects: (enabledChanged || descriptionChanged) ? store.appProjects(name) : undefined,
              };
            });
            return finish({ ...view(userApp(name)), rules_removed: 0 }, result.expired, {
              node: result.node ? name : undefined,
              appsChanged: result.projects?.length ? result.projects : undefined,
            });
          }
          const current = userApp(name);
          if (current.kind === 'node') throw new CmdError('INVALID_ARGUMENTS', '旧版节点应用已退役，仅支持删除');
          const result = store.transaction(() => {
            const before = userApp(name);
            if (before.created_at !== current.created_at) throw new CmdError('INVALID_ARGUMENTS', '服务已变更，请重新编辑');
            const mode = schemaOf(appConnector(before))?.auth.mode;
            if (id === null && mode !== 'optional' && !(mode === 'none' && before.credential !== null)) {
              throw new CmdError('INVALID_ARGUMENTS', '该服务不允许解绑凭证');
            }
            const nextId = id === undefined ? before.credential : id;
            const allowedFields = new Set((schemaOf(appConnector(before))?.fields ?? []).map(f => f.name));
            const baseConfig = config ?? Object.fromEntries(Object.entries(before.config).filter(([key]) => allowedFields.has(key)));
            const next = validated(appConnector(before), nextId, baseConfig, name);
            const switches = chosen === undefined ? undefined : plan(appConnector(before), chosen);
            const target = appTargetId(name);
            const off = switches?.filter(s => !s.enabled && store.listAppCmds(name).some(c => c.cmd === s.cmd && c.enabled)) ?? [];
            const bindingChanged = nextId !== before.credential || !isDeepStrictEqual(before.config, next);
            const finalEnabled = nextEnabled ?? before.enabled;
            const finalDescription = nextDescription ?? before.description;
            const descriptionChanged = finalDescription !== before.description;
            const nodeBinding = appConnector(before) === PEER_CONNECTOR && (bindingChanged || finalEnabled !== before.enabled);
            if (bindingChanged || off.length) store.revokeTarget(target);
            const rules_removed = bindingChanged
              ? store.deleteRulesFor(target)
              : off.reduce((total, c) => total + store.deleteRulesFor(target, c.cmd), 0);
            store.updateApp(name, { credential: nextId, config: next, description: finalDescription, enabled: finalEnabled, updated_at: now().toISOString() });
            if (switches) store.setAppCmds(name, switches);
            const expired = bindingChanged
              ? mailbox.expireTarget(target, `服务 ${name} 的配置或凭证已变更`)
              : !finalEnabled && before.enabled
                ? mailbox.expireTarget(target, `应用 ${name} 已全局禁用`)
                : expire(before, store.appProjects(name), `服务 ${name} 的指令已变更`);
            const grant = !finalEnabled && appConnector(before) === PEER_CONNECTOR ? before.config.inbound_grant : undefined;
            return {
              rules_removed,
              expired,
              nodeBinding,
              previousGrant: typeof grant === 'string' ? grant : undefined,
              projects: (finalEnabled !== before.enabled || descriptionChanged) ? store.appProjects(name) : undefined,
            };
          });
          return finish({ ...view(userApp(name)), rules_removed: result.rules_removed }, result.expired, {
            node: result.nodeBinding ? name : undefined,
            previousGrant: result.previousGrant,
            appsChanged: result.projects?.length ? result.projects : undefined,
          });
        },
      });

      add({
        name: 'app.remove', description: '删除普通服务及其开关，清理对应目标的规则、worker 授权和等待中的审批。',
        schema: z.strictObject({ name: serviceName }), roles: ['user'], ownerOnly: true, risk: 'internal',
        execute({ name }) {
          if (DEFAULT_PROJECT_APPS.includes(name)) throw new CmdError('INVALID_ARGUMENTS', '不能删除内置应用');
          const changed = store.transaction(() => {
            const before = userApp(name);
            const projects = store.appProjects(name);
            const target = appTargetId(name);
            store.revokeTarget(target);
            const rules_removed = store.deleteRulesFor(target);
            store.deleteApp(name);
            const expired = mailbox.expireTarget(target, `服务 ${name} 已删除`);
            const grant = appConnector(before) === PEER_CONNECTOR ? before.config.inbound_grant : undefined;
            return { rules_removed, expired, node: appConnector(before) === PEER_CONNECTOR, previousGrant: typeof grant === 'string' ? grant : undefined, projects };
          });
          return finish({ deleted: name, rules_removed: changed.rules_removed }, changed.expired, {
            node: changed.node ? name : undefined,
            previousGrant: changed.previousGrant,
            appsChanged: changed.projects.length ? changed.projects : undefined,
          });
        },
      });
    },
  };
}

export type Apps = ReturnType<typeof createApps>;
