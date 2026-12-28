// 待确认页、规则和确认卡片（docs/ui.md 第 4 节、第 3.5 节）；卡片也用在频道时间线和底部弹层里。
// 用到的 cmd：approval.decide、rule.revoke；列表由外壳的 approval.list、rule.list 读取和推送重读。
import { SessionEnded } from '../api.js';
import { isOwner, approvalRunner, peerSource, waitMinutes, approvalTitle, approvalPreview, approvalReason, redactApprovalValue, alsoReleased, scopeLine, approvalGroups, OUTCOME, DECISION_OUTCOME, nextStep, callOutcome, scheduleActions, BUILTIN_APP_LABELS, GRANT_CMD_LABELS } from '../model.js';
import { esc } from '../ui.js';
import { scheduleKinds, scheduleOverlap, scheduleNotify } from './schedule-labels.js';
import { inferAppFromCmd, isGrantableCommandClient } from './users.js';

const GRANT_SCOPE_MODES = [['cmd', '仅此命令'], ['app_read', '应用只读'], ['app', '整个应用']];

const scheduleFields = {
  name: '名称', channel_id: '目标频道', enabled: '启用状态', trigger_kind: '触发方式', cron_expr: 'Cron 表达式', timezone: '时区',
  run_at: '执行时间', event_type: '事件类型', source_app: '来源应用', filter_json: '筛选条件', prompt: '任务说明',
  overlap_policy: '并发策略', notify_mode: '汇报策略',
};

export function scheduleApprovalHeading(a) {
  return `<span>${scheduleActions[a.cmd]}</span> · <span translate="no">${esc(a.schedule_summary.name)}</span>`;
}

export function scheduleApprovalDetails(a, time) {
  const s = a.schedule_summary;
  const raw = value => `<span translate="no">${esc(value)}</span>`;
  const date = value => time(typeof value === 'string' ? Date.parse(value) : value);
  const trigger = s.trigger_kind === 'cron' ? raw([s.cron_expr, s.timezone].filter(Boolean).join(' · '))
    : s.trigger_kind === 'once' ? s.run_at == null ? '—' : date(s.run_at) : raw([s.event_type, s.source_app].filter(Boolean).join(' · '));
  const prompt = s.prompt.length > 180
    ? `<details class="exec-more"><summary>${raw(`${s.prompt.slice(0, 180)}…`)}</summary><div class="schedule-prompt">${raw(s.prompt)}</div></details>`
    : `<span class="schedule-prompt">${raw(s.prompt)}</span>`;
  const args = a.arguments;
  return [
    ['触发方式', `<span class="tag">${scheduleKinds[s.trigger_kind]}</span> ${trigger}`], ['目标频道', raw(`#${s.channel}`)],
    ['任务说明', prompt],
    ...(s.changes ? [['变更', s.changes.map(key => `<span class="tag">${scheduleFields[key]}</span>`).join(' ') || '—']] : []),
    ...(args && Object.hasOwn(args, 'enabled') ? [['启用状态', args.enabled ? '已启用' : '已暂停']] : []),
    ...(args?.overlap_policy ? [['并发策略', scheduleOverlap[args.overlap_policy]]] : []),
    ...(args?.notify_mode ? [['汇报策略', scheduleNotify[args.notify_mode]]] : []),
    ...(args && Object.hasOwn(args, 'filter_json') ? [['筛选条件', args.filter_json ? raw(Object.entries(args.filter_json).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(' · ')) : '—']] : []),
  ];
}

