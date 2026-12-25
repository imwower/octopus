import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { eventPattern } from './events.ts';

const label = z.string().trim().min(1);
export const scheduleConfig = z.strictObject({
  channel_id: label, name: label.max(120), enabled: z.boolean().default(true),
  trigger_kind: z.enum(['cron', 'once', 'event']),
  cron_expr: label.max(160).nullish(), timezone: label.max(100).default('Asia/Shanghai'),
  run_at: z.union([z.iso.datetime({ offset: true }), z.int().min(0).max(8.64e15)]).nullish(),
  event_type: eventPattern.nullish(), source_app: label.nullish(),
  filter_json: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).nullish(),
  prompt: label.max(4000), overlap_policy: z.enum(['skip', 'queue_latest']).default('skip'),
  notify_mode: z.enum(['always', 'on_error']).default('always'),
});
export type ScheduleConfig = z.output<typeof scheduleConfig>;
const enabled = z.union([z.literal(0), z.literal(1)]).transform(value => value === 1);
const status = z.enum(['running', 'done', 'failed', 'skipped']);
const scheduleRow = scheduleConfig.extend({
  id: z.string(), project_id: z.string(), enabled, run_at: z.number().nullable(),
  filter_json: z.string().nullable().transform((value): ScheduleConfig['filter_json'] => value === null ? null : JSON.parse(value)),
  subscription_id: z.string(), next_run_at: z.number().nullable(), last_run_at: z.number().nullable(),
  last_status: z.union([status, z.enum(['idle', 'paused_app_disabled'])]),
  pending_event_id: z.string().nullable(),
  pending_prompt: z.string().nullable().default(null),
  pending_triggered_by: z.string().nullable().default(null),
  created_by: z.string().nullable().default(null),
  created_at: z.number(), updated_at: z.number(),
});
export type Schedule = z.output<typeof scheduleRow>;
const runRow = z.object({
  id: z.string(), schedule_id: z.string(), project_id: z.string(), channel_id: z.string(),
  event_id: z.string(), trigger_kind: scheduleConfig.shape.trigger_kind, status,
  summary: z.string().nullable(), started_at: z.number(), finished_at: z.number().nullable(),
  dispatched: z.number().nullable(), reported_status: z.enum(['done', 'failed']).nullable(), notify_mode: scheduleConfig.shape.notify_mode,
});
export type ScheduleRun = z.output<typeof runRow>;

