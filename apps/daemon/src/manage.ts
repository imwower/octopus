import { projectOptionValues, validateProjectOptions } from './connector.ts';
// 管理 cmd：agent.list/get、project.list/get/create/update、channel.create、desktop.list/get，以及目标查询 target.list；建项目、建频道和内部项目的唯一路径。见 docs/design.md 第 1.1、4.5、7 节。
import { rmSync } from 'node:fs';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { agentAddress, callerOf, LOCAL, locateAgent, parseAgent, roleOf, userAccountOf, userCaller, type Agent } from './address.ts';
import { BUILTIN_APP_DISPLAY_NAMES, evaluateMemberAppPermission, FORBIDDEN_GRANT_WILDCARD_APPS, isGlobalOnlyGrant, normalizeGrantAppAndTarget, OPERATIONAL_CAPABILITY_APPS, resolveTurnActor, validateGrantableCommand, type GrantCommandPolicy } from './approval.ts';
import { artifactPath } from './artifact.ts';
import { projectRolesSchema, type AgentConfig } from './agent-config.ts';
import { desktopId, type Desktops } from './desktop.ts';
import type { Browser } from './browser.ts';
import type { Daemon, Register } from './index.ts';
import type { Mailbox } from './mailbox.ts';
import type { Shell } from './shell.ts';
import { appTargetId, staticAppOf, type Apps } from './apps.ts';
import { sanitizeAppDescription } from './prompt-context.ts';
import { computeRetryAt, DEFAULT_BACKOFF_MS } from './runner.ts';
import { channelTriggerModes, DEFAULT_PROJECT_APPS, normalizeExpiresAt, projectKinds, type AgentRecord, type Channel, type Project, type Row, type Rule, type App, type Store } from './store.ts';

const text = z.string().trim().min(1);

// 内部项目（第 1.1 节）：octopus 由 daemon 初始化时建，conductor 留给节点互联（第 6.8 节）。两个名称都不能用来建普通项目。
export const OCTOPUS = 'octopus';
const RESERVED = new Set([OCTOPUS, 'conductor']);

// 项目名和频道名的规范化（ui.md 第 2 节）：去掉首尾空格、转成小写，空格换成 -。
const normalize = (input: string) => input.trim().toLowerCase().replace(/\s+/g, '-');
// 名称进侧栏、tab 和执行记录，规范化后最长 64 个字符。
const NAME_MAX = 64;

// 频道 id 取本库已有的最大编号 + 1（design.md 第 3 节）。
function addChannel(store: Store, project: string, name: string, created_at: string, is_default = false, creatorUserId?: string) {
  const used = store.listChannels().map(c => Number(/^ch(\d+)$/.exec(c.id)?.[1] ?? 0));
  const channel: Channel = { id: `ch${Math.max(0, ...used) + 1}`, project, name, created_at, is_default, archived_at: null, pinned_at: null, trigger_mode: 'normal' };
  store.addChannel(channel, creatorUserId);
  return channel;
}

// 建项目和它的 default 频道。
function addProject(store: Store, project: Project) {
  store.addProject(project);
  return { project, channel: addChannel(store, project.id, 'default', project.created_at, true, project.created_by) };
}

// 所选服务（第 6.2.4 节）：都要是已有的用户服务，不能重复。
function checkApps(store: Store, apps: readonly string[]) {
  if (new Set(apps).size !== apps.length) throw new CmdError('INVALID_ARGUMENTS', '服务不能重复');
  const missing = apps.filter(s => !DEFAULT_PROJECT_APPS.includes(s) && !store.getApp(s));
  if (missing.length) throw new CmdError('INVALID_ARGUMENTS', `服务不存在：${missing.join('、')}`);
}

// 用户建项目的唯一路径，project.create 和 pnpm admin project-create 共用。名称规则见 ui.md 第 2.2 节，本期名称就是项目 id。
// roles 写项目的角色覆盖（存在文件里，进不了库的事务）：放在事务的最后一步，校验或写入失败时项目不建；提交失败时恢复原文件。
export function createProject(store: Store, input: string, { now = new Date(), apps = [], roles, createdBy = 'admin' }: {
  now?: Date; apps?: readonly string[]; roles?: (project: string) => () => void; createdBy?: string;
} = {}) {
  const id = normalize(input);
  if (!id) throw new CmdError('INVALID_ARGUMENTS', '项目名称不能为空');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new CmdError('INVALID_ARGUMENTS', `项目名称只能用小写字母、数字和 -，以字母或数字开头：${id}`);
  if (id.length > NAME_MAX) throw new CmdError('INVALID_ARGUMENTS', `项目名称最长 ${NAME_MAX} 个字符`);
  if (RESERVED.has(id)) throw new CmdError('INVALID_ARGUMENTS', `${id} 是系统保留的项目名称，请换一个`);
  let restore: (() => void) | undefined;
  try {
    return store.transaction(() => {
      if (store.getProject(id)) throw new CmdError('INVALID_ARGUMENTS', `项目已存在：${id}`);
      checkApps(store, apps);
      const created = addProject(store, { id, name: id, kind: 'user', auto_run: false, created_by: createdBy, created_at: now.toISOString() });
      store.setProjectApps(id, apps);
      restore = roles?.(id);
      return created;
    });
  } catch (error) {
    try {
      restore?.();
    } catch (restoreError) {
      throw new AggregateError([error, restoreError], '项目没有建成，角色配置也没能恢复，请重新读取角色配置核对');
    }
    throw error;
  }
}

// daemon 初始化时调用，可重复：没有 octopus 项目就建（自动执行默认打开，第 7 节），已有内部项目不动。
// 旧库里已有同名的 user 项目时不改它的分类，返回说明，由调用方拒绝启动。
export function ensureOctopusProject(store: Store, db: string, now = new Date()): string | undefined {
  return store.transaction(() => {
    const found = store.getProject(OCTOPUS);
    if (found?.kind === 'internal') return undefined;
    if (found) {
      return `数据库 ${db} 里已有名为 ${OCTOPUS} 的普通项目，和系统的内部项目 ${OCTOPUS} 重名；daemon 不会改动这个项目，没有启动。\n`
        + `处理方法：先备份这个文件，再用 OCTOPUS_DB 指定一个新的数据库文件启动；旧项目的记录留在备份里。`;
    }
    addProject(store, { id: OCTOPUS, name: OCTOPUS, kind: 'internal', auto_run: true, created_by: 'admin', created_at: now.toISOString() });
    return undefined;
  });
}

// 内置目标 local 不需要凭证：main 没有 shell.*、fs.*，看得到也不能执行；worker 有 shell 或 fs 授予才看得到（第 8.2 节）。
const LOCAL_TARGET: { name: string; type: string } = { name: LOCAL, type: 'local' };

