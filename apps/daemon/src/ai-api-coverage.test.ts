import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { openProviders, registerAccountCmds } from './ai-provider.ts';
import { openAgentConfig } from './agent-config.ts';
import { openAgentModels } from './agent-models.ts';
import { createApps } from './apps.ts';
import { evaluateMemberAppPermission, verdict } from './approval.ts';
import { createAuth, openPasswords } from './auth.ts';
import { createConnectors } from './connector.ts';
import { registerEventCmds } from './events.ts';
import { createDaemon } from './index.ts';
import { openLog } from './log.ts';
import { registerLogCmds } from './log-cmds.ts';
import { createMailbox } from './mailbox.ts';
import { registerManageCmds } from './manage.ts';
import { createTurns, READ_ONLY } from './runner.ts';
import { matchesDynamicWildcardRule, normalizeRuleApp, openStore, ruleAppMatches } from './store.ts';
import { callAs, failed, ok } from './testing.ts';
import { registerUserCmds } from './user.ts';
import { enlistAgent } from './worker.ts';

const NOW = '2026-12-28T09:00:00.000Z';

function createWorld(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-ai-api-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(join(dir, 'octopus.sqlite'));
  t.after(() => store.close());

  store.addProject({ id: 'p1', name: 'p1', kind: 'user', auto_run: false, created_by: 'admin', created_at: NOW });
  store.addProject({ id: 'p2', name: 'p2', kind: 'user', auto_run: false, created_by: 'admin', created_at: NOW });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'general', created_at: NOW });
  store.addChannel({ id: 'ch2', project: 'p1', name: 'ops', created_at: NOW });
  store.addChannel({ id: 'cx', project: 'p2', name: 'secret', created_at: NOW });

  store.addUser({
    id: 'alice', account: 'alice', display_name: 'Alice', role: 'member',
    password_hash: '', status: 'active', external_ids: {},
    created_at: NOW, updated_at: NOW,
  });
  store.addUser({
    id: 'bob', account: 'bob', display_name: 'Bob', role: 'member',
    password_hash: '', status: 'active', external_ids: {},
    created_at: NOW, updated_at: NOW,
  });
  store.addChannelMember('ch1', 'alice', 'admin', NOW);
  store.addChannelMember('ch1', 'bob', 'admin', NOW);

  const turns = createTurns(store);
  const logs = openLog(dir);
  const providers = openProviders(dir);
  const models = openAgentModels(dir, providers);
  const config = openAgentConfig(dir, models, store);
  const apps = createApps({ store, connectors: createConnectors([]) });
  const mailbox = createMailbox({
    store,
    turns,
    resolveTarget: apps.resolveTarget,
    readOnly: name => READ_ONLY.includes(name) || name === 'crm.read' || name === 'browsers.list',
  });
  const auth = createAuth({ passwords: openPasswords(dir) });
  const daemon = createDaemon({ auth, mailbox, turns, log: logs, enabled: apps.enabled, visible: apps.visible });

  const triggeredByForCaller = (caller: string) => turns.triggeredBy(caller) ?? store.openTurn(caller)?.triggered_by ?? null;
  registerUserCmds(daemon.register, auth, store);
  registerManageCmds(daemon.register, store, { list: async () => [] }, config, daemon.sockets, { apps, mailbox });
  registerEventCmds(daemon.register, store, { onEvent: e => mailbox.schedules.receive(e), triggeredByForCaller });
  registerLogCmds(daemon.register, logs, store, undefined, { triggeredByForCaller });
  registerAccountCmds(daemon.register, providers, async () => {}, {
    store,
    config,
    triggeredByForCaller,
  });
  apps.register(daemon.register, mailbox);

  daemon.register({
    name: 'crm.read', description: '读取客户', schema: z.strictObject({ id: z.string() }),
    roles: ['user', 'main', 'worker'], risk: 'read', execute: ({ id }) => ({ id }),
  });
  daemon.register({
    name: 'crm.write', description: '更新客户', schema: z.strictObject({ id: z.string() }),
    roles: ['user', 'main', 'worker'], risk: 'external', execute: ({ id }) => ({ updated: id }),
  });
  daemon.register({
    name: 'browsers.list', description: '列出浏览器', schema: z.strictObject({}),
    roles: ['user', 'main', 'worker'], risk: 'read', execute: () => ({ pages: [] }),
  });
  daemon.register({
    name: 'browsers.clear_profile', description: '清空浏览器资料', schema: z.strictObject({}),
    roles: ['user', 'main'], risk: 'external', ownerOnly: true, execute: () => ({ cleared: true }),
  });
  daemon.register({
    name: 'event.ingest_key_create', description: '创建接入密钥', schema: z.strictObject({}),
    roles: ['user', 'main'], risk: 'external', ownerOnly: true, execute: () => ({ key: 'nope' }),
  });

  enlistAgent(store, 'w1.ch1.local', { grants: ['crm', 'browsers'] });

  const as = (caller: string) => callAs(daemon.catalog, caller);
  return { dir, store, turns, logs, providers, config, apps, mailbox, daemon, as };
}

