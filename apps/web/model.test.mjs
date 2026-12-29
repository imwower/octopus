// apps/web/model.js 的纯逻辑：名称校验、登录提示、时间线和未读、运行状态、确认卡片的标题、范围和结果，以及设置各页的状态、筛选和校验。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normName, channelNameError, projectNameError, loginError, timelineKind, countsUnread, agentName, httpUrlError, fmtDur, waitMinutes,
  firstUnreadId, tabLabels, approvalTitle, alsoReleased, scopeLine, approvalGroups, nextStep, callOutcome, decisionsOf, uuid,
  digest, agentState, recordResult, recordSource, peerResult, credentialNameError, appNameError, connectorNameError, passwordErrors,
  alertSummary, alertDismissKey, visibleAlerts, isAlertBannerDismissed, workerStopErrorText, resolveWorkerAlertMessages, redactApprovalText, redactApprovalValue, approvalPreview,
} from './model.js';

test('名称：规范化后校验频道和项目名', () => {
  assert.equal(normName('  My Deploy  Logs '), 'my-deploy-logs');
  const siblings = [{ name: 'default' }];
  assert.equal(channelNameError('', siblings), '请填写频道名称');
  assert.equal(channelNameError('x'.repeat(65), siblings), '频道名称最长 64 个字符');
  assert.equal(channelNameError('a\u0007b', siblings), '频道名称不能含控制字符');
  assert.equal(channelNameError('default', siblings), '已有同名频道');
  assert.equal(channelNameError('x'.repeat(64), siblings), null);
  const projects = [{ name: 'octopus' }, { name: 'acme' }];
  assert.equal(projectNameError('', projects), '请填写项目名称');
  assert.equal(projectNameError('-acme', projects), '只能用小写字母、数字和 -，以字母或数字开头');
  assert.equal(projectNameError('a_b', projects), '只能用小写字母、数字和 -，以字母或数字开头');
  assert.equal(projectNameError('octopus', projects), '已有同名项目');
  assert.equal(projectNameError('conductor', projects), '已有同名项目');
  assert.equal(projectNameError('a'.repeat(65), projects), '项目名称最长 64 个字符');
  assert.equal(projectNameError('acme-web2', projects), null);
});

test('登录提示：按状态码和 Retry-After 给出用户能看懂的话', () => {
  assert.equal(loginError(401, 'LOGIN_FAILED', NaN), '账号或密码不正确');
  assert.equal(loginError(403, 'FORBIDDEN', NaN), '请先修改管理员密码，再登录');
  assert.equal(loginError(429, 'TOO_MANY_ATTEMPTS', 42), '请 42 秒后再试');
  assert.equal(loginError(429, 'TOO_MANY_ATTEMPTS', 60), '请 1 分钟后再试');
  assert.equal(loginError(429, 'TOO_MANY_ATTEMPTS', NaN), '请 1 分钟后再试');
  assert.equal(loginError(0, 'NETWORK', NaN), '暂时无法登录，请重试');
  assert.equal(loginError(500, 'EXECUTION_FAILED', NaN), '暂时无法登录，请重试');
});

const msg = (id, from, to, extra = {}) => ({ id, kind: 'message', from, to, hops: 0, channel: 'ch1', body: '', created_at: '2026-11-21T10:00:00Z', ...extra });

