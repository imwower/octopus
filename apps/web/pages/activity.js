// 动态面板（docs/ui.md 第 3.4 节）：当前频道的角色、运行记录和运行连接。
// 用到的 cmd：agent.list（经外壳的 refreshAgents）、history.search/get、history.chain_stats（记录、原文和执行链统计）、conn.list/close（活跃 shell 连接）、desktop.list（工作台）。
import { recordResult, recordSource, peerSource, peerResult, peerCommand, agentName, AGENT_STATE, agentState, isOwner, myCallerOf, resolveWorkerAlertMessages } from '../model.js';
import { scheduleApprovalDetails, scheduleApprovalHeading } from './approvals.js';
import { esc, I, RESOURCE_KINDS, renderResourceRow, recordResultPill, recordResultError, fetchPeerArtifact, syncAttrs } from '../ui.js';
import { recordWithPeerResult, recordCallLabel, recordRuleTag, runRecordRow } from './run-record.js';
import { pauseReasonText } from '../pause-i18n.js';

const TYPE = { message: '消息', call: '动作', report: '系统事件' };
const TABS = { status: '状态', assets: '资源', records: '记录' };
const KINDS = RESOURCE_KINDS;

function patchChildren(parent, children) {
  const keep = new Set(children);
  for (const child of Array.from(parent.childNodes)) if (!keep.has(child)) child.remove();
  let cursor = parent.firstChild;
  for (const child of children) {
    if (child === cursor) cursor = cursor.nextSibling;
    else parent.insertBefore(child, cursor);
  }
}

export function patchRecordsPanel(oldPanel, nextPanel) {
  const oldBody = oldPanel?.querySelector?.('#activity-body');
  const nextBody = nextPanel?.querySelector?.('#activity-body');
  if (oldBody?.dataset.tab !== 'records' || nextBody?.dataset.tab !== 'records' || oldBody.dataset.channel !== nextBody.dataset.channel) return false;
  const oldList = oldBody.querySelector('[data-record-list]');
  const nextList = nextBody.querySelector('[data-record-list]');
  const reuseEqual = (prev, next) => prev?.isEqualNode(next) ? prev : next;
  if (oldList && nextList) {
    const rows = new Map(Array.from(oldList.children).filter(node => node.matches('.rec[data-id]')).map(node => [node.dataset.id, node]));
    patchChildren(oldList, Array.from(nextList.children, node => reuseEqual(rows.get(node.dataset.id), node)));
  }
  syncAttrs(oldBody, nextBody);
  syncAttrs(oldPanel, nextPanel);
  const prevBodyChildren = Array.from(oldBody.children);
  patchChildren(oldBody, Array.from(nextBody.children, (node, i) => (node === nextList && oldList) ? oldList : reuseEqual(prevBodyChildren[i], node)));
  const prevPanelChildren = Array.from(oldPanel.childNodes);
  patchChildren(oldPanel, Array.from(nextPanel.childNodes, (node, i) => node === nextBody ? oldBody : reuseEqual(prevPanelChildren[i], node)));
  return true;
}

