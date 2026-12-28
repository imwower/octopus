import { createHash } from 'node:crypto';
import { CmdError } from '@octopus/catalog';
import { z } from 'zod';
import { locateAgent, roleOf, userCaller } from './address.ts';
import { resolveTurnActor } from './approval.ts';
import type { Register } from './index.ts';
import { redactLogMessage, type Log } from './log.ts';
import { OCTOPUS } from './manage.ts';
import type { Store } from './store.ts';

export const logReadSchema = z.strictObject({
  level: z.enum(['info', 'warn', 'error']).optional(),
  source: z.string().trim().min(1).optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  until: z.iso.datetime({ offset: true }).optional(),
  keyword: z.string().min(1).optional(),
  limit: z.int().min(1).max(100).optional(),
  offset: z.int().min(0).optional(),
  project: z.string().min(1).optional(),
});
export type LogReadRequest = z.infer<typeof logReadSchema>;

const systemAlertsSchema = z.strictObject({
  since: z.iso.datetime({ offset: true }).optional(),
  window_ms: z.int().positive().optional(),
});

const systemAlertsDismissSchema = z.strictObject({
  at: z.iso.datetime({ offset: true }).optional(),
  key: z.string().min(1).optional(),
  keys: z.array(z.string().min(1)).optional(),
}).refine(
  args => !(args.key !== undefined && (args.at !== undefined || args.keys !== undefined)),
  '不能同时指定 key 与 at 或 keys',
);

const ALERTS_DISMISSED_AT_KEY = 'alerts_dismissed_at';
const ALERTS_DISMISSED_PAUSED_KEYS_KEY = 'alerts_dismissed_paused_keys';

function persistedDismissedAt(store: Store): string | null {
  const value = store.getMeta(ALERTS_DISMISSED_AT_KEY);
  return value && Number.isFinite(Date.parse(value)) ? value : null;
}

function persistedDismissedPausedKeys(store: Store): Set<string> {
  const raw = store.getMeta(ALERTS_DISMISSED_PAUSED_KEYS_KEY);
  if (!raw) return new Set();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0));
  } catch {
    return new Set();
  }
}

function saveDismissedPausedKeys(store: Store, keys: Iterable<string>) {
  store.setMeta(ALERTS_DISMISSED_PAUSED_KEYS_KEY, JSON.stringify([...new Set(keys)].sort()));
}