test('5 条 AI 只读脱敏摘要命令：严格脱敏、项目/频道隔离、成员轮次收口且不放宽管理员命令', async t => {
  const w = createWorld(t);
  const alice = w.as('user:alice');
  const bob = w.as('user:bob');
  const mainCh1 = w.as('main.ch1.local');

  // 1. 原有仅管理员命令对 main 仍保持不可调用/拒绝
  for (const adminCmd of ['approval.list', 'account.list', 'user.list', 'rule.grant']) {
    const res = await mainCh1(adminCmd, {});
    assert.ok('error' in res, `main 不得调用管理员命令 ${adminCmd}`);
    assert.ok(['FORBIDDEN', 'NOT_FOUND', 'UNKNOWN_COMMAND'].includes(res.error.code));
  }

  // 2. 准备跨项目与含敏感载荷的测试数据
  w.store.addConnector({
    name: 'conn-dirty', protocol: 'http', spec: 'http://127.0.0.1:9995/spec',
    description: '\x1b[31m默认接口\x1b[0m ssh://root@srv.example/srv Token tok-conn-99\x07\n隐藏行',
    version: '1.0.0', options_schema: { auth: { mode: 'none' }, fields: [] },
    created_at: NOW, updated_at: NOW, read_at: NOW,
  });
  w.store.addApp({
    name: 'crm', kind: 'connector', connector: 'conn-crm', credential: null,
    description: '客户资料与工单系统 https://crm.internal/api?k=1 Bearer sk-crm-secret\x07\n第二行',
    enabled: true, created_at: NOW, updated_at: NOW,
    config: { base_url: 'https://internal.example.test/api?token=secret-999', header_hint: 'Bearer super-secret' },
  });
  w.store.addApp({
    name: 'crm_fallback', kind: 'connector', connector: 'conn-dirty', credential: null,
    description: '\x00   ', enabled: true, created_at: NOW, updated_at: NOW, config: {},
  });
  w.store.setProjectApps('p1', ['crm', 'crm_fallback']);

  w.store.transaction(() => {
    w.store.events.append('custom.deploy', { api_key: 'sk-live-do-not-leak', token: 'tok-123', body: 'sensitive' }, {
      project: 'p1', channel: 'ch1', origin: { caller: 'user:admin', request_id: null, cause_id: null }, at: NOW,
    });
    w.store.events.append('custom.other_project', { secret: 'p2-only' }, {
      project: 'p2', channel: 'cx', origin: { caller: 'user:admin', request_id: null, cause_id: null }, at: NOW,
    });
  });

  // 真实通过 approval.request_grant 产生 alice 与 bob 的待审批记录，以及 p2 的等待审批记录
  ok(await alice('approval.request_grant', { project: 'p1', channel: 'ch1', app: 'crm', cmd: '*', reason: 'alice access tok-abc' }));
  ok(await bob('approval.request_grant', { project: 'p1', channel: 'ch1', app: 'crm', cmd: '*', reason: 'bob private' }));
  w.store.insert({
    project: 'p2', channel: 'cx', from: 'w2.cx.local', to: 'daemon', kind: 'call',
    body: JSON.stringify({
      arguments: { id: 'p2-item', token: 'p2-secret' },
      approval: { risk: 'external', reason: 'p2 secret approval', cause_id: null },
    }),
    status: 'done', request_id: 'req-p2-1', chain_id: null, hops: 0,
    cmd: 'crm.write', target: 'prod', credential_id: 'app:crm',
    state: 'waiting', authorization: null, origin: 'worker', triggered_by: null, created_at: NOW,
  });

  // 暂停中的 Agent 与含敏感字符串的错误日志
  const pauseReport = w.store.insert({
    project: 'p1', channel: 'ch1', from: 'daemon', to: 'channel', kind: 'report',
    body: 'worker paused', status: 'done', request_id: null, chain_id: null, hops: 0,
    origin: 'system', created_at: NOW,
  });
  w.store.updateAgent('w1.ch1.local', {
    paused_report: pauseReport.id,
    pause_code: 'auth_required',
    pause_message: 'Bearer sk-secret-err-123 failed at token=tok-999',
  });
  w.logs.write('error', 'runner', 'failed token=sk-log-secret-456', 'p1');
  w.logs.write('error', 'runner', 'other project error p2-leak', 'p2');

  // AI 提供商（含 URL、CLI 路径与错误原文，验证 provider.status_summary 严格剔除）
  w.providers.repository.save({
    id: 'third-party-demo',
    name: 'Demo Provider',
    runtime: 'openai',
    api: 'openai',
    auth: 'api_key',
    base_url: 'https://api.provider.example.test/v1',
    enabled: true,
    status: 'unavailable',
    error: 'HTTP 401 invalid key sk-provider-secret-789',
    models: ['m-alpha', 'm-beta', 'm-disabled'],
    disabled_models: ['m-disabled'],
    default_model: 'm-alpha',
    checked_at: NOW,
  });
  w.providers.repository.save({
    id: 'host-cli-demo',
    name: 'Host CLI Demo',
    runtime: 'codex',
    api: 'responses',
    auth: 'chatgpt',
    cli_path: '/opt/private/bin/demo-cli',
    enabled: true,
    status: 'available',
    error: null,
    models: ['cli-m1'],
    disabled_models: [],
    default_model: 'cli-m1',
    checked_at: NOW,
  });

  // 3. Owner 触发轮次调用 5 条摘要命令
  w.turns.begin('main.ch1.local', 1, ['chain-owner']);

  const evRes = ok(await mainCh1('event.summary', { limit: 20 })) as { events: Record<string, unknown>[]; total: number };
  assert.equal(evRes.events.length, 1);
  assert.equal(evRes.events[0].type, 'custom.deploy');
  assert.equal('payload' in evRes.events[0], false, 'event.summary 绝不返回 payload');
  assert.equal('caller' in evRes.events[0], false, 'event.summary 绝不返回原始 caller');
  assert.doesNotMatch(JSON.stringify(evRes), /sk-live|tok-123|other_project/);
  assert.ok(['FORBIDDEN', 'NOT_FOUND'].includes(failed(await mainCh1('event.summary', { channel: 'cx' })).code));

  const appsRes = ok(await mainCh1('project.apps_summary', {})) as {
    project: string; channel: string; actor_role: string; items: Array<{ id: string; status: string; description: string }>;
  };
  assert.equal(appsRes.project, 'p1');
  assert.equal(appsRes.channel, 'ch1');
  assert.equal(appsRes.actor_role, 'owner');
  assert.equal(appsRes.items.find(a => a.id === 'crm')?.description, '客户资料与工单系统 [REDACTED] Bearer [REDACTED]');
  assert.equal(appsRes.items.find(a => a.id === 'crm_fallback')?.description, '默认接口 [REDACTED] Token [REDACTED]');
  assert.doesNotMatch(JSON.stringify(appsRes), /secret-999|super-secret|base_url|header_hint|crm\.internal|sk-crm-secret|srv\.example|tok-conn-99|\\u0000|\\u0007|\\u001b/);

  const apprOwner = ok(await mainCh1('approval.summary', {})) as { approvals: Record<string, unknown>[]; total: number };
  assert.equal(apprOwner.approvals.length, 2);
  for (const row of apprOwner.approvals) {
    assert.equal('arguments' in row, false, 'approval.summary 不得返回 arguments');
    assert.equal('preview' in row, false, 'approval.summary 不得返回 preview');
  }
  assert.doesNotMatch(JSON.stringify(apprOwner), /p2-secret|p2-item/);

  const alertsRes = ok(await mainCh1('system.alerts_summary', {})) as {
    project: string; paused_agents: Array<{ address: string; reason: string | null }>; recent_errors: Record<string, unknown>[];
  };
  assert.equal(alertsRes.project, 'p1');
  assert.equal(alertsRes.paused_agents.length, 1);
  assert.equal(alertsRes.paused_agents[0].address, 'w1.ch1.local');
  assert.doesNotMatch(JSON.stringify(alertsRes), /sk-secret-err-123|tok-999|sk-log-secret-456|p2-leak/);

  const provRes = ok(await mainCh1('provider.status_summary', {})) as {
    providers: Array<{ id: string; status: string; enabled: boolean; enabled_model_count: number; model_count: number }>;
  };
  const tp = provRes.providers.find(p => p.id === 'third-party-demo');
  assert.ok(tp);
  assert.equal(tp.status, 'unavailable');
  assert.equal(tp.enabled_model_count, 2);
  assert.equal(tp.model_count, 3);
  assert.doesNotMatch(JSON.stringify(provRes), /sk-provider-secret-789|api\.provider\.example\.test|\/opt\/private\/bin\/demo-cli|HTTP 401/);

  // 4. 普通成员（alice）触发轮次调用 5 条摘要命令：可直调且严格按成员身份收口
  w.turns.end('main.ch1.local');
  w.turns.begin('main.ch1.local', 2, ['chain-alice'], undefined, undefined, undefined, [], [], undefined, undefined, 'alice');

  const apprAlice = ok(await mainCh1('approval.summary', {})) as { approvals: Array<{ id: number; cmd: string }> };
  assert.equal(apprAlice.approvals.length, 1, '成员轮次 approval.summary 仅返回本人申请/触发条目');
  assert.doesNotMatch(JSON.stringify(apprAlice), /bob/i);

  const appsAlice = ok(await mainCh1('project.apps_summary', {})) as { actor_role: string; items: Array<{ id: string; status: string }> };
  assert.equal(appsAlice.actor_role, 'member');
  const crmAlice = appsAlice.items.find(a => a.id === 'crm');
  assert.ok(crmAlice);
  assert.equal(crmAlice.status, 'needs_approval');

  // 非成员频道拒绝
  assert.equal(failed(await mainCh1('project.apps_summary', { channel: 'ch2' })).code, 'FORBIDDEN');

  // limit 边界校验（>50 或 0 拒绝）
  assert.equal(failed(await mainCh1('event.summary', { limit: 51 })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await mainCh1('approval.summary', { limit: 0 })).code, 'INVALID_ARGUMENTS');

  w.turns.end('main.ch1.local');
});

