// 事件总线（设计第 5.5 节）。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { CmdError } from '@octopus/catalog';
import { z } from 'zod';
import type { Register } from './index.ts';
import { agentAddress, locateAgent, RESTRICTED_TRIGGERER, resolveTurnActor, userAccountOf, userCaller } from './address.ts';
import type { Connector, Store } from './store.ts';

const connectorUpdate = z.strictObject({ name: z.string().min(1), version: z.string() });
const credentialRefreshFailed = z.strictObject({
  credential_id: z.string().min(1),
  credential_name: z.string().min(1),
  reason: z.string().min(1),
});
const remoteType = z.literal('connector.updated');
export const UI_VERSION_EVENT_PREFIX = 'ui.version.';
export const UI_CAPABILITY_EVENT_PREFIX = 'ui.capability.';
export const systemTypes = [
  'connector.updated', 'credential.refresh_failed', 'approval.resolved', 'worker.stopped', 'channel.stopped', 'agent.paused', 'agent.interrupted', 'schedule.fired',
  'ui.version.discarded', 'ui.version.published', 'ui.version.rolled_back', 'ui.version.reset', 'ui.version.deleted',
  'ui.capability.granted', 'ui.capability.denied', 'ui.capability.revoked', 'card.action_resolved',
] as const;
export type SystemEventType = typeof systemTypes[number];
const isUiSystemEvent = (type: string) => type.startsWith(UI_VERSION_EVENT_PREFIX) || type.startsWith(UI_CAPABILITY_EVENT_PREFIX);
export const systemEventPrefixes = new Set(systemTypes.filter(type => !isUiSystemEvent(type)).map(type => type.split('.')[0]));
export const isReservedSystemEvent = (type: string) => isUiSystemEvent(type) || systemEventPrefixes.has(type.split('.')[0]);
export const MAX_EVENT_DEPTH = 5;
export const EVENT_INGEST_KEY_ISSUE = 'event.ingest_key_issue';
export const eventName = z.string().max(160).regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/);
export const eventPattern = z.string().max(160).regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*\.(?:[a-z][a-z0-9_]*|\*)$/);
export const matchesEvent = (pattern: string, type: string) => pattern.endsWith('.*') ? type.startsWith(pattern.slice(0, -1)) : type === pattern;
export const SCHEDULE_SUBSCRIPTION_OWNER = 'daemon:schedule';
const eventPayload = z.record(z.string(), z.json());
// 先限制嵌套，再交给递归 JSON schema；WS 远端不能用深层 JSON 打断 daemon。
const inputPayload = z.unknown().refine(value => {
  const stack = [{ value, depth: 0 }];
  while (stack.length) {
    const item = stack.pop();
    if (!item) break;
    if (item.value !== null && typeof item.value === 'object') {
      if (item.depth >= 32) return false;
      for (const child of Object.values(item.value)) stack.push({ value: child, depth: item.depth + 1 });
    }
  }
  return true;
}).pipe(eventPayload.refine(value => Buffer.byteLength(JSON.stringify(value)) <= 8192));
const fields = {
  event_type: eventName, payload: inputPayload,
  dedupe_key: z.string().min(1).max(256).optional(), chain_id: z.uuid().optional(),
  depth: z.int().min(0).max(MAX_EVENT_DEPTH).optional(),
};
// actor_id 是外部平台上的操作人标识，仅用于按 users.external_ids 反查本地用户，不直接作为身份。
export const connectorEvent = z.strictObject({ ...fields, actor_id: z.string().trim().min(1).max(128).optional() });
export const connectorEventFrame = connectorEvent.extend({
  type: z.literal('event'),
  ack_id: z.string().min(1).max(128).optional(),
});
export type ConnectorEvent = z.infer<typeof connectorEvent>;
type Payload = z.infer<typeof eventPayload>;
const cursor = z.int().nonnegative();
const deliveryKey = z.object({ id: z.uuid(), subscription_id: z.string() });
type DeliveryKey = z.infer<typeof deliveryKey>;
const scope = z.object({ project: z.string().nullable(), channel: z.string().nullable() });
const source = z.object({ caller: z.string(), request_id: z.string().nullable(), cause_id: z.string().nullable() });
const eventRow = scope.extend({
  id: z.string(), type: eventName, cursor, ...source.shape, created_at: z.string(), payload: z.string(), node: z.string().nullable(), source_app: z.string().nullable(),
  dedupe_key: z.string().nullable(), chain_id: z.string().nullable(), depth: z.int(), triggered_by: z.string().nullable().default(null),
});
const subscription = z.object({ id: z.string(), type: eventPattern, cursor, service: z.string().nullable() });
const projectSubscription = z.object({
  project_id: z.string().min(1), channel_id: z.string().min(1), event_type: eventPattern,
  target_role: z.enum(['main', 'stream']), filter_json: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  prompt: z.string().min(1).max(4000).optional(), enabled: z.boolean().default(true),
  // 外部操作人未映射到本地用户时的处理：ignore（默认）不投递；restricted 以受限身份投递。
  unmapped_actor_policy: z.enum(['ignore', 'restricted']).default('ignore'),
});
const projectSub = projectSubscription.extend({ id: z.uuid(), cursor });
const savedProjectSub = z.object({ id: z.uuid(), cursor, config: z.string() });
const savedOwnedProjectSub = savedProjectSub.extend({ owner: z.string() });
const parseProjectSub = (row: unknown) => {
  const { config, ...saved } = savedProjectSub.parse(row);
  return projectSub.parse({ ...(JSON.parse(config) as Record<string, unknown>), ...saved });
};
const parseOwnedProjectSub = (row: unknown) => {
  const { config, owner, ...saved } = savedOwnedProjectSub.parse(row);
  return { ...projectSub.parse({ ...(JSON.parse(config) as Record<string, unknown>), ...saved }), owner };
};
const keyHash = (key: string) => createHash('sha256').update(key).digest('hex');