// sockets 推送新建的项目和频道：/ws 只接受用户会话，用户能看到全部项目，所以推给所有连接。
// scope 给出凭证目标的可见范围，项目去掉服务时让用不了的等待中请求失效；不传时目标只有 local。
export function registerManageCmds(
  add: Register,
  store: Store,
  desktops: Pick<Desktops, 'list'> & Partial<Pick<Desktops, 'restart' | 'health' | 'remove' | 'removeWorkspace' | 'removeProjectShared'>>,
  config: Pick<AgentConfig, 'model' | 'createProjectRoles'> & Partial<Pick<AgentConfig, 'deleteProject' | 'deleteChannel'>>,
  sockets: Pick<Daemon['sockets'], 'push'>,
  scope?: {
    apps?: Pick<Apps, 'visibleTargets' | 'unusable'>;
    mailbox?: Pick<Mailbox, 'expireWhere' | 'releaseAuto'> & Partial<Pick<Mailbox, 'dropApprovals' | 'triggeredBy'>>;
    shell?: Pick<Shell, 'end'>;
    browser?: Pick<Browser, 'closeFor'>;
    daemon?: Pick<Daemon, 'agents' | 'settled'>;
    turns?: { kill(address: string): Promise<void>; removeVolume(address: string): Promise<void>; changed?(address: string): void };
    artifacts?: string;
    backoffMs?: readonly number[];
    now?: () => Date;
    commandPolicy?: GrantCommandPolicy;
  },
) {
  const backoffMs = scope?.backoffMs ?? DEFAULT_BACKOFF_MS;
  const now = scope?.now ?? (() => new Date());
  const deletingChannels = new Set<string>();
  const push = (
    event:
      | { type: 'project'; project: unknown }
      | { type: 'project.deleted'; id: string }
      | { type: 'channel'; channel: unknown }
      | { type: 'channel.updated'; channel: unknown }
      | { type: 'channel.deleted'; id: string; project: string }
      | { type: 'channel.members_updated'; channel: string; project: string; member_count: number; members: unknown[] }
      | { type: 'channel.apps_updated' },
    visible: (caller: string) => boolean,
  ) => sockets.push(JSON.stringify(event), visible);
  const channelVisible = (channelId: string, extraCallers?: ReadonlySet<string>) => (caller: string) =>
    store.isOwner(caller)
    || store.canUserReadChannel(caller, channelId)
    || (extraCallers?.has(caller) ?? false);
  const projectVisible = (projectId: string, extraCallers?: ReadonlySet<string>) => (caller: string) =>
    store.isOwner(caller)
    || store.canUserSeeProject(caller, projectId)
    || (extraCallers?.has(caller) ?? false);

  function removeArtifactFiles(files: readonly string[]) {
    if (!scope?.artifacts) return;
    for (const file of files) {
      // 删除通道/项目与磁盘清理之间存在异步窗口，须同步复查引用计数，避免误删并发上传的同内容文件。
      if (store.countArtifactsByFile(file) !== 0) continue;
      try {
        rmSync(artifactPath(scope.artifacts, file), { force: true });
      } catch {}
    }
  }

  async function cleanupChannelMemory(addresses: readonly string[], strict = false): Promise<string[]> {
    const failures: string[] = [];
    for (const address of addresses) {
      scope?.daemon?.agents.revoke(address);
      scope?.turns?.changed?.(address);
      if (scope?.turns) {
        try { await scope.turns.kill(address); }
        catch {
          if (strict) failures.push(`turn:${address}`);
        }
      }
      if (scope?.shell) {
        try { await scope.shell.end(address); }
        catch {
          if (strict) failures.push(`shell:${address}`);
        }
      }
      if (scope?.browser) {
        try { await scope.browser.closeFor(address); }
        catch {
          if (strict) failures.push(`browser:${address}`);
        }
      }
    }
    return failures;
  }

  async function teardownChannelResources(channelId: string, opts: { archive?: boolean; strict?: boolean } = {}): Promise<string[]> {
    const { archive = false, strict = false } = opts;
    const agents = store.listAgents(channelId);
    const allAddresses = [...new Set([
      ...agents.map(a => a.address),
      agentAddress('chat', channelId),
      agentAddress('main', channelId),
    ])];
    const at = now().toISOString();
    const droppedCallbacks: (() => void)[] = [];
    store.transaction(() => {
      for (const a of agents) {
        if (archive && a.role !== 'worker') continue;
        if (!a.stopped_at) store.updateAgent(a.address, { stopped_at: at });
      }
      for (const address of allAddresses) {
        store.closeInbox(address);
        const drop = scope?.mailbox?.dropApprovals?.({ from: address });
        if (drop) droppedCallbacks.push(drop);
      }
    });
    for (const drop of droppedCallbacks) drop();
    const failures = await cleanupChannelMemory(allAddresses, strict);
    const projectId = store.getChannel(channelId)?.project ?? '';
    const workers = agents.filter(a => a.role === 'worker');
    for (const a of workers) {
      const parsed = parseAgent(a.address);
      if (parsed) {
        const id = desktopId({ ...parsed, project: projectId });
        try {
          if (desktops.remove) await desktops.remove(id);
          else if (desktops.removeWorkspace) await desktops.removeWorkspace(id);
        } catch {
          if (strict) failures.push(`desktop:${id}`);
        }
      }
    }
    const volumeAddresses = archive ? workers.map(a => a.address) : allAddresses;
    for (const address of volumeAddresses) {
      if (scope?.turns) {
        try { await scope.turns.removeVolume(address); }
        catch {
          if (strict) failures.push(`volume:${address}`);
        }
      }
    }
    // 清理该频道残留的任何孤儿 desktop 容器（无 worker 且宿主机未启动 Docker 时不误报失败）
    if (desktops.remove) {
      let live: Awaited<ReturnType<typeof desktops.list>> = [];
      try {
        live = await desktops.list();
      } catch {
        if (strict && workers.length > 0) failures.push(`desktop.list:${channelId}`);
      }
      for (const d of live) {
        if (d.channel === channelId) {
          try { await desktops.remove(d.id); }
          catch {
            if (strict) failures.push(`desktop:${d.id}`);
          }
        }
      }
    }
    if (strict && failures.length) {
      console.error(`[ERROR] channel.archive cleanup failed channel=${channelId} items=${failures.join(',')}`);
      throw new CmdError('EXECUTION_FAILED', '频道已标记归档，但部分运行资源清理失败，请重试归档');
    }
    return allAddresses;
  }
  const currentApp = (name: string) => DEFAULT_PROJECT_APPS.includes(name) || store.getApp(name) !== undefined;
  const formatProjectView = (
    project: Project,
    rawApps: string[],
    rawDisabled: string[],
    hasApp: (name: string) => boolean,
    optionsOf: (app: string) => Record<string, unknown> | undefined,
  ) => {
    const apps = rawApps.filter(hasApp);
    const options = apps.flatMap(app => {
      const values = optionsOf(app);
      return values && Object.keys(values).length ? [[app, values] as const] : [];
    });
    return { ...project, apps, disabled_apps: rawDisabled.filter(hasApp), ...(options.length ? { project_options: Object.fromEntries(options) } : {}) };
  };
  const projectView = (project: Project, includeOptions = true) => formatProjectView(
    project,
    store.projectApps(project.id),
    store.disabledApps(project.id),
    currentApp,
    includeOptions ? (app => store.projectOptions(project.id, app)) : () => undefined,
  );
  // 去掉或禁用服务后，等待中的请求里因此用不了的失效（第 6.2.4 节）：off 是这次变得用不了的服务，reason 写原因；只看 match 选中的请求。
  const projectApp = (name: string) => DEFAULT_PROJECT_APPS.includes(name) ? name : store.getApp(name);
  function expireFor(off: { service: App | string; reason: string }[], match: (row: Row) => boolean) {
    if (!off.length) return undefined;
    return scope?.mailbox?.expireWhere(row => {
      if (!match(row) || row.cmd === null || !scope.apps?.unusable(row)) return undefined;
      const cmd = row.cmd;
      const program = cmd.split('.')[0];
      return off.find(({ service }) => {
        if (typeof service === 'string') {
          return service === 'browser' ? program === service : !store.getConnectorCmd(cmd) && staticAppOf(cmd) === service;
        }
        return appTargetId(service.name) === row.credential_id
          && service.connector === program;
      })?.reason;
    });
  }

  // 调用者能看到的频道：owner 全部，member 仅所属频道，main 本项目，worker 本频道。
  function visibleChannels(caller: string) {
    if (roleOf(caller) === 'user') {
      return store.listChannels().filter(c => store.canUserReadChannel(caller, c.id));
    }
    const me = callerOf(store, caller);
    if (me === 'user') return [];
    const channels = store.listChannels(me.project);
    return me.role === 'main' ? channels : channels.filter(c => c.id === me.channel);
  }

  // main 每个频道固定有，第一次被唤醒时才登记；模型每一轮读配置。worker 的模型派生时定下来。
  interface AgentListBatch {
    inboxCounts: Map<string, number>;
    openTurns: Map<string, string>;
    sleepers: Map<string, string>;
    agentsByAddress: Map<string, AgentRecord>;
    nowMs: number;
  }
  function view(name: 'main', channel: Channel, batch?: AgentListBatch) {
    const address = agentAddress(name, channel.id);
    const record = batch ? batch.agentsByAddress.get(address) : store.getAgent(address);
    const runningSince = batch ? (batch.openTurns.get(address) ?? null) : (store.openTurn(address)?.started_at ?? null);
    return {
      address, role: name, project: channel.project, channel: channel.id,
      inbox: batch ? (batch.inboxCounts.get(address) ?? 0) : store.inbox(address).length,
      model: config.model(name, channel.project, channel.id) ?? null,
      grants: record?.grants ?? [], paused_report: record?.paused_report ?? null, pause_code: record?.pause_code ?? null, pause_message: record?.pause_message ?? null, stopped_at: record?.stopped_at ?? null, sweep_failed_at: record?.sweep_failed_at ?? null, sweep_failed_reason: record?.sweep_failed_reason ?? null,
      running_since: runningSince,
      sleep_until: batch ? (batch.sleepers.get(address) ?? null) : (store.sleepUntil(address) ?? null),
      retry_at: runningSince ? null : computeRetryAt(store, record, backoffMs, batch ? batch.nowMs : now().getTime()), desktop: null,
    };
  }

  // worker 不会 sleep（agent.sleep 只给 main），sleep_until 恒为空，字段和 main 保持一致。
  function workerView(record: AgentRecord, channel: Channel, batch?: AgentListBatch) {
    const { address, grants, model, paused_report, pause_code, pause_message, stopped_at, sweep_failed_at, sweep_failed_reason } = record;
    const runningSince = batch ? (batch.openTurns.get(address) ?? null) : (store.openTurn(address)?.started_at ?? null);
    return {
      address, role: 'worker' as const, project: channel.project, channel: channel.id,
      inbox: batch ? (batch.inboxCounts.get(address) ?? 0) : store.inbox(address).length,
      model, grants, paused_report, pause_code, pause_message, stopped_at, sweep_failed_at, sweep_failed_reason,
      running_since: runningSince, sleep_until: null,
      retry_at: runningSince ? null : computeRetryAt(store, record, backoffMs, batch ? batch.nowMs : now().getTime()), desktop: null,
    };
  }

  add({
    name: 'agent.list',
    description: '列出 Agent 及 inbox 待处理数，可按角色、项目、频道筛选。\nmain 看本项目，worker 看本频道。',
    schema: z.strictObject({ role: z.enum(['main', 'worker']).optional(), project: text.optional(), channel: text.optional() }),
    roles: ['user', 'main', 'worker'], risk: 'read',
    execute({ role, project, channel }, { caller }) {
      const channels = visibleChannels(caller).filter(c => (project === undefined || c.project === project) && (channel === undefined || c.id === channel));
      const names = (['main'] as const).filter(name => role === undefined || role === name);
      if (!channels.length) return { agents: [] };
      const allAgents = store.allAgents();
      const agentsByAddress = new Map<string, AgentRecord>();
      const workersByChannel = new Map<string, AgentRecord[]>();
      for (const a of allAgents) {
        agentsByAddress.set(a.address, a);
        if (a.role === 'worker') {
          let list = workersByChannel.get(a.channel);
          if (!list) {
            list = [];
            workersByChannel.set(a.channel, list);
          }
          list.push(a);
        }
      }
      const openTurns = new Map<string, string>();
      for (const t of store.openTurns()) {
        if (!openTurns.has(t.address)) openTurns.set(t.address, t.started_at);
      }
      const batch: AgentListBatch = {
        inboxCounts: store.inboxCounts(),
        openTurns,
        sleepers: store.activeSleepers(),
        agentsByAddress,
        nowMs: now().getTime(),
      };
      return {
        agents: channels.flatMap(c => [
          ...names.map(name => view(name, c, batch)),
          ...(role === undefined || role === 'worker' ? (workersByChannel.get(c.id) ?? []).map(a => workerView(a, c, batch)) : []),
        ]),
      };
    },
  });

  add({
    name: 'agent.get',
    description: '按地址查看一个 Agent。',
    schema: z.strictObject({ address: text }),
    roles: ['user', 'main', 'worker'], risk: 'read',
    execute({ address }, { caller }) {
      const parsed = parseAgent(address);
      const channel = visibleChannels(caller).find(c => c.id === parsed?.channel);
      const missing = () => new CmdError('INVALID_ARGUMENTS', `Agent 不存在：${address}`);
      if (!parsed || !channel || address !== agentAddress(parsed.name, channel.id)) throw missing();
      if (parsed.role !== 'worker') return view(parsed.role, channel);
      const record = store.getAgent(address);
      if (!record) throw missing();
      return workerView(record, channel);
    },
  });

  add({
    name: 'project.list',
    description: '列出项目，可按分类筛选：user 为用户建的项目，internal 为系统的内部项目。owner 看全部，普通成员仅看自己所属或创建的项目。',
    schema: z.strictObject({ kind: z.enum(projectKinds).optional() }),
    roles: ['user'], risk: 'read',
    execute({ kind }, { caller }) {
      const projects = store.listProjects(kind).filter(p => store.canUserSeeProject(caller, p.id));
      if (!projects.length) return { projects: [] };
      const includeOptions = store.isOwner(caller);
      const existingApps = new Set<string>([...DEFAULT_PROJECT_APPS, ...store.listApps().map(a => a.name)]);
      const allProjectApps = store.allProjectApps();
      return {
        projects: projects.map(project => {
          const entry = allProjectApps.get(project.id);
          return formatProjectView(
            project,
            entry?.apps ?? [...DEFAULT_PROJECT_APPS],
            entry?.disabled ?? [],
            name => existingApps.has(name),
            includeOptions ? (app => entry?.options?.[app]) : () => undefined,
          );
        }),
      };
    },
  });

  add({
    name: 'project.get',
    description: '查看一个项目：自动执行、所选服务和频道。main 只能看本项目，不填 id 即本项目。summary: true 直接基于库内状态一次获取项目、worker 及可见目标（跳过实时 docker ps，查容器请用 desktop.list）。',
    schema: z.strictObject({ id: text.optional(), summary: z.boolean().optional() }),
    roles: ['user', 'main'], risk: 'read',
    execute({ id, summary }, { caller }) {
      const me = callerOf(store, caller);
      const wanted = id ?? (me === 'user' ? undefined : me.project);
      if (wanted === undefined) throw new CmdError('INVALID_ARGUMENTS', '须提供项目 id');
      const project = me === 'user'
        ? (store.canUserSeeProject(caller, wanted) ? store.getProject(wanted) : undefined)
        : (me.project === wanted ? store.getProject(wanted) : undefined);
      if (!project) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${wanted}`);
      const allChannels = store.listChannels(project.id);
      const channels = me === 'user' ? allChannels.filter(c => store.canUserReadChannel(caller, c.id)) : allChannels;
      const triggeredBy = me === 'user' ? null : (scope?.mailbox?.triggeredBy?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null);
      const includeOptions = me === 'user' ? store.isOwner(caller) : resolveTurnActor(store, triggeredBy).isOwner;
      const result = { ...projectView(project, includeOptions), channels };
      if (!summary) return result;
      const workerChannels = me === 'user' ? channels : channels.filter(c => c.id === me.channel);
      const workers = workerChannels.flatMap(c => store.listAgents(c.id).filter(a => a.role === 'worker').map(a => workerView(a, c)));
      const targets = me === 'user' ? [] : visibleTargets(me, caller);
      return { ...result, workers, desktops: [], targets };
    },
  });

  add({
    name: 'project.create',
    description: '新建一个用户项目，同时建好它的 default 频道。owner 可直接创建；普通成员须持有 project.create 预授权规则，否则返回 PERMISSION_DENIED（can_request: true）。',
    schema: z.strictObject({ name: text, apps: z.array(text).default([]), roles: projectRolesSchema.optional() }),
    roles: ['user'], risk: 'internal',
    execute({ name, apps, roles }, { caller }) {
      const actor = store.getUserByCaller(caller);
      if (!actor || actor.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
      const isOwner = actor.role === 'owner';
      const atIso = now().toISOString();
      let matchedRule: Rule | undefined;
      if (!isOwner) {
        matchedRule = store.matchRule(null, 'project.create', null, { granteeType: 'member', userId: actor.id, nowIso: atIso });
        if (!matchedRule) {
          throw new CmdError('PERMISSION_DENIED', '需要管理员授权才能创建项目', { can_request: true });
        }
        if (roles !== undefined) {
          throw new CmdError('FORBIDDEN', '只有管理员可以配置项目角色覆盖');
        }
        if (apps.length > 0) {
          throw new CmdError('FORBIDDEN', '只有管理员可以在创建项目时绑定全局应用');
        }
      }
      const { project, channel } = createProject(store, name, {
        now: now(),
        apps,
        roles: roles && (id => config.createProjectRoles(id, roles)),
        createdBy: actor.id,
      });
      if (matchedRule) store.touchRule(matchedRule.id, atIso);
      const created = { ...projectView(project), channels: [{ ...channel, unread: 0, apps: {}, member_count: store.channelMemberCount(channel.id) }] };
      push({ type: 'project', project: created }, projectVisible(project.id, new Set([caller])));
      return created;
    },
  });

  add({
    name: 'channel.create',
    description: '在项目里新建一个频道。owner 可直接创建；普通成员可在自己创建的项目下直接创建，或凭 channel.create 授权创建，否则返回 PERMISSION_DENIED（can_request: true）。',
    schema: z.strictObject({ project: text, name: text }),
    roles: ['user'], risk: 'internal',
    execute({ project, name }, { caller }) {
      const actor = store.getUserByCaller(caller);
      if (!actor || actor.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
      const isOwner = actor.role === 'owner';
      const atIso = now().toISOString();
      const { channel, matchedRule } = store.transaction(() => {
        const proj = store.getProject(project);
        if (!proj || (!isOwner && proj.kind === 'internal')) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${project}`);
        let matchedRule: Rule | undefined;
        if (!isOwner && proj.created_by !== actor.id) {
          matchedRule = store.matchRule(proj.id, 'channel.create', null, { granteeType: 'member', userId: actor.id, nowIso: atIso });
          if (!matchedRule) {
            throw new CmdError('PERMISSION_DENIED', '需要管理员授权才能在该项目创建频道', { can_request: true });
          }
        }
        const wanted = normalize(name);
        if (wanted.length > NAME_MAX) throw new CmdError('INVALID_ARGUMENTS', `频道名称最长 ${NAME_MAX} 个字符`);
        if (/\p{Cc}/u.test(wanted)) throw new CmdError('INVALID_ARGUMENTS', '频道名称不能含控制字符');
        if (store.listChannels(project).some(c => c.name === wanted)) throw new CmdError('INVALID_ARGUMENTS', `频道已存在：${wanted}`);
        const created = addChannel(store, project, wanted, atIso, false, actor.id);
        if (matchedRule) store.touchRule(matchedRule.id, atIso);
        return { channel: created, matchedRule };
      });
      void matchedRule;
      const created = { ...channel, unread: 0, apps: {}, member_count: store.channelMemberCount(channel.id) };
      push({ type: 'channel', channel: created }, channelVisible(channel.id, new Set([caller])));
      return created;
    },
  });

  const channelPregrantSchema = z.strictObject({
    scope: z.enum(['project', 'all', 'channel']).default('project'),
    app: text.optional(),
    cmd: text,
    target_id: text.optional(),
    expires_at: z.iso.datetime({ offset: true }).optional(),
  });

  const memberView = (channelId: string) => store.listChannelMembers(channelId).map(m => ({
    user_id: m.user_id,
    account: m.account,
    display_name: m.display_name,
    role: m.role,
    status: m.status,
    added_by: m.added_by,
    added_at: m.added_at,
  }));

  add({
    name: 'project.members',
    description: '列出项目的成员汇总（含项目创建者与各频道去重成员）及频道成员概况。user 须传 id 且仅限可见项目；main 与 worker 限当前所属项目（可省略 id）。',
    schema: z.strictObject({ id: text.optional() }),
    roles: ['user', 'main', 'worker'], risk: 'read',
    execute({ id }, { caller }) {
      const me = callerOf(store, caller);
      const wanted = id ?? (me === 'user' ? undefined : me.project);
      if (wanted === undefined) throw new CmdError('INVALID_ARGUMENTS', '须提供项目 id');
      const proj = me === 'user'
        ? (store.canUserSeeProject(caller, wanted) ? store.getProject(wanted) : undefined)
        : (me.project === wanted ? store.getProject(wanted) : undefined);
      if (!proj) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${wanted}`);
      const allowedChannels = me === 'user' && !store.isOwner(caller)
        ? new Set(store.listChannels(proj.id).filter(c => store.canUserReadChannel(caller, c.id)).map(c => c.id))
        : undefined;
      const { members, channels } = store.listProjectMembers(proj.id, allowedChannels);
      return {
        project: { id: proj.id, name: proj.name, kind: proj.kind, created_by: proj.created_by },
        members,
        channels,
      };
    },
  });

  add({
    name: 'channel.members',
    description: '列出频道的成员列表、触发模式与成员角色。user 须传 channel 且仅限有权查看的频道；main 默认当前频道，可查本项目内任意频道；worker 仅限当前频道（可省略 channel）。',
    schema: z.strictObject({ channel: text.optional() }),
    roles: ['user', 'main', 'worker'], risk: 'read',
    execute({ channel }, { caller }) {
      const me = callerOf(store, caller);
      let target: string;
      if (me === 'user') {
        if (channel === undefined) throw new CmdError('INVALID_ARGUMENTS', '须提供 channel');
        target = channel;
      } else {
        target = channel ?? me.channel;
      }
      const found = store.getChannel(target);
      const visible = found && (
        me === 'user'
          ? store.canUserReadChannel(caller, found.id)
          : me.role === 'main'
            ? found.project === me.project
            : found.id === me.channel
      );
      if (!visible) {
        throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${target}`);
      }
      return {
        channel: found.id,
        channel_name: found.name,
        project: found.project,
        trigger_mode: found.trigger_mode,
        members: memberView(found.id),
      };
    },
  });

  add({
    name: 'channel.member_add',
    description: '向频道添加人类成员（owner 或项目创建者可操作；内部项目禁止添加普通成员；仅 owner 可同时写入 pregrants 预授权）。',
    schema: z.strictObject({
      channel: text,
      user_id: text,
      pregrants: z.array(channelPregrantSchema).max(50).optional(),
    }),
    roles: ['user'], risk: 'internal',
    execute({ channel, user_id, pregrants }, { caller }) {
      const actor = store.getUserByCaller(caller);
      if (!actor || actor.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
      const isOwner = actor.role === 'owner';
      if (pregrants && pregrants.length > 0 && !isOwner) {
        throw new CmdError('FORBIDDEN', '只有管理员可以在拉人时设置预授权规则');
      }
      const atIso = now().toISOString();
      const { found, targetUser, added, grants } = store.transaction(() => {
        const found = store.getChannel(channel);
        if (!found || (!isOwner && !store.canUserReadChannel(caller, found.id))) {
          throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${channel}`);
        }
        const proj = store.getProject(found.project);
        if (!proj) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${found.project}`);
        if (!isOwner && proj.created_by !== actor.id) {
          throw new CmdError('FORBIDDEN', '只有管理员或项目创建者可以管理频道成员');
        }
        const targetUser = store.getUser(user_id);
        if (!targetUser || targetUser.status !== 'active') {
          throw new CmdError('NOT_FOUND', `用户不存在或已禁用：${user_id}`);
        }
        if (proj.kind === 'internal' && targetUser.role !== 'owner') {
          throw new CmdError('FORBIDDEN', '内部项目不允许添加普通成员');
        }
        const normalizedPregrants = (pregrants ?? []).map(item => {
          const normalized = normalizeGrantAppAndTarget(store, item.cmd, item.app, item.target_id);
          validateGrantableCommand(item.cmd, normalized.app, scope?.commandPolicy, { allowDynamicWildcard: true, targetId: normalized.targetId });
          if (isGlobalOnlyGrant(item.cmd, normalized.app) && item.scope !== 'all') {
            throw new CmdError('INVALID_ARGUMENTS', '宿主机浏览器权限仅支持对成员授予全局（all）权限');
          }
          normalizeExpiresAt(item.expires_at);
          if (proj.kind === 'internal') {
            throw new CmdError('FORBIDDEN', '不能对内部项目授予普通成员权限');
          }
          return { item, normalized };
        });
        const added = store.addChannelMember(found.id, targetUser.id, actor.id, atIso);
        const grants: Rule[] = [];
        for (const { item, normalized } of normalizedPregrants) {
          const isChScope = item.scope === 'channel';
          grants.push(store.addRule({
            scope: item.scope === 'all' ? 'all' : 'project',
            project: item.scope === 'all' ? null : found.project,
            cmd: item.cmd,
            target_id: normalized.targetId,
            grantee_type: isChScope ? 'channel' : 'user',
            grantee_id: isChScope ? found.id : targetUser.id,
            app: normalized.app ?? null,
            created_by: actor.id,
            expires_at: item.expires_at ?? null,
            source: 'pregrant',
            created_from: null,
            created_at: atIso,
          }));
        }
        return { found, targetUser, added, grants };
      });
      const members = memberView(found.id);
      const member_count = members.length;
      const recipients = new Set([userCaller(targetUser.account)]);
      push({ type: 'channel.members_updated', channel: found.id, project: found.project, member_count, members }, channelVisible(found.id, recipients));
      push({ type: 'channel.updated', channel: { ...found, apps: store.channelApps(found.id), member_count } }, channelVisible(found.id, recipients));
      return { channel: found.id, user_id: targetUser.id, added, member_count, members, grants };
    },
  });

  add({
    name: 'channel.member_remove',
    description: '从频道移除成员（owner 或项目创建者可操作），并实时推送成员变更给受影响用户的连接。',
    schema: z.strictObject({ channel: text, user_id: text }),
    roles: ['user'], risk: 'internal',
    execute({ channel, user_id }, { caller }) {
      const actor = store.getUserByCaller(caller);
      if (!actor || actor.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
      const isOwner = actor.role === 'owner';
      const found = store.getChannel(channel);
      if (!found || (!isOwner && !store.canUserReadChannel(caller, found.id))) {
        throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${channel}`);
      }
      const proj = store.getProject(found.project);
      if (!proj) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${found.project}`);
      if (!isOwner && proj.created_by !== actor.id) {
        throw new CmdError('FORBIDDEN', '只有管理员或项目创建者可以管理频道成员');
      }
      const removedUser = store.getUser(user_id);
      const removed = store.removeChannelMember(found.id, user_id);
      const members = memberView(found.id);
      const member_count = members.length;
      const extra = removedUser ? new Set([userCaller(removedUser.account)]) : undefined;
      push({ type: 'channel.members_updated', channel: found.id, project: found.project, member_count, members }, channelVisible(found.id, extra));
      push({ type: 'channel.updated', channel: { ...found, apps: store.channelApps(found.id), member_count } }, channelVisible(found.id, extra));
      return { channel: found.id, user_id, removed, member_count, members };
    },
  });

  add({
    name: 'channel.update',
    description: '修改频道设置（第 6.2.4 节）：支持改名（name）、固定开关（pinned）、机器人触发模式（trigger_mode：normal 正常 / muted 静默）以及对本项目服务的覆盖设置（apps，仅限 owner）。',
    schema: z.strictObject({
      id: text,
      apps: z.record(text, z.boolean()).optional(),
      name: text.optional(),
      pinned: z.boolean().optional(),
      trigger_mode: z.enum(channelTriggerModes).optional(),
    }),
    roles: ['user'], risk: 'internal',
    execute({ id, apps, name, pinned, trigger_mode }, { caller }) {
      if (apps === undefined && name === undefined && pinned === undefined && trigger_mode === undefined) {
        throw new CmdError('INVALID_ARGUMENTS', '须提供至少一项要修改的内容');
      }
      const actor = store.getUserByCaller(caller);
      if (!actor || actor.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
      const isOwner = actor.role === 'owner';
      if (apps !== undefined && !isOwner) {
        throw new CmdError('FORBIDDEN', '只有管理员可以修改频道服务开关');
      }
      const result = store.transaction(() => {
        const channel = store.getChannel(id);
        if (!channel || (!isOwner && !store.canUserReadChannel(caller, id))) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${id}`);
        if (!isOwner && store.getProject(channel.project)?.created_by !== actor.id) {
          throw new CmdError('FORBIDDEN', '只有管理员或项目创建者可以修改频道设置');
        }
        const patch: { name?: string; pinned_at?: number | null; trigger_mode?: typeof channelTriggerModes[number] } = {};
        if (name !== undefined) {
          const wanted = normalize(name);
          if (!wanted) throw new CmdError('INVALID_ARGUMENTS', '频道名称不能为空');
          if (wanted.length > NAME_MAX) throw new CmdError('INVALID_ARGUMENTS', `频道名称最长 ${NAME_MAX} 个字符`);
          if (/\p{Cc}/u.test(wanted)) throw new CmdError('INVALID_ARGUMENTS', '频道名称不能含控制字符');
          if (store.listChannels(channel.project).some(c => c.id !== id && c.name.toLowerCase() === wanted.toLowerCase())) {
            throw new CmdError('INVALID_ARGUMENTS', `频道已存在：${wanted}`);
          }
          if (wanted !== channel.name) patch.name = wanted;
        }
        if (pinned !== undefined) {
          if (pinned && channel.archived_at !== null) throw new CmdError('CONFLICT', '已归档频道不能固定');
          patch.pinned_at = pinned ? now().getTime() : null;
        }
        if (trigger_mode !== undefined && trigger_mode !== channel.trigger_mode) {
          patch.trigger_mode = trigger_mode;
        }
        const updated = Object.keys(patch).length ? store.updateChannel(id, patch)! : channel;
        let expired: ReturnType<typeof expireFor> | undefined;
        if (apps !== undefined) {
          const own = store.projectApps(channel.project);
          const missing = Object.keys(apps).filter(s => !own.includes(s));
          if (missing.length) throw new CmdError('INVALID_ARGUMENTS', `项目里没有这个服务：${missing.join('、')}`);
          const before = store.appStates(channel.project, id);
          store.setChannelApps(id, apps);
          const after = store.appStates(channel.project, id);
          const off = [...before].filter(([appName, on]) => on && after.get(appName) === false)
            .flatMap(([appName]) => { const service = projectApp(appName); return service ? [{ service, reason: `服务 ${appName} 在频道 #${updated.name} 中禁用了` }] : []; });
          for (const { service } of off) if (typeof service !== 'string') store.revokeTarget(appTargetId(service.name), { channel: id });
          expired = expireFor(off, row => row.channel === id);
        }
        return { channel: updated, expired };
      });
      result.expired?.after();
      const view = { ...result.channel, apps: store.channelApps(id), member_count: store.channelMemberCount(id) };
      push({ type: 'channel.updated', channel: view }, channelVisible(id));
      return { ...view, ...(result.expired ? { expired_requests: result.expired.expired } : {}) };
    },
  });

  const BUILTIN_PROJECT_TOOL_ORDER = ['browser', 'fetch', 'artifact', 'ui', 'canvas', 'fs', 'shell'] as const;
  const OPERATIONAL_SET = new Set<string>(OPERATIONAL_CAPABILITY_APPS);
  const BUILTIN_TOOL_SET = new Set<string>(BUILTIN_PROJECT_TOOL_ORDER);
  const MAX_CHANNEL_APP_DESC_CHARS = 120;

  function buildChannelAppsStatus(
    project: Project,
    found: Channel,
    actorId: string,
    isOwner: boolean,
  ) {
    const nowIso = now().toISOString();
    const rules = isOwner ? [] : store.listRules();
    const projectAppIds = store.projectApps(project.id);
    const disabledApps = new Set(store.disabledApps(project.id));
    const channelOverrides = store.channelApps(found.id);
    const appByName = new Map(store.listApps().map(a => [a.name, a]));

    const computeEnabled = (id: string, inProject: boolean): { enabled: boolean; disabled_reason: 'global' | 'project' | 'channel' | null } => {
      const rec = appByName.get(id);
      if (rec?.enabled === false) return { enabled: false, disabled_reason: 'global' };
      if (inProject) {
        if (Object.hasOwn(channelOverrides, id)) {
          return channelOverrides[id] === false
            ? { enabled: false, disabled_reason: 'channel' }
            : { enabled: true, disabled_reason: null };
        }
        if (disabledApps.has(id)) return { enabled: false, disabled_reason: 'project' };
      }
      return { enabled: true, disabled_reason: null };
    };

    const customAppIds: string[] = [];
    const builtinToolIds: string[] = [];
    for (const appId of projectAppIds) {
      const lower = appId.toLowerCase();
      if (FORBIDDEN_GRANT_WILDCARD_APPS.has(lower) || FORBIDDEN_GRANT_WILDCARD_APPS.has(lower.split('.')[0])) continue;
      if (OPERATIONAL_SET.has(lower)) continue;
      if (BUILTIN_TOOL_SET.has(lower)) {
        builtinToolIds.push(lower);
        continue;
      }
      const rec = appByName.get(appId);
      if (!rec) continue;
      if (rec.kind === 'node' || rec.connector === 'peer') continue;
      if (rec.connector && FORBIDDEN_GRANT_WILDCARD_APPS.has(rec.connector.toLowerCase())) continue;
      customAppIds.push(rec.name);
    }
    customAppIds.sort((a, b) => a.localeCompare(b));
    const orderedBuiltinTools = BUILTIN_PROJECT_TOOL_ORDER.filter(id => builtinToolIds.includes(id));

    const buildItem = (
      id: string,
      kind: 'app' | 'builtin',
      isCustomApp: boolean,
      inProject: boolean,
    ) => {
      const { enabled, disabled_reason } = computeEnabled(id, inProject);
      const rec = isCustomApp ? appByName.get(id) : undefined;
      const description = isCustomApp
        ? (sanitizeAppDescription(rec?.description, MAX_CHANNEL_APP_DESC_CHARS) || sanitizeAppDescription(rec?.connector ? store.getConnector(rec.connector)?.description : '', MAX_CHANNEL_APP_DESC_CHARS))
        : '';
      const perm = evaluateMemberAppPermission(rules, {
        actorId,
        isOwner,
        projectId: project.id,
        channelId: found.id,
        appId: id,
        isCustomApp,
        nowIso,
      });
      return {
        id,
        name: isCustomApp ? id : (BUILTIN_APP_DISPLAY_NAMES[id] ?? id),
        description,
        kind,
        enabled,
        disabled_reason,
        status: perm.status,
        scope: perm.scope,
        granted_commands: perm.granted_commands,
        can_request: !isOwner && enabled && perm.status !== 'allowed_all',
        global_only: perm.global_only,
      };
    };

    return [
      ...customAppIds.map(id => buildItem(id, 'app', true, true)),
      ...orderedBuiltinTools.map(id => buildItem(id, 'app', false, true)),
      ...OPERATIONAL_CAPABILITY_APPS.map(id => buildItem(id, 'builtin', false, id === 'schedules')),
    ];
  }

  add({
    name: 'channel.apps_status',
    description: '查看指定频道的应用与运维能力启用状态及当前用户的有效权限摘要（只读、严格脱敏，不含凭证与配置）。',
    schema: z.strictObject({ channel: text }),
    roles: ['user'],
    ownerOnly: false,
    risk: 'read',
    execute({ channel }, { caller }) {
      const actor = store.getUserByCaller(caller);
      if (!actor || actor.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
      const found = store.getChannel(channel);
      if (!found || !store.canUserReadChannel(caller, found.id)) {
        throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${channel}`);
      }
      const project = store.getProject(found.project);
      if (!project) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${channel}`);
      const items = buildChannelAppsStatus(project, found, actor.id, actor.role === 'owner');
      return { channel: found.id, project: project.id, items };
    },
  });

  add({
    name: 'project.apps_summary',
    description: '只读查看当前项目/频道已启用的应用与运维能力及当前轮次操作者有效权限摘要（严格脱敏，不含凭证、地址或配置）。',
    schema: z.strictObject({ channel: text.optional() }),
    roles: ['main'],
    risk: 'read',
    noReplay: true,
    execute({ channel }, { caller }) {
      const agent = locateAgent(store, caller);
      if (!agent) throw new CmdError('FORBIDDEN', '不能读取项目应用摘要');
      const project = store.getProject(agent.project);
      if (!project) throw new CmdError('FORBIDDEN', '不能读取项目应用摘要');
      const targetChannelId = channel ?? agent.channel;
      const found = store.getChannel(targetChannelId);
      if (!found || found.project !== project.id) {
        throw new CmdError('NOT_FOUND', '项目下没有此频道');
      }
      const triggeredBy = scope?.mailbox?.triggeredBy?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null;
      const { isOwner, actor } = resolveTurnActor(store, triggeredBy);
      if (!isOwner) {
        if (!actor || actor.status !== 'active' || project.kind === 'internal') {
          throw new CmdError('FORBIDDEN', '无权查看该项目应用摘要');
        }
        if (!store.canUserReadChannel(userCaller(actor.account), found.id)) {
          throw new CmdError('FORBIDDEN', '无权查看该频道应用摘要');
        }
      }
      const items = buildChannelAppsStatus(project, found, actor?.id ?? 'owner', isOwner);
      return {
        project: project.id,
        channel: found.id,
        actor_role: isOwner ? 'owner' : 'member',
        items,
      };
    },
  });

  add({
    name: 'channel.archive',
    description: '归档一个非默认频道：先落库写入 archived_at、清除固定并暂停该频道已启用的计划，再停止运行中的 Agent/worker 并释放工作台与浏览器会话；保留频道消息、画布与产物只读。默认频道不能归档。',
    schema: z.strictObject({ id: text }),
    roles: ['user'], risk: 'internal',
    async execute({ id }, { caller }) {
      const actor = store.getUserByCaller(caller);
      if (!actor || actor.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
      const isOwner = actor.role === 'owner';
      const channel = store.getChannel(id);
      if (!channel || (!isOwner && !store.canUserReadChannel(caller, id))) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${id}`);
      if (!isOwner && store.getProject(channel.project)?.created_by !== actor.id) {
        throw new CmdError('FORBIDDEN', '只有管理员或项目创建者可以归档频道');
      }
      if (channel.is_default) throw new CmdError('FORBIDDEN', '默认频道不能归档');
      if (deletingChannels.has(id)) throw new CmdError('CONFLICT', `频道正在处理中：${id}`);
      deletingChannels.add(id);
      try {
        const { updated, paused_schedules } = store.transaction(() => {
          const current = store.getChannel(id);
          if (!current) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${id}`);
          const at = current.archived_at ?? now().getTime();
          const paused = store.schedules.pauseByChannel(id, at);
          const next = current.archived_at === null || current.pinned_at !== null
            ? store.updateChannel(id, { archived_at: at, pinned_at: null })
            : current;
          if (!next) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${id}`);
          return { updated: next, paused_schedules: paused };
        });
        if (paused_schedules > 0) store.events.invalidateProjectSubscriptions();
        const view = { ...updated, apps: store.channelApps(id), member_count: store.channelMemberCount(id) };
        push({ type: 'channel.updated', channel: view }, channelVisible(id));
        await teardownChannelResources(id, { archive: true, strict: true });
        return { ...view, paused_schedules };
      } finally {
        deletingChannels.delete(id);
      }
    },
  });

  add({
    name: 'channel.unarchive',
    description: '恢复已归档频道：清除 archived_at 并允许 main 重新处理新消息，原已停止的 worker 与已暂停的计划保持不变。',
    schema: z.strictObject({ id: text }),
    roles: ['user'], risk: 'internal',
    execute({ id }, { caller }) {
      const actor = store.getUserByCaller(caller);
      if (!actor || actor.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
      const isOwner = actor.role === 'owner';
      const channel = store.getChannel(id);
      if (!channel || (!isOwner && !store.canUserReadChannel(caller, id))) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${id}`);
      if (!isOwner && store.getProject(channel.project)?.created_by !== actor.id) {
        throw new CmdError('FORBIDDEN', '只有管理员或项目创建者可以恢复频道');
      }
      if (deletingChannels.has(id)) throw new CmdError('CONFLICT', `频道正在处理中：${id}`);
      const updated = store.transaction(() => {
        for (const a of store.listAgents(id)) {
          if (a.role !== 'worker' && a.stopped_at !== null) {
            store.updateAgent(a.address, { stopped_at: null });
          }
        }
        return channel.archived_at === null ? channel : store.updateChannel(id, { archived_at: null })!;
      });
      const view = { ...updated, apps: store.channelApps(id), member_count: store.channelMemberCount(id) };
      push({ type: 'channel.updated', channel: view }, channelVisible(id));
      return view;
    },
  });

  add({
    name: 'project.update',
    description: '修改项目设置（仅限 owner），不传的项不变。auto_run 为自动执行：打开后影响外部或不可逆的操作不再逐次确认，只记录；重启、回收工作台仍要确认。',
    schema: z.strictObject({ id: text, auto_run: z.boolean().optional(), apps: z.array(text).optional(), disabled_apps: z.array(text).optional(), project_options: z.record(z.string(), projectOptionValues).optional() })
      .refine(input => input.auto_run !== undefined || input.apps !== undefined || input.disabled_apps !== undefined || input.project_options !== undefined, '须提供 auto_run、apps、disabled_apps 或 project_options'),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute({ id, auto_run, apps, disabled_apps, project_options }) {
      let released: ReturnType<Mailbox['releaseAuto']> | undefined;
      const changed = store.transaction(() => {
        const before = store.getProject(id);
        if (!before) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${id}`);
        const change = { ...(auto_run === undefined ? {} : { auto_run }) };
        if (Object.keys(change).length) store.updateProject(id, change);
        // 先改服务、让因此用不了的请求失效，再放行剩下的：每条请求只有一个结果、一条通知。
        let expired: ReturnType<Mailbox['expireWhere']> | undefined;
        if (apps !== undefined || disabled_apps !== undefined) {
          const was = store.projectApps(id), wasOff = store.disabledApps(id);
          if (apps !== undefined) {
            checkApps(store, apps);
            store.setProjectApps(id, apps);
          }
          if (disabled_apps !== undefined) {
            const kept = store.projectApps(id);
            const missing = disabled_apps.filter(s => !kept.includes(s));
            if (missing.length) throw new CmdError('INVALID_ARGUMENTS', `项目里没有这个服务：${missing.join('、')}`);
            store.setDisabledApps(id, disabled_apps);
          }
          const now = store.projectApps(id), nowOff = store.disabledApps(id);
          // 去掉的和新禁用的服务：它的凭证上它的程序的请求，本项目里已经没有服务启用的就失效。
          const off = was.flatMap(name => {
            const service = projectApp(name);
            if (!service) return [];
            if (!now.includes(name)) return [{ service, reason: `服务 ${name} 已从项目 ${id} 中去掉` }];
            return nowOff.includes(name) && !wasOff.includes(name) ? [{ service, reason: `服务 ${name} 在项目 ${id} 中禁用了` }] : [];
          });
          for (const { service } of off) {
            if (typeof service === 'string') continue;
            const target = appTargetId(service.name);
            store.revokeTarget(target, { project: id });
            for (const rule of store.listRules()) if (rule.project === id && rule.target_id === target) store.deleteRule(rule.id);
          }
          expired = expireFor(off, row => row.project === id);
        }
        for (const [name, values] of Object.entries(project_options ?? {})) {
          const app = store.getApp(name);
          if (!app) throw new CmdError('INVALID_ARGUMENTS', '应用不存在');
          store.setProjectOptions(id, name, validateProjectOptions(store, app, values));
        }
        // 打开自动执行：等待中的普通请求一并放行（ui.md 第 2.3 节）。
        if (auto_run && !before.auto_run) released = scope?.mailbox?.releaseAuto(id);
        return expired;
      });
      changed?.after();
      released?.after();
      if (apps !== undefined || disabled_apps !== undefined) {
        push({ type: 'channel.apps_updated' }, projectVisible(id));
      }
      const project = store.getProject(id);
      if (!project) throw new Error(`项目 ${id} 写入后读不到`);
      return { ...projectView(project), ...(changed ? { expired_requests: changed.expired } : {}), ...(released ? { released_requests: released.released } : {}) };
    },
  });

  add({
    name: 'channel.delete',
    description: '删除一个非默认频道：先停止该频道关联的 Agent/worker、释放工作台容器与浏览器会话，再事务清理频道记录。默认频道不能删除。',
    schema: z.strictObject({ id: text }),
    roles: ['user'], risk: 'internal',
    async execute({ id }, { caller }) {
      const actor = store.getUserByCaller(caller);
      if (!actor || actor.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
      const isOwner = actor.role === 'owner';
      const channel = store.getChannel(id);
      if (!channel || (!isOwner && !store.canUserReadChannel(caller, id))) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${id}`);
      if (!isOwner && store.getProject(channel.project)?.created_by !== actor.id) {
        throw new CmdError('FORBIDDEN', '只有管理员或项目创建者可以删除频道');
      }
      if (channel.is_default) throw new CmdError('FORBIDDEN', '默认频道不能删除');
      if (deletingChannels.has(id)) throw new CmdError('CONFLICT', `频道正在删除中：${id}`);
      const affectedCallers = new Set(store.listChannelMembers(id).map(m => userCaller(m.account)));
      deletingChannels.add(id);
      try {
        const addresses = await teardownChannelResources(id);
        const { artifactFiles } = store.deleteChannel(id);
        await cleanupChannelMemory(addresses);
        removeArtifactFiles(artifactFiles);
        config.deleteChannel?.(id);
        push({ type: 'channel.deleted', id, project: channel.project }, c => store.isOwner(c) || affectedCallers.has(c));
        return { id, project: channel.project, deleted: true };
      } finally {
        deletingChannels.delete(id);
      }
    },
  });

  add({
    name: 'project.delete',
    description: '删除一个普通项目及其全部频道、Agent、工作台容器、共享卷子路径与关联记录（仅限 owner）。内置项目（如 octopus）不能删除。',
    schema: z.strictObject({ id: text }),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    async execute({ id }) {
      const project = store.getProject(id);
      if (!project) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${id}`);
      if (project.kind === 'internal' || RESERVED.has(id)) {
        throw new CmdError('FORBIDDEN', `内置项目 ${id} 不能删除`);
      }
      const channels = store.listChannels(id);
      if (channels.some(ch => deletingChannels.has(ch.id))) {
        throw new CmdError('CONFLICT', `项目 ${id} 下有频道正在删除中`);
      }
      const affectedCallers = new Set<string>(channels.flatMap(ch => store.listChannelMembers(ch.id).map(m => userCaller(m.account))));
      for (const ch of channels) deletingChannels.add(ch.id);
      try {
        const allAddresses: string[] = [];
        for (const ch of channels) {
          allAddresses.push(...await teardownChannelResources(ch.id));
        }
        await desktops.removeProjectShared?.(id).catch(() => {});
        const { artifactFiles } = store.deleteProject(id);
        await cleanupChannelMemory(allAddresses);
        removeArtifactFiles(artifactFiles);
        config.deleteProject?.(id, channels.map(c => c.id));
        push({ type: 'project.deleted', id }, c => store.isOwner(c) || affectedCallers.has(c));
        return { id, deleted: true, deleted_channels: channels.map(c => c.id) };
      } finally {
        for (const ch of channels) deletingChannels.delete(ch.id);
      }
    },
  });

  // 调用者能看到的 desktop：owner 全部，member 仅所属频道，main 本项目（受限成员触发时进一步收敛到该成员可见频道）。
  async function visibleDesktops(caller: string) {
    const me = callerOf(store, caller);
    const views = (await desktops.list()).map(({ id, channel, owner, status }) => ({ id, project: store.getChannel(channel)?.project ?? null, channel, owner, status }));
    if (me !== 'user') {
      const projectViews = views.filter(d => d.project === me.project);
      const triggeredBy = scope?.mailbox?.triggeredBy?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null;
      const { isOwner: isOwnerActor, actor } = resolveTurnActor(store, triggeredBy);
      if (!isOwnerActor) {
        if (!actor || actor.status !== 'active') return [];
        return projectViews.filter(d => store.canUserReadChannel(userCaller(actor.account), d.channel));
      }
      return projectViews;
    }
    if (store.isOwner(caller)) return views;
    const allowedChannels = new Set(visibleChannels(caller).map(c => c.id));
    return views.filter(d => allowedChannels.has(d.channel));
  }

  add({
    name: 'desktop.list',
    description: '列出工作台（desktop）及其状态。main 看本项目。',
    schema: z.strictObject({}),
    roles: ['user', 'main'], risk: 'read',
    async execute(_args, { caller }) {
      return { desktops: await visibleDesktops(caller) };
    },
  });

  add({
    name: 'desktop.get',
    description: '按 id 查看一个工作台（desktop）。',
    schema: z.strictObject({ id: text }),
    roles: ['user', 'main'], risk: 'read',
    async execute({ id }, { caller }) {
      const desktop = (await visibleDesktops(caller)).find(d => d.id === id);
      if (!desktop) throw new CmdError('INVALID_ARGUMENTS', `工作台不存在：${id}`);
      return desktop;
    },
  });

  add({
    name: 'desktop.health',
    description: '检查指定或全部可见工作台（desktop）的容器健康状态（运行状态与 exec 响应）。',
    schema: z.strictObject({ id: text.optional() }),
    roles: ['user', 'main'], risk: 'read',
    async execute({ id }, { caller }) {
      const visible = await visibleDesktops(caller);
      const targets = id === undefined ? visible : visible.filter(d => d.id === id);
      if (id !== undefined && !targets.length) throw new CmdError('INVALID_ARGUMENTS', `工作台不存在：${id}`);
      const results = await Promise.all(targets.map(async d => {
        const probe = desktops.health ? await desktops.health(d.id) : { id: d.id, status: d.status, healthy: d.status === 'running' };
        return { ...d, status: probe.status, healthy: probe.healthy };
      }));
      return id === undefined ? { desktops: results } : results[0];
    },
  });

  add({
    name: 'desktop.restart',
    description: '重启一个工作台（desktop）容器，刷新运行中缓存并关闭旧的 fs 桥接进程。会中断该工作台上的活跃 shell 会话。',
    schema: z.strictObject({ id: text }),
    roles: ['user', 'main'], risk: 'interrupt', reason: '会中断正在运行的 Agent 工作台会话',
    async execute({ id }, { caller }) {
      const me = callerOf(store, caller);
      const desktop = (await visibleDesktops(caller)).find(d => d.id === id);
      if (!desktop) throw new CmdError('INVALID_ARGUMENTS', `工作台不存在：${id}`);
      if (me !== 'user') {
        const triggeredBy = scope?.mailbox?.triggeredBy?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null;
        if (triggeredBy && !store.isOwnerId(triggeredBy)) {
          const actor = store.getUser(triggeredBy) ?? store.getUserByAccount(triggeredBy);
          if (!actor || actor.status !== 'active' || !store.canUserReadChannel(userCaller(actor.account), desktop.channel)) {
            throw new CmdError('FORBIDDEN', '无权操作该频道的工作台');
          }
        }
      } else if (!store.isOwner(caller)) {
        const actor = store.getUserByCaller(caller);
        if (!actor || actor.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
        const rule = store.matchRule(desktop.project, 'desktop.restart', null, {
          granteeType: 'member', userId: actor.id, channelId: desktop.channel, app: 'desktop', isReadOnly: false, nowIso: new Date().toISOString(),
        });
        if (!rule) {
          throw new CmdError('PERMISSION_DENIED', '需要管理员授权后才能重启工作台', { can_request: true });
        }
      }
      if (me !== 'user' && desktop.owner && store.openTurn(desktop.owner)) {
        throw new CmdError('FORBIDDEN', '不能重启正在执行任务的 worker 工作台');
      }
      if (!desktops.restart) throw new CmdError('EXECUTION_FAILED', '当前环境不支持重启工作台');
      if (desktop.owner && scope?.shell) await scope.shell.end(desktop.owner).catch(() => {});
      const restarted = await desktops.restart(id);
      return { id: restarted.id, container_id: restarted.container_id, status: 'running', restarted: true };
    },
  });

  add({
    name: 'desktop.recycle',
    description: '安全回收空闲或异常的工作台（desktop）容器，清理工作区子路径、运行缓存与 fs 桥接进程；关联 worker 正在执行任务、有待审批请求或未处理消息时拒绝回收。',
    schema: z.strictObject({ id: text }),
    roles: ['user', 'main'], risk: 'interrupt', reason: '会回收工作台并清理其中的临时文件',
    async execute({ id }, { caller }) {
      const me = callerOf(store, caller);
      const desktop = (await visibleDesktops(caller)).find(d => d.id === id);
      if (!desktop) throw new CmdError('INVALID_ARGUMENTS', `工作台不存在：${id}`);
      if (me !== 'user') {
        const triggeredBy = scope?.mailbox?.triggeredBy?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null;
        if (triggeredBy && !store.isOwnerId(triggeredBy)) {
          const actor = store.getUser(triggeredBy) ?? store.getUserByAccount(triggeredBy);
          if (!actor || actor.status !== 'active' || !store.canUserReadChannel(userCaller(actor.account), desktop.channel)) {
            throw new CmdError('FORBIDDEN', '无权操作该频道的工作台');
          }
        }
      } else if (!store.isOwner(caller)) {
        const actor = store.getUserByCaller(caller);
        if (!actor || actor.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
        const rule = store.matchRule(desktop.project, 'desktop.recycle', null, {
          granteeType: 'member', userId: actor.id, channelId: desktop.channel, app: 'desktop', isReadOnly: false, nowIso: new Date().toISOString(),
        });
        if (!rule) {
          throw new CmdError('PERMISSION_DENIED', '需要管理员授权后才能回收工作台', { can_request: true });
        }
      }
      if (desktop.owner) {
        if (store.openTurn(desktop.owner)) {
          throw new CmdError('CONFLICT', '工作台关联的 worker 正在执行任务，不能回收');
        }
        if (store.waitingCalls().some(c => c.from === desktop.owner)) {
          throw new CmdError('CONFLICT', '工作台关联的 worker 存在待审批请求，不能回收');
        }
        if (store.inbox(desktop.owner).length > 0 || store.claimed(desktop.owner).length > 0) {
          throw new CmdError('CONFLICT', '工作台关联的 worker 仍有未处理信箱消息，不能回收');
        }
      }
      if (!desktops.remove) throw new CmdError('EXECUTION_FAILED', '当前环境不支持回收工作台');
      if (desktop.owner && scope?.shell) await scope.shell.end(desktop.owner).catch(() => {});
      const recycled = await desktops.remove(id);
      return { id, recycled };
    },
  });

  function visibleTargets(me: Agent, caller: string) {
    const local = me.role !== 'worker' || store.getAgent(caller)?.grants.some(g => g === '*' || g === 'shell' || g === 'fs');
    const targets = (scope?.apps?.visibleTargets(caller) ?? []).map(t => ({
      name: t.name, type: t.type,
      ...(t.connector !== undefined ? { connector: t.connector } : {}),
      ...(t.credential_type !== undefined ? { credential_type: t.credential_type } : {}),
      ...(t.engine !== undefined ? { engine: t.engine } : {}),
      status: t.status, apps: t.apps,
    }));
    return [...(local ? [LOCAL_TARGET] : []), ...targets];
  }

  add({
    name: 'target.list',
    description: '列出可用的目标：名称、类型（local / service / browser）、状态（unchecked 未检查、ok 可用、down 不可用）；服务目标另带所属程序、凭证类型和服务启用状态（apps）。'
      + '服务目标只来自本项目选用的服务。main 看到的服务目标只能授予 worker，自己不能用。看不到地址细节和凭证内容。\n'
      + '可按名称关键字过滤。执行 shell.exec、程序命令等 cmd 时用名称作为 host。',
    schema: z.strictObject({ query: text.optional() }),
    roles: ['main', 'worker'], risk: 'read',
    execute({ query }, { caller }) {
      const me = callerOf(store, caller);
      const lower = (s: string) => s.trim().toLowerCase();
      const targets = (me === 'user' ? [] : visibleTargets(me, caller)).filter(t => query === undefined || lower(t.name).includes(lower(query)));
      return { targets };
    },
  });
}
