import { CmdError } from '@octopus/catalog';
import { z } from 'zod';
import { locateAgent, roleOf } from './address.ts';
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
});

const ALERTS_DISMISSED_AT_KEY = 'alerts_dismissed_at';

function persistedDismissedAt(store: Store): string | null {
  const value = store.getMeta(ALERTS_DISMISSED_AT_KEY);
  return value && Number.isFinite(Date.parse(value)) ? value : null;
}

function internalAlertChannel(store: Store) {
  if (store.getProject(OCTOPUS)?.kind !== 'internal') return null;
  const channels = store.listChannels(OCTOPUS);
  return (channels.find(channel => channel.is_default) ?? channels.find(channel => channel.name === 'default'))?.id ?? null;
}

type RecentErrorAlert = { time: string; source: string; message: string; count: number; project?: string };

function foldRecentErrors(entries: { time: string; source: string; message: string; project?: string }[], limit = 20): RecentErrorAlert[] {
  const byKey = new Map<string, RecentErrorAlert>();
  for (const { time, source, message, project } of entries) {
    const key = JSON.stringify([source, message]);
    const existing = byKey.get(key);
    if (existing) {
      existing.count += 1;
      continue;
    }
    if (byKey.size >= limit) continue;
    byKey.set(key, { time, source, message, count: 1, ...(project === undefined ? {} : { project }) });
  }
  return [...byKey.values()];
}

export function registerLogCmds(add: Register, logs: Pick<Log, 'read'>, store: Store, now = () => new Date()) {
  add({
    name: 'log.read',
    description: '读系统运行日志，按项目、最低级别、来源、时间和关键字过滤，新的在前。业务项目的 Agent 只能读本项目日志。',
    schema: logReadSchema,
    roles: ['user', 'main', 'worker'], risk: 'read',
    execute(args, { caller }) {
      if (roleOf(caller) === 'user') return logs.read(args);
      const agent = locateAgent(store, caller);
      const project = agent && store.getProject(agent.project);
      if (!project) throw new CmdError('FORBIDDEN', '不能读取系统日志');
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
    roles: ['user'], risk: 'read',
    execute({ since, window_ms = 60 * 60_000 }) {
      const at = now();
      const dismissed_at = persistedDismissedAt(store);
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
      const paused_agents = store.listChannels().flatMap(channel => store.listAgents(channel.id).flatMap(agent => {
        if (agent.stopped_at !== null) {
          if (agent.role !== 'worker' || agent.sweep_failed_at === null) return [];
          if (latest_at === null || Date.parse(agent.sweep_failed_at) > Date.parse(latest_at)) latest_at = agent.sweep_failed_at;
          return [{
            project: channel.project, channel: channel.id, address: agent.address, role: agent.role,
            reason: '工作区清理未完成，请重试清理', stopped_at: agent.stopped_at, sweep_failed_at: agent.sweep_failed_at,
          }];
        }
        if (agent.paused_report === null) return [];
        const at = store.get(agent.paused_report)?.created_at;
        if (at !== undefined && (latest_at === null || Date.parse(at) > Date.parse(latest_at))) latest_at = at;
        return [{
          project: channel.project, channel: channel.id, address: agent.address, role: agent.role,
          reason: agent.pause_message === null ? null : redactLogMessage(agent.pause_message),
          ...(agent.sweep_failed_at === null ? {} : { sweep_failed_at: agent.sweep_failed_at }),
        }];
      }));
      return { count: paused_agents.length + recent_errors.length, paused_agents, recent_errors, latest_at,
        dismissed_at, internal_channel: internalAlertChannel(store) };
    },
  });

  add({
    name: 'system.alerts_dismiss',
    description: '持久化记录系统异常的已忽略水位时间（单调不回退，且不超过当前服务端时间）。',
    schema: systemAlertsDismissSchema,
    roles: ['user'], risk: 'internal',
    execute({ at }) {
      const serverNow = now();
      const serverIso = serverNow.toISOString();
      const target = at !== undefined && Date.parse(at) <= serverNow.getTime() ? at : serverIso;
      const current = persistedDismissedAt(store);
      const next = current !== null && Date.parse(current) >= Date.parse(target) ? current : target;
      if (next !== current) store.setMeta(ALERTS_DISMISSED_AT_KEY, next);
      return { dismissed_at: next };
    },
  });
}
