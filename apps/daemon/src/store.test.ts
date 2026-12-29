import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openCredentialSecrets } from './credential.ts';
import { openStore } from './store.ts';

function dbPath(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'octopus.sqlite');
}

test('宿主会话记录：按 Agent、按提供商整批删除', t => {
  const store = openStore(dbPath(t));
  t.after(() => store.close());
  const sessions = store.providerSessions;
  sessions.set('a.c1', 'codex', 's1', 'thr_1');
  sessions.set('a.c1', 'agy', 's1', 'acp_1');
  sessions.set('b.c1', 'codex', 's2', 'thr_2');
  assert.deepEqual(sessions.get('a.c1', 'codex'), { session_id: 's1', external_id: 'thr_1' });
  assert.deepEqual(sessions.listByAgent('a.c1').map(r => r.provider_id), ['agy', 'codex']);
  sessions.deleteByProvider('codex');
  assert.equal(sessions.get('a.c1', 'codex'), null);
  assert.equal(sessions.get('b.c1', 'codex'), null);
  assert.ok(sessions.get('a.c1', 'agy'));
  sessions.deleteByAgent('a.c1');
  assert.deepEqual(sessions.listByAgent('a.c1'), []);
});





test('connector_app_v1 使用新表，旧库打开失败且保留原结构', t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-schema-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fresh.sqlite');
  openStore(file).close();
  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, 'connector_app_v1');
  const columns = (table: string) => db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
  assert.deepEqual(columns('connectors'), ['name', 'protocol', 'spec', 'options_schema', 'version', 'description', 'created_at', 'updated_at', 'read_at']);
  assert.deepEqual(columns('connector_cmds'), ['name', 'connector', 'description', 'input_schema', 'op', 'read_only', 'supported', 'canvas_readable', 'timeout_ms']);
  assert.deepEqual(columns('apps'), ['name', 'kind', 'connector', 'credential', 'config', 'description', 'enabled', 'created_at', 'updated_at']);
  assert.deepEqual(columns('credentials'), ['id', 'name', 'type', 'fields', 'version', 'has_secret', 'header_names', 'status', 'created_at', 'updated_at', 'last_used_at', 'refresh_status', 'refresh_error', 'token_expires_at', 'refreshed_at']);
  assert.deepEqual(columns('app_cmds'), ['app', 'cmd', 'enabled']);
  assert.deepEqual(columns('project_apps'), ['project', 'app', 'enabled', 'options_json']);
  assert.deepEqual(columns('channel_apps'), ['channel', 'app', 'enabled']);
  const old = join(dir, 'old.sqlite');
  const legacy = new DatabaseSync(old);
  legacy.exec('CREATE TABLE extensions (name TEXT PRIMARY KEY)');
  legacy.close();
  assert.throws(() => openStore(old), /不兼容.*connector_app_v1/);
  const reopened = new DatabaseSync(old, { readOnly: true });
  assert.deepEqual(reopened.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name), ['extensions']);
  reopened.close();
});


test('磁盘库使用 WAL，只读连接能看见写入且最后一个连接关闭后清理边车', t => {
  const file = dbPath(t);
  const store = openStore(file);
  try {
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(reader.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
      assert.equal(existsSync(`${file}-wal`), true);
      store.providerSessions.set('a.c1', 'agy', 's1', 'external');
      assert.equal(reader.prepare('SELECT external_id FROM agent_provider_sessions').get()?.external_id, 'external');
    } finally {
      reader.close();
    }
  } finally {
    store.close();
  }
  assert.equal(existsSync(`${file}-wal`), false);
  assert.equal(existsSync(`${file}-shm`), false);
});