export function approvalPages(ctx) {
  const { S, render, write, time, failBlock, skeleton, projectOf, channelOf, curProject, pendingList, pendingOf, needCall, refreshRules, refreshApprovals } = ctx;

  // ---------- 确认卡片 ----------
  // 等待中的来自 approval.list；本次会话处理过的记在 decided；其余从执行记录推出结果，推不出的不是确认卡片。
  // decisions 是本频道 approval.decide 的执行记录推出的结果（时间线外的待确认页、底部弹层不需要）。
  function cardOf(row, decisions = new Map()) {
    const pending = pendingOf(row.id);
    if (pending) return { a: pending, outcome: 'pending' };
    const local = ctx.P.decided.get(row.id);
    if (local) return local;
    const outcome = callOutcome(row, decisions);
    if (!outcome) return null;
    return {
      a: {
        ...row,
        project: row.project ?? channelOf(row.channel)?.project ?? null,
        requested_by: row.requested_by ?? row.triggered_by ?? null,
      },
      outcome,
      note: row.error?.note ?? null,
    };
  }
  function canReRequest(a, outcome) {
    if (!a || isOwner(ctx.P)) return false;
    if (outcome !== 'deny' && outcome !== 'expired') return false;
    const myId = ctx.P.me?.id ?? null;
    if (!myId) return false;
    const ownerOfReq = a.requested_by || a.triggered_by || null;
    if (ownerOfReq && ownerOfReq !== myId) return false;
    const app = inferAppFromCmd(a.cmd, a.app);
    return isGrantableCommandClient(a.cmd, app);
  }
  const cardWhere = () => (ctx.P.sheet ? 'sheet' : ctx.P.view === 'approvals' ? 'page' : 'timeline');
  const ruleCode = (cmdName, target) => `<code class="rule">${esc(cmdName)}${target ? `<span class="at"> @ </span>${esc(target)}` : ''}</code>`;

  const peerOf = a => peerSource(a, channelOf(a.channel)?.source);
  const peerLabel = a => peerOf(a) === null ? '' : `来访节点${peerOf(a) ? ` · <span translate="no">${esc(peerOf(a))}</span>` : ''}`;
  function isMemberRequest(a) {
    if (!a) return false;
    if (a.request_kind === 'grant') return true;
    if (a.requested_by_role) return a.requested_by_role === 'member';
    if (!a.requested_by) return false;
    if (ctx.P.me?.id === a.requested_by) return ctx.P.me.role !== 'owner';
    const list = ctx.P.data?.users?.value ?? ctx.P.data?.userDirectory?.value;
    const found = list?.find(u => u.id === a.requested_by);
    if (found) return found.role !== 'owner';
    return false;
  }
  function sourceLocation(a, link = false) {
    const channel = channelOf(a.channel);
    if (!channel) return peerLabel(a);
    const label = `<span translate="no">#${esc(channel.name)}</span>`;
    return link ? `<button class="link" data-act="open" data-id="${esc(channel.id)}">${label}</button>` : label;
  }
  function approvalCard({ a, outcome, note, released, decidedBy }, where) {
    const owner = isOwner(ctx.P);
    const memberReq = isMemberRequest(a);
    const isGrantOnly = a.request_kind === 'grant';
    const p = projectOf(a.project);
    const ch = channelOf(a.channel);
    const runner = approvalRunner(a) || '来访节点';
    const isPeer = peerOf(a) !== null;
    const localParts = [p?.name, ch ? `#${ch.name}` : ''].filter(Boolean);
    const sourceBadge = isPeer
      ? `<span class="tag appr-source appr-source-peer">${peerLabel(a)}</span>`
      : where !== 'timeline' && localParts.length
        ? `<span class="tag appr-source" translate="no">${esc(localParts.join(' · '))}</span>`
        : '';
    const statusPill = outcome === 'pending'
      ? '<span class="pill s-sleeping">待确认</span>'
      : `<span class="pill ${outcome === 'deny' || outcome === 'expired' ? 's-paused' : 's-ok'}">${OUTCOME[outcome]}</span>`;

    let headingHtml = a.schedule_summary ? scheduleApprovalHeading(a) : esc(approvalTitle(a));
    let cmdChip = '';
    if (!a.schedule_summary && isGrantOnly && a.cmd && !GRANT_CMD_LABELS[a.cmd] && a.cmd !== '*' && a.cmd !== '*:read') {
      const who = a.requested_by_name || a.requested_by || '成员';
      headingHtml = esc(a.app ? approvalTitle({ ...a, cmd: '*' }) : `${who} 申请权限`);
      cmdChip = `<code class="appr-cmd" translate="no">${esc(a.cmd)}</code>`;
    }

    const safeArgs = isGrantOnly ? null : redactApprovalValue(a.arguments ?? {});
    const preview = a.schedule_summary || isGrantOnly ? '' : approvalPreview({ ...a, arguments: safeArgs });
    const previewHtml = preview ? `<pre class="exec" translate="no">${esc(preview)}</pre>` : '';
    const previewBlock = !preview ? ''
      : (preview.length > 240 || preview.split('\n').length > 4
        ? `<details class="exec-more"><summary translate="no">${esc(preview.split('\n')[0].slice(0, 80))}…</summary>${previewHtml}</details>`
        : previewHtml);
    const rawReason = approvalReason(a);
    const reasonText = isGrantOnly && rawReason === '成员申请能力授权' ? '' : rawReason;
    const reasonHtml = reasonText
      ? `<p class="appr-reason">${a.reason?.trim() ? `<span translate="no">${esc(reasonText)}</span>` : esc(reasonText)}</p>`
      : '';
    const cause = where === 'page' && a.cause_id ? needCall(a.cause_id) : null;
    const requesterLabel = a.requested_by_name || a.requested_by || '';
    const actualDecider = decidedBy || a.decided_by || '';
    const rejectNote = note || a.reject_reason || null;

    let bodyInner = '';
    if (a.schedule_summary) {
      const kv = scheduleApprovalDetails(a, time).map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
      bodyInner = kv ? `<dl class="kv">${kv}</dl>` : '';
    } else if (isGrantOnly) {
      const causeLine = cause && ch
        ? `<p class="appr-meta"><span>起因</span><button class="link" data-act="open" data-id="${esc(a.channel)}">用户 · ${time(cause.created_at)}</button><span class="ask-text" translate="no">${esc(cause.body)}</span></p>`
        : '';
      bodyInner = `${reasonHtml}${causeLine}`;
    } else {
      const argEntries = safeArgs && typeof safeArgs === 'object' && !Array.isArray(safeArgs)
        ? Object.entries(safeArgs).filter(([, v]) => v !== undefined && v !== null && v !== '')
        : [];
      const hasMeaningfulArgs = Array.isArray(safeArgs)
        ? safeArgs.length > 0
        : argEntries.length > 1 || (argEntries.length === 1 && String(argEntries[0][1]).trim() !== preview);
      const rawArgsDetails = hasMeaningfulArgs
        ? `<details class="args"><summary>详情</summary><pre class="exec" translate="no">${esc(JSON.stringify(safeArgs, null, 2))}</pre></details>`
        : '';
      const metaParts = [
        memberReq && requesterLabel ? `<span>触发成员：</span><span translate="no">${esc(requesterLabel)}</span>` : '',
        // 目标是浏览器服务时先看画面再决定（ui.md 第 4 节“浏览器服务”）。
        a.browser ? `<button class="btn sm" id="appr-br-${where}-${esc(a.id)}" data-act="br-open" data-channel="${esc(a.channel ?? '')}" data-v="${esc(a.browser)}">查看画面</button>` : '',
        cause && ch ? `<span>起因</span><button class="link" data-act="open" data-id="${esc(a.channel)}">用户 · ${time(cause.created_at)}</button><span class="ask-text" translate="no">${esc(cause.body)}</span>` : '',
      ].filter(Boolean);
      const metaHtml = metaParts.length ? `<div class="appr-meta">${metaParts.join('')}</div>` : '';
      bodyInner = `${previewBlock}${reasonHtml}${metaHtml}${rawArgsDetails}`;
    }
    const bodyHtml = bodyInner ? `<div class="appr-body">${bodyInner}</div>` : '';

    const err = ctx.P.apprErr[a.id] ? `<span class="field-err" role="alert">${ctx.P.apprErr[a.id]}</span>` : '';
    const busy = ctx.P.busy[`decide:${a.id}`] ? 'disabled' : '';
    let foot = '', actions = '';
    if (outcome === 'pending' && !owner) {
      foot = '<div class="appr-foot appr-readonly"><span>等待所有者审批</span></div>';
    } else if (where === 'schedules') {
      foot = `<div class="appr-actions"><button class="btn sm primary" data-act="appr-once" data-id="${a.id}" data-ai-human-only="true" ${busy}>批准</button><button class="btn sm danger" data-act="schedule-reject" data-id="${a.id}" data-ai-human-only="true" ${busy}>拒绝</button>${err}</div>`;
    } else if (outcome === 'pending') {
      const mg = memberReq && ctx.P.memberGrant?.[a.id];
      const sc = !memberReq && !a.source && a.peer == null && ctx.P.scope[a.id];
      const isBrowsersReq = a.app === 'browsers' || String(a.cmd ?? '').startsWith('browsers.');
      if (mg) {
        const grantLabel = mg.decision === 'channel' ? '确认允许本频道' : (isBrowsersReq ? '确认允许该成员（全局）' : '确认允许该成员');
        foot = `<div class="appr-scope">
          <div>选择授权粒度${a.app ? ` · <code translate="no">${esc(a.app)}</code>` : ''}</div>
          <div class="seg" role="group" aria-label="授权粒度">${GRANT_SCOPE_MODES.map(([v, l]) => `<button type="button" id="mgrant-${where}-${a.id}-${v}" data-act="mgrant-mode" data-id="${a.id}" data-v="${v}" aria-pressed="${mg.mode === v}">${l}</button>`).join('')}</div>
        </div>`;
        actions = `<div class="appr-actions"><button class="btn sm primary" data-act="mgrant-ok" data-id="${a.id}" data-ai-human-only="true" ${busy}>${grantLabel}</button><button class="btn sm" data-act="mgrant-back" data-id="${a.id}">返回</button>${err}</div>`;
      } else if (sc) {
        const also = alsoReleased(pendingList(), a, sc);
        const label = sc === 'project' ? `同意项目内 · ${p?.name ?? ''}` : '始终同意 · 所有项目';
        foot = `<div class="appr-scope">
          <div>将保存规则 ${ruleCode(a.cmd, a.risk === 'interrupt' ? null : a.target)}</div>
          <fieldset class="scope-opts"><legend class="sr">范围</legend>
            ${[['project', '同意项目内'], ['all', '始终同意']].map(([v, l]) => `<label class="scope-opt"><input type="radio" id="scope-${where}-${a.id}-${v}" name="scope-${where}-${a.id}" data-act="scope-sel" data-id="${a.id}" data-v="${v}" ${sc === v ? 'checked' : ''}><strong>${l}</strong><span class="scope-desc">${esc(scopeLine(a, v, p?.name ?? ''))}</span></label>`).join('')}
          </fieldset>
          ${also.length ? `<div class="also"><span class="muted small">同时放行这些等待中的请求</span>${also.map(o => `<div class="also-item"><span>${esc(approvalTitle(o))}</span><span class="muted small">${sourceLocation(o)}${o.project !== a.project ? ` · <span translate="no">${esc(projectOf(o.project)?.name ?? '')}</span>` : ''} · ${time(o.created_at)}</span></div>`).join('')}</div>` : ''}
        </div>`;
        actions = `<div class="appr-actions"><button class="btn sm primary" data-act="scope-ok" data-id="${a.id}" data-ai-human-only="true" ${busy}>${esc(label)}</button><button class="btn sm" data-act="scope-back" data-id="${a.id}">返回</button>${err}</div>`;
      } else if (ctx.P.deny[a.id] != null) {
        const denyLabel = memberReq ? '拒绝原因（可选）' : `给 ${esc(runner)} 的说明（可选）`;
        foot = `<div class="appr-deny"><label for="deny-${where}-${a.id}">${denyLabel}</label>
          <input class="txt" id="deny-${where}-${a.id}" data-deny="${a.id}" value="${esc(ctx.P.deny[a.id])}" maxlength="500" autocomplete="off"></div>`;
        actions = `<div class="appr-actions"><button class="btn sm danger-solid" data-act="deny-ok" data-id="${a.id}" data-ai-human-only="true" ${busy}>拒绝</button><button class="btn sm" data-act="deny-back" data-id="${a.id}">返回</button>${err}</div>`;
      } else if (memberReq) {
        const allowChannelGrant = Boolean(a.channel && a.cmd !== 'project.create' && !isBrowsersReq);
        const allowUserLabel = isBrowsersReq ? '允许该成员（全局）' : '允许该成员';
        foot = `<div class="appr-actions">${isGrantOnly ? '' : `<button class="btn sm primary" data-act="appr-once" data-id="${a.id}" data-ai-human-only="true" ${busy}>仅这次</button>`}<button class="btn sm${isGrantOnly ? ' primary' : ''}" data-act="appr-grant-user" data-id="${a.id}" data-ai-human-only="true" ${busy}>${allowUserLabel}</button>${allowChannelGrant ? `<button class="btn sm" data-act="appr-grant-channel" data-id="${a.id}" data-ai-human-only="true" ${busy}>允许本频道</button>` : ''}<button class="btn sm danger" data-act="appr-deny" data-id="${a.id}" data-ai-human-only="true" ${busy}>拒绝</button>${err}</div>`;
      } else {
        foot = `<div class="appr-actions"><button class="btn sm primary" data-act="appr-once" data-id="${a.id}" data-ai-human-only="true" ${busy}>仅这次</button>${a.source || a.peer != null ? '' : `<button class="btn sm" data-act="appr-long" data-id="${a.id}" data-ai-human-only="true" ${busy}>长期同意</button>`}<button class="btn sm danger" data-act="appr-deny" data-id="${a.id}" data-ai-human-only="true" ${busy}>拒绝</button>${err}</div>`;
      }
    } else {
      const reReqApp = inferAppFromCmd(a.cmd, a.app) ?? '';
      const reReqBtn = canReRequest(a, outcome)
        ? `<button type="button" class="btn sm appr-rerequest" data-act="appr-rerequest" data-id="${a.id}" data-cmd="${esc(a.cmd ?? '')}" data-app="${esc(reReqApp)}" data-project="${esc(a.project ?? '')}" data-channel="${esc(a.channel ?? '')}">重新申请</button>`
        : '';
      const summaryParts = [];
      if (outcome === 'deny' && rejectNote) {
        summaryParts.push(`<span class="appr-note"><span>${memberReq ? '拒绝原因：' : '说明：'}</span><span translate="no">${esc(rejectNote)}</span></span>`);
      } else if (!isGrantOnly || (outcome !== 'deny' && outcome !== 'expired')) {
        summaryParts.push(`<span>${esc(nextStep(a, outcome))}</span>`);
      }
      if (actualDecider) {
        summaryParts.push(`<span class="appr-decider"><span>处理人：</span><span translate="no">${esc(actualDecider)}</span></span>`);
      }
      if (released != null) {
        summaryParts.push(`<span>${released ? `已添加规则 · 同时放行 ${released} 个等待中的请求` : '已添加规则'}</span><button class="link" data-act="go" data-view="approvals" data-tab="rules">管理规则</button>`);
      }
      if (summaryParts.length || reReqBtn) {
        foot = `<div class="outcome appr-foot">${summaryParts.join('')}${reReqBtn}</div>`;
      }
    }
    return `<article class="appr${outcome === 'pending' ? ' is-pending' : ' is-done'}">
      <div class="appr-head"><div class="appr-title"><h3>${headingHtml}</h3>${cmdChip}${sourceBadge}${statusPill}</div></div>
      ${bodyHtml}${foot}${actions}</article>`;
  }
  const sheet = (entering = false) => {
    const a = pendingOf(ctx.P.sheet) ?? ctx.P.decided.get(ctx.P.sheet)?.a;
    if (!a) return '';
    const card = pendingOf(ctx.P.sheet) ? { a, outcome: 'pending' } : ctx.P.decided.get(ctx.P.sheet);
    return `<div class="scrim sheet-scrim${entering ? ' is-entering' : ''}" data-act="sheet-scrim"><div class="modal sheet" role="dialog" aria-modal="true" aria-label="确认">${approvalCard(card, 'sheet')}
      <button class="btn" data-act="sheet-close">稍后再说</button></div></div>`;
  };

  async function decide(id, decision, note = '', { grantScopeMode } = {}) {
    const a = pendingOf(id);
    if (!a || ctx.P.busy[`decide:${id}`]) return;
    delete ctx.P.apprErr[id];
    const page = ctx.P;
    const args = {
      id,
      decision,
      ...(note ? { reason: note } : {}),
      ...(grantScopeMode ? { grant_scope_mode: grantScopeMode } : {}),
    };
    const pending = write(`decide:${id}`, 'approval.decide', args);
    render();
    try {
      const result = await pending;
      if (page !== ctx.P) return;
      const others = result.rule ? result.released.filter(x => x !== id) : [];
      ctx.P.decided.set(id, {
        a,
        outcome: DECISION_OUTCOME[decision],
        note: result.reject_reason ?? (note || null),
        decidedBy: result.decided_by ?? ctx.P.me?.account ?? null,
        released: result.rule ? others.length : undefined,
      });
      for (const o of others) { const other = pendingOf(o); if (other) ctx.P.decided.set(o, { a: other, outcome: 'rule', decidedBy: result.decided_by ?? null }); }
      ctx.P.recent = [id, ...others, ...ctx.P.recent.filter(x => x !== id && !others.includes(x))];
      ctx.P.approvals = pendingList().filter(x => x.id !== id && !others.includes(x.id));
      delete ctx.P.scope[id];
      delete ctx.P.deny[id];
      if (ctx.P.memberGrant) delete ctx.P.memberGrant[id];
      if (ctx.P.sheet === id) ctx.P.sheet = null;
      advance();
      if (result.rule) refreshRules();
    } catch (error) {
      if (error instanceof SessionEnded || page !== ctx.P) return;
      console.error(error);
      ctx.P.apprErr[id] = '无法提交，请重试。';
      refreshApprovals();
    }
    render();
  }

  // ---------- 待确认页 ----------
  const narrow = () => window.innerWidth < 1200;
  const apprOrder = () => approvalGroups(pendingList(), ctx.P.projects, ctx.P.projectId).flatMap(g => g.items);
  function apprItem(card, selId) {
    const { a, outcome } = card;
    const memberReq = isMemberRequest(a);
    const isGrantOnly = a.request_kind === 'grant';
    const requester = !isGrantOnly && memberReq && (a.requested_by_name || a.requested_by);
    const side = outcome === 'pending' ? `<span class="ai-wait">已等 ${waitMinutes(a.created_at, Date.now())} 分</span>`
      : `<span class="pill ${outcome === 'deny' || outcome === 'expired' ? 's-paused' : 's-ok'}">${OUTCOME[outcome]}</span>`;
    let metaInner = '';
    if (isGrantOnly) {
      const isCustomCmd = Boolean(a.cmd && !GRANT_CMD_LABELS[a.cmd] && a.cmd !== '*' && a.cmd !== '*:read');
      metaInner = [
        a.channel ? sourceLocation(a) : '',
        isCustomCmd ? `<code>${esc(a.cmd)}</code>` : '',
      ].filter(Boolean).join(' · ');
    } else {
      metaInner = `${requester ? `<span class="tag" translate="no">${esc(requester)}</span>` : ''}${peerOf(a) !== null ? peerLabel(a) : `<span translate="no">${esc(approvalRunner(a))}</span>${a.channel ? ` · ${sourceLocation(a)}` : ''}`}${a.target ? ` · <code>${esc(a.target)}</code>` : ''}`;
    }
    return `<li><button class="appr-item" id="appr-i-${a.id}" data-act="appr-sel" data-id="${a.id}" data-appr-item="1" data-ai-id="approvals.item.${a.id}" data-ai-safe-click="view_detail" aria-current="${a.id === selId}">
      <span class="ai-what">${a.schedule_summary ? scheduleApprovalHeading(a) : esc(approvalTitle(a))}</span>${side}
      ${metaInner ? `<span class="ai-meta">${metaInner}</span>` : ''}
    </button></li>`;
  }
  function approvalsView() {
    const owner = isOwner(ctx.P);
    const proj = curProject();
    const all = pendingList();
    const recent = ctx.P.recent.map(id => ctx.P.decided.get(id)).filter(Boolean);
    const tabs = `<div class="seg-tabs" role="tablist">
      <button role="tab" aria-selected="${ctx.P.apprTab === 'pending'}" data-act="appr-tab" data-v="pending" data-ai-id="approvals.tab.pending" data-ai-safe-click="switch_tab">待确认${all.length ? ` <span class="count">${all.length}</span>` : ''}</button>
      <button role="tab" aria-selected="${ctx.P.apprTab === 'rules'}" data-act="appr-tab" data-v="rules" data-ai-id="approvals.tab.rules" data-ai-safe-click="switch_tab">规则${ctx.P.rules?.length ? ` <span class="count muted-count">${ctx.P.rules.length}</span>` : ''}</button></div>`;
    const autoHint = owner && proj ? `<div class="auto-hint">自动执行 <span translate="no">${esc(proj.name)}</span><span class="pill ${proj.auto_run ? 's-ok' : 's-idle'}">${proj.auto_run ? '已启用' : '已禁用'}</span></div>` : '';
    let body;
    if (ctx.P.apprTab === 'rules') body = rulesView();
    else if (ctx.P.apprFailed && !ctx.P.approvals) body = failBlock('appr-retry');
    else if (!ctx.P.approvals) body = skeleton();
    else {
      const order = apprOrder();
      const sel = [...order.map(a => ({ a, outcome: 'pending' })), ...recent].find(c => c.a.id === ctx.P.apprSel) ?? (order.length ? { a: order[Math.min(ctx.P.apprIdx, order.length - 1)], outcome: 'pending' } : null);
      ctx.P.apprSel = sel?.a.id ?? null;
      ctx.P.apprIdx = Math.max(0, order.findIndex(a => a.id === ctx.P.apprSel));
      const sections = approvalGroups(all, ctx.P.projects, ctx.P.projectId).map(g => `<section class="appr-proj"><h2 class="sub-h">${g.project ? `<span translate="no">${esc(projectOf(g.project)?.name ?? g.project)}</span>` : '<span>全局</span>'} <span class="count">${g.items.length}</span></h2><ul class="appr-list card">${g.items.map(a => apprItem({ a, outcome: 'pending' }, ctx.P.apprSel)).join('')}</ul></section>`).join('');
      const lists = (sections || '<div class="card-empty"><span>没有待确认的请求</span></div>')
        + (recent.length ? `<section class="appr-proj"><h2 class="sub-h">刚处理的</h2><ul class="appr-list card">${recent.map(c => apprItem(c, ctx.P.apprSel)).join('')}</ul></section>` : '');
      const detail = sel ? `<section class="appr-detail" id="appr-detail" aria-label="请求详情"><div class="appr-detail-head"><button class="btn sm appr-back" id="appr-back" data-act="appr-back" data-ai-id="approvals.back" data-ai-safe-click="close_panel">返回</button>
        <h2 class="sub-h appr-detail-h">${sel.a.project ? `<span translate="no">${esc(projectOf(sel.a.project)?.name ?? sel.a.project)}</span>` : '<span>全局</span>'}${sourceLocation(sel.a, true) ? ` · ${sourceLocation(sel.a, true)}` : ''}</h2></div>${approvalCard(sel, 'page')}</section>` : '';
      body = `<div class="appr-split${sel ? ' has-detail' : ''}${sel && ctx.P.apprDetail ? ' show-detail' : ''}"><div class="appr-lists">${lists}</div>${detail}</div>`;
    }
    return `<div class="head"><h1>审批</h1>${autoHint}</div>
      <div class="scroll${ctx.P.apprTab === 'pending' ? ' appr-scroll' : ''}"><div class="pad">${ctx.slotWidgets?.('approvals.top', { projectId: ctx.P.projectId }) ?? ''}${tabs}${body}</div></div>`;
  }
  // 处理完一条：选中原位置上的下一条，窄屏回到列表。
  function advance() {
    if (ctx.P.view !== 'approvals' || ctx.P.sheet) return;
    const order = apprOrder(), next = order[Math.min(ctx.P.apprIdx, order.length - 1)];
    ctx.P.apprSel = next?.id ?? null; ctx.P.apprDetail = false;
    S.focus = next ? `#appr-i-${next.id}` : '.seg-tabs [aria-selected="true"]';
  }
  function ruleCmdHtml(r) {
    const appKey = String(r.app ?? '').trim().toLowerCase();
    const appLabel = appKey ? BUILTIN_APP_LABELS[appKey] : null;
    const cmdLabel = r.cmd === '*' ? '全部' : r.cmd === '*:read' ? '仅查看' : GRANT_CMD_LABELS[r.cmd] ?? null;
    const cmdHtml = cmdLabel ? `<span>${cmdLabel}</span>` : `<code>${esc(r.cmd)}</code>`;
    if (!r.app || (!appLabel && cmdLabel && (appKey === 'project' || appKey === 'channel'))) return cmdHtml;
    if (appLabel && cmdLabel && appLabel === cmdLabel) return `<span>${cmdLabel}</span>`;
    const appHtml = appLabel ? `<span>${appLabel}</span>` : `<code translate="no">${esc(r.app)}</code>`;
    return `${appHtml} · ${cmdHtml}`;
  }
  function rulesView() {
    const owner = isOwner(ctx.P);
    if (ctx.P.rulesFailed && !ctx.P.rules) return failBlock('rules-retry');
    if (!ctx.P.rules) return skeleton();
    if (!ctx.P.rules.length) return owner ? '<div class="card-empty"><span>还没有规则</span><span class="small">在确认卡片上选“长期同意”添加</span></div>' : '<div class="card-empty"><span>尚无已获批的授权规则</span></div>';
    const rows = ctx.P.rules.map(r => {
      const scope = r.scope === 'all' ? '所有项目' : `本项目 · <span translate="no">${esc(projectOf(r.project)?.name ?? r.project ?? '')}</span>`;
      const from = needCall(r.created_from);
      const fromCh = from && channelOf(from.channel);
      const ask = owner && ctx.P.confirm?.kind === 'rule' && ctx.P.confirm.id === r.id;
      const grantee = r.grantee_type === 'user'
        ? `<span>用户：</span><span translate="no">${esc(r.grantee_name ?? r.grantee_id ?? '')}</span>`
        : r.grantee_type === 'channel'
          ? `<span>频道：</span><span translate="no">#${esc(r.grantee_name ?? r.grantee_id ?? '')}</span>`
          : '所有者';
      const sourceText = r.source === 'pregrant' ? '预授权' : (fromCh ? `<span translate="no">#${esc(fromCh.name)}</span>` : '审批授权');
      const cmdCell = ruleCmdHtml(r);
      const expiryHtml = r.expires_at ? ` · 有效期至 ${time(r.expires_at)}` : '';
      return `<li class="rule-row">
        <span class="r-cmd">${cmdCell}</span><span class="r-target">${r.target ? `<code>${esc(r.target)}</code>` : '—'}</span><span class="r-grantee">${grantee}</span><span class="r-scope">${scope}</span>
        <span class="r-meta">${sourceText}${expiryHtml} · ${time(r.created_at)}</span><span class="r-meta">${r.last_used_at ? time(r.last_used_at) : '还没用过'}</span>
        <span class="r-act">${owner ? `<button class="btn sm danger" id="rule-revoke-${r.id}" data-act="rule-revoke" data-id="${r.id}" data-ai-human-only="true">撤销</button>` : ''}</span>
        ${ask ? `<div class="r-ask"><div class="inline-ask">${ruleCode(r.cmd, r.target)} 会重新询问。<button class="btn sm danger-solid" data-act="rule-revoke-ok" data-id="${r.id}" data-ai-human-only="true">撤销</button><button class="btn sm" data-act="confirm-cancel">取消</button></div>${ctx.P.ruleErr === r.id ? '<span class="field-err" role="alert">无法撤销，请重试。</span>' : ''}</div>` : ''}
      </li>`;
    }).join('');
    return `<div class="rules-wrap"><ul class="rules card">
      <li class="rule-row rule-th" aria-hidden="true"><span>指令</span><span>目标</span><span>对象</span><span>范围</span><span>来源</span><span>最近使用</span><span></span></li>${rows}</ul></div>`;
  }

  async function revokeRule(id) {
    const page = ctx.P;
    ctx.P.ruleErr = null;
    try {
      await write(`revoke:${id}`, 'rule.revoke', { id });
      if (page !== ctx.P) return;
      ctx.P.confirm = null;
      S.focus = '.seg-tabs [aria-selected="true"]';
      ctx.P.rules = (ctx.P.rules ?? []).filter(r => r.id !== id);
      refreshRules();
    } catch (error) {
      if (error instanceof SessionEnded || page !== ctx.P) return;
      console.error(error);
      ctx.P.ruleErr = id;
    }
    render();
  }

  // 关闭底部弹层时焦点回到打开它的“查看详情”。
  const closeSheet = () => { S.focus = `[data-act="sheet"][data-id="${ctx.P.sheet}"]`; ctx.P.sheet = null; };

  const acts = {
    sheet: el => { ctx.P.sheet = Number(el.dataset.id); S.focus = '.sheet button'; },
    'sheet-close': () => closeSheet(),
    'sheet-scrim': (el, e) => { if (e.target !== el) return false; closeSheet(); },
    'schedule-reject': el => { decide(Number(el.dataset.id), 'reject'); return false; },
    'appr-once': el => { decide(Number(el.dataset.id), 'once'); return false; },
    'appr-deny': el => { ctx.P.deny[el.dataset.id] = ''; S.focus = `#deny-${cardWhere()}-${el.dataset.id}`; },
    'deny-back': el => { delete ctx.P.deny[el.dataset.id]; },
    'deny-ok': el => { const id = Number(el.dataset.id); decide(id, 'reject', ctx.P.deny[id].trim()); return false; },
    'appr-long': el => { ctx.P.scope[el.dataset.id] = 'project'; S.focus = `#scope-${cardWhere()}-${el.dataset.id}-project`; },
    'appr-grant-user': el => {
      const id = Number(el.dataset.id), a = pendingOf(id);
      if (!a) return false;
      const isBrowsersReq = a.app === 'browsers' || String(a.cmd ?? '').startsWith('browsers.');
      if (a.app && a.request_kind !== 'grant') {
        (ctx.P.memberGrant ??= {})[id] = { decision: isBrowsersReq ? 'all' : 'project', mode: 'cmd' };
        S.focus = `#mgrant-${cardWhere()}-${id}-cmd`;
        return;
      }
      decide(id, a.cmd === 'project.create' || isBrowsersReq || a.project == null ? 'all' : 'project');
      return false;
    },
    'appr-rerequest': el => {
      const reqCmd = (el.dataset.cmd ?? '').trim();
      const reqApp = (el.dataset.app ?? '').trim() || null;
      const reqProject = (el.dataset.project ?? '').trim() || null;
      const reqChannel = (el.dataset.channel ?? '').trim() || null;
      if (!reqCmd || !isGrantableCommandClient(reqCmd, reqApp)) return false;
      if (ctx.P.sheet) ctx.P.sheet = null;
      ctx.openRequestGrantModal?.({
        cmd: reqCmd,
        app: reqApp,
        project: reqProject,
        channel: reqChannel,
        reRequest: true,
      }, el);
    },
    'appr-grant-channel': el => {
      const id = Number(el.dataset.id), a = pendingOf(id);
      if (!a) return false;
      if (a.app && a.request_kind !== 'grant') {
        (ctx.P.memberGrant ??= {})[id] = { decision: 'channel', mode: 'cmd' };
        S.focus = `#mgrant-${cardWhere()}-${id}-cmd`;
        return;
      }
      decide(id, 'channel');
      return false;
    },
    'mgrant-mode': el => {
      const id = Number(el.dataset.id);
      if (ctx.P.memberGrant?.[id]) ctx.P.memberGrant[id].mode = el.dataset.v;
      S.focus = `#mgrant-${cardWhere()}-${id}-${el.dataset.v}`;
    },
    'mgrant-back': el => { if (ctx.P.memberGrant) delete ctx.P.memberGrant[Number(el.dataset.id)]; },
    'mgrant-ok': el => {
      const id = Number(el.dataset.id), mg = ctx.P.memberGrant?.[id];
      if (!mg) return false;
      decide(id, mg.decision, '', { grantScopeMode: mg.mode });
      return false;
    },
    'scope-sel': el => { ctx.P.scope[el.dataset.id] = el.dataset.v; S.focus = `#scope-${cardWhere()}-${el.dataset.id}-${el.dataset.v}`; },
    'scope-back': el => { delete ctx.P.scope[el.dataset.id]; },
    'scope-ok': el => { const id = Number(el.dataset.id); decide(id, ctx.P.scope[id] === 'all' ? 'all' : 'project'); return false; },
    'appr-sel': el => { ctx.P.apprSel = Number(el.dataset.id); ctx.P.apprDetail = true; if (narrow()) S.focus = '#appr-back'; },
    'appr-back': () => { ctx.P.apprDetail = false; S.focus = `#appr-i-${ctx.P.apprSel}`; },
    'appr-tab': el => { ctx.P.apprTab = el.dataset.v; ctx.P.confirm = null; },
    'rule-revoke': el => { ctx.P.confirm = { kind: 'rule', id: Number(el.dataset.id) }; ctx.P.ruleErr = null; S.focus = '.r-ask .danger-solid'; },
    'rule-revoke-ok': el => { revokeRule(Number(el.dataset.id)); return false; },
  };

  function scheduleApprovals(project) {
    const plans = pendingList().filter(a => a.project === project && a.schedule_summary);
    return plans.length ? `<section class="schedule-approvals" aria-label="审批">${plans.map(a => approvalCard({ a, outcome: 'pending' }, 'schedules')).join('')}</section>` : '';
  }
  return { scheduleApprovals, views: { approvals: approvalsView }, keys: { approvals: () => (isOwner(ctx.P) ? ['users'] : []) }, acts, cardOf, approvalCard, sheet, closeSheet, order: apprOrder, narrow };
}