function pausedAlertKey(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

type PausedAgentAlert = {
  key: string;
  project: string;
  channel: string;
  address: string;
  role: 'main' | 'worker';
  reason: string | null;
  stopped_at?: string;
  sweep_failed_at?: string;
};

function rawPausedAgents(store: Store): Array<{ item: PausedAgentAlert; at: string | undefined }> {
  return store.listChannels().flatMap(channel => store.listAgents(channel.id).flatMap(agent => {
    if (agent.stopped_at !== null) {
      if (agent.role !== 'worker' || agent.sweep_failed_at === null) return [];
      const reason = agent.sweep_failed_reason ? redactLogMessage(agent.sweep_failed_reason) : '工作区清理未完成，请重试清理';
      const key = pausedAlertKey([agent.address, 'stopped_sweep_failed', agent.stopped_at, agent.sweep_failed_at, reason]);
      return [{
        at: agent.sweep_failed_at,
        item: {
          key,
          project: channel.project, channel: channel.id, address: agent.address, role: agent.role,
          reason, stopped_at: agent.stopped_at, sweep_failed_at: agent.sweep_failed_at,
        },
      }];
    }
    if (agent.paused_report === null) return [];
    const reportCreatedAt = store.get(agent.paused_report)?.created_at;
    const reason = agent.pause_message === null ? null : redactLogMessage(agent.pause_message);
    const key = pausedAlertKey([agent.address, agent.paused_report, reportCreatedAt ?? null, reason, agent.sweep_failed_at ?? null]);
    return [{
      at: reportCreatedAt,
      item: {
        key,
        project: channel.project, channel: channel.id, address: agent.address, role: agent.role,
        reason,
        ...(agent.sweep_failed_at === null ? {} : { sweep_failed_at: agent.sweep_failed_at }),
      },
    }];
  }));
}

function internalAlertChannel(store: Store) {
  if (store.getProject(OCTOPUS)?.kind !== 'internal') return null;
  const channels = store.listChannels(OCTOPUS);
  return (channels.find(channel => channel.is_default) ?? channels.find(channel => channel.name === 'default'))?.id ?? null;
}

type RecentErrorAlert = { time: string; source: string; message: string; count: number; project?: string; channel?: string };

function foldRecentErrors(entries: { time: string; source: string; message: string; project?: string; channel?: string }[], limit = 20): RecentErrorAlert[] {
  const byKey = new Map<string, RecentErrorAlert>();
  for (const { time, source, message, project, channel } of entries) {
    const key = JSON.stringify([source, message, channel ?? '']);
    const existing = byKey.get(key);
    if (existing) {
      existing.count += 1;
      continue;
    }
    if (byKey.size >= limit) continue;
    byKey.set(key, {
      time, source, message, count: 1,
      ...(project === undefined ? {} : { project }),
      ...(channel === undefined ? {} : { channel }),
    });
  }
  return [...byKey.values()];
}

export function registerLogCmds(
  add: Register,
  logs: Pick<Log, 'read'>,
  store: Store,
  now = () => new Date(),
  opts?: { emitAlert?: () => void; triggeredByForCaller?: (caller: string) => string | null },
) {
  add({
    name: 'log.read',
    description: '读系统运行日志，按项目、最低级别、来源、时间和关键字过滤，新的在前。业务项目的 Agent 与普通成员只能读所属业务项目日志。',
    schema: logReadSchema,
    roles: ['user', 'main', 'worker'], risk: 'read',
    execute(args, { caller }) {
      if (roleOf(caller) === 'user') {
        if (store.isOwner(caller)) return logs.read(args);
        const proj = args.project ? store.getProject(args.project) : undefined;
        if (!proj || proj.kind === 'internal' || !store.canUserSeeProject(caller, proj.id)) {
          throw new CmdError('FORBIDDEN', '普通成员仅可读取所属业务项目的日志');
        }
        const actor = store.getUserByCaller(caller);
        if (!actor || actor.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
        const rule = store.matchRule(proj.id, 'log.read', null, {
          granteeType: 'member', userId: actor.id, channelId: null, app: 'log', isReadOnly: true, nowIso: now().toISOString(),
        });
        if (!rule) {
          throw new CmdError('PERMISSION_DENIED', '需要管理员授权后才能读取项目日志', { can_request: true });
        }
        return { ...logs.read({ ...args, project: proj.id }), write_failure: null };
      }
      const agent = locateAgent(store, caller);
      const project = agent && store.getProject(agent.project);
      if (!project) throw new CmdError('FORBIDDEN', '不能读取系统日志');
      const triggeredBy = opts?.triggeredByForCaller?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null;
      if (triggeredBy !== null && !store.isOwnerId(triggeredBy)) {
        const actor = store.getUser(triggeredBy) ?? store.getUserByAccount(triggeredBy);
        if (!actor || actor.status !== 'active' || project.kind === 'internal' || !store.canUserSeeProject(userCaller(actor.account), project.id)) {
          throw new CmdError('FORBIDDEN', '普通成员仅可读取所属业务项目的日志');
        }
      }
      if (project.kind === 'internal') return logs.read(args);
      try {
        return { ...logs.read({ ...args, project: project.id }), write_failure: null };
      } catch {
        throw new CmdError('EXECUTION_FAILED', '暂时无法读取项目日志');
      }
    },
  });

  add({
    name: 'system.alerts',
    description: '查看仍暂停的 Agent 和最近的系统异常。',
    schema: systemAlertsSchema,
    roles: ['user'], ownerOnly: true, risk: 'read',
    execute({ since, window_ms = 60 * 60_000 }) {
      const at = now();
      const dismissed_at = persistedDismissedAt(store);
      const dismissedKeys = persistedDismissedPausedKeys(store);
      const start = Math.max(
        0,
        at.getTime() - window_ms,
        since === undefined ? 0 : Date.parse(since) + 1,
        dismissed_at === null ? 0 : Date.parse(dismissed_at) + 1,
      );
      const recent_errors = start > at.getTime() ? [] : foldRecentErrors(logs.read({
        level: 'error', since: new Date(start).toISOString(), until: at.toISOString(), limit: 500,
      }).logs);
      let latest_at = recent_errors[0]?.time ?? null;
      const paused_agents: PausedAgentAlert[] = [];
      for (const entry of rawPausedAgents(store)) {
        if (dismissedKeys.has(entry.item.key)) continue;
        if (entry.at !== undefined && (latest_at === null || Date.parse(entry.at) > Date.parse(latest_at))) {
          latest_at = entry.at;
        }
        paused_agents.push(entry.item);
      }
      return { count: paused_agents.length + recent_errors.length, paused_agents, recent_errors, latest_at,
        dismissed_at, internal_channel: internalAlertChannel(store) };
    },
  });

  add({
    name: 'system.alerts_summary',
    description: '只读查看当前项目内暂停中的 Agent 与脱敏后的近期错误摘要（严格限定项目/频道边界）。',
    schema: z.strictObject({
      window_ms: z.int().min(60_000).max(24 * 60 * 60_000).default(60 * 60_000),
      limit: z.int().min(1).max(50).default(20),
    }),
    roles: ['main'], risk: 'read', noReplay: true,
    execute({ window_ms, limit }, { caller }) {
      const agent = locateAgent(store, caller);
      const project = agent && store.getProject(agent.project);
      if (!project) throw new CmdError('FORBIDDEN', '不能读取系统告警摘要');
      const triggeredBy = opts?.triggeredByForCaller?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null;
      const { isOwner, actor } = resolveTurnActor(store, triggeredBy);
      let actorCaller: string | null = null;
      let readableChannels: Set<string> | undefined;
      if (!isOwner) {
        if (!actor || actor.status !== 'active' || project.kind === 'internal') {
          throw new CmdError('FORBIDDEN', '无权查看该项目告警摘要');
        }
        actorCaller = userCaller(actor.account);
        if (!store.canUserSeeProject(actorCaller, project.id)) {
          throw new CmdError('FORBIDDEN', '无权查看该项目告警摘要');
        }
        readableChannels = new Set(
          store.listChannels(project.id)
            .filter(c => store.canUserReadChannel(actorCaller!, c.id))
            .map(c => c.id),
        );
      }
      const at = now();
      const dismissed_at = persistedDismissedAt(store);
      const dismissedKeys = persistedDismissedPausedKeys(store);
      const start = Math.max(
        0,
        at.getTime() - window_ms,
        dismissed_at === null ? 0 : Date.parse(dismissed_at) + 1,
      );
      const scopedProject = project.kind === 'internal' && isOwner ? undefined : project.id;
      const recent_errors = start > at.getTime() ? [] : foldRecentErrors(logs.read({
        level: 'error',
        ...(scopedProject ? { project: scopedProject } : {}),
        ...(readableChannels !== undefined ? { channels: readableChannels } : {}),
        since: new Date(start).toISOString(),
        until: at.toISOString(),
        limit: 500,
      }).logs, limit).map(e => ({
        time: e.time,
        source: e.source,
        message: redactLogMessage(e.message).slice(0, 160),
        count: e.count,
        ...(e.project !== undefined ? { project: e.project } : {}),
        ...(e.channel !== undefined ? { channel: e.channel } : {}),
      }));
      let latest_at = recent_errors[0]?.time ?? null;
      const paused_agents: Array<{
        project: string;
        channel: string;
        address: string;
        role: 'main' | 'worker';
        reason: string | null;
        stopped_at?: string;
        sweep_failed_at?: string;
      }> = [];
      for (const entry of rawPausedAgents(store)) {
        if (dismissedKeys.has(entry.item.key)) continue;
        if (scopedProject !== undefined && entry.item.project !== scopedProject) continue;
        if (actorCaller !== null && !store.canUserReadChannel(actorCaller, entry.item.channel)) continue;
        if (entry.at !== undefined && (latest_at === null || Date.parse(entry.at) > Date.parse(latest_at))) {
          latest_at = entry.at;
        }
        if (paused_agents.length < limit) {
          paused_agents.push({
            project: entry.item.project,
            channel: entry.item.channel,
            address: entry.item.address,
            role: entry.item.role,
            reason: entry.item.reason === null ? null : entry.item.reason.slice(0, 160),
            ...(entry.item.stopped_at ? { stopped_at: entry.item.stopped_at } : {}),
            ...(entry.item.sweep_failed_at ? { sweep_failed_at: entry.item.sweep_failed_at } : {}),
          });
        }
      }
      return {
        project: project.id,
        paused_count: paused_agents.length,
        error_count: recent_errors.length,
        count: paused_agents.length + recent_errors.length,
        latest_at,
        paused_agents,
        recent_errors,
      };
    },
  });

  add({
    name: 'system.alerts_dismiss',
    description: '忽略单条已暂停 Agent 全局告警（传 key），按可见键集合与水位批量忽略（传 keys 和/或 at），或省略参数忽略当前全部异常与已暂停告警。',
    schema: systemAlertsDismissSchema,
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute({ at, key, keys }) {
      if (key !== undefined) {
        const dismissed_at = store.transaction(() => {
          const activeKeys = new Set(rawPausedAgents(store).map(entry => entry.item.key));
          if (!activeKeys.has(key)) throw new CmdError('INVALID_ARGUMENTS', '暂停告警不存在或已更新');
          const nextKeys = [...persistedDismissedPausedKeys(store)].filter(k => activeKeys.has(k));
          nextKeys.push(key);
          saveDismissedPausedKeys(store, nextKeys);
          return persistedDismissedAt(store);
        });
        opts?.emitAlert?.();
        return { dismissed_at, dismissed_key: key };
      }
      const dismissAll = at === undefined && keys === undefined;
      const next = store.transaction(() => {
        const activeKeys = new Set(rawPausedAgents(store).map(entry => entry.item.key));
        const current = persistedDismissedAt(store);
        let watermark = current;
        if (dismissAll || at !== undefined) {
          const serverNow = now();
          const serverIso = serverNow.toISOString();
          const target = at !== undefined && Date.parse(at) <= serverNow.getTime() ? at : serverIso;
          watermark = current !== null && Date.parse(current) >= Date.parse(target) ? current : target;
          if (watermark !== current) store.setMeta(ALERTS_DISMISSED_AT_KEY, watermark);
        }
        if (dismissAll) {
          saveDismissedPausedKeys(store, activeKeys);
        } else if (keys !== undefined) {
          const nextKeys = [...persistedDismissedPausedKeys(store)].filter(k => activeKeys.has(k));
          for (const k of keys) {
            if (activeKeys.has(k)) nextKeys.push(k);
          }
          saveDismissedPausedKeys(store, nextKeys);
        } else {
          const persisted = persistedDismissedPausedKeys(store);
          const activePersisted = [...persisted].filter(k => activeKeys.has(k));
          if (activePersisted.length !== persisted.size) saveDismissedPausedKeys(store, activePersisted);
        }
        return watermark;
      });
      opts?.emitAlert?.();
      return { dismissed_at: next };
    },
  });
}
