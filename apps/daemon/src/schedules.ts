import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { agentAddress, locateAgent, parseCanvas, RESTRICTED_TRIGGERER, userAccountOf, userCaller, type Agent } from './address.ts';
import { cron } from './cron.ts';
import { connectorEventDetails, distributeEvent, eventAppInProject, eventPattern, matchesEvent, SCHEDULE_SUBSCRIPTION_OWNER, systemTypes, type BusEvent, type PendingEvent } from './events.ts';
import type { Register } from './index.ts';
import { scheduleConfig, type Schedule, type ScheduleConfig, type ScheduleRun } from './schedule-store.ts';
import type { Store, Turn } from './store.ts';

const id = (prefix: string) => `${prefix}_${randomUUID()}`;
const scope = z.strictObject({ project_id: z.string().min(1).optional() });
const key = scope.extend({ id: z.string().min(1) });

const create = scope.extend({ ...scheduleConfig.shape, channel_id: scheduleConfig.shape.channel_id.optional() });
const patch = scheduleConfig.partial().extend({
  enabled: scheduleConfig.shape.enabled.unwrap().optional(), timezone: scheduleConfig.shape.timezone.unwrap().optional(),
  overlap_policy: scheduleConfig.shape.overlap_policy.unwrap().optional(), notify_mode: scheduleConfig.shape.notify_mode.unwrap().optional(),
});
const update = key.extend(patch.shape);
const mutations = new Set(['schedule.create', 'schedule.update', 'schedule.delete', 'schedule.run_now']);
export const scheduleSummary = scheduleConfig.strip().pick({ name: true, prompt: true, trigger_kind: true, cron_expr: true, timezone: true, run_at: true, event_type: true, source_app: true }).extend({
  id: z.string().optional(), channel: z.string(), channel_id: z.string(), changes: z.array(patch.keyof()).optional(),
});

function projectOf(project: string | undefined, agent: Agent | undefined) {
  if (agent && project !== undefined && project !== agent.project) throw new CmdError('FORBIDDEN', '不能操作其他项目的计划');
  const id = project ?? agent?.project;
  if (id === undefined) throw new CmdError('INVALID_ARGUMENTS', '请指定项目');
  return id;
}

type ProjectNotice = (channel: string, body: string, type: string, object: string) => number;
export type PeerSummary = (host: string) => { projects: { id: string; events: string[]; event_cursor?: number }[] } | null;
export type PeerDiscover = (host: string, signal?: AbortSignal) => Promise<unknown>;
export type PeerSeedEventCursor = (host: string, project: string, signal?: AbortSignal) => Promise<void>;

const systemEventSet = new Set<string>(systemTypes);
const subscribableSystemTypes = systemTypes.filter(type => type !== 'schedule.fired');