export function activityPanel(ctx, tools) {
  const { cmd, time, fmtTime } = ctx;
  // 地址的 host 段淡化：w1.ch1<.local>。
  const addr = address => {
    const at = address.lastIndexOf('.');
    return `<code class="addr" translate="no">${esc(address.slice(0, at))}<span class="host">${esc(address.slice(at))}</span></code>`;
  };
  const listState = ch => (ctx.state('channelActivity', () => new Map()).get(ch) ?? initActivity(ch));
  function initActivity(ch) {
    const state = { tab: 'status', kind: 'all', q: '', query: '', records: { open: new Set(), chainStats: new Map() }, assets: {} };
    ctx.state('channelActivity', () => new Map()).set(ch, state);
    return state;
  }
  const compareRecords = (a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id;
  // 跳转补取的离散记录不参与分页重叠判断，也不改变翻页游标。
  function recordsWithExtras(cfg) {
    if (!cfg.extra?.size) return cfg.value;
    const byId = new Map(cfg.extra);
    for (const item of cfg.value?.items ?? []) byId.set(item.id, item);
    return { has_more: false, next_before: null, pages: 1, ...cfg.value, items: [...byId.values()].sort(compareRecords) };
  }
  function list(ch, type) {
    const st = listState(ch), cfg = st[type];
    const resource = type === 'assets';
    return ctx.data(`${type === 'records' ? 'activity' : 'assets'}:${ch}`, async () => {
      const { kind, query: q } = st;
      const generation = cfg.generation;
      if (resource) {
        const append = cfg.append && cfg.value?.next_offset != null;
        cfg.append = false;
        const pages = append ? 1 : (cfg.pages ?? 1);
        const items = append ? [...cfg.value.items] : [];
        let offset = append ? cfg.value.next_offset : 0;
        for (let page = 0; page < pages && offset != null; page++) {
          const next = await cmd('asset.list', { channel: ch, kind, q, limit: 30, offset });
          if (cfg.generation !== generation) return cfg.value;
          items.push(...next.items);
          offset = next.next_offset;
        }
        if (append) cfg.pages = (cfg.pages ?? 1) + 1;
        cfg.value = { items, next_offset: offset, pages: cfg.pages ?? 1 };
        return cfg.value;
      }
      const append = cfg.append && cfg.value?.next_before != null;
      cfg.append = false;
      if (append) {
        try {
          const next = await cmd('history.search', { project: ctx.channelOf(ch).project, channel: ch, view: 'activity', limit: 20, before: cfg.value.next_before });
          if (cfg.generation !== generation) return recordsWithExtras(cfg);
          const byId = new Map(cfg.value.items.map(item => [item.id, item]));
          for (const item of next.messages) byId.set(item.id, item);
          const items = [...byId.values()].sort(compareRecords);
          cfg.pages = (cfg.pages ?? 1) + 1;
          cfg.appendFailed = false;
          cfg.value = { items, has_more: next.has_more, next_before: next.next_before, pages: cfg.pages };
          return recordsWithExtras(cfg);
        } catch (error) {
          if (error?.name === 'SessionEnded') throw error;
          cfg.appendFailed = true;
          return recordsWithExtras(cfg);
        }
      }
      const next = await cmd('history.search', { project: ctx.channelOf(ch).project, channel: ch, view: 'activity', limit: 20 });
      if (cfg.generation !== generation) return recordsWithExtras(cfg);
      let items, has_more, next_before;
      if (cfg.value?.items?.length && (cfg.pages ?? 1) > 1) {
        const byId = new Map(cfg.value.items.map(item => [item.id, item]));
        const overlaps = next.messages.some(item => byId.has(item.id));
        if (overlaps) {
          for (const item of next.messages) byId.set(item.id, item);
          items = [...byId.values()].sort(compareRecords);
          has_more = cfg.value.has_more;
          next_before = cfg.value.next_before;
        } else {
          // 断线期间新增超过一页且与本地缓存无交集：重置为最新一页并回到可向上连续翻页的状态，避免中间留下不可翻回的缺口。
          items = [...next.messages].sort(compareRecords);
          has_more = next.has_more;
          next_before = next.next_before;
          cfg.pages = 1;
          cfg.autoFilled = false;
          cfg.appendFailed = false;
        }
      } else {
        items = [...next.messages].sort(compareRecords);
        has_more = next.has_more;
        next_before = next.next_before;
      }
      cfg.value = { items, has_more, next_before, pages: cfg.pages ?? 1 };
      return recordsWithExtras(cfg);
    });
  }
  const more = type => `<button class="btn sm" data-act="activity-more" data-tab="${type}">加载更多</button>`;
  function listBody(d, rows, empty, type, cfg) {
    if (d.value === undefined) return d.failed ? ctx.failBlock('data-retry') : ctx.skeleton();
    const content = `<div${type === 'records' ? ' data-record-list' : ''}>${rows || `<p class="muted small">${empty}</p>`}</div>`;
    if (type === 'records') {
      const top = cfg.appending
        ? '<div class="tl-more" role="status">加载中…</div>'
        : cfg.appendFailed
          ? '<div class="tl-more is-err" role="alert"><span>加载历史失败</span><button class="btn sm" data-act="activity-more" data-tab="records">重试</button></div>'
          : '';
      return top + content;
    }
    const button = d.value.next_offset != null ? more(type) : '';
    return content + button;
  }
  function resourceRow(a, st) {
    return renderResourceRow(a, { timeHtml: time(a.created_at), copied: st.copied, copyAct: 'activity-copy' });
  }

  function resources(ch, st) {
    const d = list(ch, 'assets');
    return `<input id="activity-search" class="txt" type="text" inputmode="search" aria-label="搜索资源" placeholder="搜索资源" value="${esc(st.q)}">
      <div class="seg" role="group" aria-label="资源类型">${Object.entries(KINDS).map(([kind, label]) => `<button data-act="activity-kind" data-kind="${kind}" aria-pressed="${st.kind === kind}">${label}</button>`).join('')}</div>
      ${listBody(d, d.value?.items.map(a => resourceRow(a, st)).join(''), '没有符合条件的资源', 'assets')}
      ${st.copyFailed ? '<p class="field-err" role="alert">无法复制，请手动选中复制</p>' : ''}`;
  }

  const openRoles = new Set();
  const closing = new Set();

  function roleRow(a, desktops) {
    const st = agentState(a);
    const activity = st === 'running' && ctx.P.agentActivity.get(a.channel)?.get(a.address);
    const needsRetry = a.role === 'worker' && st === 'recycled' && Boolean(a.sweep_failed_at);
    const translate = text => window.OCTO_I18N.tr(text, ctx.S.lang) ?? text;
    const translateReason = text => {
      if (!text) return '';
      const translated = pauseReasonText(text, ctx.S.lang);
      return translated !== text ? translated : translate(text);
    };
    const persistedReason = needsRetry
      ? (a.sweep_failed_reason || '工作区清理未完成，请重试清理')
      : st === 'paused' ? a.pause_message : '';
    const stopErrRaw = ctx.P.workerStopErr[a.address];
    const resolvedErr = stopErrRaw ? resolveWorkerAlertMessages(persistedReason, stopErrRaw) : null;
    const stopErr = resolvedErr
      ? translateReason(resolvedErr.extraErr || (resolvedErr.messageIsErr ? resolvedErr.message : ''))
      : '';
    const note = st === 'paused'
      ? (resolvedErr?.messageIsErr ? '' : translateReason(a.pause_message))
      : needsRetry
        ? (stopErr ? '' : translateReason(persistedReason))
        : (activity?.summary || activity?.line);
    const desk = a.role === 'worker' && desktops?.find(d => d.owner === a.address);
    const wake = st === 'sleeping' ? fmtTime(a.sleep_until) : '';
    const desktopStatus = desk ? (desk.status === 'running' ? '工作台运行中' : '工作台已停止') : '';
    const details = [note, wake && `${wake} ${translate('唤醒')}`, desktopStatus && translate(desktopStatus)].filter(Boolean).join(' · ');
    const expanded = openRoles.has(`${a.channel}:${a.address}`);
    const canStop = a.role === 'worker' && st !== 'recycled';
    const stopping = ctx.P.stoppingWorkers.has(a.address);
    const askStop = canStop && ctx.P.confirm?.kind === 'worker-stop' && ctx.P.confirm.addr === a.address && ctx.P.confirm.scope === 'activity';
    const row = details ? `button type="button" id="activity-role-${esc(a.address)}" data-act="activity-role" data-v="${esc(a.address)}" data-ai-id="activity.role.${esc(a.address)}" data-ai-safe-click="expand" aria-expanded="${expanded}" title="${esc(details)}"` : 'div';
    const stopBtn = needsRetry
      ? `<button type="button" class="btn sm danger role-stop" id="activity-stop-${esc(a.address)}" data-act="worker-stop-retry" data-addr="${esc(a.address)}" data-ch="${esc(a.channel)}" data-ai-human-only="true"${stopping ? ' disabled' : ''}>重试清理</button>`
      : canStop
        ? `<button type="button" class="btn sm danger role-stop" id="activity-stop-${esc(a.address)}" data-act="worker-stop-ask" data-scope="activity" data-addr="${esc(a.address)}" data-ch="${esc(a.channel)}" data-ai-human-only="true"${stopping ? ' disabled' : ''}>停止</button>`
        : '';
    const askHtml = askStop
      ? `<div class="inline-ask role-ask">停止后将清理工作区文件且不可恢复。<button type="button" class="btn sm danger-solid" data-act="worker-stop-ok" data-addr="${esc(a.address)}" data-ch="${esc(a.channel)}" data-ai-human-only="true"${stopping ? ' disabled' : ''}>确认停止</button><button type="button" class="btn sm" data-act="confirm-cancel">取消</button></div>`
      : '';
    return `<div class="role${st === 'recycled' ? ' is-gone' : ''}">
      <div class="role-head"><${row} class="role-top"><span class="role-name" translate="no">${esc(agentName(a.address))}</span>
        <span class="role-model-name muted small" translate="no" title="${esc([a.address, a.model].filter(Boolean).join(' · '))}">${esc(a.model || '—')}</span>
        <span class="role-inbox muted small">收信 <span translate="no">${a.inbox ?? '—'}</span></span>
        <span class="pill s-${st}">${AGENT_STATE[st]}</span></${details ? 'button' : 'div'}>${stopBtn}</div>
      ${details ? `<div class="octo-collapse${expanded ? ' is-open' : ''}" data-collapse-key="role:${esc(a.address)}"${expanded ? '' : ' aria-hidden="true" inert'}><div class="octo-collapse-inner">${expanded ? `<div class="role-sub">${note ? `<span translate="no">${esc(note)}</span>` : ''}${wake ? `<span><span translate="no">${esc(wake)}</span> 唤醒</span>` : ''}${desktopStatus ? `<span>${desktopStatus}</span>` : ''}</div>` : ''}</div></div>` : ''}
      ${askHtml}
      ${stopErr ? `<p class="field-err role-err" role="alert" translate="no">${esc(stopErr)}</p>` : ''}
    </div>`;
  }

  function source(row, run) {
    const channel = row.channel && ctx.channelOf(row.channel);
    const peer = run?.peer || peerSource(row, channel?.source);
    const name = recordSource(row, channel?.source);
    if (peer) return `<span translate="no">${esc(peer)}</span>`;
    if (name === '用户' || name === '系统') return name;
    return `<strong translate="no">${esc(name)}</strong> ${addr(row.from)}`;
  }
  const downloads = () => ctx.state('peerDownloads', () => new Map());
  const artifactKey = (peer, ref, run) => JSON.stringify([peer, ref, run]);
  function peerArtifacts(run) {
    if (!run?.artifacts?.length) return '';
    return `<ul class="svc-items">${run.artifacts.map(ref => {
      const state = downloads().get(artifactKey(run.peer, ref, run.delegation_id));
      return `<li class="peer-capability"><div class="item-row"><code class="item-main" translate="no">${esc(ref)}</code><span class="tag" translate="no">${esc(run.peer)}</span><button class="btn sm" data-act="peer-artifact-download" data-peer="${esc(run.peer)}" data-ref="${esc(ref)}" data-run="${esc(run.delegation_id)}"${state === 'busy' ? ' disabled' : ''}>下载</button></div>${state === 'offline' || state === 'error' ? `<span class="field-err" role="alert">${state === 'offline' ? '节点离线，暂时无法下载。' : '无法下载，请重试。'}</span>` : ''}</li>`;
    }).join('')}</ul>`;
  }
  async function downloadPeerArtifact({ peer, ref, run }) {
    const key = artifactKey(peer, ref, run), state = downloads(), page = ctx.P;
    if (state.get(key) === 'busy') return;
    state.set(key, 'busy');
    ctx.render();
    try {
      const { file, name } = await fetchPeerArtifact(peer, ref, run);
      if (ctx.P !== page) return;
      const url = URL.createObjectURL(file), link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      state.delete(key);
    } catch (error) {
      state.set(key, error.message === 'PEER_OFFLINE' ? 'offline' : 'error');
    } finally {
      if (ctx.P === page) ctx.render();
    }
  }

  function chainStats(cfg, chainId, expanded) {
    const saved = cfg.chainStats.get(chainId);
    if (!expanded || (saved && (!saved.stale || saved.loading || saved.failed))) return saved;
    const page = ctx.P, entry = { value: saved?.value, loading: true };
    cfg.chainStats.set(chainId, entry);
    void cmd('history.chain_stats', { chain_id: chainId }).then(stats => {
      if (page !== ctx.P || cfg.chainStats.get(chainId) !== entry) return;
      entry.value = stats;
      entry.loading = false;
      ctx.queueRender({ background: true });
    }, error => {
      if (ctx.gone(error, page) || cfg.chainStats.get(chainId) !== entry) return;
      console.error('Chain statistics load failed');
      entry.failed = true;
      entry.loading = false;
      ctx.queueRender({ background: true });
    });
    return entry;
  }
  function invalidateChain(ch, chainId) {
    const entries = ctx.P.st.channelActivity?.get(ch)?.records.chainStats;
    if (!entries) return;
    for (const [id, entry] of entries) if (chainId == null || id === chainId) entry.stale = true;
  }
  function invalidateChains() {
    for (const ch of ctx.P.st.channelActivity?.keys() ?? []) invalidateChain(ch);
  }
  const tokenCount = n => n < 1000 ? String(n) : `${Number((n / 1000).toFixed(1))}k`;
  const usage = ({ turns, input_tokens, output_tokens }) => [
    `${turns} 轮`, input_tokens == null ? '' : `输入 ${tokenCount(input_tokens)}`,
    output_tokens == null ? '' : `输出 ${tokenCount(output_tokens)}`,
  ].filter(Boolean).map(text => `<span>${esc(text)}</span>`).join('');

  function recordRow(r, pending, cfg, highlightId = null) {
    let object = '', status = '', body = '', run;
    if (r.kind === 'call') {
      const full = recordWithPeerResult(r, ctx.needCall);
      const res = recordResult(full, pending);
      if (peerCommand(r)) {
        run = peerResult(full);
        body = peerArtifacts(run);
      }
      object = recordCallLabel(r);
      status = recordRuleTag(r) + recordResultPill(res);
      if (r.schedule_summary) {
        const expanded = cfg.open.has(r.id);
        object = scheduleApprovalHeading(r);
        body = `<div class="rec-body"><button class="link small" ${r.chain_id ? `data-chain-id="${esc(r.chain_id)}" ` : ''}data-act="act-toggle" data-id="${r.id}" aria-expanded="${expanded}">${expanded ? '收起详情' : '展开详情'}</button>${expanded ? `<dl class="kv">${scheduleApprovalDetails(r, time).map(([key, value]) => `<dt>${key}</dt><dd>${value}</dd>`).join('')}</dl>` : ''}</div>`;
      }
      body += recordResultError(res, r.error_summary);
    } else if (r.kind === 'message') {
      object = r.to.includes('.') ? source({ from: r.to }) : esc(r.to);
      const expanded = cfg.open.has(r.id);
      const full = expanded || (r.origin === 'node' && r.preview?.startsWith('{"type":"peer.result"')) ? ctx.needCall(r.id) : null;
      run = peerResult(full ?? r);
      if (run) {
        object = '跨节点委派';
        status = recordResultPill(run.status);
        body = recordResultError(run.status) + (run.result ? `<p class="rec-body" translate="no">${esc(run.result)}</p>` : '') + peerArtifacts(run);
      } else body = `<div class="rec-body"><button class="link small" ${r.chain_id ? `data-chain-id="${esc(r.chain_id)}" ` : ''}data-act="act-toggle" data-id="${r.id}" aria-expanded="${expanded}">${expanded ? '收起原文' : '展开原文'}</button>${expanded ? `<p translate="no">${esc(full?.body ?? r.preview ?? '')}</p>` : ''}</div>`;
    } else if (r.preview) object = `<span translate="no">${esc(r.preview)}</span>`;
    if (r.chain_id) {
      const expanded = cfg.open.has(r.id), entry = chainStats(cfg, r.chain_id, expanded);
      const stats = entry?.value;
      const failure = expanded && entry?.failed ? `<div class="rec-err"><span role="alert">无法读取执行统计</span> <button class="link small" data-act="act-chain-retry" data-id="${r.id}" data-chain-id="${esc(r.chain_id)}">重试</button></div>` : '';
      const details = r.kind === 'message' || r.schedule_summary ? '' : `<button class="link small" data-chain-id="${esc(r.chain_id)}" data-act="act-toggle" data-id="${r.id}" aria-expanded="${expanded}">${expanded ? '收起详情' : '详情'}</button>`;
      const summary = stats ? `<div class="rec-chain-usage">${usage(stats)}</div>` : '';
      const agents = expanded && stats?.by_agent.length ? `<ul class="rec-chain-agents">${stats.by_agent.map(agent => `<li><code translate="no">${esc(agent.address)}</code><div class="rec-chain-usage">${usage(agent)}</div></li>`).join('')}</ul>` : '';
      const chainBody = agents + failure;
      const chainOpen = Boolean(expanded && chainBody);
      body += `<div class="rec-chain">${summary}${details}<div class="octo-collapse${chainOpen ? ' is-open' : ''}" data-collapse-key="rec-chain:${r.id}"${chainOpen ? '' : ' aria-hidden="true" inert'}><div class="octo-collapse-inner">${chainBody}</div></div></div>`;
    }
    const refBtn = r.reply_to ? `<button type="button" class="link small rec-ref-btn" data-act="jump-record" data-record-id="${r.reply_to}" data-msg-id="${r.reply_to}">引用 #${r.reply_to}</button>` : '';
    const hi = highlightId != null && Number(highlightId) === Number(r.id) ? ' is-highlighted' : '';
    return runRecordRow({ tag: 'div', rowClass: hi, rowAttrs: ` data-id="${r.id}"`,
      line: `<span class="rec-source">${source(r, run)}</span><span class="rec-object">${object || TYPE[r.kind]}${refBtn}</span>`,
      status, time: time(r.created_at), body,
    });
  }

  const activeTool = () => ctx.P.active && tools[listState(ctx.P.active).tab];
  const dismissMenu = () => { if (ctx.P.active) listState(ctx.P.active).toolMenu = false; };
  const isGroupChannel = ch => (ctx.channelOf?.(ch)?.member_count ?? 0) > 1;
  const fallbackFixedTab = (ch, st) => (st.fixed === 'members' && !isGroupChannel(ch) ? 'status' : (st.fixed ?? 'status'));
  function switchTab(ch, id) {
    if (id === 'members' && !isGroupChannel(ch)) id = 'status';
    const st = listState(ch);
    const changed = st.tab !== id;
    if (changed) tools[st.tab]?.unmount();
    if (!tools[id]) st.fixed = id;
    st.tab = id;
    st.toolMenu = false;
    if (id !== 'records') {
      st.jumpNotice = '';
      st.highlightRecordId = null;
    }
    if (changed && id === 'status' && ctx.tabOf(ch)?.panel) ctx.refreshAgents({ channel: ch });
    if (changed && id === 'members' && ctx.tabOf(ch)?.panel) ctx.refresh(`channelMembers:${ch}`);
    ctx.S.focus = `#activity-tab-${id}`;
  }
  function openTool(id, name) {
    const ch = ctx.P.active, st = listState(ch);
    if (tools[id].focusWindow(name)) { dismissMenu(); return; }
    if (tools[id].overlayOpen()) tools[id].close();
    if (!ctx.tabOf(ch).panel) toggle();
    if (st.tool !== id || name) tools[id].select(name, ch);
    st.tool = id;
    switchTab(ch, id);
  }
  function floatTool() {
    const ch = ctx.P.active, st = listState(ch), tool = tools[st.tool];
    const name = tool.selected(ch);
    switchTab(ch, fallbackFixedTab(ch, st));
    st.tool = null;
    tool.open(name, false, ch);
  }
  let drag = null;
  const widthKey = () => activeTool()?.wide ? 'wideWidth' : 'normalWidth';
  function layout(ch) {
    const width = ctx.state('drawerWidths', () => ({}))[widthKey()];
    return `${tools[listState(ch).tab]?.wide ? ' data-drawer-wide' : ''}${width ? ` data-css="--drawer-custom:${width}px"` : ''}${drag ? ' data-drawer-resizing' : ''}`;
  }
  function resize(e) {
    if (e.type === 'pointerdown') {
      if (e.button !== 0 || window.innerWidth <= 1180 || !e.target.closest('.drawer-resizer')) return;
      e.preventDefault();
      drag = { id: e.pointerId, widths: ctx.state('drawerWidths', () => ({})), key: widthKey() };
      e.currentTarget.setPointerCapture(e.pointerId);
      document.querySelector('.app').setAttribute('data-drawer-resizing', '');
      return;
    }
    if (drag?.id !== e.pointerId) return;
    const app = document.querySelector('.app');
    if (e.type === 'pointermove') {
      const rect = app.getBoundingClientRect();
      const width = Math.round(rect.right - e.clientX);
      drag.widths[drag.key] = Math.max(1, width);
      app.style.setProperty('--drawer-custom', `${Math.max(1, width)}px`);
      return true;
    } else {
      drag = null;
      app?.removeAttribute('data-drawer-resizing');
      return true;
    }
  }

  function membersPane(ch, c, p) {
    const memData = ctx.data(`channelMembers:${ch}`);
    if (memData.value === undefined) return memData.failed ? ctx.failBlock('data-retry') : ctx.skeleton();
    const activeMembers = (memData.value.members ?? []).filter(m => m && m.status !== 'disabled');
    const canManage = isOwner(ctx.P) && p?.kind !== 'internal';
    const isMuted = c?.trigger_mode === 'muted';
    const myCaller = myCallerOf(ctx.P);
    const botRow = `<li class="member-row is-bot">
      <span class="member-av is-bot" aria-hidden="true"><img src="assets/logo-small.png" width="24" height="24" alt=""></span>
      <div class="member-info"><span class="member-title"><span class="member-name" translate="no">Bot</span><span class="tag">${isMuted ? '已静音' : '助手'}</span></span></div>
    </li>`;
    const memberRows = activeMembers.length
      ? activeMembers.map(u => {
          const name = u.display_name || u.account;
          const initial = [...String(name || '?').trim()][0]?.toUpperCase() || '?';
          const isMe = Boolean(myCaller && u.account && `user:${u.account}` === myCaller);
          return `<li class="member-row">
            <span class="member-av" aria-hidden="true" translate="no">${esc(initial)}</span>
            <div class="member-info">
              <span class="member-title"><span class="member-name" translate="no">${esc(name)}</span>${u.role === 'owner' ? '<span class="tag">所有者</span>' : ''}${isMe ? '<span class="tag">我</span>' : ''}</span>
              <span class="member-account muted small" translate="no">@${esc(u.account)}</span>
            </div>
          </li>`;
        }).join('')
      : '<li class="member-empty muted small">暂无成员</li>';
    return `<section class="group">
      <div class="member-head"><h3 class="group-h">成员（${activeMembers.length}）</h3>${canManage ? `<button type="button" class="btn ghost sm" data-act="run-model" data-cid="${esc(ch)}" data-tab="members">管理</button>` : ''}</div>
      <ul class="member-list">${botRow}${memberRows}</ul>
    </section>`;
  }

  function panel(ch, opts = {}) {
    const P = ctx.P, c = ctx.channelOf(ch), p = ctx.projectOf(c.project);
    const st = listState(ch);
    const isGroup = isGroupChannel(ch);
    if (!isGroup && st.tab === 'members') {
      st.tab = 'status';
      if (st.fixed === 'members') st.fixed = 'status';
    }
    const visibleTabs = isGroup ? { members: '成员', ...TABS } : TABS;
    const toolMenuEntering = Boolean(opts?.toolMenuEntering);
    let body, historyPages, lastRecord;
    if (tools[st.tab]) body = tools[st.tab].overlayOpen() ? '' : tools[st.tab].render(ch);
    else if (st.tab === 'members') body = membersPane(ch, c, p);
    else if (st.tab === 'assets') body = resources(ch, st);
    else if (st.tab === 'records') {
      const d = list(ch, 'records'), pending = new Set(ctx.pendingList().map(a => a.id));
      historyPages = d.value?.pages;
      lastRecord = d.value?.items.at(-1)?.id;
      const notice = st.jumpNotice ? `<div class="rec-jump-notice" role="status">${esc(st.jumpNotice)}</div>` : '';
      body = notice + listBody(d, d.value?.items.map(r => recordRow(r, pending, st.records, st.highlightRecordId)).join(''), '还没有运行记录', 'records', st.records);
    } else body = status(ch, P);
    return `<aside class="panel" aria-label="动态">
      <div class="panel-head"><h2 class="ellip"><span class="muted">#</span><span translate="no">${esc(c.name)}</span> <span class="muted small" translate="no">${esc(p?.name ?? '')}</span></h2>
        <button class="icon" data-act="panel" data-ai-id="activity.close" data-ai-safe-click="close_panel" aria-label="关闭动态面板">${I.x}</button></div>
      <div class="drawer-resizer" aria-hidden="true"></div>
      <div class="drawer-tabs"><div class="seg-tabs activity-tabs" role="tablist" aria-label="动态">${Object.entries(visibleTabs).map(([key, label]) => `<button id="activity-tab-${key}" role="tab" aria-selected="${key === st.tab}" aria-controls="activity-body" data-act="activity-tab" data-tab="${key}" data-ai-id="activity.tab.${key}" data-ai-safe-click="switch_tab"${key === 'members' ? ' data-pl' : ''}>${label}</button>`).join('')}${st.tool ? `<span class="drawer-tool-sep" aria-hidden="true"></span><button id="activity-tab-${st.tool}" role="tab" aria-selected="${st.tab === st.tool}" aria-controls="activity-body" data-act="activity-tab" data-tab="${st.tool}" data-br-handle="tab">${tools[st.tool].icon}<span translate="no">${esc(tools[st.tool].label(tools[st.tool].selected(ch)))}</span></button>${tools[st.tool].desktop() ? `<button class="icon drawer-float" data-act="drawer-tool-float" aria-label="悬浮窗">${I.expand}</button>` : ''}<button class="icon drawer-close" data-act="drawer-tool-close" aria-label="关闭工具页签">${I.x}</button>` : ''}</div>
      <div class="drawer-tools"><button class="icon" id="drawer-tool-add" data-act="drawer-tool-menu" aria-label="添加工具" aria-expanded="${!!st.toolMenu}">${I.plus}</button>${st.toolMenu ? `<div class="br-menu${toolMenuEntering ? ' is-entering' : ''}">${Object.values(tools).flatMap(tool => tool.options().map(item => `<button data-act="drawer-tool-open" data-v="${tool.id}" data-name="${esc(item.name)}">${tool.icon}<span translate="no">${esc(item.label)}</span></button>`)).join('') || '<button disabled>还没有可用的浏览器</button>'}</div>` : ''}</div></div>
      <div class="panel-body${tools[st.tab]?.wide ? ' drawer-canvas' : ''}" id="activity-body" role="tabpanel" aria-labelledby="activity-tab-${st.tab}" data-channel="${esc(ch)}" data-tab="${st.tab}"${historyPages == null ? '' : ` data-history-pages="${historyPages}" data-last-record="${lastRecord ?? ''}"`}>${body}</div>
    </aside>`;
  }

  function status(ch, P) {
    const st = listState(ch);
    const owner = isOwner(P);
    const agents = [...P.agents.values()].filter(a => a.channel === ch);
    const desks = ctx.data('desktops');
    const roles = P.agentsFailed[ch] ? ctx.failBlock('run-retry') : agents.map(a => roleRow(a, desks.value)).join('') || '<p class="muted small">—</p>';
    const browsers = owner ? ctx.data('browsers') : { value: { apps: [] }, failed: false };
    const shellConns = ctx.data(`conns:${ch}`, () => cmd('conn.list', { channel_id: ch }));
    const mine = desks.value?.filter(x => x.channel === ch);
    const shells = (shellConns.value?.connections ?? []).map(x => `<div class="conn"><code translate="no">${esc(x.kind)}</code><span class="muted conn-cwd" translate="no" title="${esc(x.cwd)}">${esc(x.cwd)}${x.agent_id ? ` · ${esc(agentName(x.agent_id))}` : ''}</span><span class="pill ${x.busy ? 's-running' : 's-idle'}">${x.busy ? '运行中' : '空闲'}</span><button class="btn sm" data-act="conn-close" data-id="${esc(x.id)}" data-channel="${esc(ch)}" data-ai-human-only="true"${closing.has(x.id) ? ' disabled' : ''}>关闭</button></div>`).join('');
    const connections = [
      ...(mine ?? []).map(x => ({ name: x.id, label: '<span data-sg>工作台</span>', owner: x.owner && agentName(x.owner), running: x.status === 'running' })),
      ...(browsers.value?.apps ?? []).map(x => ({ name: x.name, label: '浏览器', browser: true, running: x.status === 'running' })),
    ];
    const items = shells + connections.map(x => `<${x.browser ? `button type="button" data-act="br-open" data-channel="${esc(ch)}" data-v="${esc(x.name)}"` : 'div'} class="conn"><code translate="no">${esc(x.name)}</code><span class="muted">${x.label}${x.owner ? ` · <span translate="no">${esc(x.owner)}</span>` : ''}</span><span class="pill ${x.running ? 's-ok' : 's-idle'}">${x.running ? '运行中' : '已停止'}</span></${x.browser ? 'button' : 'div'}>`).join('');
    const conns = mine === undefined || browsers.value === undefined || shellConns.value === undefined
      ? (desks.failed || browsers.failed || shellConns.failed ? ctx.failBlock('data-retry') : ctx.skeleton())
      : (items || '<p class="muted small">没有正在使用的连接</p>') + (st.connFailed ? '<p class="field-err" role="alert">关闭连接失败</p>' : '');
    return `<section class="group"><h3 class="group-h">角色</h3>${roles}</section>
      <section class="group"><h3 class="group-h">运行连接</h3>${conns}</section>`;
  }

  function updateResources(ch) {
    const st = listState(ch);
    st.query = st.q.trim();
    st.assets.generation = (st.assets.generation ?? 0) + 1;
    st.assets.pages = 1;
    st.assets.value = undefined;
    st.assets.append = false;
    ctx.refresh(`assets:${ch}`);
  }

  function toggle() {
    const P = ctx.P, t = ctx.tabOf(P.active);
    t.panel = !t.panel;
    if (!t.panel) { activeTool()?.unmount(); dismissMenu(); ctx.S.focus = '#panel-btn'; return; }
    const ch = P.active, st = listState(ch);
    if (st.tab === 'members' && !isGroupChannel(ch)) {
      st.tab = 'status';
      if (st.fixed === 'members') st.fixed = 'status';
    }
    const { tab } = st;
    if (tab === 'members') ctx.refresh(`channelMembers:${ch}`);
    else if (tab === 'records') ctx.refresh(`activity:${ch}`);
    else if (tab === 'assets') ctx.refresh(`assets:${ch}`);
    else if (tab === 'status') {
      ctx.refreshAgents({ channel: ch });
      ctx.refresh(`conns:${ch}`, 'desktops', ...(isOwner(P) ? ['browsers'] : []));
    }
  }

  function loadMoreRecords(ch) {
    const d = list(ch, 'records');
    const cfg = listState(ch).records;
    if (cfg.appending || !d.value?.has_more || d.value?.next_before == null) return false;
    cfg.appendFailed = false;
    cfg.append = cfg.appending = true;
    ctx.render();
    ctx.refresh(`activity:${ch}`).finally(() => {
      cfg.appending = false;
      ctx.render();
    });
    return true;
  }

  function onScroll(panel) {
    if (!panel || panel.dataset.tab !== 'records') return;
    const ch = panel.dataset.channel;
    if (!ch) return;
    const cfg = listState(ch).records;
    if (cfg.appendFailed) return;
    if (panel.scrollTop <= 80) loadMoreRecords(ch);
  }

  function maybeAutoFill(panel) {
    if (!panel || panel.dataset.tab !== 'records') return;
    const ch = panel.dataset.channel;
    if (!ch) return;
    const cfg = listState(ch).records;
    if (cfg.autoFilled || cfg.appending || cfg.appendFailed) return;
    if (panel.clientHeight > 0 && panel.scrollHeight <= panel.clientHeight + 20 && cfg.value?.has_more) {
      cfg.autoFilled = true;
      loadMoreRecords(ch);
    }
  }

  function findMatchingRecord(items, { msgId, recordId, chainId }) {
    if (!Array.isArray(items) || !items.length) return null;
    if (recordId != null) {
      const exact = items.find(r => Number(r.id) === Number(recordId));
      if (exact) return exact;
    }
    if (msgId != null) {
      const byReply = items.find(r => Number(r.reply_to) === Number(msgId));
      if (byReply) return byReply;
      const byId = items.find(r => Number(r.id) === Number(msgId));
      if (byId) return byId;
    }
    if (chainId) {
      const byChain = items.find(r => r.chain_id && r.chain_id === chainId);
      if (byChain) return byChain;
    }
    return null;
  }

  async function jumpToRecord({ channel = ctx.P.active, msgId = null, recordId = null, chainId = '' } = {}) {
    if (!channel) return;
    const t = ctx.tabOf(channel);
    if (!t) return;
    const st = listState(channel);
    t.panel = true;
    switchTab(channel, 'records');
    st.jumpNotice = '';
    st.highlightRecordId = null;
    ctx.render();

    try {
      const d = list(channel, 'records');
      if (d.loading) await d.loading;
      const items = d.value?.items ?? [];
      let match = findMatchingRecord(items, { msgId: recordId == null ? msgId : null, recordId, chainId });
      let extra = [];
      if (!match && recordId != null) {
        try {
          const item = await cmd('history.get', { id: recordId });
          if (item?.channel === channel && !(item.kind === 'message' && item.hops === 0)) {
            match = item;
            extra.push(item);
          }
        } catch (error) {
          if (error?.code !== 'INVALID_ARGUMENTS') throw error;
        }
      }
      const ref = msgId ?? recordId;
      if (!match && ref != null) {
        const res = await cmd('history.search', {
          project: ctx.channelOf(channel).project,
          channel,
          view: 'activity',
          reply_to: ref,
          limit: 20,
        });
        extra = res.messages;
        match = findMatchingRecord(extra, { msgId: ref, recordId, chainId });
      }
      if (extra.length) {
        const saved = st.records.extra ??= new Map();
        for (const item of extra) saved.set(item.id, item);
        d.value = recordsWithExtras(st.records);
      }

      if (match) {
        st.highlightRecordId = match.id;
        st.pendingScrollRecordId = match.id;
        st.jumpNotice = '';
      } else {
        st.highlightRecordId = null;
        st.pendingScrollRecordId = null;
        st.jumpNotice = '未找到关联的运行记录';
      }
    } catch (error) {
      if (error?.name === 'SessionEnded') return;
      st.highlightRecordId = null;
      st.pendingScrollRecordId = null;
      st.jumpNotice = '未找到关联的运行记录';
    }
    ctx.render();
  }

  function scrollHighlightedRecord(panelEl) {
    if (!panelEl || panelEl.dataset.tab !== 'records') return false;
    const ch = panelEl.dataset.channel;
    if (!ch) return false;
    const st = listState(ch);
    const targetId = st.pendingScrollRecordId;
    if (targetId == null) return false;
    const row = panelEl.querySelector?.(`.rec[data-id="${CSS.escape(String(targetId))}"]`);
    if (!row) return false;
    st.pendingScrollRecordId = null;
    row.scrollIntoView?.({ block: 'center' });
    return true;
  }

  return {
    panel, patchRecordsPanel, invalidateChain, invalidateChains, openTool, floatTool, dismissMenu, layout, resize, onScroll, maybeAutoFill, jumpToRecord, scrollHighlightedRecord,
    toolMenuOpen: ch => Boolean(ch && listState(ch).toolMenu),
    escape() {
      if (!ctx.P.active || !listState(ctx.P.active).toolMenu) return false;
      dismissMenu();
      ctx.S.focus = '#drawer-tool-add';
      return true;
    },
    outside(e) {
      if (!ctx.P.active || !listState(ctx.P.active).toolMenu || e.target.closest('.drawer-tools')) return false;
      dismissMenu();
      return true;
    },
    onInput(e) {
      if (e.target.id !== 'activity-search') return;
      const ch = ctx.P.active, st = listState(ch);
      st.q = e.target.value;
      const query = st.q;
      setTimeout(() => { if (ctx.tabOf(ch) && listState(ch) === st && st.q === query && st.query !== query.trim()) updateResources(ch); }, 250);
    },
    acts: {
      panel: toggle,
      'run-status': () => {
        const ch = ctx.P.active;
        if (!ctx.tabOf(ch).panel) toggle();
        switchTab(ch, 'status');
        ctx.S.focus = '#activity-tab-status';
      },
      'activity-role': el => {
        const { v } = el.dataset;
        const key = `${ctx.P.active}:${v}`;
        if (!openRoles.delete(key)) openRoles.add(key);
        ctx.S.focus = `#${CSS.escape(el.id || `activity-role-${v}`)}`;
      },
      'activity-tab': el => switchTab(ctx.P.active, el.dataset.tab),
      'drawer-tool-menu': () => {
        const st = listState(ctx.P.active);
        st.toolMenu = !st.toolMenu;
        ctx.S.focus = st.toolMenu ? '.drawer-tools .br-menu button' : '#drawer-tool-add';
      },
      'drawer-tool-open': el => openTool(el.dataset.v, el.dataset.name),
      'drawer-tool-float': floatTool,
      'drawer-tool-close': () => {
        const ch = ctx.P.active, st = listState(ch);
        if (st.tab === st.tool) switchTab(ch, fallbackFixedTab(ch, st));
        else ctx.S.focus = `#activity-tab-${st.tab}`;
        st.tool = null;
      },
      'activity-kind': el => {
        const ch = ctx.P.active;
        listState(ch).kind = el.dataset.kind;
        updateResources(ch);
      },
      'activity-more': el => {
        const ch = ctx.P.active, type = el.dataset.tab;
        if (type === 'records') {
          loadMoreRecords(ch);
          return false;
        }
        const d = list(ch, type);
        const cfg = listState(ch)[type];
        if (cfg.appending || d.value?.next_offset == null) return false;
        cfg.append = cfg.appending = true;
        ctx.refresh(`assets:${ch}`).finally(() => { cfg.appending = false; });
        return false;
      },
      'activity-copy': el => {
        const st = listState(ctx.P.active), url = el.dataset.url;
        void (async () => {
          try {
            try {
              await navigator.clipboard.writeText(url);
            } catch {
              const input = document.createElement('textarea');
              input.value = url;
              input.style.position = 'fixed';
              input.style.left = '-9999px';
              document.body.append(input);
              try {
                input.select();
                if (!document.execCommand('copy')) throw new Error('copy failed');
              } finally {
                input.remove();
              }
            }
            st.copyFailed = false;
            st.copied = url;
            setTimeout(() => { if (st.copied === url) { st.copied = null; ctx.render(); } }, 1500);
          } catch { st.copyFailed = true; }
          ctx.render();
        })();
        return false;
      },
      'conn-close': el => {
        const { id, channel } = el.dataset;
        if (!id || !channel || closing.has(id)) return false;
        const st = listState(channel);
        st.connFailed = false;
        closing.add(id);
        ctx.render();
        void cmd('conn.close', { id, channel_id: channel })
          .then(() => { ctx.refresh(`conns:${channel}`, `activity:${channel}`, 'desktops'); })
          .catch(() => { st.connFailed = true; })
          .finally(() => { closing.delete(id); ctx.render(); });
        return false;
      },
      'peer-artifact-download': el => { downloadPeerArtifact(el.dataset); return false; },
      'act-toggle': el => {
        const { open, chainStats } = listState(ctx.P.active).records, id = Number(el.dataset.id);
        if (!open.delete(id)) {
          open.add(id);
          if (chainStats.get(el.dataset.chainId)?.failed) chainStats.delete(el.dataset.chainId);
        }
      },
      'act-chain-retry': el => {
        const { chainStats } = listState(ctx.P.active).records, { chainId, id } = el.dataset;
        if (chainStats.get(chainId)?.failed) chainStats.delete(chainId);
        ctx.S.focus = `[data-act="act-toggle"][data-id="${Number(id)}"]`;
      },
      'jump-record': el => {
        const msgId = el.dataset.msgId ? Number(el.dataset.msgId) : null;
        const recordId = el.dataset.recordId ? Number(el.dataset.recordId) : null;
        const chainId = el.dataset.chainId || '';
        void jumpToRecord({ channel: ctx.P.active, msgId, recordId, chainId });
        return false;
      },
    },
  };
}
