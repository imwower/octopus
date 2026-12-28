import { isOwner } from '../model.js';
import { esc, markdown } from '../ui.js';
import { scheduleKinds, scheduleOverlap, scheduleNotify } from './schedule-labels.js';

const scheduleStates = {
  idle: ['s-idle', '未运行'], running: ['s-running', '运行中'], done: ['s-ok', '已完成'],
  failed: ['s-paused', '运行失败'], skipped: ['s-idle', '已跳过'], paused_app_disabled: ['s-paused', '来源应用不可用'],
};
const SUMMARY_COLLAPSE_LINES = 4;
const SUMMARY_COLLAPSE_CHARS = 180;
const isLongSummary = text => {
  const value = String(text ?? '').trim();
  return value.length > SUMMARY_COLLAPSE_CHARS || value.split(/\r\n?|\n/).length > SUMMARY_COLLAPSE_LINES;
};
const scheduleRunKey = (scheduleId, run, index) => `${scheduleId}:${run.id ?? `${run.started_at ?? ''}:${index}`}`;
function revealCollapsedRun(key) {
  const toggle = document.querySelector?.(`.schedule-run-toggle[data-key="${CSS.escape(key)}"]`);
  if (!toggle) return;
  const target = toggle.closest?.('.schedule-run') ?? toggle;
  const scroll = target.closest?.('.scroll') ?? document.querySelector?.('.main .scroll:not(#tl-scroll)');
  if (scroll && typeof target.getBoundingClientRect === 'function' && typeof scroll.getBoundingClientRect === 'function') {
    const view = scroll.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    const btn = typeof toggle.getBoundingClientRect === 'function' ? toggle.getBoundingClientRect() : box;
    if (view.bottom > view.top) {
      if (box.top < view.top) scroll.scrollTop = Math.max(0, scroll.scrollTop + box.top - view.top - 12);
      else if (btn.bottom > view.bottom) scroll.scrollTop = Math.max(0, scroll.scrollTop + btn.bottom - view.bottom + 12);
      return;
    }
  }
  toggle.scrollIntoView?.({ block: 'nearest' });
}
const schedulePill = status => `<span class="pill ${scheduleStates[status][0]}">${scheduleStates[status][1]}</span>`;
const scheduleText = value => `<span translate="no">${esc(value)}</span>`;
function schedulePage({ schedules, selected, runs, channels, time, error, approvals, expandedRuns, slotHtml = '', owner = true }) {
  const when = value => value == null ? '—' : time(value);
  const channel = id => scheduleText(channels.find(entry => entry.id === id)?.name ?? '—');
  const list = schedules.map(item => {
    const active = item.id === selected?.id;
    return `<li class="schedule-item${active ? ' is-selected' : ''}"><button type="button" class="schedule-select" data-act="schedule-select" data-id="${esc(item.id)}" aria-current="${active}" data-ai-id="schedules.item.${esc(item.id)}" data-ai-safe-click="view_detail"><span class="schedule-name">${scheduleText(item.name)}</span><span class="schedule-meta small"><span class="tag">${scheduleKinds[item.trigger_kind]}</span>${channel(item.channel_id)}${schedulePill(item.last_status)}${item.next_run_at != null ? when(item.next_run_at) : ''}</span></button>${owner ? `<label class="schedule-switch"><input class="toggle" type="checkbox" role="switch" data-ai-id="schedules.toggle.${esc(item.id)}" data-ai-human-only="true" aria-label="启用计划 ${esc(item.name)}" data-act="schedule-toggle" data-id="${esc(item.id)}"${item.enabled ? ' checked' : ''}></label>` : ''}</li>`;
  }).join('');
  let details = '';
  if (selected) {
    const { id, name, trigger_kind, cron_expr, timezone, run_at, event_type, source_app, filter_json, prompt, overlap_policy, notify_mode } = selected;
    const trigger = trigger_kind === 'cron' ? scheduleText(`${cron_expr} · ${timezone}`) : trigger_kind === 'once' ? when(run_at) : scheduleText([event_type, source_app].filter(Boolean).join(' · '));
    const showNextRun = trigger_kind !== 'event' || selected.next_run_at != null;
    const filters = filter_json ? Object.entries(filter_json) : [];
    const runItems = runs.map((run, index) => {
      const key = scheduleRunKey(id, run, index);
      const long = run.summary ? isLongSummary(run.summary) : false;
      const expanded = long && expandedRuns?.has(key);
      const summary = run.summary
        ? `<div class="schedule-run-body"><div class="md schedule-run-md${long && !expanded ? ' is-clamped' : ''}" translate="no">${markdown(run.summary)}</div>${long ? `<button type="button" class="link schedule-run-toggle" data-ai-id="schedules.run_toggle.${esc(key)}" data-ai-safe-click="expand" data-act="schedule-run-toggle" data-key="${esc(key)}" aria-expanded="${expanded}">${expanded ? '收起' : '展开'}</button>` : ''}</div>`
        : '';
      return `<li class="schedule-run"><div class="schedule-run-head">${when(run.started_at)}${schedulePill(run.status)}</div>${summary}</li>`;
    }).join('');
    details = `<div class="schedule-detail"><section class="card"><div class="card-head item-row"><h2>${scheduleText(name)}</h2>${owner ? `<div class="schedule-actions"><button class="btn sm" data-act="schedule-run" data-id="${esc(id)}" data-ai-human-only="true"${selected.last_status === 'paused_app_disabled' ? ' disabled' : ''}>立即运行</button><button class="btn sm" data-act="schedule-toggle" data-id="${esc(id)}" data-v="${!selected.enabled}" data-ai-human-only="true">${selected.enabled ? '暂停' : '启用'}</button><button class="btn sm danger" data-act="schedule-delete" data-id="${esc(id)}" data-ai-human-only="true">删除</button></div>` : ''}</div>
      <dl class="schedule-facts"><div class="schedule-fact"><dt>目标频道</dt><dd>${channel(selected.channel_id)}</dd></div><div class="schedule-fact schedule-fact-wide"><dt>触发方式</dt><dd><span class="tag">${scheduleKinds[trigger_kind]}</span>${trigger}</dd></div>${showNextRun ? `<div class="schedule-fact"><dt>下次运行</dt><dd>${when(selected.next_run_at)}</dd></div>` : ''}<div class="schedule-fact"><dt>并发策略</dt><dd>${scheduleOverlap[overlap_policy]}</dd></div><div class="schedule-fact"><dt>汇报策略</dt><dd>${scheduleNotify[notify_mode]}</dd></div></dl>
      ${filters.length ? `<div class="schedule-section"><div class="schedule-section-label">筛选条件</div><div class="schedule-filters">${filters.map(([key, value]) => `<span class="schedule-filter" translate="no"><span class="schedule-filter-key">${esc(key)}</span><span class="schedule-filter-sep">=</span><code class="schedule-filter-val">${esc(JSON.stringify(value))}</code></span>`).join('')}</div></div>` : ''}
      <div class="schedule-section"><div class="schedule-section-label">任务说明</div><div class="schedule-prompt" translate="no">${esc(prompt)}</div></div></section>
      <section class="card schedule-runs"><div class="card-head"><h2>运行记录</h2></div>${runs.length ? `<ul class="list">${runItems}</ul>` : '<div class="card-empty">还没有运行记录</div>'}</section></div>`;
  }
  return `<div class="head"><h1>计划</h1></div><div class="scroll"><div class="pad">${slotHtml}${approvals}${error ? `<p class="field-err" role="alert">${error}</p>` : ''}${schedules.length ? `<div class="split schedule-split"><ul class="list card schedule-list" data-ai-id="schedules.list">${list}</ul>${details}</div>` : `<div class="card card-empty"><span>还没有计划</span><span class="small">在频道里请 Agent 创建计划</span></div>`}</div></div>`;
}