test('旧规则 app: "schedule" 兼容与同名自定义应用隔离：仅无 target_id 的内置 schedules 匹配旧规则', async t => {
  const w = createWorld(t);
  assert.equal(normalizeRuleApp('schedule'), 'schedule');
  assert.equal(normalizeRuleApp(' schedules '), 'schedules');
  assert.equal(ruleAppMatches('schedule', 'schedules', { ruleTargetId: null, isCustomApp: false }), true);
  assert.equal(ruleAppMatches('schedules', 'schedule', { ruleTargetId: null, isCustomApp: true }), false);
  assert.equal(ruleAppMatches('schedule', 'schedules', { ruleTargetId: 'app:schedule', isCustomApp: false }), false);

  // 直接向规则表写入历史遗留的 app: 'schedule', cmd: '*' 规则（普通成员 + 所有者）
  w.store.addRule({
    scope: 'project', project: 'p1', cmd: '*', target_id: null,
    created_from: null, created_at: NOW,
    grantee_type: 'user', grantee_id: 'alice', app: 'schedule',
    created_by: 'admin', expires_at: null, source: 'pregrant',
  });
  w.store.addRule({
    scope: 'project', project: 'p1', cmd: '*', target_id: null,
    created_from: null, created_at: NOW,
    grantee_type: 'owner', grantee_id: null, app: 'schedule',
    created_by: 'admin', expires_at: null, source: 'approval',
  });

  // 1. store.matchRule 对成员与所有者均命中 schedule.create
  const memberMatch = w.store.matchRule('p1', 'schedule.create', null, {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'schedules', isReadOnly: false, nowIso: NOW,
  });
  assert.ok(memberMatch, '成员历史 app=schedule 规则必须在运行时命中 schedule.create');
  const ownerMatch = w.store.matchRule('p1', 'schedule.create', null, {
    granteeType: 'owner', app: 'schedules', isReadOnly: false, nowIso: NOW,
  });
  assert.ok(ownerMatch, '所有者历史 app=schedule 规则必须在运行时命中 schedule.create');

  // 2. evaluateMemberAppPermission 与运行时同口径返回 allowed_all
  const perm = evaluateMemberAppPermission(w.store.listRules(), {
    actorId: 'alice', isOwner: false, projectId: 'p1', channelId: 'ch1', appId: 'schedules', isCustomApp: false, nowIso: NOW,
  });
  assert.equal(perm.status, 'allowed_all');

  // 3. 真实 catalog 调用：alice 触发的 main 轮次调用真实 schedule.create 直接放行不卡审批
  w.turns.begin('main.ch1.local', 10, ['chain-sched'], undefined, undefined, undefined, [], [], undefined, undefined, 'alice');
  const res = ok(await w.as('main.ch1.local')('schedule.create', {
    channel_id: 'ch1', name: 'daily-check', trigger_kind: 'cron', cron_expr: '0 9 * * *', prompt: 'run daily check',
  })) as { schedule: { name: string } };
  assert.equal(res.schedule.name, 'daily-check');
  w.turns.end('main.ch1.local');
});