test('时间线：只有用户的消息、main（含历史 chat）的回复和频道里的系统通知；未读不含自己发的', () => {
  const rows = [
    msg(1, 'user:admin', 'main.ch1.local', { origin: 'user' }),
    msg(2, 'main.ch1.local', 'channel', { origin: 'main' }),
    msg(3, 'chat.ch1.local', 'channel', { origin: 'chat' }),
    msg(4, 'main.ch1.local', 'w1.ch1.local', { hops: 1 }),
    msg(5, 'w1.ch1.local', 'main.ch1.local', { hops: 2 }),
    { ...msg(6, 'daemon', 'main.ch1.local'), kind: 'report' },
    { ...msg(7, 'daemon', 'main.ch1.local'), kind: 'report', channel: null },
    { ...msg(8, 'w1.ch1.local', 'main.ch1.local'), kind: 'call' },
  ];
  assert.deepEqual(rows.map(timelineKind), ['me', 'chat', 'chat', null, null, 'notice', null, null]);
  assert.deepEqual(rows.filter(countsUnread).map(r => r.id), [2, 3, 6]);
  assert.equal(firstUnreadId(rows, 0), null);
  assert.equal(firstUnreadId(rows, 1), 6);
  assert.equal(firstUnreadId(rows, 2), 3);
  assert.equal(firstUnreadId(rows, 3), 2);
  // 未读数比时间线上能找到的多（只读了一部分）时，从第一条算起
  assert.equal(firstUnreadId(rows, 9), 2);

  // 交互卡片作答回执（ui_answer / ui_response）不作为独立用户气泡上时间线、不计未读；普通手动消息文本以「已选择：」开头不受影响
  const uiAnswerByEvent = msg(9, 'user:alice', 'main.ch1.local', { origin: 'user', event_type: 'ui_answer', reply_to: 2, body: '已选择：同意通过' });
  const uiAnswerByPayload = msg(10, 'user:alice', 'main.ch1.local', { origin: 'user', reply_to: 2, body: '已选择：同意通过', ui_response: { kind: 'action', action_id: 'approve', label: '同意通过' } });
  const manualPrefixMsg = msg(11, 'user:alice', 'main.ch1.local', { origin: 'user', body: '已选择：同意通过' });
  assert.equal(timelineKind(uiAnswerByEvent, 'user:alice'), null);
  assert.equal(timelineKind(uiAnswerByEvent, 'user:bob'), null);
  assert.equal(timelineKind(uiAnswerByPayload, 'user:bob'), null);
  assert.equal(countsUnread(uiAnswerByEvent, 'user:bob'), false);
  assert.equal(countsUnread(uiAnswerByPayload, 'user:bob'), false);
  assert.equal(timelineKind(manualPrefixMsg, 'user:alice'), 'me');
  assert.equal(timelineKind(manualPrefixMsg, 'user:bob'), 'other');
  assert.equal(countsUnread(manualPrefixMsg, 'user:bob'), true);
});

test('地址、目标名和时长', () => {
  assert.equal(agentName('w1.ch_9.local'), 'w1');
  assert.equal(fmtDur(12_400), '12 秒');
  assert.equal(fmtDur(185_000), '3 分 5 秒');
  assert.equal(fmtDur(3_840_000), '1 小时 4 分');
  assert.equal(waitMinutes('2026-11-21T10:00:00Z', Date.parse('2026-11-21T10:08:30Z')), 8);
  assert.equal(waitMinutes('2026-11-21T10:00:00Z', Date.parse('2026-11-21T10:00:10Z')), 1);
});

test('tab：不同项目的同名频道带项目名', () => {
  assert.deepEqual(tabLabels([{ id: 'a', name: 'default', project: 'acme' }, { id: 'b', name: 'default', project: 'billing' }, { id: 'c', name: 'deploy', project: 'acme' }]).map(t => t.project), ['acme', 'billing', null]);
});

test('程序和服务地址要求完整的 HTTP(S) URL', () => {
  for (const address of ['http://127.0.0.1:3000', 'https://example.test/openapi.json']) assert.equal(httpUrlError(address), null);
  for (const address of ['/openapi.json', 'https://', 'https:///example.test', 'https://other host', 'http:example.test']) {
    assert.equal(httpUrlError(address), '请输入完整的 HTTP 或 HTTPS 地址');
  }
  assert.equal(httpUrlError('https://user:pass@example.test'), '地址不能包含用户名或密码');
});

const appr = (id, extra = {}) => ({ id, project: 'p1', channel: 'ch1', from: 'w1.ch1.local', cmd: 'shell.exec', target: 'web1', risk: 'external', created_at: `2026-11-21T10:0${id}:00Z`, ...extra });