export function openEvents(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL,
      project TEXT,
      channel TEXT,
      caller TEXT NOT NULL,
      request_id TEXT,
      cause_id TEXT,
      created_at TEXT NOT NULL,
      payload TEXT NOT NULL,
      node TEXT, source_app TEXT, dedupe_key TEXT, chain_id TEXT, depth INTEGER NOT NULL DEFAULT 0, triggered_by TEXT
    );
    CREATE INDEX IF NOT EXISTS events_type_cursor ON events (type, cursor);
    CREATE TABLE IF NOT EXISTS event_subscriptions (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      type TEXT NOT NULL,
      cursor INTEGER NOT NULL,
      service TEXT
    );
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(events)').all().map(column => column.name));
  db.exec('BEGIN');
  try {
    for (const [name, definition] of Object.entries({ source_app: 'TEXT', dedupe_key: 'TEXT', chain_id: 'TEXT', depth: 'INTEGER NOT NULL DEFAULT 0', triggered_by: 'TEXT' })) {
      if (!columns.has(name)) db.exec(`ALTER TABLE events ADD COLUMN ${name} ${definition}`);
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS event_chain_depth ON events (chain_id, depth);
      CREATE UNIQUE INDEX IF NOT EXISTS event_dedupe ON events (COALESCE(source_app, ''), type, COALESCE(project, ''), COALESCE(channel, ''), dedupe_key) WHERE dedupe_key IS NOT NULL;
      CREATE TABLE IF NOT EXISTS project_event_subscriptions (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, cursor INTEGER NOT NULL, config TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS event_deliveries (
        event_id TEXT NOT NULL REFERENCES events(id), subscription_id TEXT NOT NULL,
        address TEXT, instruction TEXT, done INTEGER NOT NULL DEFAULT 0,
        posted INTEGER, dispatched INTEGER, triggered_by TEXT,
        PRIMARY KEY (event_id, subscription_id)
      );
      CREATE INDEX IF NOT EXISTS event_deliveries_stream ON event_deliveries (subscription_id, event_id);
      CREATE INDEX IF NOT EXISTS event_deliveries_pending ON event_deliveries (address) WHERE done = 0;
      CREATE TABLE IF NOT EXISTS event_ingest_keys (app TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE);
      CREATE TRIGGER IF NOT EXISTS event_ingest_app_deleted AFTER DELETE ON apps BEGIN
        DELETE FROM event_ingest_keys WHERE app = OLD.name;
        DELETE FROM event_deliveries WHERE event_id IN (SELECT id FROM events WHERE source_app = OLD.name);
      END;
      UPDATE project_event_subscriptions
        SET config = json_set(config, '$.target_role', 'main')
        WHERE json_valid(config) AND json_extract(config, '$.target_role') = 'chat';
      UPDATE project_event_subscriptions
        SET config = json_set(config, '$.unmapped_actor_policy', 'ignore')
        WHERE json_valid(config) AND json_extract(config, '$.unmapped_actor_policy') IS NULL;
      UPDATE event_deliveries
        SET address = 'main.' || substr(address, 6)
        WHERE done = 0 AND address LIKE 'chat.%';
    `);
    const deliveryCols = new Set(db.prepare('PRAGMA table_info(event_deliveries)').all().map(column => column.name));
    if (!deliveryCols.has('triggered_by')) db.exec('ALTER TABLE event_deliveries ADD COLUMN triggered_by TEXT');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const insertEvent = db.prepare('INSERT INTO events (id, type, project, channel, caller, request_id, cause_id, created_at, payload, node, source_app, dedupe_key, chain_id, depth, triggered_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING');
  const last = db.prepare('SELECT COALESCE(MAX(cursor), 0) AS cursor FROM events');
  const save = db.prepare('INSERT INTO event_subscriptions (id, owner, type, cursor, service) VALUES (?, ?, ?, ?, ?)');
  const list = db.prepare('SELECT id, type, cursor, service FROM event_subscriptions WHERE owner = ? ORDER BY id');
  const get = db.prepare('SELECT id, type, cursor, service FROM event_subscriptions WHERE id = ? AND owner = ?');
  const visibleToViewer = (alias: string, param: string) =>
    `(${param} IS NULL OR ${alias}type NOT LIKE 'ui.version.%' OR json_extract(${alias}payload, '$.user_id') = ${param})`;
  const read = db.prepare(`SELECT * FROM events WHERE type = ?1 AND node IS ?2 AND cursor > ?3 AND ${visibleToViewer('', '?4')} ORDER BY cursor LIMIT ?5`);
  const confirm = db.prepare('UPDATE event_subscriptions SET cursor = ? WHERE id = ? AND owner = ? AND cursor = ?');
  const remove = db.prepare('DELETE FROM event_subscriptions WHERE id = ? AND owner = ?');
  const removeApp = db.prepare('DELETE FROM event_subscriptions WHERE service = ?');
  const reserveDelivery = db.prepare('INSERT INTO event_deliveries (event_id, subscription_id, address, instruction, triggered_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING');
  const saveProject = db.prepare('INSERT INTO project_event_subscriptions (id, owner, cursor, config) VALUES (?, ?, ?, ?)');
  const listProject = db.prepare('SELECT id, owner, cursor, config FROM project_event_subscriptions WHERE owner != ?');
  const ownProject = db.prepare('SELECT id, cursor, config FROM project_event_subscriptions WHERE id = ? AND owner = ?');
  const listOwned = db.prepare('SELECT id, cursor, config FROM project_event_subscriptions WHERE owner = ? ORDER BY id');
  const removeProject = db.prepare('DELETE FROM project_event_subscriptions WHERE id = ? AND owner = ?');
  const updateProject = db.prepare('UPDATE project_event_subscriptions SET config = ? WHERE id = ? AND owner = ?');
  const forgetDeliveries = db.prepare('DELETE FROM event_deliveries WHERE subscription_id = ?');
  const markDone = db.prepare('UPDATE event_deliveries SET done = 1 WHERE address = ? AND event_id = ? AND subscription_id = ?');
  const getEvent = db.prepare('SELECT * FROM events WHERE id = ?');
  const deduped = db.prepare('SELECT id FROM events WHERE source_app IS ? AND type = ? AND project IS ? AND channel IS ? AND dedupe_key = ?');
  const deliveredChain = db.prepare(`SELECT 1 FROM event_deliveries d JOIN events e ON e.id = d.event_id
    WHERE d.address = ? AND e.chain_id = ? LIMIT 1`);
  const chainDepth = db.prepare('SELECT chain_id, depth FROM events WHERE chain_id = ? ORDER BY depth DESC LIMIT 1');
  const chain = db.prepare('SELECT 1 FROM events WHERE chain_id = ? AND depth = ? AND node IS NULL LIMIT 1');
  const hasChannelApps = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channel_apps'").get());
  const enabledInProject = (project: string, channel?: string) => `(e.source_app IS NULL OR EXISTS (
    SELECT 1 FROM project_apps p JOIN apps a ON a.name = p.app
    ${hasChannelApps ? `LEFT JOIN channel_apps o ON o.app = p.app AND o.channel = ${channel ?? 'NULL'}` : ''}
    WHERE p.project = ${project} AND p.app = e.source_app AND ${hasChannelApps ? 'COALESCE(o.enabled, p.enabled)' : 'p.enabled'} = 1 AND a.enabled = 1 AND (
      (a.connector = 'peer' AND e.node = a.name AND e.project = p.project) OR EXISTS (
        SELECT 1 FROM connectors c JOIN json_each(c.options_schema, '$.events') t ON t.value = e.type
        WHERE c.name = a.connector AND c.protocol = 'http'
      )
    )
  ))`;
  const globalEvents = db.prepare(`SELECT * FROM events WHERE cursor > ?1 AND project IS NULL AND ${visibleToViewer('', '?2')} ORDER BY cursor LIMIT ?3`);
  const projectEvents = db.prepare(`SELECT e.* FROM events e WHERE e.cursor > ?1 AND ${visibleToViewer('e.', '?5')} AND (
    (e.project = ?2
      AND (?3 IS NULL OR e.channel = ?3)
      AND (?6 IS NULL OR e.channel IS NULL OR e.channel IN (SELECT value FROM json_each(?6)))) OR
    (e.project IS NULL AND ${enabledInProject('?2', '?3')} AND EXISTS (
      SELECT 1 FROM event_deliveries d JOIN project_event_subscriptions s ON s.id = d.subscription_id
      WHERE d.event_id = e.id AND json_extract(s.config, '$.project_id') = ?2
      AND (?3 IS NULL OR json_extract(s.config, '$.channel_id') = ?3)
      AND (?6 IS NULL OR json_extract(s.config, '$.channel_id') IN (SELECT value FROM json_each(?6)))
    ))
  ) ORDER BY e.cursor LIMIT ?4`);
  const actions = db.prepare('SELECT posted, dispatched FROM event_deliveries WHERE event_id = ? AND subscription_id = ?');
  const savePost = db.prepare('UPDATE event_deliveries SET posted = ? WHERE event_id = ? AND subscription_id = ?');
  const saveDispatch = db.prepare('UPDATE event_deliveries SET dispatched = ? WHERE event_id = ? AND subscription_id = ?');
  const deliveryProject = "(SELECT json_extract(s.config, '$.project_id') FROM project_event_subscriptions s WHERE s.id = d.subscription_id)";
  const deliveryChannel = "(SELECT json_extract(s.config, '$.channel_id') FROM project_event_subscriptions s WHERE s.id = d.subscription_id)";
  const pendingRecipients = db.prepare(`SELECT DISTINCT d.address FROM event_deliveries d JOIN events e ON e.id = d.event_id
    WHERE d.address IS NOT NULL AND d.done = 0 AND ${enabledInProject(deliveryProject, deliveryChannel)}`);
  const pendingDeliveries = db.prepare(`SELECT e.*, d.subscription_id, d.instruction, d.posted, d.dispatched, d.triggered_by AS delivery_triggered_by FROM event_deliveries d JOIN events e ON e.id = d.event_id
    WHERE d.address = ? AND d.done = 0 AND ${enabledInProject(deliveryProject, deliveryChannel)}
    ORDER BY e.cursor, d.subscription_id LIMIT ?`);
  const streamEvents = db.prepare(`SELECT e.* FROM event_deliveries d JOIN events e ON e.id = d.event_id
    WHERE d.subscription_id = ?1 AND e.cursor > ?2 AND ${enabledInProject('?3', deliveryChannel)} AND ${visibleToViewer('e.', '?4')} ORDER BY e.cursor LIMIT ?5`);
  const ackProject = db.prepare('UPDATE project_event_subscriptions SET cursor = ? WHERE id = ?');
  const appsHasCredential = db.prepare('PRAGMA table_info(apps)').all().some(r => r.name === 'credential');
  const localProjectStmt = db.prepare(`SELECT e.* FROM events e WHERE e.node IS NULL AND e.cursor > ?2 AND (
    e.project = ?1 OR (e.project IS NULL AND e.type = 'connector.updated' AND EXISTS (
      SELECT 1 FROM project_apps p JOIN apps a ON a.name = p.app
      WHERE p.project = ?1 AND p.enabled = 1 AND a.enabled = 1 AND a.connector = json_extract(e.payload, '$.name')
    ))${appsHasCredential ? ` OR (e.project IS NULL AND e.type = 'credential.refresh_failed' AND EXISTS (
      SELECT 1 FROM project_apps p JOIN apps a ON a.name = p.app
      WHERE p.project = ?1 AND p.enabled = 1 AND a.enabled = 1 AND a.credential = json_extract(e.payload, '$.credential_id')
    ))` : ''}
  ) ORDER BY e.cursor LIMIT ?3`);
  const localTypesStmt = db.prepare('SELECT DISTINCT type FROM events WHERE project = ? AND node IS NULL ORDER BY type');
  const saveKey = db.prepare('INSERT INTO event_ingest_keys (app, hash) VALUES (?, ?) ON CONFLICT(app) DO UPDATE SET hash = excluded.hash');
  const findKey = db.prepare('SELECT app FROM event_ingest_keys WHERE hash = ?');
  const revokeKey = db.prepare('DELETE FROM event_ingest_keys WHERE app = ?');
  const hasKey = db.prepare('SELECT 1 FROM event_ingest_keys WHERE app = ?');

  function own(owner: string, id: string) {
    const row = get.get(id, owner);
    if (!row) throw new CmdError('NOT_FOUND', '订阅不存在');
    return subscription.parse(row);
  }

  const listeners = new Set<() => void>();
  // 在事务里时等它提交再通知；回滚了的，监听方重读时看不到。
  let wakeQueued = false;
  const published = () => {
    if (!listeners.size || wakeQueued) return;
    wakeQueued = true;
    queueMicrotask(() => { wakeQueued = false; for (const listener of listeners) listener(); });
  };
  const parsed = (row: unknown) => {
    const event = eventRow.parse(row);
    return { ...event, payload: eventPayload.parse(JSON.parse(event.payload)) };
  };
  function append(type: string, payload: Payload, context: {
    project?: string; channel?: string; source_app?: string; dedupe_key?: string; chain_id?: string; depth?: number; origin_node?: string;
    triggered_by?: string | null; origin: z.infer<typeof source>; at: string;
  }) {
    if (!db.isTransaction) throw new Error('事件须在事务内发布');
    const id = randomUUID();
    const { project, channel, source_app, dedupe_key, chain_id, depth, origin_node, triggered_by, origin, at } = context;
    if (dedupe_key !== undefined) {
      const previous = deduped.get(source_app ?? null, type, project ?? null, channel ?? null, dedupe_key);
      if (previous) return { id: z.object({ id: z.uuid() }).parse(previous).id, duplicate: true as const };
    }
    const inserted = insertEvent.run(id, type, project ?? null, channel ?? null, origin.caller, origin.request_id, origin.cause_id,
      at, JSON.stringify(payload), origin_node ?? null, source_app ?? null, dedupe_key ?? null, chain_id ?? id, depth ?? 0, triggered_by ?? null);
    if (!inserted.changes) throw new Error('事件写入冲突');
    published();
    return { id, duplicate: false as const, event: parsed(getEvent.get(id)) };
  }
  const position = () => z.object({ cursor }).parse(last.get()).cursor;
  let cachedProjectSubs: readonly ReturnType<typeof parseOwnedProjectSub>[] | null = null;
  const invalidateProjectSubscriptions = () => { cachedProjectSubs = null; };

  return {
    append,
    get: (id: string) => { const row = getEvent.get(id); return row ? parsed(row) : undefined; },
    exists: (id: string) => Boolean(getEvent.get(id)),
    connectorUpdated(value: z.infer<typeof connectorUpdate>, origin: z.infer<typeof source>, at: string) {
      return append('connector.updated', value, { origin, at }).id;
    },
    query: (project: string | null, channel: string | undefined, after: number, limit: number, viewer?: string, readableChannels?: readonly string[]) => (project === null
      ? globalEvents.all({ '1': after, '2': viewer ?? null, '3': limit })
      : projectEvents.all({
        '1': after, '2': project, '3': channel ?? null, '4': limit, '5': viewer ?? null,
        '6': readableChannels ? JSON.stringify(readableChannels) : null,
      })).map(parsed),
    projectSubscriptions: () => {
      if (cachedProjectSubs === null) {
        cachedProjectSubs = listProject.all(SCHEDULE_SUBSCRIPTION_OWNER).map(parseOwnedProjectSub);
      }
      return cachedProjectSubs;
    },
    invalidateProjectSubscriptions,
    ownProject: (owner: string, id: string) => { const row = ownProject.get(id, owner); return row && parseProjectSub(row); },
    listOwned: (owner: string) => listOwned.all(owner).map(parseProjectSub),
    subscribeProject(owner: string, config: z.input<typeof projectSubscription>) {
      const saved = projectSubscription.parse(config);
      const sub = { ...saved, id: randomUUID(), cursor: position() };
      saveProject.run(sub.id, owner, sub.cursor, JSON.stringify(saved));
      invalidateProjectSubscriptions();
      return sub;
    },
    updateProject(owner: string, id: string, config: z.input<typeof projectSubscription>) {
      const saved = projectSubscription.parse(config);
      updateProject.run(JSON.stringify(saved), id, owner);
      invalidateProjectSubscriptions();
    },
    removeProject(owner: string, id: string) {
      if (!removeProject.run(id, owner).changes) return false;
      forgetDeliveries.run(id);
      invalidateProjectSubscriptions();
      return true;
    },
    reserve(id: string, sub: string, address: string | null, instruction?: string, triggeredBy?: string | null) {
      const reserved = reserveDelivery.run(id, sub, address, instruction ?? null, triggeredBy ?? null).changes > 0;
      if (reserved && address) published();
      return reserved;
    },
    pendingRecipients: () => pendingRecipients.all().map(row => z.object({ address: z.string() }).parse(row).address),
    pending: (address: string, limit: number) => pendingDeliveries.all(address, limit).map(row => ({ ...parsed(row),
      ...z.object({ subscription_id: z.string(), instruction: z.string().nullable(), posted: z.number().nullable(), dispatched: z.number().nullable(), delivery_triggered_by: z.string().nullable() }).parse(row),
    })),
    actions(key: DeliveryKey) {
      const row = actions.get(key.id, key.subscription_id);
      return row ? z.object({ posted: z.number().nullable(), dispatched: z.number().nullable() }).parse(row) : undefined;
    },
    saveAction(key: DeliveryKey, action: 'posted' | 'dispatched', message: number) {
      if (!(action === 'posted' ? savePost : saveDispatch).run(message, key.id, key.subscription_id).changes) {
        throw new Error('事件投递已取消');
      }
    },
    done: (address: string, items: DeliveryKey[]) => {
      for (const item of items) markDone.run(address, item.id, item.subscription_id);
    },
    readProject: (sub: z.infer<typeof projectSub>, limit: number, viewer?: string) => streamEvents.all(sub.id, sub.cursor, sub.project_id, viewer ?? null, limit).map(parsed),
    ackProject: (id: string, next: number) => {
      ackProject.run(next, id);
      invalidateProjectSubscriptions();
    },
    deliveredChain: (address: string, chain: string) => Boolean(deliveredChain.get(address, chain)),
    context: (chains: string[]) => chains.flatMap(id => {
      const row = chainDepth.get(id);
      return row ? [z.object({ chain_id: z.uuid(), depth: z.int() }).parse(row)] : [];
    }).sort((a, b) => b.depth - a.depth)[0],
    hasParent: (id: string, depth: number) => Boolean(chain.get(id, depth)),
    issueKey(app: string) {
      const token = randomBytes(32).toString('base64url');
      saveKey.run(app, keyHash(token));
      return { app, token };
    },
    appForKey(token: string) {
      const row = findKey.get(keyHash(token));
      return row && z.object({ app: z.string() }).parse(row).app;
    },
    hasIngestKey: (app: string) => Boolean(hasKey.get(app)),
    revokeKey: (app: string) => { revokeKey.run(app); },
    onPublish(listener: () => void) {
      listeners.add(listener);
    },
    localProject(project: string, after: number, limit: number) {
      return localProjectStmt.all(project, after, limit).map(parsed);
    },
    localTypes(project: string) {
      return localTypesStmt.all(project).map(row => eventName.parse(row.type));
    },
    last: position,
    subscribe(owner: string, type: z.infer<typeof remoteType>) {
      const sub = { id: randomUUID(), type, cursor: position(), service: null };
      save.run(sub.id, owner, type, sub.cursor, null);
      return sub;
    },
    removeApp: (service: string) => { removeApp.run(service); },
    list: (owner: string) => list.all(owner).map(row => subscription.parse(row)),
    read(owner: string, id: string, limit: number) {
      const sub = own(owner, id);
      const events = read.all(sub.type, sub.service, sub.cursor, owner, limit).map(parsed);
      return { cursor: sub.cursor, events };
    },
    ack(owner: string, id: string, next: number) {
      const sub = own(owner, id);
      if (sub.cursor >= next) return sub;
      const [row] = read.all(sub.type, sub.service, sub.cursor, owner, 1);
      if (row?.cursor !== next) throw new CmdError('INVALID_ARGUMENTS', '请依序确认订阅中的事件');
      confirm.run(next, id, owner, sub.cursor);
      return { ...sub, cursor: next };
    },
    remove(owner: string, id: string) {
      const sub = own(owner, id);
      remove.run(id, owner);
      return sub;
    },
  };
}

export function eventApp(store: Store, name: string) {
  const app = store.getApp(name);
  const connector = app?.connector && store.getConnector(app.connector);
  return app?.enabled && connector && connector.protocol === 'http' && connector.options_schema.events?.length ? { app, connector } : undefined;
}

export function eventAppInProject(store: Store, app: string, project: string, type: string, channel?: string | null) {
  const bound = store.getApp(app);
  return store.appStates(project, channel).get(app) === true && (bound?.connector === 'peer' ||
    eventApp(store, app)?.connector.options_schema.events?.includes(type) === true);
}

export type BusEvent = NonNullable<Extract<ReturnType<Store['events']['append']>, { duplicate: false }>['event']>;
export type PendingEvent = ReturnType<Store['events']['pending']>[number];

export function distributeEvent(store: Store, event: BusEvent, triggered: (channel: string) => void, projects?: ReadonlySet<string>) {
  const subs = store.events.projectSubscriptions();
  if (!subs.length) return;
  const shown = new Set<string>();
  const channelCache = new Map<string, ReturnType<Store['getChannel']> | null>();
  const appAllowedInChannel = new Map<string, boolean>();
  let sourceAppChecked = false;
  let sourceAppEligible = false;
  const isUiVersionEvent = event.type.startsWith(UI_VERSION_EVENT_PREFIX);
  const eventUserId = isUiVersionEvent && typeof event.payload.user_id === 'string' ? event.payload.user_id : null;
  const canDeliverMain = event.source_app !== null || event.type === 'schedule.fired' || !isReservedSystemEvent(event.type);

  for (const sub of subs) {
    if (!sub.enabled || (projects && !projects.has(sub.project_id)) || (event.project !== null && sub.project_id !== event.project) || (event.channel !== null && sub.channel_id !== event.channel)) continue;
    if (!matchesEvent(sub.event_type, event.type)) continue;
    if (isUiVersionEvent && (!eventUserId || sub.owner !== eventUserId)) continue;
    if (sub.filter_json && Object.entries(sub.filter_json).some(([key, value]) => !Object.hasOwn(event.payload, key) || event.payload[key] !== value)) continue;
    if (sub.target_role !== 'stream' && !canDeliverMain) continue;
    if (event.source_app !== null && event.triggered_by === RESTRICTED_TRIGGERER && sub.unmapped_actor_policy !== 'restricted') continue;

    let ch = channelCache.get(sub.channel_id);
    if (ch === undefined) {
      ch = store.getChannel(sub.channel_id) ?? null;
      channelCache.set(sub.channel_id, ch);
    }
    if (!ch || ch.project !== sub.project_id || ch.archived_at !== null) continue;

    if (event.source_app !== null) {
      const scopeKey = `${sub.project_id}\0${sub.channel_id}`;
      let allowed = appAllowedInChannel.get(scopeKey);
      if (allowed === undefined) {
        if (!sourceAppChecked) {
          sourceAppChecked = true;
          const bound = store.getApp(event.source_app);
          sourceAppEligible = Boolean(
            bound?.connector === 'peer' ||
            (bound?.enabled && bound.connector && (() => {
              const connector = store.getConnector(bound.connector);
              return connector?.protocol === 'http' && connector.options_schema.events?.includes(event.type) === true;
            })()),
          );
        }
        allowed = sourceAppEligible && store.appStates(sub.project_id, sub.channel_id).get(event.source_app) === true;
        appAllowedInChannel.set(scopeKey, allowed);
      }
      if (!allowed) continue;
    }

    if (sub.target_role === 'stream') {
      store.events.reserve(event.id, sub.id, null);
    } else if (store.events.reserve(event.id, sub.id, agentAddress('main', sub.channel_id), sub.prompt, deliveryTriggerer(store, event, sub.owner)) && !shown.has(sub.channel_id)) {
      shown.add(sub.channel_id);
      triggered(sub.channel_id);
    }
  }
}

// 外部来源事件没有操作人时按订阅创建者的身份投递，创建者不可用则受限，不留空（空值按 owner 处理）。
function deliveryTriggerer(store: Store, event: BusEvent, subOwner: string) {
  if (event.source_app === null || event.triggered_by !== null) return event.triggered_by;
  const owner = store.getUserByCaller(subOwner);
  return owner?.status === 'active' ? owner.id : RESTRICTED_TRIGGERER;
}

// 优先按具体应用名反查 external_ids；仅当该连接器全局只有一个启用应用时才回退连接器名。
// 命中多条冲突映射或账号已停用时一律 fail-closed 返回 undefined（入站记为受限哨兵）。
export function externalActor(store: Store, connector: string, app: string, actorId: string) {
  const byApp = store.listUsersByExternalId(app, actorId);
  if (byApp.length > 1) {
    console.error('外部账号按应用映射存在多条冲突记录，已按未映射处理');
    return undefined;
  }
  if (byApp.length === 1) return byApp[0].status === 'active' ? byApp[0] : undefined;
  const enabledConnectorApps = store.listApps().filter(entry => entry.enabled && entry.connector === connector);
  if (enabledConnectorApps.length !== 1) return undefined;
  const byConnector = store.listUsersByExternalId(connector, actorId);
  if (byConnector.length > 1) {
    console.error('外部账号按连接器映射存在多条冲突记录，已按未映射处理');
    return undefined;
  }
  return byConnector[0]?.status === 'active' ? byConnector[0] : undefined;
}

export function emitConnectorEvent(store: Store, app: string, frame: ConnectorEvent, at: string) {
  const bound = eventApp(store, app);
  if (!bound || !bound.connector.options_schema.events?.includes(frame.event_type) ||
      !frame.event_type.startsWith(`${bound.connector.name}.`) || isReservedSystemEvent(frame.event_type)) {
    throw new CmdError('FORBIDDEN', '应用无权发布此事件类型');
  }
  const depth = frame.depth ?? 0;
  if (frame.chain_id === undefined ? depth !== 0 : depth < 1 || !store.events.hasParent(frame.chain_id, depth - 1)) {
    throw new CmdError('INVALID_ARGUMENTS', '事件链路或深度不合法');
  }
  const triggered_by = frame.actor_id === undefined ? undefined
    : (externalActor(store, bound.connector.name, app, frame.actor_id)?.id ?? RESTRICTED_TRIGGERER);
  return store.events.append(frame.event_type, frame.payload, {
    origin: { caller: `app:${app}`, request_id: null, cause_id: null }, at, source_app: app,
    dedupe_key: frame.dedupe_key, chain_id: frame.chain_id, depth, triggered_by,
  });
}

const defaultPayloadSchema = z.toJSONSchema(eventPayload);

export function connectorEventDetails(connector: Connector, name: string) {
  const def = connector.options_schema.event_defs?.find(entry => entry.name === name);
  return { ...(def?.description === undefined ? {} : { description: def.description }), payload_schema: def?.payload_schema ?? defaultPayloadSchema };
}

export function registerEventCmds(
  add: Register,
  store: Store,
  hooks?: {
    onEvent?: (event: BusEvent) => void;
    beforeProjectSubscribe?: (project: string, signal?: AbortSignal) => Promise<void> | void;
    triggeredByForCaller?: (caller: string) => string | null;
  },
) {
  add({
    name: 'event.emit', description: '发布本项目自定义事件。', risk: 'internal', roles: ['main', 'user'],
    schema: z.strictObject({ project: z.string().min(1).optional(), ...fields }),
    execute(args, { caller, request_id }) {
      const agent = locateAgent(store, caller);
      const project = args.project ?? agent?.project;
      if (!project || (agent && agent.project !== project) || !store.getProject(project)) throw new CmdError('FORBIDDEN', '无权发布此项目的事件');
      if (!agent && !store.isOwner(caller)) {
        if (!store.canUserSeeProject(caller, project) || store.getProject(project)?.kind === 'internal') {
          throw new CmdError('FORBIDDEN', '无权发布此项目的事件');
        }
        const actor = store.getUserByCaller(caller);
        if (!actor || actor.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
        const rule = store.matchRule(project, 'event.emit', null, {
          granteeType: 'member', userId: actor.id, channelId: null, app: 'event', isReadOnly: false, nowIso: new Date().toISOString(),
        });
        if (!rule) {
          throw new CmdError('PERMISSION_DENIED', '需要管理员授权后才能发布项目事件', { can_request: true });
        }
      }
      if (isReservedSystemEvent(args.event_type)) throw new CmdError('FORBIDDEN', '不能发布内置事件');
      const triggeredBy = agent
        ? (hooks?.triggeredByForCaller?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null)
        : (userAccountOf(caller) ?? null);
      return store.transaction(() => {
        if (args.chain_id ? !args.depth || !store.events.hasParent(args.chain_id, args.depth - 1) : args.depth) throw new CmdError('INVALID_ARGUMENTS', '事件链路或深度不合法');
        const result = store.events.append(args.event_type, args.payload, {
          project, dedupe_key: args.dedupe_key, chain_id: args.chain_id, depth: args.depth,
          triggered_by: triggeredBy,
          origin: { caller, request_id: request_id ?? null, cause_id: null }, at: new Date().toISOString(),
        });
        if (!result.duplicate) {
          hooks?.onEvent?.(result.event);
          distributeEvent(store, result.event, () => {});
        }
        return { id: result.id, duplicate: result.duplicate, origin_node: 'local' };
      });
    },
  });
  const id = z.uuid();
  add({
    name: 'event.types', description: '列出可订阅的本地事件类型与数据结构。',
    roles: ['user'], ownerOnly: true, risk: 'read', schema: z.strictObject({}),
    execute: () => ({ types: [...systemTypes.map(type => ({ type, schema: z.toJSONSchema(type === 'connector.updated' ? connectorUpdate : type === 'credential.refresh_failed' ? credentialRefreshFailed : eventPayload) })),
      ...store.listConnectors().flatMap(entry => (entry.options_schema.events ?? []).map(type => {
        const details = connectorEventDetails(entry, type);
        return { type, schema: details.payload_schema, ...details };
      }))] }),
  });
  add({
    name: 'event.subscribe', description: '创建本机或项目事件订阅，返回状态快照或项目订阅记录。',
    roles: ['user'], ownerOnly: true, risk: 'internal', schema: z.union([z.strictObject({ type: remoteType }), projectSubscription.strict()]),
    async execute(args, { caller, signal }) {
      if ('project_id' in args) {
        if (store.getChannel(args.channel_id)?.project !== args.project_id) throw new CmdError('NOT_FOUND', '项目下没有此频道');
        await hooks?.beforeProjectSubscribe?.(args.project_id, signal);
        return { subscription: store.events.subscribeProject(caller, args) };
      }
      const { type } = args;
      return store.transaction(() => ({
        subscription: store.events.subscribe(caller, type),
        snapshot: store.listConnectors().map(({ name, version }) => ({ name, version })),
      }));
    },
  });
  add({
    name: 'event.summary',
    description: '只读查看当前项目或频道的脱敏事件摘要（不含 payload、原始调用者与令牌，按当前轮次身份做项目/频道隔离）。',
    roles: ['main'], risk: 'read', noReplay: true,
    schema: z.strictObject({
      channel: z.string().min(1).optional(),
      after: cursor.default(0),
      limit: z.int().min(1).max(50).default(20),
    }),
    execute({ channel, after, limit }, { caller }) {
      const agent = locateAgent(store, caller);
      if (!agent) throw new CmdError('FORBIDDEN', '不能读取项目事件摘要');
      const project = store.getProject(agent.project);
      if (!project) throw new CmdError('FORBIDDEN', '不能读取项目事件摘要');
      if (channel !== undefined && store.getChannel(channel)?.project !== project.id) {
        throw new CmdError('NOT_FOUND', '项目下没有此频道');
      }
      const triggeredBy = hooks?.triggeredByForCaller?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null;
      const { isOwner, actor } = resolveTurnActor(store, triggeredBy);
      let viewer: string | undefined;
      let readableChannels: string[] | undefined;
      if (!isOwner) {
        if (!actor || actor.status !== 'active' || project.kind === 'internal') {
          throw new CmdError('FORBIDDEN', '无权查看该项目事件摘要');
        }
        viewer = userCaller(actor.account);
        if (channel !== undefined) {
          if (!store.canUserReadChannel(viewer, channel)) throw new CmdError('FORBIDDEN', '无权查看该频道事件摘要');
          readableChannels = [channel];
        } else {
          if (!store.canUserSeeProject(viewer, project.id)) {
            throw new CmdError('FORBIDDEN', '无权查看该项目事件摘要');
          }
          readableChannels = store.listChannels(project.id)
            .filter(c => store.canUserReadChannel(viewer!, c.id))
            .map(c => c.id);
        }
      }
      const visible = store.events.query(project.id, channel, after, limit, viewer, readableChannels);
      const events = visible.map(e => ({
        cursor: e.cursor,
        id: e.id,
        type: e.type,
        channel: e.channel,
        source_app: e.source_app,
        node: e.node,
        created_at: e.created_at,
      }));
      return {
        project: project.id,
        channel: channel ?? null,
        count: events.length,
        next_cursor: events.length ? events[events.length - 1].cursor : after,
        events,
      };
    },
  });
  add({
    name: 'event.list', description: '按项目、频道和游标查询事件。',
    roles: ['user'], ownerOnly: true, risk: 'read', schema: z.strictObject({ project_id: z.string().optional(), channel_id: z.string().optional(), after: cursor.default(0), limit: z.int().min(1).max(100).default(25) }),
    execute: ({ project_id, channel_id, after, limit }, { caller }) => {
      if (channel_id !== undefined && (project_id === undefined || store.getChannel(channel_id)?.project !== project_id)) {
        throw new CmdError('NOT_FOUND', '项目下没有此频道');
      }
      return { events: store.events.query(project_id ?? null, channel_id, after, limit, caller),
        ...(project_id === undefined ? { subscriptions: store.events.list(caller) } : {}) };
    },
  });
  add({
    name: 'event.subscriptions', description: '列出自己的事件订阅和确认游标。',
    roles: ['user'], ownerOnly: true, risk: 'read', schema: z.strictObject({}),
    execute: (_args, { caller }) => ({ subscriptions: [...store.events.list(caller), ...store.events.listOwned(caller)] }),
  });
  add({
    name: 'event.read', description: '从已确认游标后读取本地事件。',
    roles: ['user'], ownerOnly: true, risk: 'read', schema: z.strictObject({ id, limit: z.int().min(1).max(100).default(25) }),
    execute: ({ id, limit }, { caller }) => {
      const sub = store.events.ownProject(caller, id);
      return sub ? { cursor: sub.cursor, events: store.events.readProject(sub, limit, caller) } : store.events.read(caller, id, limit);
    },
  });
  add({
    name: 'event.ack', description: '依序确认订阅的下一条事件。',
    roles: ['user'], ownerOnly: true, risk: 'internal', schema: z.strictObject({ id, cursor }),
    execute: ({ id, cursor }, { caller }) => store.transaction(() => {
      const sub = store.events.ownProject(caller, id);
      if (!sub) return { subscription: store.events.ack(caller, id, cursor) };
      if (cursor <= sub.cursor) return { subscription: sub };
      const next = store.events.readProject(sub, 1, caller)[0];
      if (next?.cursor !== cursor) throw new CmdError('INVALID_ARGUMENTS', '请依序确认订阅中的事件');
      store.events.ackProject(id, cursor);
      return { subscription: { ...sub, cursor } };
    }),
  });
  add({
    name: 'event.unsubscribe', description: '取消自己的本地事件订阅。',
    roles: ['user'], ownerOnly: true, risk: 'internal', schema: z.strictObject({ id }),
    execute: ({ id }, { caller }) => {
      if (store.transaction(() => store.events.removeProject(caller, id))) return { id };
      store.events.remove(caller, id);
      return { id };
    },
  });
  add({
    name: EVENT_INGEST_KEY_ISSUE, description: '为可发布事件的应用签发新入站令牌，原令牌随即失效。',
    roles: ['user'], ownerOnly: true, risk: 'internal', schema: z.strictObject({ app: z.string().min(1) }),
    execute: ({ app }) => {
      if (!eventApp(store, app)) throw new CmdError('NOT_FOUND', '应用未启用事件发布');
      return store.events.issueKey(app);
    },
  });
  add({
    name: 'event.ingest_key_revoke', description: '吊销应用的事件入站令牌。',
    roles: ['user'], ownerOnly: true, risk: 'internal', schema: z.strictObject({ app: z.string().min(1) }),
    execute: ({ app }) => { store.events.revokeKey(app); return { app }; },
  });
}