test('性能索引、EXPLAIN QUERY PLAN、去冗余索引与 replay 列表投影剔除', t => {
  const file = dbPath(t);
  const store = openStore(file);
  t.after(() => store.close());

  const now = '2026-12-07T00:00:00.000Z';
  store.addProject({ id: 'p1', name: 'p1', kind: 'user', auto_run: false, created_at: now });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'general', created_at: now });
  store.setProjectApps('p1', ['browser', 'fetch', 'ui']);
  store.setDisabledApps('p1', ['fetch']);
  store.setChannelApps('ch1', { browser: false });
  store.insert({
    project: 'p1', channel: 'ch1', from: 'main.ch1.local', to: 'daemon', kind: 'call',
    body: JSON.stringify({ arguments: { id: '1' } }), status: 'done', request_id: 'req_replay_1',
    chain_id: 'c1', hops: 1, created_at: now, cmd: 'ext.read', state: 'result',
    authorization: 'rule', outcome: 'succeeded', finished_at: now, replay: '{"secret":"big-replay"}', origin: 'main',
  });
  store.insert({
    project: 'p1', channel: 'ch1', from: 'user:u1', to: 'chat.ch1.local', kind: 'message',
    body: 'hello', status: 'queued', request_id: null, chain_id: 'c1', hops: 0, created_at: now, origin: 'user',
  });

  // 列表与范围查询不投影 replay，仅 findCall 读取 replay
  const listed = store.search({ project: 'p1' }, { kind: 'call' }, { limit: 10, offset: 0, order: 'asc' }).rows;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].replay, null);
  assert.equal(store.get(listed[0].id)?.replay, null);
  assert.equal(store.chain('c1').find(r => r.id === listed[0].id)?.replay, null);
  assert.equal(store.findCall('main.ch1.local', 'ext.read', 'req_replay_1')?.replay, '{"secret":"big-replay"}');

  // 批量读取与单项读取等价
  assert.deepEqual(store.allChannelApps().get('ch1'), store.channelApps('ch1'));
  assert.equal(store.inboxCounts().get('chat.ch1.local'), 1);
  assert.ok(store.allProjectApps().get('p1')?.disabled.includes('fetch'));

  // 核验索引与 EXPLAIN QUERY PLAN（老库存在冗余 messages_project 时重开自动删除）
  const raw = new DatabaseSync(file);
  t.after(() => raw.close());
  raw.exec('CREATE INDEX IF NOT EXISTS messages_project ON messages (project, channel)');
  const reopened = openStore(file);
  reopened.close();

  const indexNames = new Set(
    raw.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name IS NOT NULL").all().map(r => String(r.name)),
  );
  assert.equal(indexNames.has('messages_project'), false, '冗余索引 messages_project 应已删除');
  assert.equal(indexNames.has('messages_approval_decide'), true);
  assert.equal(indexNames.has('messages_project_id'), true);
  assert.equal(indexNames.has('messages_timeline_unread'), true);
  assert.equal(indexNames.has('messages_active_inbox'), true);
  assert.equal(indexNames.has('agent_turns_address_started'), true);

  const plan = (sql: string) => raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(r => String(r.detail)).join('\n');
  assert.match(
    plan(`SELECT 1 FROM messages d WHERE d.project = 'p1' AND d.kind = 'call' AND d.cmd = 'approval.decide' AND d.outcome = 'succeeded'`),
    /messages_approval_decide/,
  );
  const projPlan = plan(`SELECT id FROM messages WHERE project = 'p1' ORDER BY id DESC LIMIT 50`);
  assert.match(projPlan, /messages_project_id/);
  assert.doesNotMatch(projPlan, /USE TEMP B-TREE FOR ORDER BY/);
  assert.match(
    plan(`SELECT m.channel, COUNT(*) FROM messages m LEFT JOIN channel_reads r ON r.reader = 'u1' AND r.channel = m.channel WHERE m.channel IS NOT NULL AND (m.kind = 'report' OR (m.kind = 'message' AND m.hops = 0)) AND m."from" <> 'u1' AND m.id > COALESCE(r.last_read, 0) GROUP BY m.channel`),
    /messages_timeline_unread/,
  );
  assert.match(
    plan(`SELECT "to", MAX(CASE WHEN origin = 'user' THEN 1 ELSE 0 END) FROM messages WHERE kind IN ('message', 'report') AND status IN ('queued', 'claimed') GROUP BY "to"`),
    /messages_active_inbox/,
  );
  assert.match(
    plan(`SELECT "to", COUNT(*) FROM messages WHERE kind IN ('message', 'report') AND status IN ('queued', 'claimed') AND status = 'queued' GROUP BY "to"`),
    /messages_active_inbox/,
  );
  assert.match(
    plan(`SELECT * FROM agent_turns WHERE address IN ('chat.ch1.local') AND started_at >= '2026-01-01' ORDER BY id`),
    /agent_turns_address_started/,
  );
});