test('确认：标题、范围说明、规则会一并放行的请求和列表分组', () => {
  assert.equal(approvalTitle(appr(1)), 'w1 要在 web1 上执行 shell.exec');
  assert.equal(approvalTitle(appr(1, { from: 'main.ch1.local', cmd: 'desktop.restart', target: null, risk: 'interrupt' })), 'main 要执行 desktop.restart');
  assert.equal(scopeLine(appr(1), 'project', 'acme'), '以后在 acme 里，web1 上的任意 shell.exec 都不再询问');
  assert.equal(scopeLine(appr(1, { target: null }), 'all', 'acme'), '以后在所有项目里，任意 shell.exec 都不再询问');
  const pending = [appr(1), appr(2), appr(3, { project: 'p2', channel: 'cx' }), appr(4, { target: 'db' }), appr(5, { cmd: 'http.post' })];
  assert.deepEqual(alsoReleased(pending, pending[0], 'project').map(a => a.id), [2]);
  assert.deepEqual(alsoReleased(pending, pending[0], 'all').map(a => a.id), [2, 3]);
  // 会中断 Agent 的 cmd 只按 cmd 匹配，不看目标
  const restarts = [appr(6, { cmd: 'desktop.restart', target: null, risk: 'interrupt' }), appr(7, { cmd: 'desktop.restart', target: null, risk: 'interrupt', channel: 'ch2' })];
  assert.deepEqual(alsoReleased(restarts, restarts[0], 'project').map(a => a.id), [7]);
  const groups = approvalGroups([appr(3, { project: 'p2' }), appr(2), appr(1), appr(4, { project: 'p9' })], [{ id: 'p1' }, { id: 'p2' }], 'p2');
  assert.deepEqual(groups.map(g => [g.project, g.items.map(a => a.id)]), [['p2', [3]], ['p1', [1, 2]], ['p9', [4]]]);
  assert.equal(nextStep(appr(1), 'deny'), 'w1 收到拒绝结果，自己决定下一步');
  assert.equal(nextStep(appr(1), 'expired'), 'w1 收到请求失效的结果');
  assert.equal(nextStep(appr(1), 'once'), 'w1 继续执行');
});

test('确认：已处理的请求从 approval.decide 的执行记录推出结果，规则撤销后不变；按已有规则直接放行的不是确认卡片', () => {
  const decide = (id, args, result, extra = {}) => ({ id, kind: 'call', cmd: 'approval.decide', from: 'user:admin', outcome: 'succeeded', arguments: args, result, ...extra });
  const decisions = decisionsOf([
    decide(50, { id: 10, decision: 'once' }, { id: 10, released: [10], rule: null }),
    decide(51, { id: 11, decision: 'all' }, { id: 11, released: [11, 12], rule: { id: 3 } }),
    decide(52, { id: 13, decision: 'reject', note: 'x' }, { id: 13, released: [], rule: null }),
    decide(53, { id: 14, decision: 'project' }, null, { outcome: 'failed' }),
    { ...decide(54, { id: 15, decision: 'once' }, null), from: 'w1.ch1.local' },
  ]);
  assert.deepEqual([...decisions], [[10, 'once'], [11, 'all'], [12, 'rule'], [13, 'deny']]);
  const call = (id, extra = {}) => ({ id, kind: 'call', outcome: null, authorization: null, ...extra });
  assert.equal(callOutcome(call(11, { authorization: 'rule', rule: { id: 3 } }), decisions), 'all');
  assert.equal(callOutcome(call(12, { authorization: 'rule', rule: { id: 3 } }), decisions), 'rule');
  // 已同意、之后失效的按失效
  assert.equal(callOutcome(call(10, { outcome: 'expired' }), decisions), 'expired');
  // 没有处理记录时：按执行记录本身
  assert.equal(callOutcome(call(20, { outcome: 'rejected' }), new Map()), 'deny');
  assert.equal(callOutcome(call(21, { authorization: 'once', outcome: 'succeeded' }), new Map()), 'once');
  assert.equal(callOutcome(call(22, { authorization: 'rule', rule: { id: 9 } }), new Map()), null);
  assert.equal(callOutcome(call(23, { authorization: 'direct', outcome: 'succeeded' }), new Map()), null);
  assert.equal(callOutcome({ ...msg(1, 'user:admin', 'main.ch1.local') }, decisions), null);
});

