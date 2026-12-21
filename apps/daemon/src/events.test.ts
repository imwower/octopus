import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { CmdError } from '@octopus/catalog';
import { distributeEvent, emitConnectorEvent, isReservedSystemEvent, openEvents } from './events.ts';
import { openStore } from './store.ts';

test('旧事件表原位升级，保留已确认游标，不重新投递旧事件', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE apps (name TEXT PRIMARY KEY, connector TEXT, enabled INTEGER);
    CREATE TABLE project_apps (project TEXT, app TEXT, enabled INTEGER);
    CREATE TABLE connectors (name TEXT PRIMARY KEY, options_schema TEXT, protocol TEXT);
    CREATE TABLE events (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, type TEXT NOT NULL,
      project TEXT, channel TEXT, caller TEXT NOT NULL, request_id TEXT, cause_id TEXT,
      created_at TEXT NOT NULL, payload TEXT NOT NULL, node TEXT
    );
    CREATE TABLE event_subscriptions (id TEXT PRIMARY KEY, owner TEXT NOT NULL, type TEXT NOT NULL, cursor INTEGER NOT NULL, service TEXT);
    INSERT INTO events (id, type, caller, created_at, payload) VALUES
      ('00000000-0000-4000-8000-000000000001', 'connector.updated', 'user:admin', '2026-12-05T00:00:00.000Z', '{"name":"shop","version":"1"}'),
      ('00000000-0000-4000-8000-000000000002', 'connector.updated', 'user:admin', '2026-12-05T00:00:01.000Z', '{"name":"shop","version":"2"}');
    INSERT INTO event_subscriptions VALUES ('original', 'user:admin', 'connector.updated', 1, NULL);
  `);
  openEvents(db);
  const events = openEvents(db);
  const page = events.read('user:admin', 'original', 10);
  assert.equal(page.cursor, 1);
  assert.deepEqual(page.events.map(({ cursor, payload, depth }) => ({ cursor, payload, depth })), [
    { cursor: 2, payload: { name: 'shop', version: '2' }, depth: 0 },
  ]);
  assert.deepEqual(events.pendingRecipients(), []);
});

test('P1-4：系统事件保留仅拦 ui.version.*，不误杀名为 ui 的 HTTP 连接器发射 ui.changed', t => {
  assert.equal(isReservedSystemEvent('ui.changed'), false);
  assert.equal(isReservedSystemEvent('ui.version.discarded'), true);
  assert.equal(isReservedSystemEvent('ui.version.custom'), true);
  assert.equal(isReservedSystemEvent('ui.capability.granted'), true);
  assert.equal(isReservedSystemEvent('ui.capability.custom'), true);
  assert.equal(isReservedSystemEvent('approval.resolved'), true);

  const store = openStore(':memory:');
  t.after(() => store.close());
  const now = '2026-12-06T00:00:00.000Z';
  store.addConnector({
    name: 'ui',
    protocol: 'http',
    spec: 'http://127.0.0.1:9999/openapi.json',
    options_schema: { auth: { mode: 'none' }, fields: [], events: ['ui.changed', 'ui.version.discarded'] },
    version: '1.0.0',
    description: '外部 UI 连接器',
    created_at: now,
    updated_at: now,
    read_at: now,
  });
  store.addApp({
    name: 'ui-app',
    kind: 'connector',
    connector: 'ui',
    credential: null,
    config: {},
    created_at: now,
    updated_at: now,
  });

  const allowed = store.transaction(() => emitConnectorEvent(store, 'ui-app', {
    event_type: 'ui.changed',
    payload: { panel: 'sidebar' },
  }, now));
  assert.equal(allowed.duplicate, false);
  assert.equal(allowed.event.type, 'ui.changed');

  assert.throws(
    () => store.transaction(() => emitConnectorEvent(store, 'ui-app', {
      event_type: 'ui.version.discarded',
      payload: { user_id: 'user:alice' },
    }, now)),
    (err: unknown) => err instanceof CmdError && err.code === 'FORBIDDEN',
  );
});

test('项目事件订阅内存缓存：增改删及删频道/删项目后立即失效', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const now = '2026-12-07T00:00:00.000Z';
  store.addProject({ id: 'p1', name: 'p1', kind: 'user', auto_run: false, created_at: now });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'c1', created_at: now });
  store.addChannel({ id: 'ch2', project: 'p1', name: 'c2', created_at: now });

  const emitAndCollect = (type: string) => {
    const hit: string[] = [];
    store.transaction(() => {
      const res = store.events.append(type, { ok: true }, {
        project: 'p1', origin: { caller: 'user:u1', request_id: null, cause_id: null }, at: now,
      });
      if (!res.duplicate) distributeEvent(store, res.event, ch => hit.push(ch));
    });
    return hit;
  };

  // 初始缓存为空
  assert.deepEqual(emitAndCollect('custom.ping'), []);

  // subscribeProject 后立即生效
  const sub1 = store.events.subscribeProject('user:u1', {
    project_id: 'p1', channel_id: 'ch1', event_type: 'custom.*', target_role: 'main', enabled: true,
  });
  assert.deepEqual(emitAndCollect('custom.ping'), ['ch1']);

  // updateProject 禁用后立即生效
  store.events.updateProject('user:u1', sub1.id, {
    project_id: 'p1', channel_id: 'ch1', event_type: 'custom.*', target_role: 'main', enabled: false,
  });
  assert.deepEqual(emitAndCollect('custom.ping'), []);

  // 重新启用并新增 ch2 订阅
  store.events.updateProject('user:u1', sub1.id, {
    project_id: 'p1', channel_id: 'ch1', event_type: 'custom.*', target_role: 'main', enabled: true,
  });
  const sub2 = store.events.subscribeProject('user:u1', {
    project_id: 'p1', channel_id: 'ch2', event_type: 'custom.*', target_role: 'main', enabled: true,
  });
  assert.deepEqual(emitAndCollect('custom.ping').sort(), ['ch1', 'ch2']);

  // removeProject 立即失效
  assert.equal(store.events.removeProject('user:u1', sub1.id), true);
  assert.deepEqual(emitAndCollect('custom.ping'), ['ch2']);

  // 归档 ch2 后，事件分发跳过已归档频道
  store.updateChannel('ch2', { archived_at: Date.now() });
  assert.deepEqual(emitAndCollect('custom.ping'), []);
  store.updateChannel('ch2', { archived_at: null });
  assert.deepEqual(emitAndCollect('custom.ping'), ['ch2']);

  // deleteChannel 立即失效
  store.deleteChannel('ch2');
  assert.equal(store.events.projectSubscriptions().some(s => s.id === sub2.id), false);
  assert.deepEqual(emitAndCollect('custom.ping'), []);
});

test('启动幂等迁移：旧库 project_event_subscriptions(chat) 与待投递 chat.<ch>.local 自动迁往 main', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE apps (name TEXT PRIMARY KEY, connector TEXT, enabled INTEGER);
    CREATE TABLE project_apps (project TEXT, app TEXT, enabled INTEGER);
    CREATE TABLE connectors (name TEXT PRIMARY KEY, options_schema TEXT, protocol TEXT);
  `);
  // 先初始化一次建表，再写入旧版 chat 订阅与待投递记录
  openEvents(db);
  db.exec(`
    INSERT INTO events (id, type, project, channel, caller, created_at, payload, depth)
    VALUES ('00000000-0000-4000-8000-000000000011', 'custom.ping', 'p1', 'ch1', 'user:u1', '2026-12-07T00:00:00.000Z', '{}', 0);
    INSERT INTO project_event_subscriptions (id, owner, cursor, config)
    VALUES ('00000000-0000-4000-8000-000000000022', 'user:u1', 0,
      '{"project_id":"p1","channel_id":"ch1","event_type":"custom.*","target_role":"chat","enabled":true}');
    INSERT INTO event_deliveries (event_id, subscription_id, address, instruction, done)
    VALUES ('00000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000022', 'chat.ch1.local', '执行检查', 0);
  `);
  // 重复打开两次验证幂等
  openEvents(db);
  const events = openEvents(db);
  const subs = events.listOwned('user:u1');
  assert.equal(subs.length, 1);
  assert.equal(subs[0].target_role, 'main');
  assert.deepEqual(events.pendingRecipients(), ['main.ch1.local']);
  const pending = events.pending('main.ch1.local', 10);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].instruction, '执行检查');
});