test('ui_user_prefs：active_preset_id 跨重启持久化、按 user_id 隔离，并在发布/回滚/草稿切换/重置时自动对齐', t => {
  const dir = mkdtempSync(join(tmpdir(), 'octo-store-preset-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'octopus.sqlite');

  const alice = 'user:alice';
  const bob = 'user:bob';
  const specWithPresets = {
    version: 1,
    theme: { mode: 'light', accent: '#111111' },
    presets: [
      { id: 'night', label: '夜间', theme: { mode: 'dark', accent: '#38bdf8' } },
      { id: 'compact', label: '紧凑', layout: { sidebar_collapsed: true } },
    ],
  };
  const specOnlyNight = {
    version: 1,
    theme: { mode: 'light' },
    presets: [{ id: 'night', label: '夜间', theme: { mode: 'dark' } }],
  };
  const specNoPresets = { version: 1, theme: { mode: 'light' } };

  const store1 = openStore(file);
  // 无 spec 时不能设置非空 preset_id
  assert.equal(store1.setActiveUiPreset(alice, 'night'), null);
  assert.equal(store1.getUiState(alice).active_preset_id, null);

  // 草稿定义 presets -> 启用 night 并验证持久化与用户隔离
  const d1 = store1.saveUiDraft(alice, { title: 'v1', summary: '含预设', spec: specWithPresets, createdBy: alice });
  const applied = store1.setActiveUiPreset(alice, 'night');
  assert.ok(applied);
  assert.equal(applied.active_preset_id, 'night');
  assert.equal(store1.getUiState(bob).active_preset_id, null, '不同用户的预设状态严格隔离');

  // 发布后新 active 仍含 night -> 保持激活；关闭并重开 SQLite 后依然存在
  const v1 = store1.publishUiDraft(alice, d1.id);
  assert.ok(v1);
  assert.equal(store1.getUiState(alice).active_preset_id, 'night');
  store1.close();

  const store2 = openStore(file);
  t.after(() => store2.close());
  assert.equal(store2.getUiState(alice).active_preset_id, 'night', '重开 SQLite 后 active_preset_id 持久化保留');

  // 切换到 compact，再保存仅含 night 的草稿 -> compact 自动清空为 null
  assert.equal(store2.setActiveUiPreset(alice, 'compact')?.active_preset_id, 'compact');
  const d2 = store2.saveUiDraft(alice, { title: 'v2', summary: '移除 compact', spec: specOnlyNight, createdBy: alice });
  assert.equal(store2.getUiState(alice).active_preset_id, null, '新草稿不再定义 compact 时自动清空');

  // 在 d2 上启用 night -> 发布为 v2 -> 保存无预设的 d3 -> 发布为 v3 -> 回滚回 v2 / 重置默认
  assert.equal(store2.setActiveUiPreset(alice, 'night')?.active_preset_id, 'night');
  const v2 = store2.publishUiDraft(alice, d2.id)!;
  assert.equal(store2.getUiState(alice).active_preset_id, 'night');

  const d3 = store2.saveUiDraft(alice, { title: 'v3', summary: '无预设', spec: specNoPresets, createdBy: alice });
  assert.equal(store2.getUiState(alice).active_preset_id, null);
  store2.publishUiDraft(alice, d3.id);

  // 回滚到 v2 后可再次激活 night；再回滚到 v3（无预设）自动清空
  assert.ok(store2.rollbackUiVersion(alice, v2.id)?.changed);
  assert.equal(store2.setActiveUiPreset(alice, 'night')?.active_preset_id, 'night');
  assert.equal(store2.setActiveUiPreset(alice, null)?.active_preset_id, null, '传 null 恢复基础配置');
  assert.equal(store2.setActiveUiPreset(alice, 'night')?.active_preset_id, 'night');

  // resetUiDefault 清空 active_preset_id
  store2.resetUiDefault(alice);
  assert.equal(store2.getUiState(alice).active_preset_id, null);
});

test('credentials 刷新列幂等迁移与版本守卫写入', t => {
  const file = dbPath(t);
  // 模拟旧库：schema_version 已为 connector_app_v1，但 credentials 表缺少 4 个自动刷新列
  const initial = openStore(file);
  initial.close();
  const raw = new DatabaseSync(file);
  raw.exec(`
    DROP TABLE credentials;
    CREATE TABLE credentials (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, type TEXT NOT NULL, fields TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1, has_secret INTEGER NOT NULL DEFAULT 0,
      header_names TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_used_at INTEGER
    );
    INSERT INTO credentials (id, name, type, fields, version, has_secret, header_names, status, created_at, updated_at, last_used_at)
    VALUES ('crd_legacy', 'legacy_tok', 'token', '{}', 1, 1, '[]', 'ok', 1765500000000, 1765500000000, NULL);
  `);
  raw.close();

  // 第一次打开自动补列，第二次打开幂等通过
  const s1 = openStore(file);
  const legacy = s1.getCredential('crd_legacy');
  assert.ok(legacy);
  assert.equal(legacy.refresh_status, null);
  assert.equal(legacy.refresh_error, null);
  assert.equal(legacy.token_expires_at, null);
  assert.equal(legacy.refreshed_at, null);
  s1.close();

  const store = openStore(file);
  t.after(() => store.close());

  const at = '2026-12-15T01:00:00.000Z';
  const exp = '2026-12-15T02:00:00.000Z';
  store.addCredential({
    id: 'crd_auto', name: 'auto_tok', type: 'token',
    fields: { refresh: { mode: 'oauth2', url: 'https://auth.example.com/token', client_id: 'cid' } },
    version: 1, has_secret: true, header_names: [], status: 'unchecked',
    created_at: at, updated_at: at, last_used_at: null,
    refresh_status: 'ok', refresh_error: null, token_expires_at: exp, refreshed_at: at,
  });

  // updateCredentialRefreshState 命中版本时更新 4 列，不递增 version 也不修改 updated_at
  const exp2 = '2026-12-15T03:00:00.000Z';
  const ref2 = '2026-12-15T02:00:00.000Z';
  assert.equal(store.updateCredentialRefreshState('crd_auto', 1, {
    refresh_status: 'failed',
    refresh_error: '刷新令牌已失效，请编辑更新。',
    token_expires_at: exp2,
    refreshed_at: ref2,
  }), true);
  const afterRefresh = store.getCredential('crd_auto')!;
  assert.equal(afterRefresh.version, 1);
  assert.equal(afterRefresh.updated_at, at);
  assert.equal(afterRefresh.refresh_status, 'failed');
  assert.equal(afterRefresh.refresh_error, '刷新令牌已失效，请编辑更新。');
  assert.equal(afterRefresh.token_expires_at, exp2);
  assert.equal(afterRefresh.refreshed_at, ref2);

  // 版本不匹配时不写入且返回 false
  assert.equal(store.updateCredentialRefreshState('crd_auto', 2, {
    refresh_status: 'ok',
    refresh_error: null,
    token_expires_at: null,
    refreshed_at: null,
  }), false);
  assert.equal(store.getCredential('crd_auto')?.refresh_status, 'failed');

  // updateCredential 保留 token_expires_at / refreshed_at 为 ISO 字符串（不被 Date.parse 成整数）
  const at2 = '2026-12-15T04:00:00.000Z';
  store.updateCredential('crd_auto', {
    version: 2,
    status: 'unchecked',
    refresh_status: 'ok',
    refresh_error: null,
    token_expires_at: exp2,
    refreshed_at: at2,
    updated_at: at2,
  });
  const v2 = store.getCredential('crd_auto')!;
  assert.equal(v2.version, 2);
  assert.equal(v2.token_expires_at, exp2);
  assert.equal(v2.refreshed_at, at2);

  // updateCredentialStatusIfVersion 拒绝陈旧版本覆盖，接受当前版本
  assert.equal(store.updateCredentialStatusIfVersion('crd_auto', 1, { status: 'down' }), false);
  assert.equal(store.getCredential('crd_auto')?.status, 'unchecked');
  assert.equal(store.updateCredentialStatusIfVersion('crd_auto', 2, { status: 'ok', last_used_at: at2 }), true);
  assert.equal(store.getCredential('crd_auto')?.status, 'ok');
  assert.equal(store.getCredential('crd_auto')?.last_used_at, at2);
});

test('内容寻址产物引用计数：跨频道/跨项目共享同一 file 时删频道/删项目不误标磁盘删除', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const at = '2026-12-18T00:00:00.000Z';
  store.addProject({ id: 'p1', name: 'p1', kind: 'user', auto_run: false, created_at: at });
  store.addProject({ id: 'p2', name: 'p2', kind: 'user', auto_run: false, created_at: at });
  store.addChannel({ id: 'c1', project: 'p1', name: 'c1', created_at: at });
  store.addChannel({ id: 'c2', project: 'p1', name: 'c2', created_at: at });
  store.addChannel({ id: 'c3', project: 'p2', name: 'c3', created_at: at });
  const shared = 'a'.repeat(64);
  const unique = 'b'.repeat(64);
  store.addArtifact({ ref: 'artifact:shared/1', file: shared, project: 'p1', channel: 'c1', name: 's.bin', size: 10, saved_by: 'user', saved_at: at });
  store.addArtifact({ ref: 'artifact:unique/1', file: unique, project: 'p1', channel: 'c1', name: 'u.bin', size: 10, saved_by: 'user', saved_at: at });
  store.addArtifact({ ref: 'artifact:shared/2', file: shared, project: 'p1', channel: 'c2', name: 's.bin', size: 10, saved_by: 'user', saved_at: at });
  store.addArtifact({ ref: 'artifact:shared/3', file: shared, project: 'p2', channel: 'c3', name: 's.bin', size: 10, saved_by: 'user', saved_at: at });
  assert.equal(store.countArtifactsByFile(shared), 3);

  const delC1 = store.deleteChannel('c1');
  assert.equal(delC1.deleted, true);
  assert.deepEqual(delC1.artifactFiles, [unique]);
  assert.equal(store.countArtifactsByFile(shared), 2);

  const delP1 = store.deleteProject('p1');
  assert.equal(delP1.deleted, true);
  assert.deepEqual(delP1.artifactFiles, []);
  assert.equal(store.countArtifactsByFile(shared), 1);

  const delP2 = store.deleteProject('p2');
  assert.equal(delP2.deleted, true);
  assert.deepEqual(delP2.artifactFiles, [shared]);
  assert.equal(store.countArtifactsByFile(shared), 0);
});

test('启动一次性迁移：旧 3 角色库 chat 历史无缝迁移为 main，残留 chat 状态全部清零且可幂等重开', t => {
  const file = dbPath(t);
  const at = '2026-12-18T00:00:00.000Z';
  const init = openStore(file);
  init.addProject({ id: 'p1', name: 'p1', kind: 'user', auto_run: false, created_at: at });
  init.addChannel({ id: 'ch1', project: 'p1', name: 'ch1', created_at: at });
  init.addAgent({
    address: 'main.ch1.local', channel: 'ch1', role: 'main', session_id: 'sess-main', model: null,
    grants: [], targets: [], failures: 0, retries: 0, paused_report: null,
    created_at: at, stopped_at: null, sweep_failed_at: null,
  });
  init.close();

  // 用原生 SQLite 注入升级前的 3 角色残留数据
  const raw = new DatabaseSync(file);
  raw.exec(`
    INSERT INTO agents (address, channel, role, session_id, model, grants, targets, failures, retries, paused_report, created_at, stopped_at, sweep_failed_at)
    VALUES ('chat.ch1.local', 'ch1', 'chat', 'sess-chat', NULL, '[]', '[]', 0, 0, NULL, '${at}', NULL, NULL);
    INSERT INTO agent_sleep (address, wake_at, woken_by, settled_ids, chain_id, peer_run_id)
    VALUES ('chat.ch1.local', '2026-12-19T00:00:00.000Z', NULL, NULL, NULL, NULL);
    INSERT INTO agent_provider_sessions (agent, provider_id, session_id, external_id)
    VALUES ('chat.ch1.local', 'prov', 'sess-chat', 'ext-chat'),
           ('main.ch1.local', 'prov', 'sess-main', 'ext-main');
    INSERT INTO native_openai_history (agent, provider_id, session_id, messages)
    VALUES ('chat.ch1.local', 'prov', 'sess-chat', '[{"role":"user","content":"old"}]'),
           ('main.ch1.local', 'prov', 'sess-main', '[{"role":"user","content":"keep"}]');
    INSERT INTO agent_turns (address, message_ids, started_at, finished_at, outcome)
    VALUES ('chat.ch1.local', '[1]', '${at}', NULL, NULL),
           ('main.ch1.local', '[2]', '${at}', NULL, NULL);
    INSERT INTO messages (project, channel, "from", "to", kind, body, status, request_id, chain_id, hops, created_at, claimed_at, origin)
    VALUES
      ('p1', 'ch1', 'chat.ch1.local', 'channel', 'message', '历史 chat 回复', 'done', NULL, 'c-hist', 0, '${at}', NULL, 'chat'),
      ('p1', 'ch1', 'user:admin', 'chat.ch1.local', 'message', '升级前排队用户消息', 'queued', NULL, 'c-u1', 0, '${at}', NULL, 'user'),
      ('p1', 'ch1', 'user:admin', 'chat.ch1.local', 'message', '升级前已领用户消息', 'claimed', NULL, 'c-u2', 0, '${at}', '${at}', 'user'),
      ('p1', 'ch1', 'main.ch1.local', 'chat.ch1.local', 'message', '升级前内部转交', 'queued', NULL, 'c-int', 1, '${at}', NULL, 'main');
  `);
  raw.close();

  // 重开触发一次性迁移，再关闭重开验证幂等性
  const migrated1 = openStore(file);
  migrated1.close();
  const store = openStore(file);
  t.after(() => store.close());

  // 1) 历史 origin='chat' 回复无缝转为 origin='main' 并出现在 dialogue 中
  const dialogue = store.dialogue('p1', 'ch1', { limit: 20 }).rows;
  const histReply = dialogue.find(r => r.body === '历史 chat 回复');
  assert.ok(histReply, '历史 chat 回复应保留在 dialogue 中');
  assert.equal(histReply.origin, 'main');

  // 2) queued / claimed 用户消息重路由到 main.ch1.local 且重置为 queued（claimed_at=null）
  const mainInbox = store.inbox('main.ch1.local');
  const u1 = mainInbox.find(r => r.body === '升级前排队用户消息');
  const u2 = mainInbox.find(r => r.body === '升级前已领用户消息');
  assert.ok(u1 && u1.status === 'queued' && u1.claimed_at === null);
  assert.ok(u2 && u2.status === 'queued' && u2.claimed_at === null);

  // 3) 其他发给 chat.% 的内部消息收敛为 done，不再滞留收件箱
  assert.deepEqual(store.inbox('chat.ch1.local'), []);
  assert.deepEqual(store.claimed('chat.ch1.local'), []);
  const internalMsg = store.chain('c-int')[0];
  assert.equal(internalMsg?.status, 'done');

  // 4) chat.% 未关闭轮次已关闭，且 main 的未关闭轮次不受影响
  const openTurns = store.openTurns();
  assert.equal(openTurns.some(turn => turn.address.startsWith('chat.')), false);
  assert.equal(openTurns.some(turn => turn.address === 'main.ch1.local'), true);
  const closedChatTurn = store.lastTurn('chat.ch1.local');
  assert.ok(closedChatTurn?.finished_at !== null);
  assert.equal(closedChatTurn?.outcome, 'stopped');

  // 5) agents / agent_sleep / agent_provider_sessions / native_openai_history 中 chat.% 行全部清零，main 保留
  assert.equal(store.getAgent('chat.ch1.local'), undefined);
  assert.equal(store.listAgents('ch1').some(a => a.address.startsWith('chat.')), false);
  assert.equal(store.sleepOf('chat.ch1.local'), undefined);
  assert.deepEqual(store.providerSessions.listByAgent('chat.ch1.local'), []);
  assert.equal(store.providerSessions.get('main.ch1.local', 'prov')?.external_id, 'ext-main');
  assert.equal(store.nativeOpenAiHistory.get('chat.ch1.local', 'prov', 'sess-chat'), undefined);
  assert.ok(store.nativeOpenAiHistory.get('main.ch1.local', 'prov', 'sess-main') !== undefined);
});

test('旧库 apps 表缺失 description 列时启动自动补列且幂等保留自定义说明', t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-store-app-desc-'));
  const file = join(dir, 'octopus.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  openStore(file).close();
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    DROP TABLE apps;
    CREATE TABLE apps (
      name TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      connector TEXT,
      credential TEXT,
      config TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO apps (name, kind, connector, credential, config, enabled, created_at, updated_at)
    VALUES ('git_legacy', 'connector', 'git', NULL, '{}', 1, ${Date.parse('2026-12-20T00:00:00.000Z')}, ${Date.parse('2026-12-20T00:00:00.000Z')});
  `);
  legacy.close();

  const s1 = openStore(file);
  assert.equal(s1.getApp('git_legacy')?.description, '');
  s1.updateApp('git_legacy', { description: '核心业务仓库', updated_at: '2026-12-21T00:00:00.000Z' });
  assert.equal(s1.getApp('git_legacy')?.description, '核心业务仓库');
  s1.close();

  const s2 = openStore(file);
  t.after(() => s2.close());
  assert.equal(s2.getApp('git_legacy')?.description, '核心业务仓库');
});

test('unread 与 unreadByChannel 不将交互卡作答回执 ui_answer 计入他人未读', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const at = '2026-12-29T06:00:00.000Z';
  store.addProject({ id: 'p1', name: 'p1', kind: 'user', auto_run: false, created_at: at });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'general', created_at: at });
  const ch = store.getChannel('ch1');
  assert.ok(ch);

  const botCard = store.insert({
    project: 'p1', channel: 'ch1', from: 'main.ch1.local', to: 'channel', kind: 'message',
    body: '请确认发布', status: 'done', request_id: null, chain_id: null, hops: 0, created_at: at, origin: 'main',
  });
  store.markRead('user:bob', 'ch1', botCard.id);
  assert.equal(store.unread('user:bob', ch), 0);

  // Alice 点击卡片写入 ui_answer 回执：不应使 Bob 产生无法清零的幽灵未读
  store.insert({
    project: 'p1', channel: 'ch1', from: 'user:alice', to: 'main.ch1.local', kind: 'message',
    body: '已选择：同意通过', status: 'queued', request_id: null, chain_id: null, hops: 0, created_at: at, origin: 'user',
    reply_to: botCard.id, event_type: 'ui_answer',
  });
  assert.equal(store.unread('user:bob', ch), 0);
  assert.equal(store.unreadByChannel('user:bob').get('ch1') ?? 0, 0);

  // Alice 发送的普通消息（即便正文以「已选择：」开头）仍正常计入 Bob 未读
  store.insert({
    project: 'p1', channel: 'ch1', from: 'user:alice', to: 'main.ch1.local', kind: 'message',
    body: '已选择：同意通过', status: 'queued', request_id: null, chain_id: null, hops: 0, created_at: at, origin: 'user',
  });
  assert.equal(store.unread('user:bob', ch), 1);
  assert.equal(store.unreadByChannel('user:bob').get('ch1'), 1);
});