export function schedulesPages(ctx, scheduleApprovals) {
  const project = () => ctx.curProject()?.id;
  const state = () => ctx.state('schedules', () => ({ selected: {}, expandedRuns: new Set(), busy: false, error: '' }));
  const listKey = (pid = project()) => `schedules:${pid}`;
  const detailKey = (pid, id) => `schedule:${pid}:${id}`;
  const cached = () => ctx.P.data[listKey()]?.value;
  const selected = () => cached()?.schedules.find(item => item.id === state().selected[project()]) ?? cached()?.schedules[0];
  const refresh = (pid, id) => ctx.refresh(listKey(pid), detailKey(pid, id));
  function view() {
    const pid = project();
    const approvals = scheduleApprovals(pid);
    const result = ctx.need(listKey());
    if (result.block) return `<div class="head"><h1>计划</h1></div><div class="scroll"><div class="pad">${approvals}${result.block}</div></div>`;
    const item = selected();
    const detail = item && state().deleting !== item.id && ctx.data(detailKey(pid, item.id)).value;
    return schedulePage({ schedules: result.values[0].schedules, selected: item, runs: detail?.runs ?? item?.recent_runs ?? [],
      channels: ctx.channelsOf(pid), time: ctx.time, error: state().error, approvals, expandedRuns: state().expandedRuns, slotHtml: ctx.slotWidgets?.('schedules.top', { projectId: pid }) ?? '', owner: isOwner(ctx.P) });
  }
  async function action(name, id, args = {}, pid = project()) {
    if (!isOwner(ctx.P)) return false;
    const page = ctx.P;
    const st = state();
    if (st.busy) return false;
    st.busy = true;
    st.error = '';
    if (name === 'delete') {
      st.deleting = id;
      delete page.data[detailKey(pid, id)];
    }
    try {
      await ctx.write(`schedule:${id}:${name}`, `schedule.${name}`, { project_id: pid, id, ...args });
      await refresh(pid, id);
    } catch (error) {
      if (ctx.gone(error, page)) return false;
      st.error = '无法更新计划，请重试';
      await refresh(pid, id);
    } finally { st.busy = false; st.deleting = null; }
    if (page === ctx.P) ctx.render();
    return false;
  }
  return {
    views: { schedules: view }, keys: { schedules: () => [listKey()] },
    modals: { 'schedule-confirm': m => ({ title: `删除 ${m.name}？`, modalClass: 'modal-sm', body: '',
      actions: '<button class="btn danger-solid" data-act="schedule-delete-ok" data-ai-human-only="true">删除</button>' }) },
    acts: {
      'schedule-select': el => { state().selected[project()] = el.dataset.id; state().error = ''; },
      'schedule-run-toggle': el => {
        const set = state().expandedRuns;
        const key = el.dataset.key;
        const collapsing = set.has(key);
        if (collapsing) set.delete(key);
        else set.add(key);
        if (!collapsing) return;
        ctx.render();
        revealCollapsedRun(key);
        return false;
      },
      'schedule-toggle': (el, e) => { if (e && e.isTrusted === false) return false; void action('update', el.dataset.id, { enabled: el.dataset.v ? el.dataset.v === 'true' : el.checked }); return false; },
      'schedule-run': (el, e) => { if (e && e.isTrusted === false) return false; void action('run_now', el.dataset.id); return false; },
      'schedule-delete': el => {
        const item = selected();
        ctx.openModal({ kind: 'schedule-confirm', id: item.id, name: item.name, pid: project(), cid: item.channel_id }, el);
      },
      'schedule-delete-ok': (_el, e) => { if (e && e.isTrusted === false) return false; const { id, pid } = ctx.P.modal; ctx.closeModal(); void action('delete', id, {}, pid); },
    },
  };
}