test('request_id：第 4 版 UUID 格式，不依赖 crypto.randomUUID（http 经局域网地址访问时没有）', () => {
  assert.match(uuid(new Uint8Array(16).fill(255)), /^ffffffff-ffff-4fff-bfff-ffffffffffff$/);
  assert.match(uuid(crypto.getRandomValues(new Uint8Array(16))), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('Agent 状态：已停止、已暂停、处理中、睡眠中依次判断，其余是空闲', () => {
  const a = { stopped_at: null, paused_report: null, running_since: null, sleep_until: null };
  assert.equal(agentState(a), 'idle');
  assert.equal(agentState({ ...a, sleep_until: 't' }), 'sleeping');
  assert.equal(agentState({ ...a, sleep_until: 't', running_since: 't' }), 'running');
  assert.equal(agentState({ ...a, running_since: 't', paused_report: 7 }), 'paused');
  assert.equal(agentState({ ...a, paused_report: 7, stopped_at: 't' }), 'recycled');
});

test('Peer 运行状态：六态映射独立于指令传输是否成功', () => {
  const cases = { running: 'running', waiting_approval: 'pending', completed: 'done', failed: 'fail', cancelled: 'cancelled', uncertain: 'uncertain' };
  for (const [state, status] of Object.entries(cases)) {
    const row = { kind: 'call', cmd: 'peer.status', outcome: 'succeeded', target: 'peer-a', result: { state } };
    assert.equal(peerResult(row).status, status);
    assert.equal(recordResult(row, new Set()), status);
  }
  assert.equal(recordResult({ kind: 'call', cmd: 'peer.delegate', outcome: 'succeeded', preview: '{' }, new Set()), null);
});

test('项目记录：结果按 outcome，没有结果的看在不在等确认；来源只写名字', () => {
  const pending = new Set([2]);
  const call = (id, outcome) => ({ id, kind: 'call', outcome });
  assert.deepEqual([call(1, 'succeeded'), call(2, null), call(3, null), call(4, 'failed'), call(5, 'uncertain'), call(6, 'rejected'), call(7, 'expired')].map(r => recordResult(r, pending)),
    ['done', 'pending', 'running', 'fail', 'uncertain', 'rejected', 'expired']);
  assert.equal(recordResult({ id: 8, kind: 'report', outcome: null }, pending), null);
  assert.deepEqual(['user:admin', 'daemon', 'w2.ch1.local', 'main.ch3.local'].map(from => recordSource({ from })), ['用户', '系统', 'w2', 'main']);
});

test('设置里的名称：凭证、服务、扩展程序的格式和重名', () => {
  const creds = [{ name: 'web1' }];
  assert.equal(credentialNameError('', creds), '请填写名称');
  assert.equal(credentialNameError('Web2', creds), '只能用小写字母、数字、_ 和 -，以字母开头');
  assert.equal(credentialNameError('main', creds), '这个名称不能用');
  assert.equal(credentialNameError('w3', creds), '这个名称不能用');
  assert.equal(credentialNameError('web1', creds), '已有同名凭证');
  assert.equal(credentialNameError('shop-dev_2', creds), null);
  assert.equal(appNameError('shop-dev', []), '只能用小写字母、数字和 _，以字母开头');
  assert.equal(appNameError('shop_dev', [{ name: 'shop_dev' }]), '已有同名应用');
  assert.equal(appNameError('x'.repeat(65), []), '名称最长 64 个字符');
  assert.equal(connectorNameError('1shop', []), '只能用小写字母、数字和 _，以字母开头');
  assert.equal(connectorNameError('shop', [{ name: 'shop' }]), '已有同名连接器');
  assert.equal(connectorNameError('shop', [{ name: 'http' }]), null);
});

test('多项字段和修改密码的校验', () => {
  assert.deepEqual(passwordErrors({}), { pwCurrent: '请填写当前密码', pwNew: '请填写新密码' });
  assert.deepEqual(passwordErrors({ pwCurrent: 'x', pwNew: 'admin', pwConfirm: 'admin' }), { pwNew: '不能用默认密码' });
  assert.deepEqual(passwordErrors({ pwCurrent: 'x', pwNew: 'n1', pwConfirm: 'n2' }), { pwConfirm: '两次输入的新密码不一致' });
  assert.deepEqual(passwordErrors({ pwCurrent: 'x', pwNew: 'n1', pwConfirm: 'n1' }), {});
});

test('写操作参数的摘要：同一参数相同、参数变了不同，看不出原文', () => {
  const a = digest(JSON.stringify(['user.set_password', { current_password: 'fake-old-pass', new_password: 'fake-new-pass' }]));
  assert.equal(a, digest(JSON.stringify(['user.set_password', { current_password: 'fake-old-pass', new_password: 'fake-new-pass' }])));
  assert.notEqual(a, digest(JSON.stringify(['user.set_password', { current_password: 'fake-old-pass', new_password: 'fake-new-pasS' }])));
  assert.match(a, /^[0-9a-f]+$/);
  assert.ok(a.length <= 14 && !a.includes('fake'));
});

test('顶部告警条：摘要拼装与按 latest_at 生成关闭键', () => {
  assert.equal(alertSummary(null), '');
  assert.equal(alertSummary({ count: 0, paused_agents: [], recent_errors: [], latest_at: null }), '');
  const browserError = { source: 'browser', message: '浏览器未启动' };
  const connectorError = { source: 'connector', message: '连接中断' };
  assert.equal(alertSummary({ count: 4, paused_agents: [{}], recent_errors: [browserError, { ...browserError }, connectorError] }), '1 个 Agent 已暂停 · 2 条近期异常');
  assert.equal(alertSummary({ count: 2, paused_agents: [{}, {}], recent_errors: [] }), '2 个 Agent 已暂停');
  assert.equal(alertSummary({ count: 1, paused_agents: [], recent_errors: [{}] }), '1 条近期异常');
  assert.equal(alertSummary({ count: 4, paused_agents: [], recent_errors: [] }), '4 条系统异常');
  assert.equal(alertDismissKey({ count: 0, latest_at: '2026-12-06T06:30:00.000Z' }), '');
  assert.equal(alertDismissKey({ count: 2, latest_at: '2026-12-06T06:30:00.000Z' }), '2026-12-06T06:30:00.000Z');
  assert.equal(alertDismissKey({ count: 2, latest_at: null }), 'count:2');

  // 单调水位：忽略到 06:30 后，更早的 06:28 错误或 latest_at 回退均不会复活告警条，仅晚于 06:30 的新错误重新显示
  const olderBatch = {
    count: 1,
    paused_agents: [],
    recent_errors: [{ time: '2026-12-06T06:28:00.000Z', source: 'daemon', message: 'old', count: 1 }],
    latest_at: '2026-12-06T06:28:00.000Z',
  };
  assert.equal(visibleAlerts(olderBatch, '2026-12-06T06:30:00.000Z').count, 0);
  assert.equal(isAlertBannerDismissed(olderBatch, '2026-12-06T06:30:00.000Z'), true);
  const newerBatch = {
    count: 1,
    paused_agents: [],
    recent_errors: [{ time: '2026-12-06T06:31:00.000Z', source: 'daemon', message: 'new', count: 1 }],
    latest_at: '2026-12-06T06:31:00.000Z',
  };
  assert.equal(visibleAlerts(newerBatch, '2026-12-06T06:30:00.000Z').count, 1);
  assert.equal(isAlertBannerDismissed(newerBatch, '2026-12-06T06:30:00.000Z'), false);

  // 忽略水位仅过滤 recent_errors；存在未忽略 paused_agents 时保留告警条，按 key 忽略全部 paused_agents 后隐藏告警条
  const pausedWithOldError = {
    count: 2,
    paused_agents: [{ key: 'k-w1', project: 'p1', channel: 'ch1', address: 'w1.ch1.local', role: 'worker', reason: 'quota' }],
    recent_errors: [{ time: '2026-12-06T06:28:00.000Z', source: 'daemon', message: 'old', count: 1 }],
    latest_at: '2026-12-06T06:29:00.000Z',
    dismissed_at: '2026-12-06T06:30:00.000Z',
  };
  const filteredPaused = visibleAlerts(pausedWithOldError, '2026-12-06T06:30:00.000Z');
  assert.equal(filteredPaused.recent_errors.length, 0);
  assert.equal(filteredPaused.paused_agents.length, 1);
  assert.equal(isAlertBannerDismissed(pausedWithOldError, '2026-12-06T06:30:00.000Z'), false);
  const dismissedAllPaused = visibleAlerts(pausedWithOldError, '2026-12-06T06:30:00.000Z', new Set(['k-w1']));
  assert.equal(dismissedAllPaused.count, 0);
  assert.equal(dismissedAllPaused.paused_agents.length, 0);
  assert.equal(isAlertBannerDismissed(pausedWithOldError, '2026-12-06T06:30:00.000Z', new Set(['k-w1'])), true);
  assert.equal(isAlertBannerDismissed({ ...pausedWithOldError, paused_agents: [{ ...pausedWithOldError.paused_agents[0], key: 'k-w1-new' }] }, '2026-12-06T06:30:00.000Z', new Set(['k-w1'])), false);
  // 部分忽略单条暂停 Agent 时保留其余暂停项与未忽略近期异常，且数组与 Set 形式均可工作
  const mixedBatch = {
    count: 3,
    paused_agents: [
      { key: 'k-w1', project: 'p1', channel: 'ch1', address: 'w1.ch1.local', role: 'worker', reason: 'quota' },
      { key: 'k-w2', project: 'p1', channel: 'ch1', address: 'w2.ch1.local', role: 'worker', reason: 'no_model' },
    ],
    recent_errors: [{ time: '2026-12-06T06:31:00.000Z', source: 'daemon', message: 'new', count: 1 }],
    latest_at: '2026-12-06T06:31:00.000Z',
    dismissed_at: '2026-12-06T06:30:00.000Z',
  };
  const partialPaused = visibleAlerts(mixedBatch, '2026-12-06T06:30:00.000Z', ['k-w1']);
  assert.equal(partialPaused.count, 2);
  assert.deepEqual(partialPaused.paused_agents.map(a => a.key), ['k-w2']);
  assert.equal(partialPaused.recent_errors.length, 1);
  assert.equal(isAlertBannerDismissed(mixedBatch, '2026-12-06T06:30:00.000Z', ['k-w1']), false);

  // worker.stop 错误映射为用户可读文案，绝不透出原始 EXECUTION_FAILED
  assert.equal(workerStopErrorText({ code: 'NETWORK' }), '网络连接异常，请重试');
  assert.equal(workerStopErrorText({ code: 'FORBIDDEN' }), '没有权限停止该 worker');
  assert.equal(workerStopErrorText({ code: 'NOT_FOUND' }), '未找到该 worker');
  assert.equal(
    workerStopErrorText({ code: 'EXECUTION_FAILED', message: 'EXECUTION_FAILED', detail: 'w1.ch1.local 已停止，但删除 desktop没有完成；再调用一次 worker.stop 继续' }),
    '工作区清理未完成，请重试清理',
  );
  assert.equal(
    workerStopErrorText({
      code: 'EXECUTION_FAILED',
      message: 'EXECUTION_FAILED',
      detail: 'w1.ch1.local 已停止，但删除 desktop没有完成（缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理）；再调用一次 worker.stop 继续',
    }),
    '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理',
  );
  assert.equal(
    workerStopErrorText({
      code: 'EXECUTION_FAILED',
      message: 'EXECUTION_FAILED',
      detail: 'w1.ch1.local 已停止，但删除 desktop没有完成（/Users/secret/path）；再调用一次 worker.stop 继续',
    }),
    '工作区清理未完成，请重试清理',
  );
  assert.equal(
    workerStopErrorText({
      code: 'EXECUTION_FAILED',
      message: 'EXECUTION_FAILED',
      detail: 'w1.ch1.local 已停止，但还有调用没有结束，desktop 还在；稍后再调用一次 worker.stop 继续',
    }),
    '仍有进行中的调用未结束，请稍后重试清理',
  );
  assert.equal(workerStopErrorText({ code: 'EXECUTION_FAILED', message: 'EXECUTION_FAILED', detail: '' }), '停止失败，请重试');

  // 系统异常弹窗与角色状态卡片去重：同文案/笼统覆盖具体/具体覆盖笼统均合并为单行高亮，不同错误（如网络故障）才并列显示
  assert.deepEqual(
    resolveWorkerAlertMessages('工作区清理未完成，请重试清理', '工作区清理未完成，请重试清理'),
    { message: '工作区清理未完成，请重试清理', messageIsErr: true, extraErr: '' },
  );
  assert.deepEqual(
    resolveWorkerAlertMessages(
      '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理',
      '工作区清理未完成，请重试清理',
    ),
    { message: '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理', messageIsErr: true, extraErr: '' },
  );
  assert.deepEqual(
    resolveWorkerAlertMessages(
      '工作区清理未完成，请重试清理',
      '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理',
    ),
    { message: '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理', messageIsErr: true, extraErr: '' },
  );
  assert.deepEqual(
    resolveWorkerAlertMessages(
      '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理',
      '网络连接异常，请重试',
    ),
    {
      message: '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理',
      messageIsErr: false,
      extraErr: '网络连接异常，请重试',
    },
  );
});

test('P0-1 & P1-2：前端审批脱敏覆盖空用户名 URL、Cookie/头/驼峰键、保留 query 后续参数与环检测', () => {
  assert.equal(redactApprovalText('redis://:myPass@127.0.0.1:6379/0'), 'redis://[REDACTED]@127.0.0.1:6379/0');
  assert.equal(redactApprovalText('https://:pat_tok@api.example.com/v1'), 'https://[REDACTED]@api.example.com/v1');
  assert.equal(
    redactApprovalText('https://api.example.com/x?token=sec_123&drop_all=true'),
    'https://api.example.com/x?token=[REDACTED]&drop_all=true',
  );
  assert.equal(
    redactApprovalText('curl -H "Cookie: a=1; b=2" -H "x-auth-token: tok1" -H "proxy-authorization: Basic YWJj" --api-key=ak999'),
    'curl -H "Cookie: [REDACTED]" -H "x-auth-token: [REDACTED]" -H "proxy-authorization: [REDACTED]" --api-key=[REDACTED]',
  );

  const shared = { ok: true };
  const cyclic = {
    accessToken: 'at-1', refreshToken: 'rt-1', idToken: 'it-1', clientSecret: 'cs-1',
    privateKey: 'pk-1', authToken: 'aut-1', 'x-auth-token': 'xat', 'proxy-authorization': 'pa',
    pgpassword: 'pg', db_password: 'dbp', max_tokens: 100, page_token: 'p2', dedupe_key: 'd1',
    left: shared, right: shared,
  };
  cyclic.self = cyclic;
  const out = redactApprovalValue(cyclic);
  for (const k of ['accessToken', 'refreshToken', 'idToken', 'clientSecret', 'privateKey', 'authToken', 'x-auth-token', 'proxy-authorization', 'pgpassword', 'db_password']) {
    assert.equal(out[k], '[REDACTED]');
  }
  assert.equal(out.max_tokens, 100);
  assert.equal(out.page_token, 'p2');
  assert.equal(out.dedupe_key, 'd1');
  assert.deepEqual(out.left, { ok: true });
  assert.deepEqual(out.right, { ok: true });
  assert.equal(out.self, '[CIRCULAR]');
  const preview = approvalPreview({ arguments: cyclic });
  assert.ok(preview.includes('[CIRCULAR]') && !preview.includes('at-1'));
});

test('approvalTitle：纯权限申请对内置命令与应用输出可读中文标题，自定义命令保持清晰兜底', () => {
  assert.equal(
    approvalTitle({ request_kind: 'grant', requested_by_name: 'Alice', cmd: 'schedule.create', app: 'schedules' }),
    'Alice 申请创建定时任务权限',
  );
  assert.equal(
    approvalTitle({ request_kind: 'grant', requested_by_name: 'Alice', cmd: '*', app: 'schedules' }),
    'Alice 申请「定时任务」权限',
  );
  assert.equal(
    approvalTitle({ request_kind: 'grant', requested_by_name: 'Alice', cmd: '*:read', app: 'browsers' }),
    'Alice 申请「宿主机浏览器」只读权限',
  );
  assert.equal(
    approvalTitle({ request_kind: 'grant', requested_by_name: 'Alice', cmd: 'http.get', app: 'shop' }),
    'Alice 申请 shop 的 http.get 权限',
  );
});