export function openSchedules(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE, name TEXT NOT NULL,
      enabled INTEGER NOT NULL, trigger_kind TEXT NOT NULL,
      cron_expr TEXT, timezone TEXT NOT NULL, run_at INTEGER, event_type TEXT, source_app TEXT, filter_json TEXT,
      prompt TEXT NOT NULL, overlap_policy TEXT NOT NULL, notify_mode TEXT NOT NULL,
      subscription_id TEXT NOT NULL UNIQUE REFERENCES project_event_subscriptions(id),
      next_run_at INTEGER, last_run_at INTEGER, last_status TEXT NOT NULL DEFAULT 'idle',
      pending_event_id TEXT REFERENCES events(id), pending_prompt TEXT, pending_triggered_by TEXT,
      created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS schedules_project ON schedules(project_id);
    CREATE INDEX IF NOT EXISTS schedules_due ON schedules(next_run_at) WHERE enabled = 1;
    CREATE TABLE IF NOT EXISTS schedule_runs (
      id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE, event_id TEXT NOT NULL REFERENCES events(id),
      trigger_kind TEXT NOT NULL, status TEXT NOT NULL, summary TEXT,
      started_at INTEGER NOT NULL, finished_at INTEGER, dispatched INTEGER, reported_status TEXT, notify_mode TEXT NOT NULL,
      UNIQUE(schedule_id, event_id)
    );
    CREATE INDEX IF NOT EXISTS schedule_runs_recent ON schedule_runs(schedule_id, started_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS schedule_runs_active ON schedule_runs(schedule_id) WHERE status = 'running';
    CREATE TRIGGER IF NOT EXISTS schedule_deleted AFTER DELETE ON schedules BEGIN
      DELETE FROM event_deliveries WHERE subscription_id = OLD.subscription_id;
      DELETE FROM project_event_subscriptions WHERE id = OLD.subscription_id;
    END;
    CREATE TRIGGER IF NOT EXISTS schedule_run_channel_deleted AFTER DELETE ON schedule_runs WHEN OLD.status = 'running' BEGIN
      DELETE FROM event_deliveries WHERE event_id = OLD.event_id AND subscription_id = (SELECT subscription_id FROM schedules WHERE id = OLD.schedule_id);
    END;
  `);
  const scheduleCols = db.prepare('PRAGMA table_info(schedules)').all() as { name: string }[];
  if (!scheduleCols.some(c => c.name === 'created_by')) {
    db.exec('ALTER TABLE schedules ADD COLUMN created_by TEXT');
  }
  if (!scheduleCols.some(c => c.name === 'pending_prompt')) {
    db.exec('ALTER TABLE schedules ADD COLUMN pending_prompt TEXT');
  }
  if (!scheduleCols.some(c => c.name === 'pending_triggered_by')) {
    db.exec('ALTER TABLE schedules ADD COLUMN pending_triggered_by TEXT');
  }
  const byId = db.prepare('SELECT * FROM schedules WHERE id = ?');
  const bySub = db.prepare('SELECT * FROM schedules WHERE subscription_id = ?');
  const list = db.prepare('SELECT * FROM schedules WHERE project_id = ? ORDER BY created_at, id');
  const subscribed = db.prepare("SELECT * FROM schedules WHERE enabled = 1 AND trigger_kind = 'event'");
  const queued = db.prepare("SELECT * FROM schedules WHERE pending_event_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM schedule_runs r WHERE r.schedule_id = schedules.id AND r.status = 'running')");
  const due = db.prepare('SELECT * FROM schedules WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at, id');
  const save = db.prepare(`INSERT INTO schedules (id, project_id, channel_id, name, enabled, trigger_kind, cron_expr, timezone, run_at, event_type, source_app, filter_json, prompt, overlap_policy, notify_mode, subscription_id, next_run_at, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET channel_id = excluded.channel_id, name = excluded.name, enabled = excluded.enabled, trigger_kind = excluded.trigger_kind,
      cron_expr = excluded.cron_expr, timezone = excluded.timezone, run_at = excluded.run_at, event_type = excluded.event_type, source_app = excluded.source_app,
      filter_json = excluded.filter_json, prompt = excluded.prompt, overlap_policy = excluded.overlap_policy, notify_mode = excluded.notify_mode,
      next_run_at = excluded.next_run_at, created_by = excluded.created_by, updated_at = excluded.updated_at`);
  const advance = db.prepare('UPDATE schedules SET next_run_at = ?, enabled = ? WHERE id = ?');
  const pending = db.prepare('UPDATE schedules SET pending_event_id = ?, pending_prompt = ?, pending_triggered_by = ? WHERE id = ?');
  const pauseSubsByChannel = db.prepare(`UPDATE project_event_subscriptions SET config = json_set(config, '$.enabled', json('false'))
    WHERE id IN (SELECT subscription_id FROM schedules WHERE channel_id = ? AND enabled = 1)`);
  const pauseByChannel = db.prepare(`UPDATE schedules SET enabled = 0, next_run_at = NULL, pending_event_id = NULL, pending_prompt = NULL, pending_triggered_by = NULL, updated_at = ?
    WHERE channel_id = ? AND enabled = 1`);
  const remove = db.prepare('DELETE FROM schedules WHERE id = ?');
  const knownRun = db.prepare('SELECT * FROM schedule_runs WHERE schedule_id = ? AND event_id = ?');
  const active = db.prepare("SELECT * FROM schedule_runs WHERE schedule_id = ? AND status = 'running'");
  const running = db.prepare("SELECT * FROM schedule_runs WHERE status = 'running'");
  const recent = db.prepare('SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?');
  const addRun = db.prepare('INSERT INTO schedule_runs (id, schedule_id, project_id, channel_id, event_id, trigger_kind, status, summary, started_at, finished_at, notify_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const reported = db.prepare("UPDATE schedule_runs SET reported_status = ?, summary = ? WHERE id = ? AND status = 'running'");
  const finish = db.prepare("UPDATE schedule_runs SET status = ?, summary = ?, finished_at = ? WHERE id = ? AND status = 'running'");
  const finishLast = db.prepare(`UPDATE schedules SET last_status = ? WHERE id = ? AND ? =
    (SELECT id FROM schedule_runs WHERE schedule_id = schedules.id ORDER BY started_at DESC, rowid DESC LIMIT 1)`);
  const chainEvent = db.prepare(`SELECT e.chain_id FROM schedule_runs r JOIN messages m ON m.id = r.dispatched JOIN events e ON e.id = r.event_id WHERE m.chain_id = ? LIMIT 1`);
  const lastRun = db.prepare('UPDATE schedules SET last_run_at = ?, last_status = ? WHERE id = ?');
  const dispatch = db.prepare(`UPDATE schedule_runs SET dispatched = ? WHERE event_id = ? AND status = 'running' AND dispatched IS NULL
    AND schedule_id = (SELECT id FROM schedules WHERE subscription_id = ?)`);
  const schedule = (row: unknown) => row ? scheduleRow.parse(row) : undefined;
  const run = (row: unknown) => row ? runRow.parse(row) : undefined;
  return {
    get: (id: string) => schedule(byId.get(id)),
    forSubscription: (id: string) => schedule(bySub.get(id)),
    list: (project: string) => list.all(project).map(row => scheduleRow.parse(row)),
    subscribed: () => subscribed.all().map(row => scheduleRow.parse(row)),
    queued: () => queued.all().map(row => scheduleRow.parse(row)),
    due: (now: number) => due.all(now).map(row => scheduleRow.parse(row)),
    save(config: ScheduleConfig, project: string, id: string, subscription: string, next: number | null, now: number, createdBy: string | null = null) {
      save.run(id, project, config.channel_id, config.name, Number(config.enabled), config.trigger_kind, config.cron_expr ?? null, config.timezone,
        typeof config.run_at === 'number' ? config.run_at : null, config.event_type ?? null, config.source_app ?? null,
        config.filter_json ? JSON.stringify(config.filter_json) : null, config.prompt, config.overlap_policy, config.notify_mode, subscription, next, createdBy, now, now);
      return scheduleRow.parse(byId.get(id));
    },
    advance: (id: string, next: number | null, enabled: boolean) => { advance.run(next, Number(enabled), id); },
    queue: (id: string, event: string | null, snapshot?: { prompt?: string | null; triggered_by?: string | null }) => {
      pending.run(
        event,
        event === null ? null : (snapshot?.prompt ?? null),
        event === null ? null : (snapshot?.triggered_by ?? null),
        id,
      );
    },
    pauseByChannel: (channelId: string, at: number) => {
      pauseSubsByChannel.run(channelId);
      return Number(pauseByChannel.run(at, channelId).changes);
    },
    remove: (id: string) => { remove.run(id); },
    knownRun: (id: string, event: string) => run(knownRun.get(id, event)),
    active: (id: string) => run(active.get(id)),
    running: () => running.all().map(row => runRow.parse(row)),
    recent: (id: string, limit: number) => recent.all(id, limit).map(row => runRow.parse(row)),
    addRun(schedule: Schedule, event: string, id: string, at: number, overlap: boolean) {
      const status = overlap ? 'skipped' : 'running';
      addRun.run(id, schedule.id, schedule.project_id, schedule.channel_id, event, schedule.trigger_kind, status,
        null, at, overlap ? at : null, schedule.notify_mode);
      lastRun.run(at, status, schedule.id);
    },
    report: (id: string, status: 'done' | 'failed', summary: string) => { reported.run(status, summary, id); },
    finish(run: ScheduleRun, status: 'done' | 'failed', summary: string, at: number) {
      if (!finish.run(status, summary, at, run.id).changes) return false;
      finishLast.run(status, run.schedule_id, run.id);
      return true;
    },
    eventChain: (chain: string) => z.object({ chain_id: z.string().nullable() }).optional().parse(chainEvent.get(chain))?.chain_id ?? chain,
    dispatch: (event: string, sub: string, message: number) => Boolean(dispatch.run(message, event, sub).changes),
  };
}