test('动态通配「全部放行」（app: "*", cmd: "*" / "*:read"）：授权校验、安全红线、browsers 作用域隔离与新接入应用自动继承', async t => {
  const w = createWorld(t);
  const owner = w.as('user:admin');
  const aliceUser = w.as('user:alice');

  // 1. 校验门禁：非 owner 拒绝、非 null target_id 拒绝、具体 cmd 拒绝、approval.request_grant 拒绝
  assert.ok(['FORBIDDEN', 'NOT_FOUND'].includes(failed(await aliceUser('rule.grant', { grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', app: '*', cmd: '*' })).code));
  assert.equal(failed(await owner('rule.grant', { grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', app: '*', cmd: '*', target_id: 't1' })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await owner('rule.grant', { grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', app: '*', cmd: 'crm.read' })).code, 'INVALID_ARGUMENTS');
  assert.ok(['FORBIDDEN', 'INVALID_ARGUMENTS'].includes(failed(await aliceUser('approval.request_grant', { project: 'p1', channel: 'ch1', app: '*', cmd: '*' })).code));

  // 2. 项目级动态通配授权给 alice：一条 rule 覆盖当前及未来新增非敏感应用
  const grantedProj = ok(await owner('rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', app: '*', cmd: '*',
  })) as { rule: { id: number; app: string; cmd: string; target_id: string | null } };
  assert.equal(grantedProj.rule.app, '*');
  assert.equal(grantedProj.rule.cmd, '*');
  assert.equal(grantedProj.rule.target_id, null);

  // 2a. 事后新接入应用 crm 并绑定到项目 p1 -> alice 无需重授即可自动获得 allowed_all 与运行时放行
  w.store.addApp({ name: 'crm', kind: 'connector', connector: 'conn-crm', credential: null, enabled: true, created_at: NOW, updated_at: NOW, config: {} });
  w.store.setProjectApps('p1', ['crm']);

  assert.equal(evaluateMemberAppPermission(w.store.listRules(), {
    actorId: 'alice', isOwner: false, projectId: 'p1', channelId: 'ch1', appId: 'crm', isCustomApp: true, nowIso: NOW,
  }).status, 'allowed_all');
  assert.equal(evaluateMemberAppPermission(w.store.listRules(), {
    actorId: 'alice', isOwner: false, projectId: 'p1', channelId: 'ch1', appId: 'schedules', isCustomApp: false, nowIso: NOW,
  }).status, 'allowed_all');

  // 2b. 项目级动态通配绝不放开宿主机浏览器 browsers（browsers 仅 scope='all' 生效）
  assert.equal(evaluateMemberAppPermission(w.store.listRules(), {
    actorId: 'alice', isOwner: false, projectId: 'p1', channelId: 'ch1', appId: 'browsers', isCustomApp: false, nowIso: NOW,
  }).status, 'needs_approval');
  assert.equal(w.store.matchRule('p1', 'browsers.list', null, {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'browsers', isReadOnly: true, nowIso: NOW,
  }), undefined, '项目级 app=* 绝不得匹配 browsers');

  // 2c. 权威辅助器与 verdict 安全红线：空/未知 app、ownerOnly、敏感/核心命名空间一律永不匹配
  const projRule = w.store.listRules().find(r => r.id === grantedProj.rule.id)!;
  assert.equal(matchesDynamicWildcardRule(projRule, '', { isReadOnly: true }), false);
  assert.equal(matchesDynamicWildcardRule(projRule, null, { isReadOnly: true }), false);
  assert.equal(matchesDynamicWildcardRule(projRule, 'crm', { isReadOnly: false, ownerOnly: true }), false, 'ownerOnly 命令永不匹配');
  for (const forbidden of ['credential', 'account', 'provider', 'user', 'approval', 'rule', 'system', 'token', 'connector', 'app', 'role', 'project', 'channel', 'agent', 'worker', 'inbox', 'outbox', 'history', 'auth', 'session']) {
    assert.equal(matchesDynamicWildcardRule(projRule, forbidden, { isReadOnly: true }), false, `动态通配不得匹配 ${forbidden}`);
  }
  assert.equal(verdict(w.store, 'external', 'p1', 'event.ingest_key_create', null, {
    triggeredBy: 'alice', channel: 'ch1', app: 'event', isReadOnly: false, nowIso: NOW,
    commandPolicy: cmd => ({ exists: true, ownerOnly: cmd === 'event.ingest_key_create' }),
  }), 'ask', 'verdict 对 ownerOnly 混合命名空间命令一律 ask');

  // 2d. 实时验证 channel.apps_status 与 project.apps_summary 对新接入 crm 和 browsers 的一致口径
  const statusProj = ok(await aliceUser('channel.apps_status', { channel: 'ch1' })) as {
    items: Array<{ id: string; status: string }>;
  };
  assert.equal(statusProj.items.find(a => a.id === 'crm')?.status, 'allowed_all');
  assert.equal(statusProj.items.find(c => c.id === 'schedules')?.status, 'allowed_all');
  assert.equal(statusProj.items.find(c => c.id === 'browsers')?.status, 'needs_approval');

  w.turns.begin('main.ch1.local', 20, ['chain-dyn'], undefined, undefined, undefined, [], [], undefined, undefined, 'alice');
  const summaryProj = ok(await w.as('main.ch1.local')('project.apps_summary', {})) as {
    items: Array<{ id: string; status: string }>;
  };
  assert.equal(summaryProj.items.find(a => a.id === 'crm')?.status, 'allowed_all');
  assert.equal(summaryProj.items.find(c => c.id === 'browsers')?.status, 'needs_approval');
  assert.deepEqual(ok(await w.as('main.ch1.local')('crm.write', { id: 'c1' })), { updated: 'c1' });
  w.turns.end('main.ch1.local');

  // 3. 全局动态通配（scope: 'all', app: '*', cmd: '*'）才覆盖 browsers 非 ownerOnly 命令，但仍绝不覆盖 browsers.clear_profile
  ok(await owner('rule.revoke', { id: grantedProj.rule.id }));
  const grantedAll = ok(await owner('rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'all', app: '*', cmd: '*',
  })) as { rule: { id: number } };
  assert.equal(evaluateMemberAppPermission(w.store.listRules(), {
    actorId: 'alice', isOwner: false, projectId: 'p1', channelId: 'ch1', appId: 'browsers', isCustomApp: false, nowIso: NOW,
  }).status, 'allowed_all');
  assert.ok(w.store.matchRule('p1', 'browsers.list', null, {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'browsers', isReadOnly: true, nowIso: NOW,
  }), '全局 app=* 应允许 browsers 非 ownerOnly 命令');
  assert.equal(w.store.matchRule('p1', 'browsers.clear_profile', null, {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'browsers', isReadOnly: false, ownerOnly: true, nowIso: NOW,
  }), undefined, '全局 app=* 仍绝不得放行 browsers.clear_profile');

  // 4. 只读动态通配（*:read）仅允许 read 风险，拒绝 write/external；过期规则失效
  ok(await owner('rule.revoke', { id: grantedAll.rule.id }));
  ok(await owner('rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', app: '*', cmd: '*:read',
    expires_at: '2026-12-29T00:00:00.000Z',
  }));
  assert.ok(w.store.matchRule('p1', 'crm.read', null, {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'crm', isReadOnly: true, nowIso: NOW,
  }));
  assert.equal(w.store.matchRule('p1', 'crm.write', null, {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'crm', isReadOnly: false, nowIso: NOW,
  }), undefined);
  assert.equal(w.store.matchRule('p1', 'crm.read', null, {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'crm', isReadOnly: true, nowIso: '2026-12-30T00:00:00.000Z',
  }), undefined, '过期动态通配规则必须失效');

  // 5. user.create 与 channel.member_add 预授权支持动态通配 app: '*', cmd: '*'
  const created = ok(await owner('user.create', {
    account: 'charlie', display_name: 'Charlie', role: 'member', password: 'demo-password-123',
    pregrants: [{ scope: 'all', app: '*', cmd: '*' }],
  })) as { user: { id: string } };
  assert.equal(evaluateMemberAppPermission(w.store.listRules(), {
    actorId: created.user.id, isOwner: false, projectId: 'p1', channelId: 'ch1', appId: 'browsers', isCustomApp: false, nowIso: NOW,
  }).status, 'allowed_all');
  ok(await owner('channel.member_add', {
    channel: 'ch1', user_id: 'bob',
    pregrants: [{ scope: 'project', app: '*', cmd: '*' }],
  }));
  assert.equal(evaluateMemberAppPermission(w.store.listRules(), {
    actorId: 'bob', isOwner: false, projectId: 'p1', channelId: 'ch1', appId: 'crm', isCustomApp: true, nowIso: NOW,
  }).status, 'allowed_all');
  assert.equal(evaluateMemberAppPermission(w.store.listRules(), {
    actorId: 'bob', isOwner: false, projectId: 'p1', channelId: 'ch1', appId: 'browsers', isCustomApp: false, nowIso: NOW,
  }).status, 'needs_approval');
});

test('P1 回归：5 条摘要命令禁重放、同名自定义 app schedule 隔离、成员 provider 收口与 fail-closed、事件分页防卡死、日志按频道隔离', async t => {
  const w = createWorld(t);
  const owner = w.as('user:admin');
  const alice = w.as('user:alice');
  const bob = w.as('user:bob');
  const mainCh1 = w.as('main.ch1.local');

  // --- 准备测试数据 ---
  w.providers.repository.save({
    id: 'prov-scoped',
    name: 'Scoped Provider',
    runtime: 'openai',
    api: 'openai',
    auth: 'api_key',
    base_url: 'https://scoped.example.test/v1',
    enabled: true,
    status: 'available',
    error: null,
    models: ['m1'],
    disabled_models: [],
    default_model: 'm1',
    checked_at: NOW,
  });
  w.providers.repository.save({
    id: 'prov-global-only',
    name: 'Global Only Provider',
    runtime: 'codex',
    api: 'responses',
    auth: 'chatgpt',
    enabled: true,
    status: 'available',
    error: null,
    models: ['g1'],
    disabled_models: [],
    default_model: 'g1',
    checked_at: NOW,
  });
  w.config.update({ project: 'p1', role: 'main', model: 'prov-scoped/m1' });

  w.store.addApp({
    name: 'schedule', kind: 'connector', connector: 'conn-schedule', credential: null, enabled: true, created_at: NOW, updated_at: NOW, config: {},
  });
  w.store.setProjectApps('p1', ['schedule']);

  // P1 #2: 同名自定义应用 'schedule' 与内置 'schedules' 严格隔离
  // a) 授予内置 'schedules' 规则不得匹配自定义应用 'schedule'
  const builtInGrant = ok(await owner('rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', app: 'schedules', cmd: '*',
  })) as { rule: { id: number; app: string; target_id: string | null } };
  assert.equal(builtInGrant.rule.app, 'schedules');
  assert.equal(builtInGrant.rule.target_id, null);
  assert.equal(evaluateMemberAppPermission(w.store.listRules(), {
    actorId: 'alice', isOwner: false, projectId: 'p1', channelId: 'ch1', appId: 'schedules', isCustomApp: false, nowIso: NOW,
  }).status, 'allowed_all');
  assert.equal(evaluateMemberAppPermission(w.store.listRules(), {
    actorId: 'alice', isOwner: false, projectId: 'p1', channelId: 'ch1', appId: 'schedule', isCustomApp: true, nowIso: NOW,
  }).status, 'needs_approval', '内置 schedules 规则不得匹配同名自定义应用 schedule');
  assert.equal(w.store.matchRule('p1', 'schedule.run', 'app:schedule', {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'schedule', isReadOnly: false, nowIso: NOW,
  }), undefined, 'matchRule 不得让内置 schedules 规则命中自定义应用 schedule');

  // b) 撤销内置规则后，为真实存在的自定义应用 'schedule' 授权，仅匹配自定义应用而不匹配内置 schedules
  ok(await owner('rule.revoke', { id: builtInGrant.rule.id }));
  const customGrant = ok(await owner('rule.grant', {
    grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'p1', app: 'schedule', cmd: '*',
  })) as { rule: { id: number; app: string; target_id: string | null } };
  assert.equal(customGrant.rule.app, 'schedule');
  assert.equal(customGrant.rule.target_id, 'app:schedule');
  assert.equal(evaluateMemberAppPermission(w.store.listRules(), {
    actorId: 'alice', isOwner: false, projectId: 'p1', channelId: 'ch1', appId: 'schedule', isCustomApp: true, nowIso: NOW,
  }).status, 'allowed_all');
  assert.ok(w.store.matchRule('p1', 'schedule.run', 'app:schedule', {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'schedule', isReadOnly: false, nowIso: NOW,
  }), '自定义应用 schedule 规则应匹配自定义应用 schedule 调用');
  assert.equal(evaluateMemberAppPermission(w.store.listRules(), {
    actorId: 'alice', isOwner: false, projectId: 'p1', channelId: 'ch1', appId: 'schedules', isCustomApp: false, nowIso: NOW,
  }).status, 'needs_approval', '自定义应用 schedule 规则不得匹配内置定时任务 schedules');
  assert.equal(w.store.matchRule('p1', 'schedule.create', null, {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'schedules', isReadOnly: false, nowIso: NOW,
  }), undefined, '自定义应用 schedule 规则不得放行内置 schedule.create');

  // c) 历史无 target_id 的 app='schedule' 规则只匹配内置 schedules，不匹配自定义应用 schedule
  ok(await owner('rule.revoke', { id: customGrant.rule.id }));
  const legacyRule = w.store.addRule({
    scope: 'project', project: 'p1', cmd: '*', target_id: null,
    created_from: null, created_at: NOW,
    grantee_type: 'user', grantee_id: 'alice', app: 'schedule',
    created_by: 'admin', expires_at: null, source: 'pregrant',
  });
  assert.equal(evaluateMemberAppPermission(w.store.listRules(), {
    actorId: 'alice', isOwner: false, projectId: 'p1', channelId: 'ch1', appId: 'schedules', isCustomApp: false, nowIso: NOW,
  }).status, 'allowed_all');
  assert.equal(evaluateMemberAppPermission(w.store.listRules(), {
    actorId: 'alice', isOwner: false, projectId: 'p1', channelId: 'ch1', appId: 'schedule', isCustomApp: true, nowIso: NOW,
  }).status, 'needs_approval', '无 target_id 的历史 schedule 规则不得匹配自定义应用 schedule');
  assert.equal(w.store.matchRule('p1', 'schedule.run', 'app:schedule', {
    granteeType: 'member', userId: 'alice', channelId: 'ch1', app: 'schedule', isReadOnly: false, nowIso: NOW,
  }), undefined, 'matchRule 下无 target_id 的历史 schedule 规则也不得匹配自定义应用 schedule');
  w.store.deleteRule(legacyRule.id);

  // P1 #4: event.summary 在 SQL 分页前按成员可读频道过滤（含大量私有 ch2 事件及全局投递到 ch2 的事件）
  const ch2Sub = w.store.events.subscribeProject('schedule', {
    project_id: 'p1', channel_id: 'ch2', event_type: 'global.*', target_role: 'main', enabled: true,
  });
  const ch1Sub = w.store.events.subscribeProject('schedule', {
    project_id: 'p1', channel_id: 'ch1', event_type: 'global.*', target_role: 'main', enabled: true,
  });
  w.store.transaction(() => {
    for (let i = 0; i < 120; i++) {
      w.store.events.append('custom.private_ch2', { n: i }, {
        project: 'p1', channel: 'ch2', origin: { caller: 'user:admin', request_id: null, cause_id: null }, at: NOW,
      });
    }
    const gPriv = w.store.events.append('global.private_delivery', { secret: 'ch2-only' }, {
      origin: { caller: 'user:admin', request_id: null, cause_id: null }, at: NOW,
    });
    w.store.events.reserve(gPriv.id, ch2Sub.id, 'main.ch2.local');

    const gPub = w.store.events.append('global.readable_delivery', { ok: true }, {
      origin: { caller: 'user:admin', request_id: null, cause_id: null }, at: NOW,
    });
    w.store.events.reserve(gPub.id, ch1Sub.id, 'main.ch1.local');

    w.store.events.append('custom.readable_ch1', { ok: true }, {
      project: 'p1', channel: 'ch1', origin: { caller: 'user:admin', request_id: null, cause_id: null }, at: NOW,
    });
  });

  // P1 #5: system.alerts_summary 成员轮次仅返回归属其可读频道的错误日志（排除无频道归属与私有 ch2 错误）
  w.logs.write('error', 'runner', 'project-wide unattributed error', 'p1');
  w.logs.write('error', 'runner', 'private channel ch2 error', 'p1', 'ch2');
  w.logs.write('error', 'runner', 'readable channel ch1 error', 'p1', 'ch1');

  // 准备审批数据以对比 owner vs member
  ok(await alice('approval.request_grant', { project: 'p1', channel: 'ch1', app: 'schedule', cmd: '*', reason: 'alice req' }));
  ok(await bob('approval.request_grant', { project: 'p1', channel: 'ch1', app: 'schedule', cmd: '*', reason: 'bob req' }));

  // --- P1 #1 + #3 + #4 + #5: 先由 Owner 轮次带固定 request_id 调用 5 条摘要命令 ---
  w.turns.begin('main.ch1.local', 100, ['chain-owner-replay']);

  const ownerEv = ok(await mainCh1('event.summary', { limit: 5 }, 'rid-ev-1')) as {
    events: Array<{ type: string; channel: string | null }>;
  };
  assert.equal(ownerEv.events.length, 5);
  assert.ok(ownerEv.events.every(e => e.type === 'custom.private_ch2'), 'owner 可见 ch2 事件');

  const ownerApps = ok(await mainCh1('project.apps_summary', {}, 'rid-apps-1')) as { actor_role: string };
  assert.equal(ownerApps.actor_role, 'owner');

  const ownerAppr = ok(await mainCh1('approval.summary', {}, 'rid-appr-1')) as { approvals: unknown[] };
  assert.equal(ownerAppr.approvals.length, 2);

  const ownerAlerts = ok(await mainCh1('system.alerts_summary', {}, 'rid-alerts-1')) as {
    recent_errors: Array<{ source: string; channel?: string }>;
  };
  assert.equal(ownerAlerts.recent_errors.length, 3, 'owner 应看到项目下全部 3 条错误日志');

  const ownerProv = ok(await mainCh1('provider.status_summary', {}, 'rid-prov-1')) as {
    providers: Array<Record<string, unknown>>;
    cooling_count?: number;
  };
  assert.equal(ownerProv.providers.length, 2, 'owner 应看到全部全局提供商');
  assert.equal(typeof ownerProv.cooling_count, 'number');
  assert.ok('auth_kind' in ownerProv.providers[0]);
  assert.ok('default_model' in ownerProv.providers[0]);

  w.turns.end('main.ch1.local');

  // --- 切换普通成员 alice 轮次，复用完全相同的 request_id 调用全部 5 条摘要命令 ---
  w.turns.begin('main.ch1.local', 101, ['chain-alice-replay'], undefined, undefined, undefined, [], [], undefined, undefined, 'alice');

  // P1 #1 + #4: 不得重放 owner 结果；120 条私有 ch2 事件不得阻塞分页；全局投递到 ch2 的事件不可见
  const aliceEv = ok(await mainCh1('event.summary', { limit: 5 }, 'rid-ev-1')) as {
    events: Array<{ type: string; channel: string | null }>;
  };
  assert.deepEqual(aliceEv.events.map(e => e.type), ['global.readable_delivery', 'custom.readable_ch1']);
  assert.ok(!aliceEv.events.some(e => e.type === 'custom.private_ch2' || e.type === 'global.private_delivery'));

  // P1 #1: project.apps_summary 不得重放 owner 结果
  const aliceApps = ok(await mainCh1('project.apps_summary', {}, 'rid-apps-1')) as { actor_role: string };
  assert.equal(aliceApps.actor_role, 'member');

  // P1 #1: approval.summary 不得重放 owner 的 2 条（含 bob）结果
  const aliceAppr = ok(await mainCh1('approval.summary', {}, 'rid-appr-1')) as { approvals: unknown[] };
  assert.equal(aliceAppr.approvals.length, 1);

  // P1 #1 + #5: system.alerts_summary 不得重放 owner 结果，且仅返回 ch1 归属日志
  const aliceAlerts = ok(await mainCh1('system.alerts_summary', {}, 'rid-alerts-1')) as {
    recent_errors: Array<{ source: string; channel?: string }>;
  };
  assert.equal(aliceAlerts.recent_errors.length, 1);
  assert.equal(aliceAlerts.recent_errors[0].channel, 'ch1');

  // P1 #1 + #3: provider.status_summary 不得重放 owner 结果，仅返回当前项目/频道关联提供商，且剔除全局敏感元数据
  const aliceProv = ok(await mainCh1('provider.status_summary', {}, 'rid-prov-1')) as {
    providers: Array<Record<string, unknown>>;
    cooling_count?: number;
  };
  assert.deepEqual(aliceProv.providers.map(p => p.id), ['prov-scoped']);
  assert.equal('cooling_count' in aliceProv, false);
  for (const forbiddenField of ['auth_kind', 'default_model', 'quota_cooling', 'quota_reset_at']) {
    assert.equal(forbiddenField in aliceProv.providers[0], false, `成员 provider.status_summary 不得暴露 ${forbiddenField}`);
  }

  w.turns.end('main.ch1.local');

  // P1 #3 fail-closed: 未注入 config 且无活跃 agent/turn provider 引用时，成员返回空列表
  const dir2 = mkdtempSync(join(tmpdir(), 'octopus-ai-api-fc-'));
  t.after(() => rmSync(dir2, { recursive: true, force: true }));
  const store2 = openStore(join(dir2, 'octopus.sqlite'));
  t.after(() => store2.close());
  store2.addProject({ id: 'p1', name: 'p1', kind: 'user', auto_run: false, created_by: 'admin', created_at: NOW });
  store2.addChannel({ id: 'ch1', project: 'p1', name: 'general', created_at: NOW });
  store2.addUser({
    id: 'alice', account: 'alice', display_name: 'Alice', role: 'member',
    password_hash: '', status: 'active', external_ids: {}, created_at: NOW, updated_at: NOW,
  });
  store2.addChannelMember('ch1', 'alice', 'admin', NOW);
  const prov2 = openProviders(dir2);
  prov2.repository.save({
    id: 'prov-unreferenced', name: 'Unreferenced', runtime: 'openai', api: 'openai', auth: 'api_key',
    base_url: 'https://unref.example.test/v1',
    enabled: true, status: 'available', error: null, models: ['m1'], disabled_models: [], default_model: 'm1', checked_at: NOW,
  });
  const turns2 = createTurns(store2);
  const mailbox2 = createMailbox({ store: store2, turns: turns2 });
  const daemon2 = createDaemon({ auth: createAuth({ passwords: openPasswords(dir2) }), mailbox: mailbox2, turns: turns2 });
  registerAccountCmds(daemon2.register, prov2, async () => {}, {
    store: store2,
    triggeredByForCaller: caller => turns2.triggeredBy(caller) ?? null,
  });
  turns2.begin('main.ch1.local', 1, ['chain-fc'], undefined, undefined, undefined, [], [], undefined, undefined, 'alice');
  const fcRes = ok(await callAs(daemon2.catalog, 'main.ch1.local')('provider.status_summary', {})) as {
    providers: unknown[];
    total: number;
  };
  assert.deepEqual(fcRes.providers, []);
  assert.equal(fcRes.total, 0);
  turns2.end('main.ch1.local');
});