export function createSchedules(
  store: Store,
  notice: ProjectNotice,
  now: () => Date,
  error?: (message: string, project: string) => void,
  changed?: (project: string) => void,
  peerSummary?: PeerSummary,
  peerDiscover?: PeerDiscover,
  peerSeedEventCursor?: PeerSeedEventCursor,
  triggeredByForCaller?: (caller: string) => string | null,
) {
  const db = store.schedules;
  const actorOf = (caller: string, agent?: Agent): string | null =>
    agent ? (triggeredByForCaller?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null) : (userAccountOf(caller) ?? null);
  const resolveActorUser = (idOrAccount: string | null) => {
    if (!idOrAccount || idOrAccount === RESTRICTED_TRIGGERER) return undefined;
    return store.getUser(idOrAccount) ?? store.getUserByAccount(idOrAccount);
  };
  const sameActor = (a: string | null, b: string | null): boolean => {
    if (!a || !b) return false;
    if (a === b) return true;
    const ua = resolveActorUser(a);
    const ub = resolveActorUser(b);
    return Boolean(ua && ub && ua.id === ub.id);
  };
  const isUserEligibleForChannel = (userId: string | null, channelId: string): boolean => {
    if (!userId || userId === RESTRICTED_TRIGGERER || store.isOwnerId(userId)) return true;
    const user = resolveActorUser(userId);
    if (!user || user.status !== 'active') return false;
    return store.canUserReadChannel(userCaller(user.account), channelId);
  };
  const ensureMemberChannelAccess = (caller: string, agent: Agent | undefined, channelId: string) => {
    const actorId = actorOf(caller, agent);
    if (agent) {
      if (actorId && !store.isOwnerId(actorId)) {
        const actorUser = resolveActorUser(actorId);
        if (!actorUser || actorUser.status !== 'active' || !store.canUserReadChannel(userCaller(actorUser.account), channelId)) {
          throw new CmdError('FORBIDDEN', '无权操作该频道的计划');
        }
      }
      return;
    }
    if (!store.isOwner(caller) && !store.canUserReadChannel(caller, channelId)) {
      throw new CmdError('FORBIDDEN', '无权操作该频道的计划');
    }
  };
  const ensureScheduleOwnership = (caller: string, agent: Agent | undefined, schedule: Schedule) => {
    const actorId = actorOf(caller, agent);
    if (agent) {
      if (actorId && !store.isOwnerId(actorId)) {
        if (actorId === RESTRICTED_TRIGGERER || !sameActor(actorId, schedule.created_by)) {
          throw new CmdError('FORBIDDEN', '普通成员只能操作自己创建的计划');
        }
      }
      return;
    }
    if (!store.isOwner(caller)) {
      if (!sameActor(actorId, schedule.created_by)) {
        throw new CmdError('FORBIDDEN', '普通成员只能操作自己创建的计划');
      }
    }
  };
  const ensureDirectMemberRule = (caller: string, projectId: string, channelId: string | null, cmd: string) => {
    if (store.isOwner(caller)) return;
    const actor = store.getUserByCaller(caller);
    if (!actor || actor.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
    const rule = store.matchRule(projectId, cmd, null, {
      granteeType: 'member',
      userId: actor.id,
      channelId,
      app: 'schedules',
      isReadOnly: false,
      nowIso: now().toISOString(),
    });
    if (!rule) {
      throw new CmdError('PERMISSION_DENIED', '需要管理员授权后才能执行此定时任务操作', { can_request: true });
    }
  };
  const effectiveScheduleTriggerer = (schedule: Schedule, triggerOverride?: string | null): string | null => {
    const creator = schedule.created_by ?? null;
    const creatorNonOwner = creator && !store.isOwnerId(creator) ? creator : null;
    const overrideNonOwner = triggerOverride && !store.isOwnerId(triggerOverride) ? triggerOverride : null;
    if (creatorNonOwner && overrideNonOwner) {
      return creatorNonOwner === overrideNonOwner ? creatorNonOwner : RESTRICTED_TRIGGERER;
    }
    if (creatorNonOwner) return creatorNonOwner;
    if (overrideNonOwner) return overrideNonOwner;
    return triggerOverride ?? creator ?? null;
  };
  const isEnabledPeer = (project: string, app: string, channel?: string) =>
    store.appStates(project, channel).get(app) === true && store.getApp(app)?.connector === 'peer';
  const peerEvents = (project: string, app: string): { authorized: boolean; events: string[] } | null => {
    const summary = peerSummary?.(app);
    if (!summary) return null;
    const option = store.projectOptions(project, app).target_project;
    const targetProject = typeof option === 'string' && option ? option : project;
    const remote = summary.projects.find(p => p.id === targetProject);
    if (!remote) return { authorized: false, events: [] };
    return { authorized: true, events: [...new Set(remote.events.filter(type => type !== 'schedule.fired'))] };
  };
  const hasColdEnabledPeer = (project: string, channel?: string) => {
    const states = store.appStates(project, channel);
    return store.projectApps(project).some(app =>
      states.get(app) === true && store.getApp(app)?.connector === 'peer' && peerEvents(project, app) === null);
  };
  const eventTypes = (project: string, channel?: string) => {
    const localCustom = store.events.localTypes(project).filter(type => !systemEventSet.has(type));
    const states = store.appStates(project, channel);
    return [
      ...subscribableSystemTypes.map(event_type => ({ event_type, source_app: null })),
      ...localCustom.map(event_type => ({ event_type, source_app: null })),
      ...store.projectApps(project).flatMap(app => {
        const connector = store.getApp(app)?.connector;
        if (connector === 'peer') {
          if (states.get(app) !== true) return [];
          const discovered = peerEvents(project, app);
          if (discovered === null) return subscribableSystemTypes.map(event_type => ({ event_type, source_app: app }));
          if (!discovered.authorized) return [];
          return discovered.events.map(event_type => ({ event_type, source_app: app }));
        }
        const entry = connector ? store.getConnector(connector) : undefined;
        return entry?.options_schema.events?.filter(type => eventAppInProject(store, app, project, type, channel))
          .map(event_type => ({ event_type, source_app: app, ...connectorEventDetails(entry, event_type) })) ?? [];
      }),
    ];
  };
  const schedulesOn = (project: string, channel: string) => store.appStates(project, channel).get('schedules') === true;
  const available = (project: string, channel: string, type: string, app?: string | null, options?: { strictPeer?: boolean }) => {
    if (app != null) {
      if (store.getApp(app)?.connector === 'peer') {
        if (!isEnabledPeer(project, app, channel)) return false;
        const discovered = peerEvents(project, app);
        if (discovered !== null) return discovered.authorized && discovered.events.some(entry => matchesEvent(type, entry));
        if (options?.strictPeer) return false;
        return type !== 'schedule.fired' && eventPattern.safeParse(type).success;
      }
      return eventTypes(project, channel).some(entry => entry.source_app === app && matchesEvent(type, entry.event_type));
    }
    if (eventTypes(project, channel).some(entry => matchesEvent(type, entry.event_type))) return true;
    if (!options?.strictPeer && hasColdEnabledPeer(project, channel)) {
      return type !== 'schedule.fired' && eventPattern.safeParse(type).success;
    }
    return false;
  };
  const unavailable = (schedule: Schedule) => !schedulesOn(schedule.project_id, schedule.channel_id) ||
    schedule.trigger_kind === 'event' && schedule.event_type != null && !available(schedule.project_id, schedule.channel_id, schedule.event_type, schedule.source_app);
  const present = (schedule: Schedule) => ({ ...schedule, last_status: unavailable(schedule) ? 'paused_app_disabled' : schedule.last_status });

  async function refreshPeers(projectId: string, channelId: string | undefined, onlyHost: string | null | undefined, signal: AbortSignal | undefined, options: { force?: boolean; seedCursor?: boolean } = {}) {
    const states = store.appStates(projectId, channelId);
    const hosts = onlyHost != null
      ? (states.get(onlyHost) === true && store.getApp(onlyHost)?.connector === 'peer' ? [onlyHost] : [])
      : store.projectApps(projectId).filter(app => states.get(app) === true && store.getApp(app)?.connector === 'peer');
    if (!hosts.length) return;
    await Promise.allSettled(hosts.map(async host => {
      if (options.seedCursor && peerSeedEventCursor) {
        await peerSeedEventCursor(host, projectId, signal);
      }
      if (peerDiscover && (options.force || peerSummary?.(host) == null)) {
        await peerDiscover(host, signal);
      }
    }));
  }

  function receive(schedule: Schedule, event: BusEvent, snapshot?: { prompt: string | null; triggered_by: string | null }) {
    if (!schedulesOn(schedule.project_id, schedule.channel_id)) return;
    const manualOrTimed = event.type === 'schedule.fired';
    if (manualOrTimed) {
      if (event.payload.schedule_id !== schedule.id || event.project !== schedule.project_id || event.channel !== schedule.channel_id) return;
    } else {
      if (!schedule.enabled || !schedule.event_type || !matchesEvent(schedule.event_type, event.type) ||
        (event.project !== null && event.project !== schedule.project_id) || (event.channel !== null && event.channel !== schedule.channel_id) ||
        (schedule.source_app != null && event.source_app !== schedule.source_app) ||
        (event.source_app !== null && !eventAppInProject(store, event.source_app, schedule.project_id, event.type, schedule.channel_id)) ||
        Object.entries(schedule.filter_json ?? {}).some(([field, value]) => !Object.hasOwn(event.payload, field) || event.payload[field] !== value)) return;
    }
    const triggerer = snapshot !== undefined
      ? snapshot.triggered_by
      : effectiveScheduleTriggerer(schedule, event.triggered_by);
    if (!isUserEligibleForChannel(schedule.created_by, schedule.channel_id) || !isUserEligibleForChannel(triggerer, schedule.channel_id)) return;
    const effectivePrompt = snapshot?.prompt ?? schedule.prompt;
    if (db.knownRun(schedule.id, event.id)) return;
    const overlap = Boolean(db.active(schedule.id));
    if (overlap && schedule.overlap_policy === 'queue_latest') {
      db.queue(schedule.id, event.id, { prompt: effectivePrompt, triggered_by: triggerer });
      return;
    }
    if (!overlap && schedule.pending_event_id) db.queue(schedule.id, null);
    const runId = manualOrTimed && typeof event.payload.run_id === 'string' ? event.payload.run_id : id('run');
    db.addRun(schedule, event.id, runId, now().getTime(), overlap);
    changed?.(schedule.project_id);
    if (overlap) return;
    const label = schedule.trigger_kind === 'event' ? '系统事件' : '定时任务';
    const mode = schedule.notify_mode === 'always' ? '报告完成结果；遇到异常或需要确认时及时说明。' : '正常完成时保持安静；遇到异常或需要确认时及时说明。';
    store.events.reserve(event.id, schedule.subscription_id, agentAddress('main', schedule.channel_id),
      `${effectivePrompt}\n汇报要求：${mode}`, triggerer);
    notice(schedule.channel_id, `${label}：${schedule.name} 已触发`, event.type, runId);
  }

  function publish(schedule: Schedule, slot: number | string, triggerOverride?: string | null) {
    const triggeredBy = effectiveScheduleTriggerer(schedule, triggerOverride);
    const result = store.events.append('schedule.fired', {
      schedule_id: schedule.id, schedule_name: schedule.name, trigger_kind: schedule.trigger_kind,
      run_id: id('run'), prompt: schedule.prompt, notify_mode: schedule.notify_mode,
      ...(triggeredBy ? { triggered_by: triggeredBy } : {}),
    }, {
      project: schedule.project_id, channel: schedule.channel_id, at: now().toISOString(),
      triggered_by: triggeredBy,
      origin: { caller: 'daemon', request_id: null, cause_id: null }, dedupe_key: `schedule:${schedule.id}:${slot}`,
    });
    if (!result.duplicate) {
      receive(schedule, result.event);
      distributeEvent(store, result.event, () => {});
    }
    return { event_id: result.id, run: db.knownRun(schedule.id, result.id) ?? null };
  }

  function drain(schedule: Schedule) {
    if (schedule.pending_event_id === null) return;
    const event = store.events.get(schedule.pending_event_id);
    const snapshot = { prompt: schedule.pending_prompt, triggered_by: schedule.pending_triggered_by };
    db.queue(schedule.id, null);
    if (!event || !schedulesOn(schedule.project_id, schedule.channel_id)) return;
    if (!isUserEligibleForChannel(schedule.created_by, schedule.channel_id) || !isUserEligibleForChannel(snapshot.triggered_by, schedule.channel_id)) return;
    if (event.type === 'schedule.fired') {
      if (!unavailable(schedule)) receive(schedule, event, snapshot);
      return;
    }
    const allowed = schedule.source_app != null
      ? !unavailable(schedule)
      : event.source_app === null || eventAppInProject(store, event.source_app, schedule.project_id, event.type, schedule.channel_id);
    if (allowed) receive(schedule, event, snapshot);
  }

  function settle(run: ScheduleRun, status: 'done' | 'failed', summary: string) {
    if (status === 'failed') error?.(`计划运行失败（${run.id}）`, run.project_id);
    if (!db.finish(run, status, summary, now().getTime())) return;
    changed?.(run.project_id);
    const schedule = db.get(run.schedule_id);
    if (!schedule) return;
    store.events.done(agentAddress('main', run.channel_id), [{ id: run.event_id, subscription_id: schedule.subscription_id }]);
    if (status === 'failed' || run.notify_mode === 'always') {
      notice(run.channel_id, `计划：${schedule.name} ${status === 'done' ? '已完成' : '运行失败'}`, `schedule.${status}`, run.id);
    }
  }

  function project(projectId: string) {
    if (!store.getProject(projectId)) throw new CmdError('NOT_FOUND', '项目不存在');
  }
  function get(projectId: string, scheduleId: string, agent?: Agent) {
    const schedule = db.get(scheduleId);
    if (agent && schedule && schedule.project_id !== projectId) throw new CmdError('FORBIDDEN', '不能操作其他项目的计划');
    if (schedule?.project_id !== projectId) throw new CmdError('NOT_FOUND', '项目下没有此计划');
    return schedule;
  }
  function channelOf(projectId: string, channelId: string | undefined, agent?: Agent) {
    const id = channelId ?? agent?.channel;
    if (id === undefined) throw new CmdError('INVALID_ARGUMENTS', '请指定目标频道');
    const channel = store.getChannel(id);
    if (agent && channel && channel.project !== projectId) throw new CmdError('FORBIDDEN', '不能使用其他项目的频道');
    if (channel?.project !== projectId) throw new CmdError('NOT_FOUND', '项目下没有此频道');
    if (channel.archived_at !== null) throw new CmdError('CONFLICT', '频道已归档，无法绑定或启用计划');
    return channel;
  }
  function save(projectId: string, input: ScheduleConfig, previous?: Schedule, triggerChanged = true, createdBy?: string | null) {
    const at = now().getTime();
    let next: number | null = null;
    const config = { ...input };
    try {
      new Intl.DateTimeFormat('en', { timeZone: config.timezone });
      if (config.trigger_kind === 'cron') {
        if (!config.cron_expr) throw new RangeError('请填写 Cron 表达式');
        next = cron(config.cron_expr, config.timezone)(at);
      }
    } catch (cause) {
      if (!(cause instanceof RangeError)) throw cause;
      throw new CmdError('INVALID_ARGUMENTS', config.trigger_kind === 'cron' ? '请检查 Cron 表达式和时区' : '请检查时区');
    }
    if (config.trigger_kind !== 'cron') config.cron_expr = null;
    if (config.trigger_kind === 'once') {
      if (config.run_at == null) throw new CmdError('INVALID_ARGUMENTS', '请选择执行时间');
      config.run_at = typeof config.run_at === 'string' ? Date.parse(config.run_at) : config.run_at;
      if ((triggerChanged || !previous?.enabled && config.enabled) && config.run_at <= at) throw new CmdError('INVALID_ARGUMENTS', '请选择未来的执行时间');
      next = config.run_at;
    } else config.run_at = null;
    if (config.trigger_kind === 'event') {
      if (!config.event_type || !available(projectId, config.channel_id, config.event_type, config.source_app, { strictPeer: triggerChanged })) {
        if (triggerChanged || !previous?.enabled && config.enabled) throw new CmdError('INVALID_ARGUMENTS', '请选择项目可用的事件');
      }
    } else {
      config.event_type = null;
      config.source_app = null;
      config.filter_json = null;
    }
    const subscriptionConfig = {
      project_id: projectId, channel_id: config.channel_id, event_type: config.event_type ?? 'schedule.fired',
      target_role: 'main' as const, enabled: config.enabled,
    };
    const subscription = previous?.subscription_id ?? store.events.subscribeProject(SCHEDULE_SUBSCRIPTION_OWNER, subscriptionConfig).id;
    if (previous) store.events.updateProject(SCHEDULE_SUBSCRIPTION_OWNER, subscription, subscriptionConfig);
    if (previous && (triggerChanged || previous.enabled && !config.enabled)) db.queue(previous.id, null);
    return db.save(config, projectId, previous?.id ?? id('sch'), subscription,
      config.enabled ? !triggerChanged && previous?.enabled ? previous.next_run_at : next : null, at,
      createdBy !== undefined ? createdBy : (previous?.created_by ?? null));
  }

  function activeForMessages(channel: string, messages: number[]) {
    if (!messages.length) return [];
    const chains = new Set(messages.map(message => store.get(message)?.chain_id).filter(Boolean));
    return db.running().filter(run => run.channel_id === channel && (
      (run.dispatched !== null && (messages.includes(run.dispatched) || chains.has(store.get(run.dispatched)?.chain_id)))
      || chains.has(store.events.get(run.event_id)?.chain_id)
    ));
  }

  function activeForEvent(eventId: string, subId: string) {
    const schedule = db.forSubscription(subId);
    if (!schedule) return undefined;
    const run = db.knownRun(schedule.id, eventId);
    return run && run.status === 'running' ? run : undefined;
  }

  function activeForEvents(channel: string, events: readonly PendingEvent[]) {
    const out: ScheduleRun[] = [];
    for (const event of events) {
      const run = activeForEvent(event.id, event.subscription_id);
      if (run && run.channel_id === channel) out.push(run);
    }
    return out;
  }

  return {
    receive(event: BusEvent, projects?: ReadonlySet<string>) {
      if (event.type === 'schedule.fired') return;
      for (const schedule of db.subscribed()) if (!projects || projects.has(schedule.project_id)) receive(schedule, event);
    },
    isDelivery(sub: string) { return Boolean(db.forSubscription(sub)); },
    activeForEvent,
    activeForEvents,
    dispatched(event: string, sub: string, message: number) {
      if (!db.dispatch(event, sub, message)) return;
      const schedule = db.forSubscription(sub);
      if (schedule) {
        const run = db.knownRun(schedule.id, event);
        if (run) notice(run.channel_id, `计划：${schedule.name} 正在执行`, 'schedule.running', run.id);
      }
    },
    activeForMessages,
    approvalRequired(channel: string, chain: string) {
      const run = db.running().find(run => run.channel_id === channel && (
        (run.dispatched !== null && store.get(run.dispatched)?.chain_id === chain)
        || store.events.get(run.event_id)?.chain_id === chain
      ));
      const schedule = run && db.get(run.schedule_id);
      if (run && schedule) notice(channel, `计划：${schedule.name} 需要确认`, 'schedule.approval', run.id);
    },
    turnSettled(channel: string, turn: Turn, related: number[], status: 'done' | 'failed', summary: string, events: readonly PendingEvent[] = []) {
      const runs = new Map<string, ScheduleRun>();
      for (const run of activeForMessages(channel, [...turn.message_ids, ...related])) runs.set(run.id, run);
      for (const run of activeForEvents(channel, events)) runs.set(run.id, run);
      for (const run of runs.values()) {
        const original = run.dispatched === null ? store.events.get(run.event_id) : undefined;
        const withdrawn = !schedulesOn(run.project_id, run.channel_id)
          || (original?.source_app != null && !eventAppInProject(store, original.source_app, run.project_id, original.type, run.channel_id))
          || (run.dispatched === null && events.some(e => e.id === run.event_id && !store.events.actions(e)));
        if (withdrawn) {
          settle(run, 'failed', '来源应用不可用');
          continue;
        }
        const chain = run.dispatched !== null
          ? store.get(run.dispatched)?.chain_id
          : store.events.get(run.event_id)?.chain_id;
        if (status === 'done' && chain && store.chain(chain).some(row =>
          row.kind === 'message' && (row.status === 'queued' || row.status === 'claimed') ||
          row.kind === 'call' && row.state === 'waiting')) continue;
        settle(run, status === 'failed' ? status : run.reported_status ?? status, status === 'failed' ? summary : run.summary ?? summary);
      }
    },
    tick() {
      const at = now().getTime();
      store.transaction(() => {
        for (const run of db.running()) {
          const address = agentAddress('main', run.channel_id);
          const agent = store.getAgent(address);
          const original = run.dispatched === null ? store.events.get(run.event_id) : undefined;
          const withdrawn = !schedulesOn(run.project_id, run.channel_id) ||
            original?.source_app != null && !eventAppInProject(store, original.source_app, run.project_id, original.type, run.channel_id);
          if (withdrawn || (agent && (agent.paused_report !== null || agent.stopped_at !== null) && !store.openTurn(address))) {
            const dispatched = run.dispatched === null ? undefined : store.get(run.dispatched);
            if (dispatched?.status === 'queued' || dispatched?.status === 'claimed') store.update(dispatched.id, { status: 'done' });
            settle(run, 'failed', withdrawn ? '来源应用不可用' : '执行已暂停');
          }
        }
        for (const schedule of db.queued()) drain(schedule);
        for (const schedule of db.due(at)) {
          const slot = schedule.next_run_at;
          if (slot === null) continue;
          const once = schedule.trigger_kind === 'once';
          const next = !once && schedule.cron_expr ? cron(schedule.cron_expr, schedule.timezone)(at) : null;
          db.advance(schedule.id, next, !once);
          if (!schedulesOn(schedule.project_id, schedule.channel_id) || !isUserEligibleForChannel(schedule.created_by, schedule.channel_id)) continue;
          publish(schedule, slot);
        }
      });
    },
    // 在进入审批前验证归属，记录用户当时看到的计划，而不是审批完成后再取现值。
    mutationSummary(name: string, args: unknown, agent?: Agent, caller?: string) {
      if (!mutations.has(name)) return;
      if (name === 'schedule.create') {
        const { project_id, channel_id, ...input } = create.parse(args);
        const channel = channelOf(projectOf(project_id, agent), channel_id, agent);
        if (caller) ensureMemberChannelAccess(caller, agent, channel.id);
        return scheduleSummary.parse({ ...input, channel: channel.name, channel_id: channel.id });
      }
      const { project_id, id, ...fields } = name === 'schedule.update' ? update.parse(args) : key.parse(args);
      const project = projectOf(project_id, agent);
      const previous = get(project, id, agent);
      if (caller) {
        ensureMemberChannelAccess(caller, agent, previous.channel_id);
        ensureScheduleOwnership(caller, agent, previous);
      }
      if (name === 'schedule.update') {
        const config = { ...previous, ...fields };
        const channel = channelOf(project, config.channel_id, agent);
        if (caller && channel.id !== previous.channel_id) ensureMemberChannelAccess(caller, agent, channel.id);
        return scheduleSummary.parse({ ...config, id, channel: channel.name, changes: Object.keys(fields) });
      }
      const channel = channelOf(project, previous.channel_id, agent);
      return scheduleSummary.parse({ ...previous, channel: channel.name });
    },
    register(add: Register) {
      add({ name: 'schedule.list', roles: ['user', 'main'], risk: 'read', description: '列出项目计划和可用事件。Agent 默认使用当前项目。', schema: scope,
        async execute({ project_id }, { caller, signal }) {
          const cv = parseCanvas(caller);
          if (cv && project_id !== undefined && project_id !== cv.project) throw new CmdError('FORBIDDEN', '不能操作其他项目的计划');
          const agent = cv ? undefined : locateAgent(store, caller);
          const id = cv ? cv.project : projectOf(project_id, agent);
          const channelId = cv ? cv.channel : agent?.channel;
          if (!cv && !agent && !store.canUserSeeProject(caller, id)) throw new CmdError('INVALID_ARGUMENTS', '项目不存在');
          project(id);
          await refreshPeers(id, channelId, undefined, signal);
          const agentActor = agent ? actorOf(caller, agent) : null;
          const isMemberAgent = Boolean(agentActor && !store.isOwnerId(agentActor));
          const memberAgentUser = isMemberAgent ? resolveActorUser(agentActor) : undefined;
          const rows = cv
            ? db.list(id).filter(schedule => schedule.channel_id === cv.channel)
            : isMemberAgent
              ? (memberAgentUser && memberAgentUser.status === 'active'
                ? db.list(id).filter(schedule => store.canUserReadChannel(userCaller(memberAgentUser.account), schedule.channel_id))
                : [])
              : (!agent && !store.isOwner(caller)
                ? db.list(id).filter(schedule => store.canUserReadChannel(caller, schedule.channel_id))
                : db.list(id));
          return { schedules: rows.map(schedule => ({ ...present(schedule), recent_runs: db.recent(schedule.id, 3) })), event_types: eventTypes(id, channelId) };
        } });
      add({ name: 'schedule.get', roles: ['user', 'main'], risk: 'read', description: '查看项目计划和运行记录。', schema: key,
        execute({ project_id, id }, { caller }) {
          const cv = parseCanvas(caller);
          if (cv) {
            if (project_id !== undefined && project_id !== cv.project) throw new CmdError('FORBIDDEN', '不能操作其他项目的计划');
            const schedule = get(cv.project, id, undefined);
            if (schedule.channel_id !== cv.channel) throw new CmdError('FORBIDDEN', '画布调用禁止读取其他频道的计划');
            return { schedule: present(schedule), runs: db.recent(id, 30) };
          }
          const agent = locateAgent(store, caller);
          const schedule = get(projectOf(project_id, agent), id, agent);
          if (!agent && !store.canUserReadChannel(caller, schedule.channel_id)) throw new CmdError('NOT_FOUND', '计划不存在');
          if (agent) ensureMemberChannelAccess(caller, agent, schedule.channel_id);
          return { schedule: present(schedule), runs: db.recent(id, 30) };
        } });
      add({ name: 'schedule.create', roles: ['user', 'main'], risk: 'external', description: '创建项目计划。Agent 默认使用当前项目和频道。', schema: create,
        async execute({ project_id, channel_id, ...input }, { caller, signal }) {
          const agent = locateAgent(store, caller);
          const project = projectOf(project_id, agent);
          const channel = channelOf(project, channel_id, agent);
          ensureMemberChannelAccess(caller, agent, channel.id);
          if (!agent) ensureDirectMemberRule(caller, project, channel.id, 'schedule.create');
          if (input.trigger_kind === 'event') {
            await refreshPeers(project, channel.id, input.source_app, signal, { seedCursor: input.enabled });
            if (input.event_type && !available(project, channel.id, input.event_type, input.source_app, { strictPeer: true })) {
              await refreshPeers(project, channel.id, input.source_app, signal, { force: true });
            }
          }
          const createdBy = actorOf(caller, agent);
          return store.transaction(() => ({ schedule: present(save(project, { ...input, channel_id: channel.id }, undefined, true, createdBy)) }));
        } });
      add({ name: 'schedule.update', transactional: true, roles: ['user', 'main'], risk: 'external', description: '修改项目计划。用 enabled 启用或暂停。', schema: update,
        execute({ project_id, id, ...patch }, { caller, signal }) {
          const agent = locateAgent(store, caller);
          const project = projectOf(project_id, agent);
          const checkScope = (previous: Schedule) => {
            ensureMemberChannelAccess(caller, agent, previous.channel_id);
            ensureScheduleOwnership(caller, agent, previous);
            if (patch.channel_id !== undefined && patch.channel_id !== previous.channel_id) {
              ensureMemberChannelAccess(caller, agent, patch.channel_id);
            }
            if (!agent) {
              ensureDirectMemberRule(caller, project, previous.channel_id, 'schedule.update');
              if (patch.channel_id !== undefined && patch.channel_id !== previous.channel_id) {
                ensureDirectMemberRule(caller, project, patch.channel_id, 'schedule.update');
              }
            }
          };
          const apply = () => store.transaction(() => {
            const previous = get(project, id, agent);
            if (patch.channel_id !== undefined) channelOf(project, patch.channel_id, agent);
            checkScope(previous);
            const targetEnabled = patch.enabled ?? previous.enabled;
            const targetChannel = store.getChannel(patch.channel_id ?? previous.channel_id);
            if (targetEnabled && targetChannel?.archived_at !== null) {
              throw new CmdError('CONFLICT', '频道已归档，无法启用计划');
            }
            const triggerChanged = patch.trigger_kind !== undefined && patch.trigger_kind !== previous.trigger_kind ||
              patch.channel_id !== undefined && patch.channel_id !== previous.channel_id ||
              patch.cron_expr !== undefined && patch.cron_expr !== previous.cron_expr || patch.timezone !== undefined && patch.timezone !== previous.timezone ||
              patch.run_at !== undefined && (typeof patch.run_at === 'string' ? Date.parse(patch.run_at) : patch.run_at) !== previous.run_at ||
              patch.event_type !== undefined && patch.event_type !== previous.event_type || patch.source_app !== undefined && patch.source_app !== previous.source_app;
            return { schedule: present(save(project, { ...previous, ...patch }, previous, triggerChanged, previous.created_by)) };
          });
          if (store.inTransaction()) return apply();
          const previous = get(project, id, agent);
          checkScope(previous);
          const nextKind = patch.trigger_kind ?? previous.trigger_kind;
          const nextChannel = patch.channel_id ?? previous.channel_id;
          const nextEventType = patch.event_type !== undefined ? patch.event_type : previous.event_type;
          const nextSourceApp = patch.source_app !== undefined ? patch.source_app : previous.source_app;
          const targetEnabled = patch.enabled ?? previous.enabled;
          const triggerChanged = nextKind !== previous.trigger_kind || nextChannel !== previous.channel_id ||
            nextEventType !== previous.event_type || nextSourceApp !== previous.source_app;
          if (nextKind === 'event' && (triggerChanged || (!previous.enabled && targetEnabled))) {
            return (async () => {
              await refreshPeers(project, nextChannel, nextSourceApp, signal, { seedCursor: targetEnabled });
              if (triggerChanged && nextEventType && !available(project, nextChannel, nextEventType, nextSourceApp, { strictPeer: true })) {
                await refreshPeers(project, nextChannel, nextSourceApp, signal, { force: true });
              }
              return apply();
            })();
          }
          return apply();
        } });
      add({ name: 'schedule.delete', roles: ['user', 'main'], risk: 'external', description: '删除项目计划。', schema: key,
        execute({ project_id, id }, { caller }) {
          const agent = locateAgent(store, caller);
          const project = projectOf(project_id, agent);
          return store.transaction(() => {
            const previous = get(project, id, agent);
            ensureMemberChannelAccess(caller, agent, previous.channel_id);
            ensureScheduleOwnership(caller, agent, previous);
            if (!agent) ensureDirectMemberRule(caller, project, previous.channel_id, 'schedule.delete');
            db.remove(id);
            return { id };
          });
        } });
      add({ name: 'schedule.run_now', roles: ['user', 'main'], risk: 'external', description: '立即运行项目计划。', schema: key,
        execute({ project_id, id }, { caller, request_id }) {
          return store.transaction(() => {
            const agent = locateAgent(store, caller);
            const schedule = get(projectOf(project_id, agent), id, agent);
            ensureMemberChannelAccess(caller, agent, schedule.channel_id);
            ensureScheduleOwnership(caller, agent, schedule);
            if (!agent) ensureDirectMemberRule(caller, schedule.project_id, schedule.channel_id, 'schedule.run_now');
            if (!isUserEligibleForChannel(schedule.created_by, schedule.channel_id)) {
              throw new CmdError('FORBIDDEN', '计划创建者当前不可用或已无权访问该频道');
            }
            if (store.getChannel(schedule.channel_id)?.archived_at !== null) {
              throw new CmdError('CONFLICT', '频道已归档，无法运行计划');
            }
            if (!schedulesOn(schedule.project_id, schedule.channel_id)) {
              throw new CmdError('CMD_DISABLED', 'schedule.run_now 已停用（所属应用已禁用）', {
                disabled_reason: store.getApp('schedules')?.enabled === false ? 'app_disabled' : 'project_disabled',
              });
            }
            if (unavailable(schedule)) throw new CmdError('INVALID_ARGUMENTS', '来源应用不可用');
            return publish(schedule, `manual:${caller}:${request_id ?? randomUUID()}`, actorOf(caller, agent));
          });
        } });
    },
  };
}
