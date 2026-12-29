// Octopus 界面的外壳：登录、侧栏、频道、设置导航和弹窗框架（docs/ui.md 第 2–4 节）；待确认页和确认卡片、设置各页和项目设置在 pages/ 下。
// 数据和操作只走 cmd 入口，登录走 /login，新消息、运行状态和确认变化由 /ws 推送。
// 用户、Agent 和 daemon 写的内容都先转义，放在 translate="no" 里，不当界面文字翻译。
import { createApi, ApiError, SessionEnded } from './api.js';
import {
  HTML_LANG, uuid, digest, decisionsOf, normName, channelNameError, loginError, timelineKind, countsUnread, canRecallMessage, agentName,
  fmtDur, firstUnreadId, tabLabels, approvalTitle, approvalTargetLabel, agentState, groupAlertErrors, alertSummary,
  isIsoTimestamp, maxIsoTimestamp, visibleAlerts, isAlertBannerDismissed, workerStopErrorText, resolveWorkerAlertMessages,
  isOwner, myCallerOf, detectMentions, parseMentionQuery, mentionCandidates, applyMentionPick,
} from './model.js';
import { esc, I, field, markdown, streamMarkdown, attachmentList, composerSize, syncAttrs, lightbox } from './ui.js';
import { pauseReasonText } from './pause-i18n.js';
import { alertMessageText } from './alert-i18n.js';
import { systemPages } from './pages/system.js';
import { configPages } from './pages/config.js';
import { accountPages } from './pages/accounts.js';
import { userPages, appDisplayParts } from './pages/users.js';
import { credentialPages } from './pages/credentials.js';
import { connectorPages } from './pages/connectors.js';
import { appPages } from './pages/apps.js';
import { skillPages } from './pages/skills.js';
import { projectPages, canDeleteProject } from './pages/project.js';
import { schedulesPages } from './pages/schedules.js';
import { approvalPages } from './pages/approvals.js';
import { activityPanel } from './pages/activity.js';
import { browsersPages } from './pages/browsers.js';

const L = window.OCTO_I18N;
const CAP = window.OCTO_CAPTURE;
const C = window.OCTO_COPILOT;
const CV = window.OCTO_CANVAS;
const READ_PAGE = 100;
const CHAT_PAGE = 50;
const MAX_HIDDEN_BACKFILL_PAGES = 10;
const MAX_CHAT_ITEMS = 120;
const LOAD_OLDER_THRESHOLD = 80;
const TRIM_BOTTOM_THRESHOLD = 120;
const MAX_RECONNECT_MS = 15000;
const $ = (s, r = document) => r.querySelector(s);
const LANGS = [['en', 'English'], ['zh', '中文'], ['ja', '日本語']];
const THEMES = [['auto', '自动'], ['light', '浅色'], ['dark', '深色']];

const prefs = {
  get: k => { try { return localStorage.getItem(`octopus.${k}`); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(`octopus.${k}`, v); } catch { /* 无痕模式等：只是不记住偏好 */ } },
};

const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const SANDBOX_ASSET_BUFFER_CAP = 100 * 1024 * 1024;
const formatUploadLimit = bytes => {
  const mib = bytes / (1024 * 1024);
  return Number.isInteger(mib) ? `${mib} MiB` : `${Number(mib.toFixed(1))} MiB`;
};

// 登录后的全部页面状态；登出或会话过期时整个换掉，草稿不保留。
function freshPage() {
  return {
    loaded: false, failed: false, me: null, toast: '', host: '', maxUploadBytes: DEFAULT_MAX_UPLOAD_BYTES, projects: [], channels: [], projectId: null, projPanel: false, drawer: false, sideCollapsed: false,
    view: 'channel', set: 'general', tabs: [], active: null, lastUsed: {}, timelines: {}, streams: new Map(), heldStreams: new Set(), agents: new Map(), agentsFailed: {}, agentReads: new Map(),
    alerts: null, alertDismissedAt: prefs.get('alerts.dismissed') ?? '', alertDismissedKeys: new Set(), alertDismissingKeys: new Set(), alertDismissingAll: false, alertErr: '', alertsReqSeq: 0, stoppingWorkers: new Set(), workerStopErr: {},
    agentActivity: new Map(), runMsg: {}, sendErr: {}, uiErr: {}, uiDraft: {}, uiAnswers: new Map(), writes: {}, recalledDrafts: new Map(), recallingIds: new Set(), msgMenu: null, toastTimer: null, flashTimer: null,
    approvals: null, apprFailed: false, rules: null, rulesFailed: false, decided: new Map(), recent: [], apprTab: 'pending',
    apprSel: null, apprIdx: 0, apprDetail: false, scope: {}, memberGrant: {}, deny: {}, busy: {}, apprErr: {}, sheet: null, confirm: null, ruleErr: null,
    calls: new Map(), mdCache: new Map(), modal: null, offline: false, socket: null, attempts: 0, reconnectTimer: null, syncTimer: null, retryTimer: null, retryAt: null, navOpen: false,
    data: {}, visibleData: new Set(), st: {}, psProject: null, back: 'channel',
    uiState: null, uiPreview: null, uiRev: 0, uiSessionId: `uis_${Math.random().toString(36).slice(2, 10)}`, uiEscape: C?.isEscapeMode?.(location.search) ?? false, uiDegraded: false, uiActionErr: '',
    uiControlOwner: 'agent', uiControlChannelId: null, uiControlAt: null, canvasFlashTimer: null,
    copilotActive: false, dockChannelId: null, dockProjectId: '', dockResettingTheme: false, dockResetErr: '', viewId: null, viewSourcesByOwner: {}, cviewState: { tabs: {}, search: {}, formValues: {}, formErr: {} },
    canvasesByChannel: {}, pinnedCanvasesByProject: {}, canvasStage: null, canvasMenuOpen: false,
  };
}

const S = {
  phase: 'boot', lang: HTML_LANG[prefs.get('lang')] ? prefs.get('lang') : 'en',
  theme: THEMES.some(([v]) => v === prefs.get('theme')) ? prefs.get('theme') : 'auto',
  login: { busy: false, err: null, user: 'admin', pass: '' }, page: freshPage(), focus: null, keepScroll: false,
};
let P = S.page;

const api = createApi({ fetch: (...a) => fetch(...a), onSessionEnd: () => endSession() });
const cmd = (...a) => api.cmd(...a);
// crypto.randomUUID 只在安全上下文（https、localhost）里有，经局域网地址的 http 访问也要能用。
const rid = () => uuid(crypto.getRandomValues(new Uint8Array(16)));
const ignore = error => { if (!(error instanceof SessionEnded)) console.error(error); };

// ---------- 索引 ----------
const projectOf = id => P.projects.find(p => p.id === id);
const channelOf = id => P.channels.find(c => c.id === id);
const validChannel = id => {
  const channel = channelOf(id);
  return channel && projectOf(channel.project) ? channel : null;
};
const visibleApproval = a => (!a.project || projectOf(a.project)) && (!a.channel || validChannel(a.channel));
const isArchivedChannel = c => c?.archived_at != null;
const isPeerChannel = c => c?.source?.kind === 'peer';
const isDockEligibleChannel = c => Boolean(c && !isArchivedChannel(c) && !isPeerChannel(c));
const isPinnedChannel = c => c?.pinned_at != null && !isArchivedChannel(c);
const isDefaultChannel = c => Boolean(c && (c.is_default || (!P.channels.some(x => x.project === c.project && x.is_default) && c.name === 'default')));
const sortChannels = list => {
  const pinned = list.filter(c => c.pinned_at != null).sort((a, b) => (b.pinned_at ?? 0) - (a.pinned_at ?? 0));
  const normal = list.filter(c => c.pinned_at == null);
  return [...pinned, ...normal];
};
const channelsOf = project => P.channels.filter(c => c.project === project);
const activeChannelsOf = project => sortChannels(channelsOf(project).filter(c => !isArchivedChannel(c)));
const defaultNonPeerChannelOf = project => {
  if (!project) return null;
  const eligible = activeChannelsOf(project).filter(isDockEligibleChannel);
  return eligible.find(c => isDefaultChannel(c)) ?? null;
};
const defaultChannelOf = project => {
  const active = activeChannelsOf(project);
  return active.find(c => isDefaultChannel(c)) ?? active[0] ?? null;
};
const curProject = () => projectOf(P.projectId);
const tabOf = id => P.tabs.find(t => t.id === id);
function ensureTab(id) {
  let t = tabOf(id);
  if (!t && id && channelOf(id)) {
    t = { id, draft: '', attachments: [], uploadError: '', scroll: null, atBottom: true, forceBottom: false, panel: false };
    P.tabs.push(t);
  }
  return t;
}
const agentsOf = ch => [...P.agents.values()].filter(a => a.channel === ch);
const isRunning = ch => agentsOf(ch).some(a => a.running_since);
const pendingList = () => P.approvals ?? [];
const pendingOf = id => pendingList().find(a => a.id === id);
const internalTag = p => (p?.kind === 'internal' ? '<span class="tag">内部</span>' : '');

function fmtTime(iso) {
  const date = new Date(iso);
  const today = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(HTML_LANG[S.lang], today ? { hour: '2-digit', minute: '2-digit' } : { ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}), month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
}
const time = iso => `<span translate="no">${esc(fmtTime(iso))}</span>`;

// ---------- 读取 ----------
function sortProjects(list) {
  return [...list.filter(p => p.kind !== 'internal'), ...list.filter(p => p.kind === 'internal')];
}

const maxUploadBytes = () => (Number.isFinite(P.maxUploadBytes) && P.maxUploadBytes > 0 ? P.maxUploadBytes : DEFAULT_MAX_UPLOAD_BYTES);
function syncHealthLimits(res) {
  if (Number.isFinite(res?.max_upload_bytes) && res.max_upload_bytes > 0) P.maxUploadBytes = res.max_upload_bytes;
}
async function refreshSystemLimits() {
  const page = P;
  try {
    const res = await cmd('system.health');
    if (page !== P) return false;
    syncHealthLimits(res);
    if (P.data.health) {
      P.data.health.value = res;
      P.data.health.failed = false;
    }
    return true;
  } catch (error) {
    if (!(error instanceof SessionEnded)) console.error(error);
    return false;
  }
}

async function loadPage() {
  const page = P, initial = !P.loaded;
  const shellReads = [refreshApprovals(), refreshRules()];
  let uiState;
  try {
    const [{ projects }, { host, channels }, versions, me] = await Promise.all([
      cmd('project.list'),
      cmd('channel.list'),
      cmd('ui.version_list').catch(() => null),
      cmd('user.me', {}),
    ]);
    if (page !== P) return;
    Object.assign(P, { me: me ?? null, projects: sortProjects(projects), channels, host, loaded: true, failed: false });
    if (isOwner(P)) shellReads.push(refreshAlerts(), refreshSystemLimits());
    uiState = versions;
    if (uiState) applyUiState(uiState, { initial });
    if (!projectOf(P.projectId)) P.projectId = P.projects[0]?.id ?? null;
    const spec = currentSpec();
    P.starting = initial;
    if (initial && !location.hash && spec?.layout?.default_route) {
      route(spec.layout.default_route);
    } else if (initial) {
      route(location.hash);
    }
    if (initial && !P.uiEscape && spec?.layout?.sidebar_collapsed) P.sideCollapsed = true;
    if (copilotDock?.getState?.()?.mode === 'hidden') copilotDock.setMode('minimized');
  } catch (error) {
    if (error instanceof SessionEnded || page !== P) return;
    console.error(error);
    P.failed = true;
  } finally {
    page.starting = false;
  }
  render(initial);
  if (!P.loaded) return;
  const reads = Promise.all([
    ...shellReads,
    Boolean(uiState),
    P.projectId ? refreshAgents({ project: P.projectId }) : true,
    P.projectId ? loadProjectPinnedCanvases(P.projectId) : true,
    P.active ? loadChannelCanvases(P.active) : true,
  ]);
  if (P.active) preloadChannelMembers(P.active);
  if (!P.socket) connect(reads);
}

const refreshAlerts = serial(async () => {
  const page = P;
  const seq = ++page.alertsReqSeq;
  try {
    const args = isIsoTimestamp(page.alertDismissedAt) ? { since: page.alertDismissedAt } : {};
    const res = await cmd('system.alerts', args);
    if (page !== P || seq !== page.alertsReqSeq || page.alertDismissingAll) return false;
    const merged = maxIsoTimestamp(page.alertDismissedAt, res?.dismissed_at);
    if (merged && merged !== page.alertDismissedAt) {
      page.alertDismissedAt = merged;
      prefs.set('alerts.dismissed', merged);
    }
    const activeKeys = new Set((res?.paused_agents ?? []).map(a => a?.key).filter(Boolean));
    for (const k of [...page.alertDismissedKeys]) {
      if (!activeKeys.has(k) && !page.alertDismissingKeys.has(k)) page.alertDismissedKeys.delete(k);
    }
    page.alerts = res;
    queueRender({ background: true });
    return true;
  } catch (error) {
    if (!(error instanceof SessionEnded)) console.error(error);
    return false;
  }
});

function dismissPausedAlert(key) {
  const page = P;
  if (!key || page.alertDismissingKeys.has(key) || page.alertDismissingAll) return false;
  page.alertsReqSeq += 1;
  page.alertErr = '';
  page.alertDismissingKeys.add(key);
  page.alertDismissedKeys.add(key);
  render();
  void cmd('system.alerts_dismiss', { key })
    .then(res => {
      if (page !== P) return;
      const next = maxIsoTimestamp(page.alertDismissedAt, res?.dismissed_at);
      if (next && next !== page.alertDismissedAt) {
        page.alertDismissedAt = next;
        prefs.set('alerts.dismissed', next);
      }
      page.alertDismissingKeys.delete(key);
      queueRender({ background: true });
      refreshAlerts();
    })
    .catch(error => {
      if (page !== P || error instanceof SessionEnded) return;
      console.error('system.alerts_dismiss', error.code);
      page.alertDismissingKeys.delete(key);
      page.alertDismissedKeys.delete(key);
      page.alertErr = '无法忽略告警，请重试。';
      render();
      refreshAlerts();
    });
  return true;
}

function dismissAlerts({ closeOnSuccess = false } = {}) {
  const page = P;
  if (page.alertDismissingAll) return false;
  const current = visibleAlerts(page.alerts, page.alertDismissedAt, page.alertDismissedKeys);
  if (!current || !current.count) return false;
  const prevAlerts = page.alerts;
  const prevDismissedAt = page.alertDismissedAt;
  const prevDismissedKeys = new Set(page.alertDismissedKeys);
  const hasErrors = current.recent_errors.length > 0;
  const latestErrorAt = maxIsoTimestamp(...current.recent_errors.map(e => e?.time)) || maxIsoTimestamp(current.latest_at);
  const errorWatermark = hasErrors
    ? (maxIsoTimestamp(page.alertDismissedAt, current.dismissed_at, latestErrorAt) || new Date().toISOString())
    : '';
  const keysToDismiss = current.paused_agents.map(a => a?.key).filter(Boolean);
  const payload = {};
  if (errorWatermark) payload.at = errorWatermark;
  if (keysToDismiss.length > 0 || errorWatermark) payload.keys = keysToDismiss;
  page.alertsReqSeq += 1;
  page.alertDismissingAll = true;
  page.alertErr = '';
  for (const k of keysToDismiss) page.alertDismissedKeys.add(k);
  if (errorWatermark) page.alertDismissedAt = errorWatermark;
  page.alerts = {
    ...current,
    paused_agents: [],
    recent_errors: [],
    count: 0,
    dismissed_at: errorWatermark || page.alertDismissedAt || current.dismissed_at || null,
  };
  render();
  void cmd('system.alerts_dismiss', payload)
    .then(res => {
      if (page !== P) return;
      const next = maxIsoTimestamp(page.alertDismissedAt, res?.dismissed_at);
      if (next) {
        page.alertDismissedAt = next;
        prefs.set('alerts.dismissed', next);
      }
      page.alertDismissingAll = false;
      if (closeOnSuccess && page.modal?.kind === 'alerts') closeModal();
      queueRender({ background: true });
      refreshAlerts();
    })
    .catch(error => {
      if (page !== P || error instanceof SessionEnded) return;
      console.error('system.alerts_dismiss', error.code);
      page.alertDismissingAll = false;
      page.alerts = prevAlerts;
      page.alertDismissedAt = prevDismissedAt;
      for (const k of keysToDismiss) {
        if (!prevDismissedKeys.has(k)) page.alertDismissedKeys.delete(k);
      }
      page.alertErr = '无法忽略告警，请重试。';
      render();
      refreshAlerts();
    });
  return true;
}

// 同一时间只有一次读取；读取期间又被要求时，读完再读一次（推送只说哪条变了，列表以 approval.list 为准）。返回最后一次是否读成功。
function serial(fn) {
  let running = null, again = false;
  return () => {
    if (running) { again = true; return running; }
    running = (async () => {
      try { let ok; do { again = false; ok = await fn(); } while (again); return ok; } finally { running = null; }
    })();
    return running;
  };
}

const refreshApprovals = serial(async () => {
  const page = P;
  try {
    const { approvals } = await cmd('approval.list');
    if (page !== P) return;
    P.approvals = approvals;
    P.apprFailed = false;
    // 时间线里显示等待中的确认卡片：推送不带执行记录，按 id 补进已读过的时间线。
    for (const a of approvals) {
      const tl = P.timelines[a.channel];
      if (tl?.loaded && !tl.ids.has(a.id)) {
        addRows(tl, [{
          id: a.id, kind: 'call', from: a.from, cmd: a.cmd, target: a.target, arguments: a.arguments,
          created_at: a.created_at, channel: a.channel, state: 'waiting', authorization: null,
          ...(a.app ? { app: a.app } : {}),
          ...(a.request_kind ? { request_kind: a.request_kind } : {}),
          ...(a.requested_by ? { requested_by: a.requested_by, triggered_by: a.requested_by } : {}),
          ...(a.requested_by_name ? { requested_by_name: a.requested_by_name } : {}),
          ...(a.reason ? { reason: a.reason } : {}),
        }]);
      }
    }
  } catch (error) {
    if (error instanceof SessionEnded || page !== P) return false;
    console.error(error);
    P.apprFailed = true;
    return false;
  } finally {
    if (page === P) queueRender({ background: true });
  }
  return true;
});

const refreshRules = serial(async () => {
  const page = P;
  try {
    const { rules } = await cmd('rule.list');
    if (page !== P) return;
    P.rules = rules;
    P.rulesFailed = false;
  } catch (error) {
    if (error instanceof SessionEnded || page !== P) return false;
    console.error(error);
    P.rulesFailed = true;
    return false;
  } finally {
    if (page === P) queueRender({ background: true });
  }
  return true;
});

// filter 为 { project } 或 { channel }：用读到的结果整体替换这些频道的 Agent。
async function refreshAgents(filter) {
  const page = P;
  const scope = filter.project ? channelsOf(filter.project).map(c => c.id) : [filter.channel];
  const read = Symbol();
  const before = new Map(P.agents);
  for (const ch of scope) P.agentReads.set(ch, read);
  try {
    const { agents } = await cmd('agent.list', filter);
    if (page !== P) return;
    const current = ch => P.agentReads.get(ch) === read;
    for (const a of agents) {
      if (!current(a.channel)) continue;
      const latest = P.agents.get(a.address);
      P.agents.set(a.address, latest === before.get(a.address) ? a : { ...a, ...latest });
      before.delete(a.address);
    }
    for (const [address, a] of before) {
      if (current(a.channel) && P.agents.get(address) === a) P.agents.delete(address);
    }
    for (const ch of scope) if (current(ch)) delete P.agentsFailed[ch];
  } catch (error) {
    if (error instanceof SessionEnded || page !== P) return false;
    console.error(error);
    for (const ch of scope) if (P.agentReads.get(ch) === read) P.agentsFailed[ch] = true;
    return false;
  } finally {
    if (page === P) queueRender({ background: true });
  }
  return true;
}

// 执行记录和用户消息按 id 读一次，留着给起因和规则来源用。
function needCall(id) {
  if (id == null || P.calls.has(id)) return P.calls.get(id);
  P.calls.set(id, null);
  const page = P;
  cmd('history.get', { id }).then(row => { if (page === P) { P.calls.set(id, row); render(); } }, ignore);
  return null;
}

// ---------- 设置各页读到的数据 ----------
// P.data[key] = { fn, value, failed, loading }：第一次用到时读，进页面和写操作后重读；读取期间又要求时读完再读一次。
const SOURCES = {
  health: async () => {
    const res = await cmd('system.health');
    syncHealthLimits(res);
    return res;
  },
  connectors: async () => (await cmd('connector.list', { include_builtin: true })).connectors,
  // 节点授权通过账号页管理，内置应用目录不列 token.*。
  apps: async () => (await cmd('app.list')).apps.map(s => (s.builtin ? { ...s, cmds: s.cmds.filter(c => !c.name.startsWith('token.')) } : s)),
  credentials: async () => (await cmd('credential.list')).credentials,
  providers: () => cmd('account.list'),
  roles: () => cmd('role.get'),
  agents: async () => (await cmd('agent.list')).agents,
  desktops: async () => (await cmd('desktop.list')).desktops,
  tokens: async () => (await cmd('account.token_list')).tokens,
  nodeAccess: () => cmd('account.node_access_get'),
  eventSubscriptions: async () => (await cmd('event.subscriptions')).subscriptions,
  browsers: () => cmd('browsers.list'),
  engines: async () => (await cmd('browsers.engines')).engines,
  users: async () => (await cmd('user.list')).users,
  userDirectory: async () => (await cmd('user.directory')).users,
  skills: async () => (await cmd('skill.list')).skills,
};

// ---------- 系统 UI 实时控制与千人千面运行时 ----------
const cursorLayer = C?.createCursorLayer?.({ doc: document, win: window }) ?? null;
const spotlight = C?.createSpotlightController?.({ doc: document, win: window }) ?? null;
let activeActController = null;
const userFocusTracker = C?.createUserFocusTracker?.({
  doc: document,
  onUserActivity: () => abortActiveUiAct(),
}) ?? null;
function isUserFocusedElement(el) {
  return Boolean(userFocusTracker?.isUserFocused?.(el));
}
function abortActiveUiAct() {
  if (activeActController) {
    try { activeActController.abort(); } catch { /* ignore */ }
    activeActController = null;
  }
}
const liveControl = C?.createLiveControl?.({
  doc: document,
  win: window,
  onTakeOver: ch => takeOverUiControl(ch),
  onHandBack: ch => handBackUiControl(ch),
  onStop: ch => stopFromLiveControl(ch),
  onToggleDock: () => toggleCopilotDockFromPill(),
  onPublishDraft: e => {
    const draft = P.uiState?.draft;
    if (!draft?.id) return;
    ACT['ui-version-publish']?.({ dataset: { draftId: draft.id, draftRev: String(draft.rev ?? '') } }, e);
  },
  onDiscardDraft: e => {
    const draft = P.uiState?.draft;
    if (!draft?.id) return;
    ACT['ui-version-discard']?.({ dataset: { draftId: draft.id, draftRev: String(draft.rev ?? '') } }, e);
  },
}) ?? null;

function takeOverUiControl(ch = null) {
  const channelId = ch || P.uiControlChannelId || dockChannel() || P.active || null;
  abortActiveUiAct();
  P.uiControlOwner = 'user';
  P.uiControlChannelId = channelId;
  P.uiControlAt = new Date().toISOString();
  spotlight?.hide?.({ immediate: true });
  cursorLayer?.setSuppressed?.(true);
  liveControl?.setControlOwner?.('user', { channelId });
  sendWs({
    type: 'ui.control',
    session_id: P.uiSessionId,
    owner: 'user',
    channel_id: channelId,
  });
}

function handBackUiControl(ch = null) {
  const channelId = ch || P.uiControlChannelId || dockChannel() || P.active || null;
  P.uiControlOwner = 'agent';
  P.uiControlChannelId = channelId;
  P.uiControlAt = new Date().toISOString();
  cursorLayer?.setSuppressed?.(false);
  liveControl?.setControlOwner?.('agent', { channelId });
  sendWs({
    type: 'ui.control',
    session_id: P.uiSessionId,
    owner: 'agent',
    channel_id: channelId,
  });
}

function stopFromLiveControl(ch = null) {
  abortActiveUiAct();
  spotlight?.hide?.({ immediate: true });
  const channel = ch || P.uiControlChannelId || dockChannel() || P.active || null;
  const active = liveControl?.getActiveAgent?.()
    || cursorLayer?.listActive?.().find(p => !channel || !p.channel_id || p.channel_id === channel)
    || null;
  const interruptMode = active?.role === 'worker' ? 'emergency' : 'main';
  if (interruptMode === 'emergency') {
    if (channel) cursorLayer?.clearChannel?.(channel);
    else cursorLayer?.clearAll?.();
    liveControl?.onPresence?.({ state: 'idle', channel_id: channel, reason: 'interrupted' });
  } else {
    const toClear = new Map();
    for (const info of [...(liveControl?.listActive?.() ?? []), ...(cursorLayer?.listActive?.() ?? [])]) {
      if (!info?.agent || info.role === 'worker') continue;
      if (channel && info.channel_id && info.channel_id !== channel) continue;
      if (channel && !info.channel_id && !info.agent.endsWith(`.${channel}`) && !info.agent.includes(`.${channel}.`)) continue;
      toClear.set(info.agent, info);
    }
    if (active?.agent && active.role !== 'worker' && !toClear.has(active.agent)) {
      toClear.set(active.agent, active);
    }
    if (toClear.size > 0) {
      for (const [agent, info] of toClear.entries()) {
        const ev = { state: 'idle', channel_id: info.channel_id || channel, agent, role: info.role || 'main', reason: 'interrupted' };
        cursorLayer?.updatePresence?.(ev);
        liveControl?.onPresence?.(ev);
      }
    } else if (!channel) {
      cursorLayer?.clearAll?.();
      liveControl?.onPresence?.({ state: 'idle', channel_id: null, reason: 'interrupted' });
    }
  }
  if (channel) void controlAgents(interruptMode, channel);
}

function toggleCopilotDockFromPill() {
  if (!copilotDock || S.phase !== 'app') return;
  const mode = copilotDock.getState()?.mode;
  if (mode === 'dock') {
    P.copilotActive = false;
    copilotDock.setMode('minimized');
  } else {
    P.copilotActive = true;
    copilotDock.setMode('dock');
    syncCopilotDock();
  }
  sendUiState();
  syncLiveControlContext();
}

function syncLiveControlContext() {
  if (!liveControl || S.phase !== 'app') return;
  const ch = dockChannel() || P.active || '';
  const chName = ch ? (channelOf(ch)?.name ?? '') : '';
  const draft = P.uiEscape || P.uiDegraded ? null : (P.uiState?.draft ?? null);
  liveControl.setDraft(draft);
  liveControl.setContext({
    channelId: ch,
    channelName: chName,
    dockOpen: copilotDock?.getState?.()?.mode === 'dock',
    busy: Boolean(P.busy['ui-version']),
    lang: S.lang,
  });
}

function dockChannel() {
  const c = P.dockChannelId && channelOf(P.dockChannelId);
  if (isDockEligibleChannel(c)) return P.dockChannelId;
  if (P.dockChannelId) P.dockChannelId = null;
  return null;
}

function resolveUiActionTarget(target) {
  if (C?.resolveActionTarget) {
    return C.resolveActionTarget(target, {
      dockChannelId: dockChannel(),
      projectId: P.projectId,
      activeChannelId: P.active,
      channels: P.channels.filter(c => projectOf(c.project)),
      isArchivedChannel,
      isDefaultChannel,
    });
  }
  const ch = dockChannel();
  return ch ? { ok: true, channelId: ch, channel: channelOf(ch), mode: 'ui_copilot' } : { ok: false, error_code: 'NO_COPILOT_CHANNEL', error: '没有可用的普通对话频道，请先在对话小窗中选择或创建一个普通频道。' };
}

function defaultSourceChannel() {
  const resolved = resolveUiActionTarget('ui_copilot');
  return resolved.ok ? resolved.channelId : null;
}

function bumpUiRev() {
  if (S.phase !== 'app') return;
  P.uiRev += 1;
  sendUiState();
}

function urlUiDefault() {
  return Boolean(C?.isEscapeMode?.(location.search));
}

function currentBaseSpec() {
  if (P.uiDegraded) return null;
  if (P.uiPreview) return P.uiPreview.kind === 'default' ? null : (P.uiPreview.spec ?? null);
  if (P.uiEscape || urlUiDefault()) return null;
  return (P.uiState?.draft?.spec ?? P.uiState?.active?.spec) ?? null;
}

function activePresetId() {
  const base = currentBaseSpec();
  const id = P.uiPreview
    ? (P.uiPreview.kind === 'version' ? (P.uiPreview.presetId ?? null) : null)
    : (P.uiState?.active_preset_id ?? null);
  if (!id || !Array.isArray(base?.presets)) return null;
  return base.presets.some(p => p && p.id === id) ? id : null;
}

function currentSpecKey() {
  if (P.uiDegraded) return 'escape';
  if (P.uiPreview) return P.uiPreview.kind === 'default' ? 'preview:default' : `preview:${P.uiPreview.id}`;
  if (P.uiEscape || urlUiDefault()) return 'escape';
  return P.uiState?.draft?.id || P.uiState?.active?.id || 'default';
}

function currentSpec() {
  if (P.uiDegraded) return null;
  if (P.uiPreview) {
    if (P.uiPreview.kind === 'default') return null;
    const base = P.uiPreview.spec ?? null;
    return base ? (C?.resolveEffectiveSpec?.(base, activePresetId()) ?? base) : null;
  }
  if (P.uiEscape || urlUiDefault()) return null;
  return C?.effectiveSpec?.(P.uiState, false) ?? null;
}

function visibleCustomViews(spec = currentSpec(), projectId = P.projectId) {
  if (P.uiEscape || P.uiDegraded || !Array.isArray(spec?.views)) return [];
  return spec.views.filter(v => (C?.matchesViewScope ? C.matchesViewScope(v, { projectId }) : true));
}

function isHidden(sectionId) {
  return C?.isSectionHidden?.(currentSpec(), sectionId, P.uiEscape || P.uiDegraded) ?? false;
}

function hashSandboxHtml(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function currentDraftRev() {
  if (P.uiPreview) return '';
  const d = P.uiState?.draft;
  if (!d?.id) return '';
  if (d.rev != null && d.rev !== 1) return String(d.rev);
  return d.updated_at && d.updated_at !== d.created_at ? String(d.updated_at) : '';
}

function customCssUrl() {
  const spec = currentSpec();
  if (shellView() || !spec?.theme?.custom_css) return null;
  const ver = P.uiPreview
    ? (P.uiPreview.kind === 'default' ? '0' : P.uiPreview.id)
    : (P.uiState?.draft?.id || P.uiState?.active?.id || '0');
  const rev = currentDraftRev();
  const preset = activePresetId();
  const presetQuery = preset ? `&preset=${encodeURIComponent(preset)}` : (P.uiPreview ? '&preset=' : '');
  return `/ui/custom.css?v=${encodeURIComponent(ver)}${rev ? `&rev=${encodeURIComponent(rev)}` : ''}${presetQuery}`;
}

function activeUiCapabilities(state = P.uiState, preview = P.uiPreview) {
  if (P.uiDegraded) return [];
  if (preview) {
    if (preview.kind === 'default') return [];
    const matched = (state?.versions || []).find(v => v.id === preview.id) ?? preview;
    if (Array.isArray(matched?.active_capabilities)) return matched.active_capabilities;
    const cur = state?.draft ?? state?.active ?? null;
    if (cur && cur.id === preview.id && Array.isArray(state?.active_capabilities)) return state.active_capabilities;
    return [];
  }
  if (P.uiEscape || urlUiDefault()) return [];
  const cur = state?.draft ?? state?.active ?? null;
  if (Array.isArray(cur?.active_capabilities)) return cur.active_capabilities;
  return Array.isArray(state?.active_capabilities) ? state.active_capabilities : [];
}

function buildSandboxUrl({ viewId, widgetId, blockId, html }) {
  const ver = P.uiPreview
    ? (P.uiPreview.kind === 'default' ? '0' : P.uiPreview.id)
    : (P.uiState?.draft?.id || P.uiState?.active?.id || '0');
  const params = new URLSearchParams({ v: ver, block_id: blockId || '' });
  if (typeof html === 'string') {
    params.set('h', hashSandboxHtml(html));
  } else {
    const rev = currentDraftRev();
    if (rev) params.set('rev', rev);
  }
  if (viewId) params.set('view_id', viewId);
  if (widgetId) params.set('widget_id', widgetId);
  const caps = activeUiCapabilities();
  if (caps.length) params.set('cap', caps.join(','));
  return `/ui/sandbox?${params.toString()}`;
}

function syncTheme() {
  if (C?.applySystemTheme) {
    if (S.phase !== 'app') {
      const urlEscape = C?.isEscapeMode?.(location.search) ?? false;
      const loginSpec = urlEscape ? null : (C?.readLoginTheme?.() ?? null);
      C.applySystemTheme(loginSpec, {
        escapeMode: urlEscape,
        userTheme: S.theme,
        doc: document,
        customCssUrl: null,
        skipCustomCss: true,
      });
      return;
    }
    C.applySystemTheme(currentSpec(), {
      escapeMode: P.uiEscape || P.uiDegraded,
      userTheme: S.theme,
      doc: document,
      customCssUrl: customCssUrl(),
      skipCustomCss: Boolean(shellView()),
    });
    canvasBridge?.pushTheme?.(root);
    return;
  }
  if (S.theme === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = S.theme;
  canvasBridge?.pushTheme?.(root);
}

function shellView() {
  const spec = currentSpec();
  return spec?.shell?.mode === 'replace' ? spec.views?.find(v => v.id === spec.shell.view_id) : null;
}

function handleUiDegrade() {
  if (P.uiDegraded) return;
  console.error('ui_render_degraded');
  P.uiDegraded = true;
  P.viewSourcesByOwner = {};
  syncTheme();
  hideGenShell();
  queueRender();
}

function capabilities(allowed, disabled_reason = 'READ_ONLY') {
  return allowed ? { can_act: true, requires_human_confirm: true } : { can_act: false, requires_human_confirm: false, disabled_reason };
}

function projectDataSource(kind, items) {
  const list = Array.isArray(items) ? items : [];
  if (kind === 'projects') return list.map(p => ({ id: p.id, name: p.name, kind: p.kind, auto_run: Boolean(p.auto_run), created_at: p.created_at, capabilities: capabilities(canDeleteProject(p), 'PROTECTED_PROJECT') }));
  if (kind === 'channels') return list.map(c => ({ id: c.id, name: c.name, project: c.project, unread: c.unread ?? 0, source_kind: isPeerChannel(c) ? 'peer' : 'normal', archived_at: c.archived_at ?? null, pinned_at: c.pinned_at ?? null, capabilities: capabilities(false) }));
  if (kind === 'schedules') return list.map(s => ({ id: s.id, name: s.name, trigger_kind: s.trigger_kind, enabled: Boolean(s.enabled), last_status: s.last_status, next_run_at: s.next_run_at ?? null, channel_id: s.channel_id, capabilities: capabilities(false) }));
  if (kind === 'approvals') return list.map(a => ({
    id: a.id, project: a.project, channel: a.channel, cmd: a.cmd, created_at: a.created_at,
    status: a.status ?? a.state ?? 'pending', state: a.state ?? a.status ?? 'pending', target: approvalTargetLabel(a.target), capabilities: capabilities(true),
  }));
  if (kind === 'apps' || kind === 'peers') return list.map(a => ({ id: a.name, name: a.name, kind: a.kind, builtin: Boolean(a.builtin), enabled: a.enabled !== false, capabilities: capabilities(!a.builtin, 'BUILTIN_APP') }));
  if (kind === 'records') return list.map(r => ({ id: r.id, channel: r.channel, kind: r.kind, outcome: r.outcome, created_at: r.created_at, capabilities: capabilities(false) }));
  if (kind === 'messages') return list.map(m => ({ id: m.id, channel: m.channel, origin: m.origin, from: m.from, body: m.body, created_at: m.created_at, capabilities: capabilities(false) }));
  return [];
}

function genContext() {
  return JSON.stringify([P.view, P.projectId, P.active, P.psProject, defaultSourceChannel(), P.offline]);
}

function currentSources(entry, specKey, context) {
  return !P.offline && entry?.context === context && entry.specKey === specKey ? entry.data : null;
}

function buildGenSnapshot(owner, theme) {
  const context = genContext(), specKey = currentSpecKey();
  return { owner, spec_version: specKey, context, route: currentHash() || '#channel', theme,
    sources: currentSources(P.viewSourcesByOwner[owner], specKey, context) ?? {} };
}

// 同一批目录、记录与写入事件合并为一次读取。断线和上下文切换不复用旧投影。
function refreshGenSources({ revoke = false } = {}) {
  const page = P;
  if (revoke) {
    for (const entry of Object.values(page.viewSourcesByOwner)) entry.data = {};
    page.viewSourcesByOwner = {};
  }
  if (page.genRefreshTimer || !Object.keys(page.viewSourcesByOwner).length) return;
  page.genRefreshTimer = setTimeout(() => {
    page.genRefreshTimer = null;
    if (page !== P || P.offline || !currentSpec()) return;
    for (const [key, entry] of Object.entries(P.viewSourcesByOwner)) {
      if (P.genOwners?.has(key)) ensureOwnerSources(key, entry.dataSources, { force: true });
    }
  }, 180);
}

function ensureOwnerSources(ownerKey, dataSources = [], { force = false } = {}) {
  P.genOwners?.add(ownerKey);
  const specKey = currentSpecKey(), context = genContext(), dsKey = JSON.stringify(dataSources);
  const existing = P.viewSourcesByOwner[ownerKey];
  const same = existing?.specKey === specKey && existing.context === context && existing.dsKey === dsKey;
  if (same && existing.loading) {
    if (force) existing.again = true;
    return existing;
  }
  if (same && !force) return existing;
  const page = P;
  const entry = P.viewSourcesByOwner[ownerKey] = { specKey, context, dsKey, dataSources, data: same ? existing.data : {}, hydrated: Boolean(same && existing.hydrated), loading: false, error: false };
  if (P.offline || !dataSources.length) return entry;
  entry.loading = true;
  const projectId = P.view === 'project-settings' ? P.psProject : P.projectId;
  const channelId = defaultSourceChannel();
  let apps;
  void (async () => {
    try {
      const pairs = await Promise.all(dataSources.map(async ds => {
        const lim = ds.limit ?? 50;
        const pid = ds.project || (ds.channel ? validChannel(ds.channel)?.project : projectId);
        const ch = ds.channel || channelId;
        let rows = [];
        if ((ds.project && !projectOf(ds.project)) || (ds.channel && (!validChannel(ds.channel) || (ds.project && channelOf(ds.channel).project !== ds.project)))) return [ds.id, []];
        if (ds.kind === 'projects') rows = ds.project ? [projectOf(ds.project)] : P.projects;
        if (ds.kind === 'channels') rows = P.channels.filter(c => (!ds.project || c.project === ds.project) && (!ds.channel || c.id === ds.channel));
        if (ds.kind === 'schedules' && projectOf(pid)) rows = (await cmd('schedule.list', { project_id: pid })).schedules.filter(s => !ds.channel || s.channel_id === ds.channel);
        if (ds.kind === 'approvals') rows = (await cmd('approval.list')).approvals.filter(a => visibleApproval(a) && (!ds.project || a.project === ds.project) && (!ds.channel || a.channel === ds.channel));
        if (ds.kind === 'apps' || ds.kind === 'peers') {
          apps ??= SOURCES.apps();
          rows = (await apps).filter(a => (ds.kind === 'apps' || a.connector === 'peer' || a.kind === 'node') && (!ds.project || a.projects?.includes(ds.project)));
        }
        if (ds.kind === 'messages' && validChannel(ch) && (!ds.project || channelOf(ch).project === ds.project)) rows = (await cmd('channel.read', { channel: ch, view: 'chat', limit: lim })).messages;
        if (ds.kind === 'records' && projectOf(pid)) rows = (await cmd('history.search', { project: pid, ...(ds.channel ? { channel: ds.channel } : {}), view: 'activity', limit: lim })).messages;
        return [ds.id, projectDataSource(ds.kind, rows.slice(0, lim))];
      }));
      if (page !== P || P.viewSourcesByOwner[ownerKey] !== entry || currentSpecKey() !== specKey || genContext() !== context) return;
      entry.data = Object.fromEntries(pairs);
      entry.hydrated = true;
    } catch (error) {
      if (gone(error, page) || P.viewSourcesByOwner[ownerKey] !== entry) return;
      console.error('ui_read_sources_failed');
      entry.data = {};
      entry.error = true;
    }
    entry.loading = false;
    if (page === P) {
      queueRender({ background: true });
      if (entry.again) refreshGenSources();
    }
  })();
  return entry;
}

function ownerSourcesMap() {
  const out = {};
  const specKey = currentSpecKey(), context = genContext();
  for (const [k, entry] of Object.entries(P.viewSourcesByOwner)) {
    const data = currentSources(entry, specKey, context);
    if (data) out[k] = data;
  }
  return out;
}

function slotWidgets(slotName, context = {}) {
  const spec = currentSpec();
  if (!spec || shellView() || P.uiEscape || P.uiDegraded) return '';
  const channel = context.channel !== undefined
    ? context.channel
    : (slotName === 'channel.top' ? (channelOf(P.active) ?? null) : null);
  const projectId = context.projectId !== undefined
    ? context.projectId
    : (slotName === 'project.top' ? (P.psProject ?? P.projectId ?? null) : (channel?.project ?? P.projectId ?? null));
  for (const w of spec.widgets ?? []) {
    if (w.slot !== slotName) continue;
    if (C?.matchesWidgetScope && !C.matchesWidgetScope(w, slotName, { projectId, channel })) continue;
    if (Array.isArray(w.data_sources) && w.data_sources.length) {
      ensureOwnerSources(`widget:${w.id}`, w.data_sources);
    }
  }
  return C?.renderSlotWidgets?.(spec, slotName, {
    sourcesByOwner: ownerSourcesMap(),
    state: P.cviewState,
    sandboxUrl: buildSandboxUrl,
    onError: handleUiDegrade,
    projectId,
    channel,
    activePresetId: activePresetId(),
  }) ?? '';
}

async function sendMessage(ch, body, { includeDraftAttachments = false } = {}) {
  if (isArchivedChannel(channelOf(ch))) return false;
  const text = String(body ?? '').trim();
  const t = ch ? tabOf(ch) : null;
  if (includeDraftAttachments && t?.attachments?.some(file => file.pending)) return false;
  const attachments = includeDraftAttachments ? (t?.attachments?.filter(file => file.ref) ?? []) : [];
  if (!ch || (!text && !attachments.length) || P.busy[`post:${ch}`]) return false;
  delete P.sendErr[ch];
  const page = P;
  try {
    const members = P.data[`channelMembers:${ch}`]?.value?.members ?? [];
    const mentions = detectMentions(text, members);
    const row = await write(`post:${ch}`, 'channel.post', {
      channel: ch,
      ...(text ? { body: text } : {}),
      ...(mentions ? { mentions } : {}),
      ...(attachments.length ? { attachments: attachments.map(file => file.ref) } : {}),
    });
    if (page !== P) return false;
    if (includeDraftAttachments && t) {
      t.attachments = t.attachments?.filter(file => !attachments.includes(file));
      t.uploadError = '';
    }
    const tl = timelineOf(ch);
    if (t && !tl.ids.has(row.id)) t.forceBottom = true;
    if (tl.loaded) addRows(tl, [row]);
    syncCopilotDock();
    render();
    return true;
  } catch (error) {
    if (error instanceof SessionEnded || page !== P) return false;
    console.error(error);
    P.sendErr[ch] = true;
    render();
    return false;
  }
}

async function resetThemeFromDock(e) {
  if (e && e.isTrusted === false) return false;
  const page = P;
  if (page.dockResettingTheme) return false;
  page.dockResettingTheme = true;
  page.dockResetErr = '';
  S.theme = 'auto';
  prefs.set('theme', 'auto');
  C?.clearLoginTheme?.();
  page.uiPreview = null;
  page.uiEscape = false;
  page.uiDegraded = false;
  try {
    const u = new URL(location.href);
    if (u.searchParams.has('ui')) {
      u.searchParams.delete('ui');
      history.replaceState(null, '', u.pathname + u.search + u.hash);
    }
  } catch { /* ignore */ }
  syncTheme();
  syncCopilotDock();
  try {
    const res = await cmd('ui.version_reset', {});
    if (P !== page) return false;
    if (res?.state) applyUiState(res.state);
    else syncTheme();
  } catch (error) {
    if (!(error instanceof SessionEnded) && P === page) {
      console.error(error);
      page.dockResetErr = '无法重置主题，请重试。';
    }
  } finally {
    if (P === page) {
      page.dockResettingTheme = false;
      syncCopilotDock();
      render();
    }
  }
  return false;
}

const copilotDock = C?.createCopilotDock?.({
  doc: document,
  win: window,
  renderMarkdown: (_body, message) => renderMarkdown(message),
  onAttachFiles: files => {
    const ch = dockChannel();
    if (ch && files?.length) addAttachments(files, ch);
  },
  onAction: (act, e, payload) => {
    if (act === 'copilot-full') {
      const ch = dockChannel();
      if (genShell) escapeGenShell();
      resetCanvasStage();
      P.copilotActive = false;
      P.canvasMenuOpen = false;
      copilotDock?.setMode('minimized');
      abortActiveUiAct();
      spotlight?.hide?.({ immediate: true });
      cursorLayer?.clearAll?.();
      if (ch) openTab(ch);
      else go({ dataset: { view: 'channel' } });
      sendUiState();
      render();
      return;
    }
    if (act === 'copilot-reset-theme') {
      void resetThemeFromDock(e);
      return;
    }
    if (act === 'copilot-channels') {
      P.dockChannelId = null;
      syncCopilotDock();
      return;
    }
    if (act === 'copilot-project') {
      const pid = payload?.project || '';
      P.dockProjectId = pid && projectOf(pid) ? pid : '';
      syncCopilotDock();
      return;
    }
    if (act === 'copilot-channel') {
      const ch = payload?.channel;
      if (!ch || !isDockEligibleChannel(channelOf(ch))) return;
      P.dockChannelId = ch;
      P.copilotActive = true;
      ensureTab(ch);
      const tl = timelineOf(ch);
      if (!tl.loaded && !tl.loading) loadTimeline(ch);
      else if (!P.starting) refreshAgents({ channel: ch });
      syncCopilotDock();
      markDockRead(ch);
      return;
    }
    if (act === 'run-status') {
      const ch = dockChannel();
      if (ch) {
        if (P.view !== 'channel' || P.active !== ch) openTab(ch);
        ACT['run-status']?.();
        render();
      }
      return;
    }
    if (act === 'run-retry') {
      const ch = dockChannel();
      if (ch) refreshAgents({ channel: ch });
      return;
    }
    if (act === 'run-shot') {
      const ch = dockChannel();
      if (CAP?.screenshotting?.()) CAP.cancel();
      else if (ch && tabOf(ch)) CAP.screenshot(captureOpts(ch, { fromDock: true }));
      return;
    }
    if (act === 'run-record') {
      const ch = dockChannel();
      if (ch && tabOf(ch)) CAP.record(captureOpts(ch, { fromDock: true }));
      return;
    }
    if (act === 'run-record-stop') {
      CAP?.stop?.();
      return;
    }
    if (act === 'run-pause') {
      const ch = dockChannel();
      if (ch) controlAgents('main', ch);
      return;
    }
    if (act === 'run-resume') {
      const ch = dockChannel();
      if (ch) controlAgents(undefined, ch);
      return;
    }
    if (act === 'run-emergency') {
      const ch = dockChannel();
      if (ch) controlAgents('emergency', ch);
      return;
    }
    if (act === 'attachment-pick') {
      $('#attachment-picker')?.click();
      return;
    }
    if (act === 'attachment-remove') {
      const ch = dockChannel();
      const t = ch ? tabOf(ch) : null;
      if (t?.attachments) {
        t.attachments.splice(Number(payload?.index), 1);
        t.uploadError = '';
        render();
      }
      return;
    }
    if (act === 'asset-preview') {
      P.preview = { ...(payload ?? {}) };
      S.focus = '#asset-close';
      render();
      return;
    }
    if (act === 'ui-version-publish' || act === 'ui-version-discard' || act === 'ui-version-rollback' || act === 'ui-version-reset' || act === 'ui-version-preview-exit') {
      ACT[act]?.({ dataset: payload ?? {} }, e);
    }
  },
  onSend: async (text, targetCh) => {
    const ch = targetCh && isDockEligibleChannel(channelOf(targetCh)) ? targetCh : dockChannel();
    if (!ch) return false;
    return sendMessage(ch, text, { includeDraftAttachments: true });
  },
  onUiRespond: (msgId, detail, e) => {
    if (e && e.isTrusted === false) return;
    const ch = dockChannel();
    if (detail.action_id) {
      void respondUi(Number(msgId), { action_id: detail.action_id }, ch);
    } else if (detail.formEl) {
      submitUiForm(msgId, detail.formEl, ch);
    }
  },
  onLoadOlder: ({ retry = false } = {}) => {
    const ch = dockChannel();
    if (!ch) return;
    const tl = timelineOf(ch);
    if (retry) tl.olderFailed = false;
    void loadOlder(ch);
  },
  onModeChange: mode => {
    P.copilotActive = mode === 'dock';
    if (mode === 'dock') {
      syncCopilotDock();
      markDockRead();
    }
    sendUiState();
  },
  onRead: () => {
    markDockRead();
  },
}) ?? null;

function startUiPreview(versionId) {
  if (versionId === 'default') {
    P.uiPreview = { kind: 'default', id: 'default', version: 0, title: '系统默认', spec: null };
  } else {
    const found = (P.uiState?.versions || []).find(v => v.id === versionId);
    if (!found) return;
    P.uiPreview = {
      kind: 'version',
      id: found.id,
      version: found.version,
      title: found.title,
      spec: found.spec ?? null,
      source_project: found.source_project ?? null,
      ...(Array.isArray(found.active_capabilities) ? { active_capabilities: found.active_capabilities } : {}),
    };
  }
  P.uiEscape = false;
  P.uiDegraded = false;
  P.viewSourcesByOwner = {};
  syncTheme();
  P.copilotActive = true;
  copilotDock?.setMode('dock');
  syncCopilotDock();
  render();
}

function exitUiPreview() {
  if (!P.uiPreview) return;
  P.uiPreview = null;
  if (urlUiDefault()) P.uiEscape = true;
  P.uiDegraded = false;
  P.viewSourcesByOwner = {};
  syncTheme();
  syncCopilotDock();
  render();
}

function capabilitiesShrunk(prevCaps, nextCaps) {
  if (!prevCaps.length) return false;
  const nextSet = new Set(nextCaps);
  return prevCaps.some(c => !nextSet.has(c));
}

function teardownSandboxesImmediately() {
  C?.cancelPendingSandboxSwaps?.(null, { blankFrames: true });
  C?.unmountSandboxes?.({ blankFrames: true });
  for (const host of [root, genShell?.stage].filter(Boolean)) {
    for (const frame of host.querySelectorAll?.('iframe.cview-sandbox-frame') ?? []) {
      try { frame.src = 'about:blank'; } catch { /* ignore */ }
      if (frame.dataset) delete frame.dataset.sandboxUrl;
    }
  }
  if (genShell) {
    hideGenShell();
    try { syncGenShell(); } catch { handleUiDegrade(); }
    if (genShell?.stage) {
      C?.mountSandboxes?.(root, {
        shell: genShell.stage, version: currentSpecKey(), snapshot: buildGenSnapshot, currentVersion: currentSpecKey,
        onNavigate: dispatchGenIntent, onRuntimeError: handleUiDegrade, onIntent: handleSandboxIntent,
        allowResize: activeUiCapabilities().includes('js'),
        allowAssetBridge: activeUiCapabilities().includes('js'),
        maxAssetBytes: Math.min(maxUploadBytes(), SANDBOX_ASSET_BUFFER_CAP),
        createToken: () => rid().replaceAll('-', ''), win: window, doc: document,
      });
    }
  }
}

function applyUiState(nextState, { initial = false, rollback = false, revokedProject = null, preset = false } = {}) {
  const renderedProjectOf = (state, preview) => {
    if (P.uiDegraded) return null;
    if (preview) {
      if (preview.kind === 'default') return null;
      const matched = (state?.versions || []).find(v => v.id === preview.id) ?? preview;
      return matched?.source_project ?? null;
    }
    if (P.uiEscape || urlUiDefault()) return null;
    return (state?.draft ?? state?.active)?.source_project ?? null;
  };
  const prevKey = currentSpecKey();
  const prevCaps = activeUiCapabilities();
  const prevProject = renderedProjectOf(P.uiState, P.uiPreview);
  const prevDraft = P.uiState?.draft ?? null;
  const prevRev = prevDraft?.rev ?? prevDraft?.updated_at ?? null;
  const previousId = prevDraft?.id ?? P.uiState?.active?.id;
  const prevPreset = P.uiState?.active_preset_id ?? null;
  const nextDraft = nextState?.draft ?? null;
  const nextRev = nextDraft?.rev ?? nextDraft?.updated_at ?? null;
  const nextId = nextDraft?.id ?? nextState?.active?.id;
  const nextPreset = nextState?.active_preset_id ?? null;
  P.uiState = nextState ?? null;
  const urlEscape = urlUiDefault();
  if (rollback || previousId !== nextId || prevRev !== nextRev) {
    if (!urlEscape) P.uiEscape = false;
    P.uiPreview = null;
  }
  if (P.uiPreview?.kind === 'version') {
    const refreshed = (nextState?.versions || []).find(v => v.id === P.uiPreview.id);
    if (!refreshed) {
      P.uiPreview = null;
    } else {
      P.uiPreview = {
        ...P.uiPreview,
        source_project: refreshed.source_project ?? P.uiPreview.source_project ?? null,
        ...(Array.isArray(refreshed.active_capabilities) ? { active_capabilities: refreshed.active_capabilities } : {}),
      };
    }
  }
  if (urlEscape && !P.uiPreview) P.uiEscape = true;
  const nextCaps = activeUiCapabilities();
  const nextProject = renderedProjectOf(P.uiState, P.uiPreview);
  const revokedRenderedProject = !initial && Boolean(revokedProject) && (revokedProject === prevProject || revokedProject === nextProject);
  const capsShrunk = !initial && (capabilitiesShrunk(prevCaps, nextCaps) || revokedRenderedProject);
  if (previousId !== nextId || prevRev !== nextRev) P.uiDegraded = false;
  if (prevDraft && !nextDraft) cursorLayer?.clearGenerating?.();
  if (!initial && nextDraft && prevRev !== nextRev) cursorLayer?.flashGenFrames?.();
  if (nextState?.active?.spec) {
    const loginSpec = C?.resolveEffectiveSpec?.(nextState.active.spec, nextState.active_preset_id ?? null) ?? nextState.active.spec;
    C?.writeLoginTheme?.(loginSpec);
  } else {
    C?.clearLoginTheme?.();
  }
  const nextKey = currentSpecKey();
  if (prevKey !== nextKey) P.viewSourcesByOwner = {};
  if (capsShrunk) teardownSandboxesImmediately();
  syncTheme();
  if (!initial && (preset || prevPreset !== nextPreset)) {
    const mergedSpec = currentSpec();
    if (typeof mergedSpec?.layout?.sidebar_collapsed === 'boolean') {
      P.sideCollapsed = mergedSpec.layout.sidebar_collapsed;
    }
  }
  if (!initial) syncCopilotDock();
  if (typeof syncLiveControlContext === 'function') syncLiveControlContext();
  return { capsShrunk, revokedRenderedProject };
}

function sendWs(payload) {
  try {
    if (P.socket && P.socket.readyState === 1) P.socket.send(JSON.stringify(payload));
  } catch { /* ignore */ }
}

function sendUiState() {
  clearTimeout(P.inputSyncTimer);
  P.inputSyncTimer = null;
  if (S.phase !== 'app' || !P.loaded) return;
  sendWs({
    type: 'ui.state',
    session_id: P.uiSessionId,
    route: currentHash() || '#channel',
    rev: P.uiRev,
    copilot_active: P.copilotActive,
    focused: typeof document.hasFocus === 'function' ? document.hasFocus() : document.visibilityState !== 'hidden',
  });
}

function syncCopilotDock() {
  if (!copilotDock || S.phase !== 'app') return;
  const { mode } = copilotDock.getState();
  if (mode === 'hidden') return;
  const ch = dockChannel();
  if (P.copilotActive && ch) {
    const tl = timelineOf(ch);
    if (!tl.loaded && !tl.loading) loadTimeline(ch);
  }
  const tl = ch ? P.timelines[ch] : null;
  const t = ch ? tabOf(ch) : null;
  const messages = mode === 'dock' ? (tl?.rows ?? []).map(r => {
    const kind = timelineKind(r, myCallerOf(P));
    return {
      id: r.id,
      kind,
      origin: r.origin,
      from: r.from,
      sender_name: r.sender_name,
      sender_role: r.sender_role,
      body: kind === 'notice' ? noticeText(r) : kind === 'recalled' ? recalledText(r) : r.body,
      created_at: r.created_at,
      timeText: r.created_at ? fmtTime(r.created_at) : '',
      attachmentsHtml: kind !== 'recalled' && r.attachments?.length ? attachmentList(r.attachments) : '',
      ui: kind === 'recalled' ? null : r.ui,
      ui_answer: kind === 'recalled' ? null : r.ui_answer,
      busy: Boolean(P.busy[`ui:${r.id}`]),
      error: P.uiErr[r.id],
    };
  }) : [];
  const status = runbarStatus(ch, { withElapsedId: false });
  const activeDockChannels = sortChannels(P.channels.filter(isDockEligibleChannel));
  const totalUnread = activeDockChannels.reduce((n, c) => n + (c.unread || 0), 0);
  copilotDock.update({
    channelId: ch ?? '',
    channelName: ch ? (channelOf(ch)?.name ?? '') : '',
    projects: P.projects.map(p => ({ id: p.id, name: p.name, kind: p.kind })),
    channels: activeDockChannels.map(c => ({ id: c.id, name: c.name, project: c.project, unread: c.unread || 0, pinned_at: c.pinned_at ?? null, archived_at: c.archived_at ?? null })),
    selectedProjectId: P.dockProjectId && projectOf(P.dockProjectId) ? P.dockProjectId : '',
    unreadCount: ch ? (channelOf(ch)?.unread || 0) : totalUnread,
    hasMore: Boolean(tl?.hasOlder),
    loadingOlder: Boolean(tl?.loadingOlder),
    olderFailed: Boolean(tl?.olderFailed),
    runState: status.state,
    runDetailHtml: status.detailHtml,
    runbarHtml: ch ? runbar(ch, { dock: true }) : '',
    pendingAttachmentsHtml: t ? attachmentList(t.attachments, true) : '',
    uploadError: t?.uploadError || '',
    uploading: Boolean(t?.attachments?.some(file => file.pending)),
    canSendAttachments: Boolean(t?.attachments?.some(file => file.ref)),
    activeAgents: cursorLayer?.listActive?.() ?? [],
    messages,
    uiDraft: P.uiEscape || P.uiDegraded ? null : (P.uiState?.draft ?? null),
    uiPreview: P.uiEscape || P.uiDegraded ? null : (P.uiPreview ?? null),
    resettingTheme: Boolean(P.dockResettingTheme),
    error: P.dockResetErr || '',
  });
}

async function applyUiPreset(presetId) {
  const page = P;
  const normalized = presetId === null || presetId === undefined || presetId === '' ? null : String(presetId);
  if (P.uiPreview) {
    if (P.uiPreview.kind !== 'version') {
      if (normalized === null) return { ok: true, active_preset_id: null };
      const error = '当前界面未定义该预设。';
      P.uiActionErr = error;
      render();
      return { ok: false, error_code: 'INVALID_ARGUMENTS', error };
    }
    const presets = Array.isArray(P.uiPreview.spec?.presets) ? P.uiPreview.spec.presets : [];
    if (normalized !== null && !presets.some(p => p && p.id === normalized)) {
      const error = '当前界面未定义该预设。';
      P.uiActionErr = error;
      render();
      return { ok: false, error_code: 'INVALID_ARGUMENTS', error };
    }
    P.uiActionErr = '';
    P.uiPreview = { ...P.uiPreview, presetId: normalized };
    syncTheme();
    const mergedSpec = currentSpec();
    if (typeof mergedSpec?.layout?.sidebar_collapsed === 'boolean') {
      P.sideCollapsed = mergedSpec.layout.sidebar_collapsed;
    }
    render();
    return { ok: true, active_preset_id: normalized };
  }
  if (P.offline || !P.loaded) {
    const error = '当前离线，无法切换界面预设。';
    P.uiActionErr = error;
    queueRender();
    return { ok: false, error_code: 'UNAVAILABLE', error };
  }
  P.uiActionErr = '';
  try {
    const res = await write('ui-preset', 'ui.preset_apply', { preset_id: normalized });
    if (page !== P) return { ok: false, error_code: 'SESSION_ENDED' };
    if (res?.state) {
      applyUiState(res.state, { preset: true });
      render();
    }
    return { ok: true, active_preset_id: res?.active_preset_id ?? normalized };
  } catch (error) {
    if (gone(error, page)) return { ok: false, error_code: 'SESSION_ENDED' };
    const code = error?.code || 'EXECUTION_FAILED';
    const message = code === 'INVALID_ARGUMENTS' ? '当前界面未定义该预设。' : '无法切换界面预设，请重试。';
    P.uiActionErr = message;
    render();
    return { ok: false, error_code: code, error: message };
  }
}

function handleSandboxIntent(intent) {
  if (!intent) return { ok: false, error_code: 'INVALID_INTENT' };
  if (intent.type === 'apply_preset' || intent.kind === 'apply_preset') {
    return applyUiPreset(intent.preset_id ?? null);
  }
  const resolved = resolveUiActionTarget(intent.target);
  if (!resolved.ok) {
    P.uiActionErr = resolved.error || '无法确定操作目标频道。';
    if (P.copilotActive) {
      P.dockResetErr = P.uiActionErr;
      syncCopilotDock();
    }
    queueRender();
    return { ok: false, error_code: resolved.error_code, error: P.uiActionErr };
  }
  P.uiActionErr = '';
  const ch = resolved.channelId;
  if (!P.dockChannelId && isDockEligibleChannel(resolved.channel)) P.dockChannelId = ch;
  if (intent.kind === 'confirm' && isDockEligibleChannel(resolved.channel)) {
    P.copilotActive = true;
    copilotDock?.setMode('dock');
    syncCopilotDock();
  }
  const text = intent.text || (intent.label ? `[视图操作] ${intent.label}${intent.value ? ` (${intent.value})` : ''}` : '');
  if (!text) return { ok: false, error_code: 'INVALID_INTENT' };
  void sendMessage(ch, text);
  return { ok: true, channel: ch };
}

// 与 ui.manifest 的意图白名单对应，不把通用 hash 兼容路由暴露给沙盒。
const GEN_ROUTES = new Set(['#channel', '#approvals', '#rules', '#schedules', '#project-settings', '#system', '#agents', '#logs', '#projects', '#roles', '#config', '#apps', '#skills', '#connectors', '#credentials', '#accounts', '#about']);

function resolveGenRoute(raw) {
  if (typeof raw !== 'string' || raw.length > 256) return 'INVALID_ROUTE';
  if (GEN_ROUTES.has(raw)) return null;
  const m = /^(#view|#channel|#schedules|#project-settings)\/([^/?#]+)(?:\/(ch|app|skill|res|role|rec))?$/.exec(raw);
  if (!m || (m[3] && m[1] !== '#project-settings')) return 'INVALID_ROUTE';
  const id = hashPart(m[2]);
  if (!id || /[/\\?#\s]/.test(id)) return 'INVALID_ROUTE';
  if (m[1] === '#view') return visibleCustomViews().some(v => v.id === id) ? null : 'NOT_VISIBLE';
  if (m[1] === '#channel') return validChannel(id) ? null : 'NOT_VISIBLE';
  return projectOf(id) ? null : 'NOT_VISIBLE';
}

function dispatchGenIntent(msg) {
  const fail = (error_code, error) => ({ ok: false, error_code, ...(error ? { error } : {}) });
  if (P.offline || !P.loaded) return fail('UNAVAILABLE');
  if (msg.kind === 'apply_preset' || msg.action?.type === 'apply_preset') {
    if (msg.route !== undefined || msg.modal !== undefined) return fail('INVALID_INTENT');
    const presetId = msg.preset_id !== undefined
      ? msg.preset_id
      : (msg.action?.preset_id !== undefined ? msg.action.preset_id : msg.params?.preset_id);
    if (presetId !== null && typeof presetId !== 'string') return fail('INVALID_INTENT');
    return applyUiPreset(presetId);
  }
  if (msg.kind === 'chat' || msg.kind === 'confirm') {
    if (msg.route !== undefined || msg.modal !== undefined || msg.params !== undefined) return fail('INVALID_INTENT');
    const text = typeof msg.text === 'string' ? msg.text.slice(0, 1000) : '';
    const label = typeof msg.label === 'string' ? msg.label.slice(0, 80) : '';
    const value = typeof msg.value === 'string' ? msg.value.slice(0, 400) : '';
    if (!text && !label) return fail('INVALID_INTENT');
    return handleSandboxIntent({ kind: msg.kind, text, label, value, target: msg.target });
  }
  if (P.modal || P.sheet || P.preview || P.confirm || activeComposing()) return fail('HOST_BUSY');
  if (msg.kind === 'navigate') {
    if (msg.modal !== undefined || msg.params !== undefined) return fail('INVALID_INTENT');
    const error = resolveGenRoute(msg.route);
    if (error) return fail(error);
    if (msg.route === '#channel') go({ dataset: { view: 'channel' } });
    else route(msg.route);
    queueRender();
    return { ok: true, route: currentHash() || '#channel' };
  }
  if (msg.kind !== 'open_modal' || msg.route !== undefined || !msg.params || Object.keys(msg.params).length !== 1 || !Object.hasOwn(msg.params, 'id')) return fail('INVALID_INTENT');
  const { id } = msg.params;
  if (msg.modal === 'approval') {
    const item = Number.isSafeInteger(id) && pendingOf(id);
    if (!item || !visibleApproval(item)) return fail('NOT_VISIBLE');
    ACT.sheet({ dataset: { id } });
  } else if (msg.modal === 'delete_project') {
    if (typeof id !== 'string') return fail('INVALID_INTENT');
    if (!canDeleteProject(projectOf(id))) return fail('NOT_VISIBLE');
    ACT['scope-delete']({ dataset: { scope: 'project', id } });
  } else if (msg.modal === 'delete_app') {
    if (typeof id !== 'string') return fail('INVALID_INTENT');
    const entry = P.viewSourcesByOwner[msg.owner];
    const allowed = entry?.context === genContext() && entry.dataSources.some(ds =>
      (ds.kind === 'apps' || ds.kind === 'peers') && entry.data[ds.id]?.some(a => a.id === id && a.capabilities.can_act));
    if (!allowed) return fail('NOT_VISIBLE');
    openModal({ kind: 'svc-del', id, genApp: { name: id, projects: P.projects.filter(p => p.apps?.includes(id)).map(p => p.id) } });
  } else return fail('INVALID_MODAL');
  queueRender();
  return { ok: true, route: currentHash() || '#channel' };
}

let genShell = null;

function hideGenShell() {
  if (!genShell) return;
  C?.cancelPendingSandboxSwaps?.(genShell.node);
  genShell.node.remove();
  genShell = null;
  delete document.body.dataset.genShell;
  const app = $('#root > .app');
  if (app) app.inert = false;
  const dock = document.getElementById('copilot-dock');
  if (dock) dock.inert = false;
}

// 在原位置更新壳的声明式块。匹配的 iframe 不离开 DOM（并取消过时预备帧、同步 sources 白名单），URL 变化时双缓冲无闪烁切换。
function patchGenView(old, next) {
  if (old.nodeName === 'IFRAME') {
    if (old.dataset.sandboxUrl === next.dataset?.sandboxUrl) {
      C?.cancelPendingSwap?.(old.parentNode);
      const nextSources = next.dataset?.sandboxSources ?? '';
      if (old.dataset.sandboxSources !== nextSources) {
        old.dataset.sandboxSources = nextSources;
        old.setAttribute?.('data-sandbox-sources', nextSources);
      }
      return;
    }
    if (C?.swapSandboxFrame) {
      C.swapSandboxFrame(old, next);
      return;
    }
  }
  if (old.nodeName !== next.nodeName || !next.querySelector?.('iframe.cview-sandbox-frame')) {
    if (old.outerHTML !== next.outerHTML || old.nodeValue !== next.nodeValue) old.replaceWith(next);
    return;
  }
  syncAttrs(old, next);
  const children = Array.from(old.childNodes).filter(c => !c.classList?.contains?.('is-staging'));
  const incoming = Array.from(next.childNodes);
  children.forEach((child, i) => incoming[i] ? patchGenView(child, incoming[i]) : child.remove());
  old.append(...incoming.slice(children.length));
}

function syncGenShell() {
  const viewSpec = P.loaded && !P.failed && !P.confirm && shellView();
  if (!viewSpec) { hideGenShell(); return; }
  const specKey = currentSpecKey();
  const entry = ensureOwnerSources(`view:${viewSpec.id}`, viewSpec.data_sources);
  const html = C.renderViewPage(viewSpec, { sources: entry.data, state: P.cviewState, sandboxUrl: buildSandboxUrl, shell: true, onError: handleUiDegrade, activePresetId: activePresetId() });
  if (P.uiDegraded) return;
  const mounting = !genShell;
  if (mounting) {
    const node = document.createElement('div');
    node.id = 'gen-shell-host';
    node.innerHTML = '<main class="gen-shell-stage"></main>';
    node.addEventListener('click', handleRootClick);
    node.addEventListener('submit', handleRootSubmit);
    node.addEventListener('change', e => { if (e.target.dataset.genuiField) syncInputValue(e.target); });
    node.addEventListener('input', e => {
      syncInputValue(e.target, { composing: e.isComposing });
      if (e.target.dataset.cviewSearch && !isComposingEvent(e)) queueRender();
    });
    document.body.appendChild(node);
    genShell = { node, stage: $('.gen-shell-stage', node), specKey, html: null, lang: null };
    document.body.dataset.genShell = 'true';
    if (copilotDock?.getState().mode === 'hidden') {
      copilotDock.setMode('minimized');
    }
  } else if (genShell.specKey !== specKey) {
    genShell.specKey = specKey;
  }
  if (genShell.html !== html || genShell.lang !== S.lang) {
    if (genShell.html === null || !genShell.stage.firstElementChild) {
      genShell.stage.innerHTML = html;
      L.apply(genShell.node, S.lang);
    } else {
      const template = document.createElement('template');
      template.innerHTML = html;
      L.apply(template.content, S.lang);
      if (template.content.firstElementChild) {
        patchGenView(genShell.stage.firstElementChild, template.content.firstElementChild);
      } else {
        genShell.stage.innerHTML = html;
      }
    }
    genShell.html = html;
    genShell.lang = S.lang;
  }
  const app = $('#root > .app');
  if (app) app.inert = true;
  const locked = Boolean(P.modal || P.sheet || P.preview);
  genShell.node.inert = locked;
  const dock = document.getElementById('copilot-dock');
  if (dock) dock.inert = locked;
  genShell.locked = locked;
}

function escapeGenShell() {
  P.uiEscape = true;
  P.uiDegraded = false;
  P.viewSourcesByOwner = {};
  syncTheme();
  hideGenShell();
  if (P.view === 'custom-view') go({ dataset: { view: 'channel' } });
}

async function handleUiRpc(frame) {
  const { rpc_id, method, params = {} } = frame;
  const reply = (ok, result, error) => sendWs({
    type: 'ui.rpc.result',
    rpc_id,
    ok,
    ...(ok ? { result } : { error }),
  });
  try {
    if (method === 'ui.snapshot') {
      const snap = C.collectUiSnapshot({
        doc: document,
        win: window,
        route: currentHash() || '#channel',
        rev: P.uiRev,
        copilotActive: P.copilotActive,
        focused: typeof document.hasFocus === 'function' ? document.hasFocus() : document.visibilityState !== 'hidden',
        imeComposing: Boolean(activeComposing()),
        includeElements: params.include_elements !== false,
      });
      reply(true, snap);
      return;
    }
    if (method === 'ui.navigate') {
      if (P.uiControlOwner === 'user') {
        reply(false, null, { code: 'CONFLICT', message: '已接管界面，等待交还控制权' });
        return;
      }
      if (activeComposing()) {
        reply(false, null, { code: 'CONFLICT', message: '用户正在输入法组字，已暂停导航' });
        return;
      }
      abortActiveUiAct();
      spotlight?.hide?.({ immediate: true });
      if (params.route) route(params.route);
      if (params.modal === 'channel-settings' && P.active) ACT['run-model']?.({ id: 'run-model', dataset: { cid: P.active } });
      else if (params.modal === 'newch') openModal({ kind: 'newch', pid: P.projectId });
      else if (params.modal === 'password') openModal({ kind: 'password' });
      else if (params.modal === 'provider' && S.me?.role === 'owner') ACT['prov-add']?.({});
      bumpUiRev();
      render(true);
      const snap = C.collectUiSnapshot({
        doc: document,
        win: window,
        route: currentHash() || '#channel',
        rev: P.uiRev,
        copilotActive: P.copilotActive,
        focused: typeof document.hasFocus === 'function' ? document.hasFocus() : document.visibilityState !== 'hidden',
        imeComposing: Boolean(activeComposing()),
      });
      reply(true, snap);
      return;
    }
    if (method === 'ui.act') {
      if (P.uiControlOwner === 'user') {
        reply(false, null, { code: 'CONFLICT', message: '已接管界面，等待交还控制权' });
        return;
      }
      abortActiveUiAct();
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : { signal: { aborted: false, addEventListener() {}, removeEventListener() {} }, abort() { this.signal.aborted = true; } };
      activeActController = ctrl;
      const onUserTakeoverInput = ev => {
        if (ev && ev.isTrusted === false) return;
        const t = ev?.target;
        if (t?.closest?.('#copilot-live-pill, #copilot-dock')) return;
        takeOverUiControl();
      };
      document.addEventListener?.('pointerdown', onUserTakeoverInput, true);
      document.addEventListener?.('keydown', onUserTakeoverInput, true);
      document.addEventListener?.('beforeinput', onUserTakeoverInput, true);
      document.addEventListener?.('input', onUserTakeoverInput, true);
      try {
        const res = await C.executeUiAct(params, {
          doc: document,
          win: window,
          currentRev: P.uiRev,
          getCurrentRev: () => P.uiRev,
          activeComposingEl: activeComposing(),
          getActiveComposingEl: activeComposing,
          cursorLayer,
          spotlight,
          signal: ctrl.signal,
          isTakenOver: () => P.uiControlOwner === 'user',
          isUserFocused: isUserFocusedElement,
          onMutate: () => { bumpUiRev(); return P.uiRev; },
        });
        if (res.ok) reply(true, res.result);
        else reply(false, null, res.error);
      } finally {
        document.removeEventListener?.('pointerdown', onUserTakeoverInput, true);
        document.removeEventListener?.('keydown', onUserTakeoverInput, true);
        document.removeEventListener?.('beforeinput', onUserTakeoverInput, true);
        document.removeEventListener?.('input', onUserTakeoverInput, true);
        if (activeActController === ctrl) activeActController = null;
      }
      return;
    }
    reply(false, null, { code: 'INVALID_ARGUMENTS', message: `未知的界面操作方法：${method}` });
  } catch (error) {
    reply(false, null, { code: 'EXECUTION_FAILED', message: String(error?.message || error) });
  }
}

// ---------- Gen UI 场景 2：沙盒画布 ----------
function canvasSandboxUrl(id, version, mode = 'inline') {
  const qs = new URLSearchParams({ id: String(id), mode: mode === 'full' ? 'full' : 'inline' });
  if (version != null && version !== '') qs.set('v', String(version));
  return `/canvas/sandbox?${qs.toString()}`;
}
function canvasDownloadUrl(id, version) {
  const qs = new URLSearchParams({ id: String(id) });
  if (version != null && version !== '') qs.set('v', String(version));
  return `/canvas/download?${qs.toString()}`;
}
function channelCanvasesOf(ch) {
  return (P.canvasesByChannel[ch] ??= { items: [], loaded: false, loading: false });
}
function projectPinnedCanvasesOf(projectId) {
  return (P.pinnedCanvasesByProject[projectId] ??= { items: [], loaded: false, loading: false });
}
function loadProjectPinnedCanvases(projectId, { force = false } = {}) {
  if (!projectOf(projectId) || S.phase !== 'app') return;
  return loadCanvasList(projectPinnedCanvasesOf(projectId), { project: projectId, pinned_only: true }, force);
}
function loadChannelCanvases(ch, { force = false } = {}) {
  if (!channelOf(ch) || S.phase !== 'app') return;
  return loadCanvasList(channelCanvasesOf(ch), { channel: ch }, force);
}
function loadCanvasList(entry, args, force) {
  if (entry.loading) {
    if (force) entry.pendingForce = true;
    return entry.loading;
  }
  if (entry.loaded && !entry.stale && !force) return true;
  const page = P;
  entry.stale = false;
  entry.loading = (async () => {
    try {
      const res = await cmd('canvas.list', args);
      if (page !== P) return false;
      entry.items = Array.isArray(res?.canvases) ? res.canvases : [];
      entry.loaded = true;
      return true;
    } catch (error) {
      ignore(error);
      return false;
    }
  })().finally(() => {
    entry.loading = null;
    if (page !== P) return;
    if (entry.pendingForce) {
      entry.pendingForce = false;
      void loadCanvasList(entry, args, true);
    }
    queueRender({ background: true });
  });
  return entry.loading;
}
function findCanvasMeta(canvasId) {
  if (P.canvasStage?.data?.id === canvasId) return P.canvasStage.data;
  for (const entry of Object.values(P.canvasesByChannel)) {
    const hit = entry.items?.find(c => c.id === canvasId);
    if (hit) return hit;
  }
  return null;
}
function buildCanvasSnapshot(canvasId, allowedSources) {
  const out = {};
  const list = Array.isArray(allowedSources) ? allowedSources : [];
  for (const key of list) {
    if (key === 'projects') out.projects = P.projects.map(p => ({ id: p.id, name: p.name, kind: p.kind }));
    else if (key === 'channels') out.channels = P.channels.map(c => ({ id: c.id, name: c.name, project: c.project, unread: c.unread, source_kind: isPeerChannel(c) ? 'peer' : 'normal' }));
    else if (key === 'approvals') out.approvals = pendingList().map(a => ({ id: a.id, cmd: a.cmd, target: a.target, from: a.from, channel: a.channel }));
    else if (key === 'schedules') out.schedules = P.data[`schedules:${P.projectId}`]?.value ?? [];
    else if (key === 'overview') out.overview = { projects: P.projects.length, channels: P.channels.length, pending_approvals: pendingList().length };
  }
  return out;
}
async function fetchCanvasIntoStage(canvasId, version = null, { toast = '', silent = false, flash = false } = {}) {
  const page = P;
  const stage = P.canvasStage;
  if (!stage || stage.id !== canvasId) return;
  if (!silent) {
    stage.loading = true;
    stage.error = '';
    render();
  }
  try {
    const args = { canvas_id: canvasId, include_html: true };
    if (version != null && version !== '') args.version = Number(version);
    const res = await cmd('canvas.get', args);
    if (page !== P || !P.canvasStage || P.canvasStage.id !== canvasId) return;
    P.canvasStage.data = res?.canvas ?? null;
    P.canvasStage.viewingVersion = Number(res?.canvas?.version ?? res?.canvas?.current_version ?? version ?? 1);
    P.canvasStage.loading = false;
    P.canvasStage.error = '';
    P.canvasStage.runtimeError = '';
    if (toast) P.canvasStage.toast = toast;
    if (flash) {
      P.canvasStage.liveFlash = true;
      clearTimeout(P.canvasFlashTimer);
      P.canvasFlashTimer = setTimeout(() => {
        if (page !== P) return;
        if (P.canvasStage) P.canvasStage.liveFlash = false;
        document.querySelector?.('#canvas-stage')?.classList?.remove?.('is-live-flash');
      }, 820);
    }
    void loadCanvasGrants(canvasId, P.canvasStage.viewingVersion);
  } catch (error) {
    if (error instanceof SessionEnded || page !== P) return;
    if (P.canvasStage && P.canvasStage.id === canvasId) {
      P.canvasStage.loading = false;
      if (!silent) P.canvasStage.error = error?.message || '暂时无法读取画布';
    }
  } finally {
    if (page === P) render();
  }
}
function openCanvasStage(canvasId, version = null) {
  if (!canvasId || !P.active) return;
  P.canvasMenuOpen = false;
  P.drawer = false;
  if (typeof window !== 'undefined' && window.innerWidth <= 1180) {
    const t = tabOf(P.active);
    if (t?.panel) {
      t.panel = false;
      ACTIVITY.dismissMenu();
    }
  }
  const openDock = window.innerWidth > 760 && (!P.copilotActive || copilotDock?.getState?.()?.mode !== 'dock');
  P.canvasStage = {
    id: String(canvasId),
    channel: P.active,
    viewingVersion: version != null && version !== '' ? Number(version) : null,
    data: null,
    showSource: false,
    loading: true,
    error: '',
    runtimeError: '',
    busy: false,
    toast: '',
    grants: [],
    grantsOpen: false,
    openedDock: openDock,
  };
  if (openDock) {
    P.copilotActive = true;
    if (isDockEligibleChannel(channelOf(P.active))) P.dockChannelId = P.active;
    else dockChannel();
    copilotDock?.setMode?.('dock');
    syncCopilotDock();
    sendUiState();
  }
  void fetchCanvasIntoStage(String(canvasId), P.canvasStage.viewingVersion);
}
function resetCanvasStage() {
  const prev = P.canvasStage;
  if (!prev) return;
  canvasBridge?.abortCanvas?.(prev.id);
  P.canvasStage = null;
  if (prev.openedDock && !P.uiState?.draft) {
    P.copilotActive = false;
    copilotDock?.setMode?.('minimized');
    sendUiState();
  }
}
function openCanvasFromEl(el) {
  const id = el.dataset.canvasId;
  const ch = el.dataset.channel;
  const ver = el.dataset.canvasVersion ? Number(el.dataset.canvasVersion) : null;
  if (ch && (P.view !== 'channel' || P.active !== ch)) openTab(ch);
  if (id) openCanvasStage(id, ver);
  return false;
}
function closeCanvasStage() {
  resetCanvasStage();
  render();
}
async function restoreCanvasVersion(canvasId, version) {
  const page = P;
  if (!P.canvasStage || P.canvasStage.id !== canvasId || P.canvasStage.busy) return;
  if (isArchivedChannel(channelOf(P.canvasStage.channel || P.active))) return;
  P.canvasStage.busy = true;
  render();
  try {
    const res = await write(`canvas-rollback:${canvasId}`, 'canvas.rollback', { canvas_id: canvasId, version: Number(version) });
    if (page !== P || !P.canvasStage || P.canvasStage.id !== canvasId) return;
    if (res?.canvas) {
      P.canvasStage.data = res.canvas;
      P.canvasStage.viewingVersion = Number(res.canvas.current_version || version);
    }
    P.canvasStage.toast = `已恢复至 v${Number(version)}`;
    void loadChannelCanvases(P.canvasStage.channel, { force: true });
  } catch (error) {
    if (error instanceof SessionEnded || page !== P) return;
    if (P.canvasStage && P.canvasStage.id === canvasId) {
      P.canvasStage.toast = '无法恢复画布版本，请重试。';
    }
  } finally {
    if (page === P && P.canvasStage && P.canvasStage.id === canvasId) {
      P.canvasStage.busy = false;
      render();
    }
  }
}
async function toggleCanvasPin(canvasId, nextPinned) {
  const page = P;
  if (!P.canvasStage || P.canvasStage.id !== canvasId || P.canvasStage.busy) return;
  if (isArchivedChannel(channelOf(P.canvasStage.channel || P.active))) return;
  P.canvasStage.busy = true;
  render();
  try {
    const res = await write(`canvas-pin:${canvasId}`, 'canvas.pin', { canvas_id: canvasId, pinned: Boolean(nextPinned) });
    if (page !== P || !P.canvasStage || P.canvasStage.id !== canvasId) return;
    if (res?.canvas) {
      P.canvasStage.data = { ...(P.canvasStage.data ?? {}), ...res.canvas };
    } else if (P.canvasStage.data) {
      P.canvasStage.data.pinned = Boolean(nextPinned);
    }
    P.canvasStage.toast = nextPinned ? '已固定到项目侧栏' : '已取消固定';
    const ch = P.canvasStage.channel || P.active;
    const proj = P.canvasStage.data?.project || channelOf(ch)?.project || P.projectId;
    if (ch) void loadChannelCanvases(ch, { force: true });
    if (proj) void loadProjectPinnedCanvases(proj, { force: true });
  } catch (error) {
    if (error instanceof SessionEnded || page !== P) return;
    if (P.canvasStage && P.canvasStage.id === canvasId) {
      P.canvasStage.toast = '无法更新固定状态，请重试。';
    }
  } finally {
    if (page === P && P.canvasStage && P.canvasStage.id === canvasId) {
      P.canvasStage.busy = false;
      render();
    }
  }
}
async function requestCanvasFix(canvasId, version) {
  const st = P.canvasStage;
  if (!st || st.id !== canvasId) return;
  const ch = st.channel || P.active;
  if (!ch || st.busy || P.busy[`post:${ch}`]) return;
  const title = st.data?.title || '画布';
  const ver = Number(version || st.viewingVersion || st.data?.current_version || 1);
  const text = CV?.formatFixMessage
    ? CV.formatFixMessage({ id: canvasId, title, version: ver, error: st.runtimeError || '' })
    : `[画布修复请求] 请检查并修复画布「${title}」（id: ${canvasId}，v${ver}）。`;
  st.busy = true;
  render();
  try {
    const ok = await sendMessage(ch, text);
    if (ok === true) {
      st.toast = '已发送修复请求';
      st.runtimeError = '';
    } else {
      st.toast = '无法发送修复请求，请重试。';
    }
  } finally {
    st.busy = false;
    if (P.canvasStage === st) render();
  }
}
function triggerCanvasDownload(canvasId, version) {
  const url = canvasDownloadUrl(canvasId, version);
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
async function loadCanvasGrants(canvasId, version) {
  const page = P;
  if (!canvasId || !P.canvasStage || P.canvasStage.id !== canvasId) return;
  try {
    const args = { canvas_id: canvasId, active_only: true };
    if (version != null && version !== '') args.version = Number(version);
    const res = await cmd('canvas.grant_list', args);
    if (page !== P || !P.canvasStage || P.canvasStage.id !== canvasId) return;
    P.canvasStage.grants = Array.isArray(res?.grants) ? res.grants : [];
    render();
  } catch (error) {
    if (error instanceof SessionEnded || page !== P) return;
  }
}
async function revokeCanvasGrant(grantId) {
  const page = P;
  if (!grantId || !P.canvasStage || P.canvasStage.busy) return;
  const canvasId = P.canvasStage.id;
  const ver = P.canvasStage.viewingVersion;
  P.canvasStage.busy = true;
  render();
  try {
    await write(`canvas-grant-revoke:${grantId}`, 'canvas.grant_revoke', { grant_id: grantId });
    if (page !== P || !P.canvasStage || P.canvasStage.id !== canvasId) return;
    P.canvasStage.toast = '已撤销授权';
    await loadCanvasGrants(canvasId, ver);
  } catch (error) {
    if (error instanceof SessionEnded || page !== P) return;
    if (P.canvasStage && P.canvasStage.id === canvasId) {
      P.canvasStage.toast = '无法撤销授权，请重试。';
    }
  } finally {
    if (page === P && P.canvasStage && P.canvasStage.id === canvasId) {
      P.canvasStage.busy = false;
      render();
    }
  }
}
const canvasBridge = CV?.createCanvasBridge?.({
  win: window,
  doc: document,
  getMeta: findCanvasMeta,
  getSnapshot: buildCanvasSnapshot,
  onSend: ({ text }) => {
    const ch = dockChannel();
    if (ch && text) void sendMessage(ch, text);
  },
  onAction: ({ formatted }) => {
    const ch = dockChannel();
    if (ch && formatted) void sendMessage(ch, formatted);
  },
  onError: ({ canvasId, message }) => {
    if (P.canvasStage && P.canvasStage.id === canvasId && message) {
      P.canvasStage.runtimeError = message;
      queueRender({ background: true });
    }
  },
  onCall: async ({ canvasId, version, requestId, mode, cmd: cmdName, args, items, signal }) => {
    const body = mode === 'batch'
      ? { canvas_id: canvasId, version, request_id: requestId, items }
      : { canvas_id: canvasId, version, request_id: requestId, cmd: cmdName, args };
    const response = await fetch('/api/canvas/call', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    if (payload && typeof payload === 'object') {
      if (payload.ok && P.canvasStage?.id === canvasId) {
        void loadCanvasGrants(canvasId, P.canvasStage.viewingVersion);
      }
      return payload;
    }
    return { ok: false, error: { code: 'EXECUTION_FAILED', message: '画布调用失败' } };
  },
}) ?? null;
// 带参数的：roles:<项目> 是这个项目的角色配置。
const KEYED = {
  // roles:<项目> 或 roles:<项目>:<频道>（频道设置）。
  roles: arg => { const [project, channel] = arg.split(':'); return () => cmd('role.get', channel ? { project, channel } : { project }); },
  commandInfo: name => () => cmd('connector.command_info', { name }),
  schedules: project_id => () => cmd('schedule.list', { project_id }),
  schedule: args => { const [project_id, id] = args.split(':'); return () => cmd('schedule.get', { project_id, id }); },
  projectOptions: args => { const [project, name] = args.split(':'); return () => cmd('app.project_options', { name, project }); },
  peerApp: name => () => cmd('app.get', { name }),
  channelMembers: channel => () => cmd('channel.members', { channel }),
  skill: id => async () => (await cmd('skill.get', { id })).skill,
  projectSkills: project => () => cmd('project.skills_list', { project }),
  channelAppsStatus: channel => () => cmd('channel.apps_status', { channel }),
};
const invalidateSchedules = project => invalidateData(...Object.keys(P.data).filter(key => project ? key === `schedules:${project}` || key.startsWith(`schedule:${project}:`) : /^schedules?:/.test(key)));
const invalidateChannelAppsStatus = (channelId = null) => invalidateData(
  ...Object.keys(P.data).filter(key => (channelId ? key === `channelAppsStatus:${channelId}` : key.startsWith('channelAppsStatus:'))),
);
const sourceOf = key => SOURCES[key] ?? KEYED[key.split(':')[0]]?.(key.slice(key.indexOf(':') + 1));
// 这一次渲染用到的 key：读过、后来重读失败的，页面上方提示数据可能不是最新的。
let used = null, renderingData = null;
function data(key, fn = sourceOf(key)) {
  used?.add(key);
  renderingData?.add(key);
  const d = (P.data[key] ??= { fn, value: undefined, failed: false, loading: null, stale: true, again: false });
  if (d.stale) fetchData(key);
  return d;
}
function fetchData(key, background = false) {
  const d = P.data[key], page = P;
  d.stale = false;
  if (d.loading) { d.again = true; return d.loading; }
  d.loading = (async () => {
    do {
      d.again = false;
      try {
        d.value = await d.fn();
        d.failed = false;
      } catch (error) {
        if (error instanceof SessionEnded || page !== P) return;
        console.error(error);
        d.failed = true;
      }
    } while (d.again && page === P && P.data[key] === d);
  })().finally(() => {
    d.loading = null;
    if (page === P && (!background || P.visibleData.has(key))) queueRender({ background });
    if (page === P && mentionPop.open && key === `channelMembers:${mentionPop.channel}`) {
      const composerEl = $('#composer');
      if (composerEl) updateMentionPop(composerEl);
    }
  });
  return d.loading;
}
function preloadChannelMembers(ch) {
  const c = ch ? channelOf(ch) : null;
  if (!c || (c.member_count ?? 0) <= 1) return;
  const key = `channelMembers:${ch}`;
  const d = (P.data[key] ??= { fn: sourceOf(key), value: undefined, failed: false, loading: null, stale: true, again: false });
  if (d.stale && !d.loading) void fetchData(key, true);
}
// 重读已经读过的；没读过的等页面用到时再读。
const refresh = (...keys) => Promise.all(keys.filter(k => P.data[k]).map(key => fetchData(key)));
function invalidateData(...keys) {
  for (const key of keys) {
    const d = P.data[key];
    if (!d) continue;
    if (P.visibleData.has(key)) fetchData(key, true);
    else d.stale = true;
  }
}
// 页面要的数据都读到了才渲染：没读到时保留布局显示占位，读取失败给“重试”（ui.md 第 11 节）。
function need(...keys) {
  const ds = keys.map(k => data(k));
  if (ds.some(d => d.value === undefined && d.failed)) return { block: failBlock('data-retry') };
  if (ds.some(d => d.value === undefined)) return { block: skeleton() };
  return { values: ds.map(d => d.value) };
}

// ---------- 时间线 ----------
function timelineOf(ch) {
  return (P.timelines[ch] ??= {
    rows: [], ids: new Set(), decisions: new Map(),
    after: 0, loaded: false, loading: null, failed: false,
    hasOlder: false, nextBefore: null, loadingOlder: false, olderFailed: false,
    pendingPrepend: null, pendingTrim: false,
    marked: 0, marking: false, firstUnread: null,
  });
}
function channelKey(ch) {
  const c = channelOf(ch);
  return c ? `${c.project}:${c.id}` : null;
}
function clearPendingScroll(ch) {
  const tl = ch && P.timelines[ch];
  if (!tl) return;
  tl.pendingPrepend = null;
  tl.pendingTrim = false;
}
function renderMarkdown(row) {
  const cached = P.mdCache.get(row.id);
  if (cached && cached.body === row.body) return cached.html;
  const html = markdown(row.body);
  P.mdCache.set(row.id, { body: row.body, html });
  return html;
}
function uiAnswerFromReply(row) {
  if (!row?.ui_response || !row.reply_to) return null;
  return {
    reply_id: row.id,
    answered_by: row.from,
    answered_at: row.created_at,
    kind: row.ui_response.kind,
    ...(row.ui_response.kind === 'action'
      ? { action_id: row.ui_response.action_id, label: row.ui_response.label, value: row.ui_response.value }
      : { form_id: row.ui_response.form_id, values: row.ui_response.values }),
    summary: row.body,
    execution: row.ui_response.execution,
  };
}
function recordUiAnswer(row) {
  if (!row) return;
  if (row.ui_answer) P.uiAnswers.set(row.id, row.ui_answer);
  if (row.ui_response && row.reply_to && !P.uiAnswers.has(row.reply_to)) {
    const derived = uiAnswerFromReply(row);
    if (derived) P.uiAnswers.set(row.reply_to, derived);
  }
}
// 时间线只留看得到的：消息、系统通知，以及可能是确认卡片的执行记录。
const keep = row => timelineKind(row) || row.kind === 'call';
function addRows(tl, rows) {
  for (const [id, outcome] of decisionsOf(rows)) tl.decisions.set(id, outcome);
  for (const row of rows) recordUiAnswer(row);
  for (const row of rows) {
    if (!keep(row)) continue;
    const existingIdx = tl.ids.has(row.id) ? tl.rows.findIndex(r => r.id === row.id) : -1;
    const existing = existingIdx >= 0 ? tl.rows[existingIdx] : null;
    const lockedAnswer = row.ui_answer || existing?.ui_answer || (row.ui ? P.uiAnswers.get(row.id) : null) || null;
    const merged = lockedAnswer && row.ui_answer !== lockedAnswer ? { ...row, ui_answer: lockedAnswer } : row;
    if (merged.ui_answer) P.uiAnswers.set(merged.id, merged.ui_answer);
    if (existingIdx >= 0) { tl.rows[existingIdx] = merged; continue; }
    tl.ids.add(merged.id);
    const at = tl.rows.findIndex(r => r.id > merged.id);
    tl.rows.splice(at < 0 ? tl.rows.length : at, 0, merged);
  }
  // 双向补齐：无论原交互消息还是带 ui_response 的回复消息谁先到达当前时间线缓存，都补齐锁定态。
  for (let i = 0; i < tl.rows.length; i++) {
    const row = tl.rows[i];
    if (!row.ui || row.ui_answer) continue;
    const answer = P.uiAnswers.get(row.id);
    if (answer) tl.rows[i] = { ...row, ui_answer: answer };
  }
}

function canTrimChannel(ch) {
  const sc = $('#tl-scroll');
  if (sc && sc.dataset.ch === ch) return sc.scrollHeight - sc.scrollTop - sc.clientHeight <= TRIM_BOTTOM_THRESHOLD;
  const tab = tabOf(ch);
  return !tab || tab.atBottom || tab.forceBottom;
}

function trimTimeline(tl) {
  if (tl.rows.length <= MAX_CHAT_ITEMS) return false;
  const removed = tl.rows.splice(0, tl.rows.length - MAX_CHAT_ITEMS);
  for (const row of removed) {
    tl.ids.delete(row.id);
    P.mdCache.delete(row.id);
  }
  if (tl.rows.length) {
    tl.hasOlder = true;
    tl.nextBefore = tl.rows[0].id;
    tl.olderFailed = false;
  }
  return true;
}

function maybeTrimChannel(ch) {
  const tl = P.timelines[ch];
  if (!tl?.loaded || tl.loadingOlder || !canTrimChannel(ch)) return false;
  if (!trimTimeline(tl)) return false;
  tl.pendingTrim = true;
  return true;
}

// 首次进入只倒序拉最新一页可见聊天记录；之后增量同步从 cursor/after 往后补齐。
async function readNew(ch) {
  const tl = timelineOf(ch);
  if (tl.loading) return tl.loading;
  const page = P;
  tl.loading = (async () => {
    try {
      if (!tl.loaded) {
        let before = null;
        let hasMore = false;
        let nextBefore = null;
        let maxAfter = tl.after;
        for (let step = 0; step < MAX_HIDDEN_BACKFILL_PAGES; step += 1) {
          const params = before == null
            ? { channel: ch, view: 'chat', limit: CHAT_PAGE }
            : { channel: ch, view: 'chat', before, limit: CHAT_PAGE };
          const { messages, has_more, next_before, cursor } = await cmd('channel.read', params);
          if (page !== P || P.timelines[ch] !== tl) return;
          addRows(tl, messages);
          if (step === 0) maxAfter = Math.max(maxAfter, cursor ?? 0, messages.at(-1)?.id ?? 0);
          hasMore = !!has_more && (messages.length > 0 || next_before != null);
          const candidateNext = next_before ?? (hasMore ? (messages[0]?.id ?? tl.rows[0]?.id ?? null) : null);
          nextBefore = hasMore ? candidateNext : null;
          if (tl.rows.length > 0 || !hasMore || nextBefore == null || nextBefore === before) break;
          before = nextBefore;
        }
        tl.after = maxAfter;
        tl.hasOlder = hasMore && nextBefore != null;
        tl.nextBefore = tl.hasOlder ? nextBefore : null;
        tl.firstUnread = firstUnreadId(tl.rows, channelOf(ch)?.unread ?? 0, myCallerOf(P));
        tl.loaded = true;
        tl.failed = false;
      } else {
        let after = tl.after;
        for (;;) {
          const { messages, next_after, cursor } = await cmd('channel.read', { channel: ch, view: 'chat', after, limit: READ_PAGE });
          if (page !== P || P.timelines[ch] !== tl) return;
          addRows(tl, messages);
          if (next_after !== null) {
            after = next_after;
            continue;
          }
          if (messages.length) after = Math.max(after, messages[messages.length - 1].id);
          if (cursor != null) after = Math.max(after, cursor);
          break;
        }
        tl.after = Math.max(tl.after, after);
        maybeTrimChannel(ch);
      }
    } catch (error) {
      if (error instanceof SessionEnded || page !== P) return;
      console.error(error);
      if (!tl.loaded) tl.failed = true;
      throw error;
    } finally {
      tl.loading = null;
    }
  })();
  return tl.loading;
}

async function loadOlder(ch) {
  const tl = timelineOf(ch);
  if (!tl.loaded || !tl.hasOlder || tl.loadingOlder || tl.olderFailed || tl.nextBefore == null) return;
  const page = P;
  const initialBefore = tl.nextBefore;
  const key = channelKey(ch);
  tl.loadingOlder = true;
  tl.olderFailed = false;
  render();
  try {
    const prevCount = tl.rows.length;
    let before = initialBefore;
    let hasOlder = false;
    let nextBefore = null;
    for (let step = 0; step < MAX_HIDDEN_BACKFILL_PAGES; step += 1) {
      const { messages, has_more, next_before } = await cmd('channel.read', { channel: ch, view: 'chat', before, limit: CHAT_PAGE });
      const isTarget = P.active === ch || (P.copilotActive && dockChannel() === ch);
      if (page !== P || P.timelines[ch] !== tl || tl.nextBefore !== initialBefore || !isTarget || channelKey(ch) !== key) return;
      addRows(tl, messages);
      hasOlder = !!has_more && messages.length > 0;
      const candidateNext = next_before ?? (messages[0]?.id ?? tl.rows[0]?.id ?? null);
      nextBefore = hasOlder ? candidateNext : null;
      if (tl.rows.length > prevCount || !hasOlder || nextBefore == null || nextBefore === before) break;
      before = nextBefore;
    }
    tl.hasOlder = hasOlder && nextBefore != null;
    tl.nextBefore = tl.hasOlder ? nextBefore : null;
    if (tl.rows.length > prevCount) tl.pendingPrepend = key;
  } catch (error) {
    if (error instanceof SessionEnded || page !== P) return;
    console.error(error);
    tl.olderFailed = true;
  } finally {
    if (page === P) {
      tl.loadingOlder = false;
      render();
    }
  }
}

function loadTimeline(ch) {
  const repaint = () => queueRender({ background: true });
  readNew(ch).then(repaint, repaint);
  if (!P.starting) refreshAgents({ channel: ch });
}

function openTab(id) {
  const c = channelOf(id);
  if (!c) return;
  closeStaleChannelSettings(id);
  if (!tabOf(id)) {
    P.tabs.push({ id, draft: '', scroll: null, atBottom: true, forceBottom: false, panel: false });
    if (P.loaded && !P.starting) pendingNewTabIds.add(id);
  }
  if (P.active && P.active !== id) clearPendingScroll(P.active);
  if (P.active !== id || P.view !== 'channel') CAP?.cancel();
  if (P.active !== id || P.view !== 'channel' || BROWSERS.overlayOpen()) {
    clearComposing();
    closeMentionPop();
    P.agentActivity.clear();
    BROWSERS.close();
    ACTIVITY.dismissMenu();
  }
  if (P.st.config && P.view === 'settings' && P.set === 'roles') P.st.config.workerDraft = null;
  if (P.st.credentials) Object.assign(P.st.credentials, { revealed: null, revealBusy: false, revealErr: '', revealSeq: (P.st.credentials.revealSeq ?? 0) + 1 });
  P.active = id; P.view = 'channel'; P.projectId = c.project; P.lastUsed[c.project] = id; P.drawer = false; P.reveal = true;
  P.canvasMenuOpen = false; P.msgMenu = null;
  resetCanvasStage();
  bumpUiRev();
  const tl = timelineOf(id);
  if (!tl.loaded && !tl.loading) loadTimeline(id);
  else if (!P.starting) refreshAgents({ channel: id });
  if (!P.starting) preloadChannelMembers(id);
  void loadChannelCanvases(id);
  const openedChannel = channelOf(id);
  if (openedChannel?.project) void loadProjectPinnedCanvases(openedChannel.project);
}
function closeTab(id) {
  clearPendingScroll(id);
  const i = P.tabs.findIndex(t => t.id === id);
  if (P.active === id) CAP?.cancel();
  if (P.canvasStage?.channel === id) resetCanvasStage();
  if (P.active === id) { P.canvasMenuOpen = false; P.msgMenu = null; }
  const closingTabEl = document.getElementById?.(`tab-${id}`)?.parentElement;
  if (closingTabEl?.classList?.contains?.('tab')) spawnExitGhost(closingTabEl);
  P.tabs.splice(i, 1);
  if (P.active !== id) return;
  clearComposing();
  closeMentionPop();
  BROWSERS.close();
  const next = P.tabs[i] ?? P.tabs[i - 1];
  P.agentActivity.clear();
  P.active = next?.id ?? null;
  closeStaleChannelSettings(P.active);
  if (next) {
    P.projectId = channelOf(next.id).project; P.reveal = true;
    refreshAgents({ channel: next.id });
    preloadChannelMembers(next.id);
    void loadChannelCanvases(next.id);
    if (P.projectId) void loadProjectPinnedCanvases(P.projectId);
  }
  bumpUiRev();
}
function switchProject(id) {
  if (P.projectId !== id) {
    CAP?.cancel();
    clearComposing();
    clearPendingScroll(P.active);
    P.msgMenu = null;
  }
  P.projectId = id;
  P.projPanel = false;
  const last = P.lastUsed[id];
  const target = (last && !isArchivedChannel(channelOf(last)) ? last : null) ?? defaultChannelOf(id)?.id ?? channelsOf(id)[0]?.id;
  if (target) openTab(target);
  else { closeStaleChannelSettings(null); bumpUiRev(); }
  refreshAgents({ project: id });
  void loadProjectPinnedCanvases(id);
}

function applyDeletion(scope, id, result) {
  const isProject = scope === 'project';
  const target = isProject ? projectOf(id) : channelOf(id);
  const removed = new Set(isProject ? [...channelsOf(id).map(c => c.id), ...(result?.deleted_channels ?? [])] : [id]);
  const directory = P.directoryRefresh;
  if (directory) {
    if (isProject) directory.deletedProjects.add(id);
    for (const ch of removed) directory.deletedChannels.add(ch);
  }
  if (!target) return false;
  refreshGenSources({ revoke: true });
  const project = isProject ? id : target.project;
  const matches = item => item && (removed.has(item.channel) || (isProject && item.project === id));
  const matchesModal = m => m.kind === 'scope-delete'
    ? (m.scope === 'project' ? isProject && m.id === id : removed.has(m.id))
    : matches({ channel: m.cid, project: m.pid });
  const top = P.modal;
  const local = top?.kind === 'scope-delete' && top.busy && matchesModal(top);
  const activeRemoved = removed.has(P.active);
  const selectedProjectRemoved = isProject && P.projectId === id;
  const navigate = local
    || (P.view === 'channel' && (activeRemoved || removed.has(P.canvasStage?.channel) || selectedProjectRemoved))
    || (P.view === 'schedules' && selectedProjectRemoved)
    || (P.view === 'project-settings' && isProject && P.psProject === id);
  let previous = null;
  for (let m = top; m;) {
    const next = m.back ?? null;
    if (matchesModal(m)) {
      if (m === P.modal) {
        closeModal();
        S.focus = null;
      } else {
        previous.back = next;
        for (const key of m.writes ?? []) delete P.writes[key];
      }
      m.back = null;
    } else previous = m;
    m = next;
  }
  if (P.sheet != null && matches(pendingOf(P.sheet) ?? P.decided.get(P.sheet)?.a)) P.sheet = null;
  if (matches(pendingOf(P.apprSel) ?? P.decided.get(P.apprSel)?.a)) {
    P.apprSel = null;
    P.apprDetail = false;
  }
  for (const [approvalId, { a }] of P.decided) if (matches(a)) P.decided.delete(approvalId);
  P.recent = P.recent.filter(approvalId => P.decided.has(approvalId));
  P.approvals = P.approvals?.filter(a => !matches(a)) ?? null;
  P.rules = P.rules?.filter(r => !matches(r)) ?? null;
  if (removed.has(P.canvasStage?.channel)) resetCanvasStage();
  if (removed.has(P.dockChannelId)) P.dockChannelId = null;
  P.tabs = P.tabs.filter(t => !removed.has(t.id));
  P.channels = P.channels.filter(c => !removed.has(c.id));
  for (const [address, agent] of P.agents) if (removed.has(agent.channel)) P.agents.delete(address);
  for (const [recordId, row] of P.calls) if (removed.has(row?.channel) || (isProject && row?.project === id)) P.calls.delete(recordId);
  for (const ch of removed) {
    P.st.channelActivity?.get(ch)?.records.chainStats.clear();
    for (const row of P.timelines[ch]?.rows ?? []) {
      P.mdCache.delete(row.id);
      P.uiAnswers.delete(row.id);
    }
    for (const cache of [P.timelines, P.canvasesByChannel, P.runMsg, P.sendErr, P.uiErr, P.uiDraft, P.agentsFailed]) delete cache[ch];
    for (const cache of [P.streams, P.heldStreams, P.agentActivity, P.agentReads, P.st.channelActivity]) cache?.delete(ch);
    for (const key of [`roles:${project}:${ch}`, `activity:${ch}`, `conns:${ch}`, `assets:${ch}`, `channelMembers:${ch}`, `channelAppsStatus:${ch}`]) delete P.data[key];
  }
  if (isProject) {
    P.projects = P.projects.filter(p => p.id !== id);
    delete P.pinnedCanvasesByProject[id];
    delete P.lastUsed[id];
    for (const key of Object.keys(P.data)) {
      if ([`roles:${id}`, `records:${id}`, `schedules:${id}`].includes(key) || key.startsWith(`schedule:${id}:`)) delete P.data[key];
    }
    if (P.psProject === id) { P.psProject = null; delete P.st.project; }
  } else {
    const pinned = P.pinnedCanvasesByProject[project];
    if (pinned) pinned.items = pinned.items.filter(c => !removed.has(c.channel));
    if (removed.has(P.lastUsed[project])) delete P.lastUsed[project];
    if (P.st.project?.rec.ch === id) P.st.project.rec.ch = 'all';
    if (channelsOf(project).length) {
      void loadProjectPinnedCanvases(project, { force: true });
      void refresh(`records:${project}`, `schedules:${project}`);
    } else {
      delete P.pinnedCanvasesByProject[project];
    }
  }
  if (navigate) {
    const preferredProject = isProject
      ? (projectOf('octopus') ? 'octopus' : P.projects[0]?.id ?? null)
      : project;
    const candidates = preferredProject ? activeChannelsOf(preferredProject) : [];
    const next = candidates.find(c => isDefaultChannel(c))
      ?? candidates[0]
      ?? (projectOf('octopus') ? (defaultChannelOf('octopus') ?? P.channels.find(c => c.project === 'octopus' && !isArchivedChannel(c))) : null)
      ?? P.channels.find(c => !isArchivedChannel(c))
      ?? P.channels[0]
      ?? null;
    if (next) { openTab(next.id); S.focus = '#composer'; }
  }
  if (removed.has(P.active)) P.active = null;
  if (isProject && P.projectId === id) {
    P.projectId = channelOf(P.active)?.project ?? (projectOf('octopus') ? 'octopus' : P.projects[0]?.id ?? null);
  } else if (!isProject && !channelOf(P.active) && P.projectId === project && !channelsOf(project).length) {
    const fallbackProj = P.projects.find(p => channelsOf(p.id).length)?.id ?? P.projects[0]?.id ?? null;
    if (fallbackProj) P.projectId = fallbackProj;
  }
  render();
  return true;
}

async function refreshDirectory(live) {
  const page = P;
  const projectBase = new Map(page.projects.map(p => [p.id, p]));
  const channelBase = new Map(page.channels.map(c => [c.id, { ...c }]));
  const directory = page.directoryRefresh = { deletedProjects: new Set(), deletedChannels: new Set(), unreadChanged: new Set() };
  const { deletedProjects, deletedChannels, unreadChanged } = directory;
  try {
    const [{ projects }, { channels }] = await Promise.all([cmd('project.list'), cmd('channel.list')]);
    if (!live() || page.directoryRefresh !== directory) return;
    const projectsById = new Map(projects.map(p => [p.id, p]));
    const channelsById = new Map(channels.map(c => [c.id, c]));
    for (const id of projectBase.keys()) if (!projectsById.has(id) && !deletedProjects.has(id)) applyDeletion('project', id);
    for (const id of channelBase.keys()) if (!channelsById.has(id) && !deletedChannels.has(id)) applyDeletion('channel', id);
    // 在途推送和提交已反映在当前目录中。旧快照只更新未被这些动作改过的条目。
    const mergedProjects = new Map(P.projects.map(p => [p.id, p]));
    for (const [id, project] of projectsById) {
      const current = mergedProjects.get(id);
      if (!deletedProjects.has(id) && (!current || current === projectBase.get(id))) mergedProjects.set(id, project);
    }
    P.projects = sortProjects([...mergedProjects.values()]);
    const mergedChannels = new Map(P.channels.map(c => [c.id, c]));
    for (const [id, channel] of channelsById) {
      if (deletedChannels.has(id) || !mergedProjects.has(channel.project)) continue;
      const current = mergedChannels.get(id);
      const base = channelBase.get(id);
      if (!current) mergedChannels.set(id, channel);
      else if (base) {
        const edits = Object.fromEntries(Object.entries(current).filter(([key, value]) => value !== base[key]));
        const unread = unreadChanged.has(id) ? current.unread : channel.unread;
        mergedChannels.set(id, { ...current, ...channel, ...edits, unread });
      }
    }
    P.channels = [...mergedChannels.values()];
    render();
  } finally {
    if (page.directoryRefresh === directory) page.directoryRefresh = null;
  }
}

// 新项目、新频道来自自己创建的回包和推送，两边都会到，按 id 去重。
function addChannel(channel) {
  if (channelOf(channel.id)) return false;
  P.channels.push({ unread: 0, archived_at: null, pinned_at: null, ...channel });
  return true;
}
function applyChannelUpdate(updated, { onUnknown } = {}) {
  if (!updated?.id) return false;
  const existing = channelOf(updated.id);
  if (!existing) {
    if (!isOwner(P)) {
      onUnknown?.();
      return false;
    }
    return addChannel(updated);
  }
  const wasArchived = isArchivedChannel(existing);
  Object.assign(existing, updated);
  const nowArchived = isArchivedChannel(existing);
  if (!wasArchived && nowArchived) {
    if (P.dockChannelId === existing.id) P.dockChannelId = null;
    if (P.lastUsed[existing.project] === existing.id) delete P.lastUsed[existing.project];
    if (P.view === 'channel' && P.active === existing.id) {
      P.tabs = P.tabs.filter(t => t.id !== existing.id);
      const fallback = defaultChannelOf(existing.project);
      if (fallback) openTab(fallback.id);
      else P.active = null;
    }
  }
  syncCopilotDock();
  return true;
}
function addProject({ channels, ...project }) {
  let changed = !projectOf(project.id);
  if (changed) P.projects = sortProjects([...P.projects, project]);
  for (const c of channels ?? []) if (addChannel(c)) changed = true;
  return changed;
}

// 推来的时间线消息：别人发的加一条未读；打开过的时间线补进去，正在读的也先记下（按 id 去重和排序）。
function receive(row) {
  recordUiAnswer(row);
  const c = channelOf(row.channel);
  const tl = P.timelines[row.channel];
  if (!c || tl?.ids.has(row.id)) return false;
  if (row.origin === 'main' && P.streams.has(row.channel)) {
    P.streams.delete(row.channel);
    if (activeComposing() && P.view === 'channel' && P.active === row.channel) P.heldStreams.add(row.channel);
  }
  const unread = countsUnread(row, myCallerOf(P));
  if (unread) {
    c.unread += 1;
    P.directoryRefresh?.unreadChanged.add(c.id);
  }
  const updatesUiCard = Boolean(row.ui_response && row.reply_to && tl?.ids.has(row.reply_to));
  if (tl) {
    const postKey = `post:${row.channel}`, tab = tabOf(row.channel);
    if (tab && keep(row) && row.request_id && P.busy[postKey] && P.writes[postKey]?.id === row.request_id) tab.forceBottom = true;
    addRows(tl, [row]);
    if (tl.loaded) maybeTrimChannel(row.channel);
  }
  if (row.kind === 'report' && showsChannel(row.channel)) refreshAgents({ channel: row.channel });
  return unread || (P.view === 'channel' && P.active === row.channel && (keep(row) || updatesUiCard));
}

// 消息实际显示在可视区域里才算读到；切到频道不立即清零（design.md 第 5.3 节）。
function markChannelRead(ch, max) {
  const tl = timelineOf(ch), c = channelOf(ch);
  if (!c?.unread || tl.marking || max <= tl.marked) return;
  tl.marking = true;
  const page = P;
  cmd('channel.mark_read', { channel: ch, id: max }).then(({ last_read, unread }) => {
    if (page !== P || P.timelines[ch] !== tl) return;
    tl.marked = last_read;
    P.directoryRefresh?.unreadChanged.add(ch);
    const current = channelOf(ch);
    if (current && current.unread !== unread) { current.unread = unread; queueRender({ background: true }); }
    syncCopilotDock();
  }, ignore).finally(() => { tl.marking = false; });
}

function markDockRead(ch = dockChannel()) {
  if (!ch || !P.copilotActive || copilotDock?.getState?.()?.mode !== 'dock' || document.visibilityState === 'hidden') return;
  const tl = P.timelines[ch];
  if (!tl?.rows?.length) return;
  const max = tl.rows.reduce((m, r) => (keep(r) ? Math.max(m, Number(r.id) || 0) : m), tl.marked);
  markChannelRead(ch, max);
}

function markRead() {
  if (genShell) return;
  const sc = $('#tl-scroll');
  if (!sc || document.visibilityState === 'hidden') return;
  const ch = sc.dataset.ch, tl = timelineOf(ch), c = channelOf(ch);
  if (!c?.unread || tl.marking) return;
  const bottom = sc.getBoundingClientRect().bottom + 4;
  let max = tl.marked;
  for (const el of sc.querySelectorAll('[data-mark]')) if (el.getBoundingClientRect().bottom <= bottom) max = Math.max(max, Number(el.dataset.mark));
  markChannelRead(ch, max);
}

// ---------- 推送 ----------
function showsChannel(channel) {
  return (!genShell && P.view === 'channel' && P.active === channel) || (copilotDock?.getState()?.mode === 'dock' && dockChannel() === channel);
}
function connect(startupReads) {
  const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  const page = P;
  P.socket = socket;
  socket.onmessage = event => {
    if (page !== P) return;
    const data = JSON.parse(event.data);
    // 推送只说明哪些数据变了。当前显示的数据立即重读，其余等对应视图使用。
    let changed;
    if (data.type === 'message') {
      changed = receive(data.message);
      const { channel, event_type, event_object } = data.message;
      if (event_type?.startsWith('schedule.') || event_object?.startsWith('run_')) invalidateSchedules(channelOf(channel)?.project);
      if (data.message.kind === 'report' && isOwner(P)) refreshAlerts();
      if (data.message.chain_id) ACTIVITY.invalidateChain(channel, data.message.chain_id);
      invalidateData(`records:${channelOf(channel)?.project}`, `activity:${channel}`, `assets:${channel}`);
      if (P.copilotActive && channel === dockChannel()) {
        syncCopilotDock();
      }
    } else if (data.type === 'canvas.updated' && data.canvas_id) {
      liveControl?.onCanvasUpdated?.(data);
      if (data.channel) {
        if (P.view === 'channel' && P.active === data.channel) void loadChannelCanvases(data.channel, { force: true });
        else if (P.canvasesByChannel[data.channel]) P.canvasesByChannel[data.channel].stale = true;
        invalidateData(`assets:${data.channel}`);
      }
      if (data.project && data.project === P.projectId) void loadProjectPinnedCanvases(data.project, { force: true });
      else if (P.pinnedCanvasesByProject[data.project]) P.pinnedCanvasesByProject[data.project].stale = true;
      if (P.canvasStage && P.canvasStage.id === data.canvas_id) {
        if (data.action === 'pinned' || data.action === 'unpinned') {
          if (P.canvasStage.data) P.canvasStage.data.pinned = data.action === 'pinned';
          changed = true;
        } else {
          const curVer = Number(P.canvasStage.data?.current_version ?? P.canvasStage.viewingVersion ?? 0);
          const viewingLatest = Number(P.canvasStage.viewingVersion || 0) === curVer || !P.canvasStage.data;
          const keepAlive = Boolean(P.canvasStage.data);
          if (viewingLatest || data.action === 'rolled_back') {
            void fetchCanvasIntoStage(data.canvas_id, data.version, {
              toast: `画布已更新至 v${Number(data.version) || 1}`,
              silent: keepAlive,
              flash: true,
            });
          } else {
            void fetchCanvasIntoStage(data.canvas_id, P.canvasStage.viewingVersion, { silent: keepAlive });
          }
        }
      }
    } else if (data.type === 'message.update' && data.message) {
      recordUiAnswer(data.message);
      const tl = P.timelines[data.message.channel];
      if (tl?.ids.has(data.message.id)) {
        addRows(tl, [data.message]);
        changed = P.view === 'channel' && P.active === data.message.channel;
        if (P.copilotActive && data.message.channel === dockChannel()) syncCopilotDock();
      }
      if (data.message.recalled_at && markRecalledReferences(data.message.channel, data.message.id, data.message.recalled_at)) {
        if (P.view === 'channel' && P.active === data.message.channel) changed = true;
      }
    } else if (data.type === 'agent') {
      changed = agentFrame(data);
      if (changed) {
        invalidateData('agents', `activity:${data.channel}`, `conns:${data.channel}`, 'desktops');
        if (isOwner(P)) refreshAlerts();
      }
    } else if (data.type === 'agent.activity') {
      changed = activityFrame(data);
      liveControl?.onActivity?.(data, { channelName: data.channel ? (channelOf(data.channel)?.name ?? '') : '' });
    }
    else if (data.type?.startsWith('stream.')) streamFrame(data);
    else if (data.type === 'approval') {
      approvalFrame(data.approval);
      invalidateData(`records:${data.approval.project}`, `activity:${data.approval.channel}`);
      invalidateChannelAppsStatus(data.approval.channel ?? null);
    }
    else if (data.type === 'rule.updated') {
      invalidateChannelAppsStatus(data.grantee_type === 'channel' ? data.grantee_id : null);
      if (isOwner(P)) invalidateData('rules');
    }
    else if (data.type === 'channel.apps_updated') {
      invalidateChannelAppsStatus();
    }
    else if (data.type === 'record') {
      ACTIVITY.invalidateChain(data.channel, data.chain_id);
      invalidateData(`records:${data.project}`, `activity:${data.channel}`, ...(data.channel ? [`conns:${data.channel}`] : []));
      if (data.project) invalidateSchedules(data.project);
    }
    else if (data.type === 'asset') {
      const proj = channelOf(data.channel)?.project;
      invalidateData(`assets:${data.channel}`, ...(proj ? [`projectAssets:${proj}`] : []));
    }
    else if (data.type === 'conn') invalidateData(`conns:${data.channel}`);
    else if (data.type === 'system.alert') { if (isOwner(P)) refreshAlerts(); }
    else if (data.type === 'project') changed = addProject(data.project);
    else if (data.type === 'channel') changed = addChannel(data.channel);
    else if (data.type === 'channel.updated') {
      changed = applyChannelUpdate(data.channel, { onUnknown: () => void refreshDirectory(() => page === P) });
      invalidateChannelAppsStatus(data.channel?.id ?? null);
    }
    else if (data.type === 'channel.members_updated') {
      const existing = channelOf(data.channel);
      if (existing && typeof data.member_count === 'number') existing.member_count = data.member_count;
      invalidateData(`channelMembers:${data.channel}`);
      if (data.channel === P.active && (existing?.member_count ?? data.member_count ?? 0) > 1) {
        preloadChannelMembers(data.channel);
      } else if (data.channel === mentionPop.channel && (existing?.member_count ?? data.member_count ?? 0) <= 1) {
        closeMentionPop();
      }
      if (!isOwner(P)) {
        const removedSelf = Array.isArray(data.members) && P.me?.id && !data.members.some(m => m.user_id === P.me.id);
        if (removedSelf && existing) applyDeletion('channel', data.channel);
        if (!existing || removedSelf) void refreshDirectory(() => page === P);
      }
      changed = true;
    }
    else if (data.type === 'project.deleted') changed = applyDeletion('project', data.id);
    else if (data.type === 'channel.deleted') changed = applyDeletion('channel', data.id);
    else if (data.type === 'browser.engine' && data.engine) {
      const engine = data.engine, engines = P.data.engines?.value;
      const at = engines?.findIndex(e => e.id === engine.id) ?? -1;
      if (at >= 0) { engines[at] = engine; changed = true; }
      if (engine.status !== 'installing') invalidateData('engines', 'browsers', 'apps');
    } else if (data.type === 'connector.status' && data.connector) {
      const conn = data.connector, list = P.data.connectors?.value;
      const at = list?.findIndex(c => c.name === conn.name) ?? -1;
      const prevState = at >= 0 ? list[at]?.state : undefined;
      if (at >= 0) {
        list[at] = conn;
        if (P.view === 'settings' && (P.set === 'connectors' || P.set === 'apps')) changed = true;
      }
      if (prevState !== conn.state && P.st?.connectors?.errs?.[conn.name]) {
        P.st.connectors.errs = { ...P.st.connectors.errs, [conn.name]: '' };
        if (P.view === 'settings' && P.set === 'connectors') changed = true;
      }
      invalidateData('connectors', 'apps');
    } else if (data.type === 'skills.updated' || data.type === 'project.skills_updated') {
      const proj = data.type === 'project.skills_updated' && typeof data.project === 'string' ? data.project : '';
      const keys = Object.keys(P.data).filter(k => k === 'skills' || k.startsWith('skill:') || (proj ? k === `projectSkills:${proj}` : k.startsWith('projectSkills:')));
      if (keys.length) invalidateData(...keys);
      if (P.view === 'settings' && P.set === 'skills') {
        const refreshKeys = ['skills', ...(P.st.skills?.sel ? [`skill:${P.st.skills.sel}`] : [])];
        void refresh(...refreshKeys);
      } else if (P.view === 'project-settings' && P.psProject && (!proj || P.psProject === proj)) {
        void refresh(`projectSkills:${P.psProject}`);
      }
    } else if (data.type === 'ui.control.updated') {
      P.uiControlOwner = data.owner === 'user' ? 'user' : 'agent';
      P.uiControlChannelId = data.channel_id ?? null;
      P.uiControlAt = data.at ?? null;
      cursorLayer?.setSuppressed?.(P.uiControlOwner === 'user');
      liveControl?.setControlOwner?.(P.uiControlOwner, { channelId: P.uiControlChannelId });
    } else if (data.type === 'ui.presence') {
      const ch = data.channel_id || data.channel;
      if (ch && isDockEligibleChannel(channelOf(ch))) P.dockChannelId = ch;
      cursorLayer?.updatePresence?.(data);
      liveControl?.onPresence?.(data, { channelName: ch ? (channelOf(ch)?.name ?? '') : '' });
      if (data.state === 'confirming') {
        P.copilotActive = true;
        copilotDock?.setMode('dock');
      }
      syncCopilotDock();
    } else if (data.type === 'ui.version.updated' && data.state) {
      applyUiState(data.state, {
        rollback: data.action === 'rollback',
        preset: data.action === 'preset',
        revokedProject: typeof data.revoked_project === 'string' ? data.revoked_project : null,
      });
      liveControl?.onVersionUpdated?.(data);
      changed = true;
    } else if (data.type === 'ui.rpc' && data.rpc_id) {
      void handleUiRpc(data);
    }
    if (['project.deleted', 'channel.deleted'].includes(data.type)) refreshGenSources({ revoke: true });
    if (changed || ['approval', 'record', 'message', 'message.update'].includes(data.type)) refreshGenSources();
    if (changed) queueRender({ background: true });
  };
  // 首连复用首屏读取，只从确认的时间线游标补齐握手间隙。断线则完整对账。
  socket.onopen = () => {
    if (page !== P || P.socket !== socket) return;
    P.agentActivity.clear();
    sendWs({
      type: 'ui.hello',
      session_id: P.uiSessionId,
      route: currentHash() || '#channel',
      rev: P.uiRev,
      copilot_active: P.copilotActive,
      focused: typeof document.hasFocus === 'function' ? document.hasFocus() : document.visibilityState !== 'hidden',
    });
    void (startupReads ? finishFirstConnect(socket, startupReads) : catchUp(socket));
  };
  socket.onclose = () => {
    if (page !== P || P.socket !== socket) return;
    clearTimeout(P.syncTimer);
    P.socket = null;
    P.streams.clear();
    P.heldStreams.clear();
    abortActiveUiAct();
    spotlight?.hide?.({ immediate: true });
    cursorLayer?.clearAll?.();
    liveControl?.onPresence?.({ state: 'idle', reason: 'interrupted' });
    P.offline = true;
    refreshGenSources({ revoke: true });
    render();
    const delay = Math.min(1000 * 2 ** P.attempts++, MAX_RECONNECT_MS);
    P.reconnectTimer = setTimeout(reconnect, delay);
  };
}

// 浏览器读不到握手的状态码，先看会话还在不在：不在就回登录页（4401 也走这里）。
async function reconnect() {
  const page = P;
  try {
    await api.check();
  } catch (error) {
    if (error instanceof SessionEnded || page !== P) return;
    P.reconnectTimer = setTimeout(reconnect, Math.min(1000 * 2 ** P.attempts++, MAX_RECONNECT_MS));
    return;
  }
  if (page === P) connect();
}

function catchUpTimelines(live) {
  return Object.entries(P.timelines).map(async ([ch, tl]) => {
    await tl.loading?.catch(() => {});
    if (live() && P.timelines[ch] === tl) await readNew(ch);
    return true;
  });
}

async function finishFirstConnect(socket, startupReads) {
  const page = P;
  const live = () => page === P && P.socket === socket;
  try {
    const [results] = await Promise.all([startupReads, ...catchUpTimelines(live)]);
    if (!live()) return;
    if (results.every(Boolean)) {
      queueRender({ background: true });
      return;
    }
  } catch (error) {
    if (error instanceof SessionEnded) return;
  }
  if (live()) await catchUp(socket);
}

// 连上后补齐消息、未读、运行状态和待确认，不轮询。补齐之前读到的不算数：正在读的时间线等它读完再从读到的位置往后读一次。
// 补齐失败时仍显示断线，按退避重试；连接断了就交给重连。
async function catchUp(socket) {
  const page = P;
  const live = () => page === P && P.socket === socket;
  let ok = false;
  try {
    const prevOwner = isOwner(P);
    const me = await cmd('user.me', {});
    if (!live()) return;
    if (me) P.me = me;
    await refreshDirectory(live);
    if (!live()) return;
    const nowOwner = isOwner(P);
    if (prevOwner && !nowOwner) {
      P.alerts = null;
      for (const key of ['users', 'apps', 'skills', 'credentials', 'connectors', 'providers', 'roles', 'tokens', 'logs']) delete P.data[key];
      for (const key of Object.keys(P.data)) {
        if (key.startsWith('roles:') || key.startsWith('uiCaps:') || key.startsWith('skill:')) delete P.data[key];
      }
      if (BROWSERS.overlayOpen()) BROWSERS.close();
      if (P.view === 'project-settings' || (P.view === 'settings' && P.set !== 'general')) {
        P.active = null;
        P.projectId = P.projects[0]?.id ?? null;
        go({ dataset: { view: 'channel' } });
      }
    }
    const reads = catchUpTimelines(live);
    ACTIVITY.invalidateChains();
    invalidateData(...Object.keys(P.data));
    const uiSync = cmd('ui.version_list').then(st => { if (live() && st) applyUiState(st); return true; }, () => false);
    if (nowOwner) refreshAlerts();
    const results = await Promise.all([...reads, refreshApprovals(), refreshRules(), refreshAgents({ project: P.projectId }), uiSync]);
    ok = results.every(Boolean) && await refreshStaleCards();
  } catch (error) {
    if (error instanceof SessionEnded) return;
    console.error(error);
  }
  if (!live()) return;
  P.offline = !ok;
  if (ok) {
    P.attempts = 0;
    for (const entry of Object.values(P.canvasesByChannel)) entry.stale = true;
    for (const entry of Object.values(P.pinnedCanvasesByProject)) entry.stale = true;
    if (P.active) void loadChannelCanvases(P.active, { force: true });
    if (P.projectId) void loadProjectPinnedCanvases(P.projectId, { force: true });
  } else P.syncTimer = setTimeout(() => catchUp(socket), Math.min(1000 * 2 ** P.attempts++, MAX_RECONNECT_MS));
  render();
}

// 时间线里还显示为等待中、却已不在待确认列表里的卡片（在别处或断线期间处理掉的）：读这个频道的新记录（含处理它的 approval.decide），再按 id 重读这条请求。
async function refreshStaleCards() {
  const page = P;
  const stale = Object.entries(P.timelines).filter(([, tl]) => tl.loaded).flatMap(([ch, tl]) =>
    tl.rows.filter(r => r.kind === 'call' && r.state === 'waiting' && !r.authorization && !pendingOf(r.id) && !P.decided.has(r.id)).map(r => [ch, r.id]));
  try {
    for (const ch of new Set(stale.map(([c]) => c))) await readNew(ch);
    const rows = await Promise.all(stale.map(([, id]) => cmd('history.get', { id })));
    if (page !== P) return false;
    for (const [i, row] of rows.entries()) addRows(timelineOf(stale[i][0]), [row]);
  } catch (error) {
    if (!(error instanceof SessionEnded)) console.error(error);
    return false;
  }
  render();
  return true;
}

function agentFrame({ type, ...agent }) {
  if (!channelOf(agent.channel)) return false;
  const known = P.agents.get(agent.address);
  if (known && Object.entries(agent).every(([key, value]) => known[key] === value)) return false;
  P.agents.set(agent.address, { ...known, ...agent });
  if (!known && showsChannel(agent.channel)) refreshAgents({ channel: agent.channel });
  if (agentState(agent) !== 'running') {
    P.agentActivity.get(agent.channel)?.delete(agent.address);
    if (known && agentState(known) === 'running') ACTIVITY.invalidateChain(agent.channel);
  }
  return true;
}

function patchRunbarLive(ch) {
  if (P.view !== 'channel' || ch !== P.active) return;
  const el = $('#runbar-live');
  if (!el) return;
  const activities = P.agentActivity.get(ch);
  const running = latestRunningAgent(agentsOf(ch), activities);
  const line = running && !P.agentsFailed[ch] && !P.runMsg[ch]
    ? (activities?.get(running.address)?.line ?? '')
    : '';
  if (el.textContent !== line) el.textContent = line;
}

function activityFrame({ channel, address, kind, summary, line, at }) {
  const dockActive = P.copilotActive && channel === dockChannel();
  if (channel !== P.active && !dockActive) return false;
  if (!P.agentActivity.has(channel)) P.agentActivity.set(channel, new Map());
  const activity = P.agentActivity.get(channel);
  const current = activity.get(address) ?? {};
  if (kind === 'output') {
    const visible = (P.view === 'channel' || dockActive) && !P.agentsFailed[channel] && !P.runMsg[channel];
    const agents = visible ? agentsOf(channel) : [];
    const previous = latestRunningAgent(agents, activity);
    const nextLine = typeof line === 'string' && line.trim() ? line.trim() : current.line;
    activity.set(address, { ...current, ...(nextLine ? { line: nextLine } : {}), at });
    const swapped = previous !== latestRunningAgent(agents, activity);
    if (swapped && dockActive) syncCopilotDock();
    if (!swapped && P.view === 'channel' && channel === P.active) patchRunbarLive(channel);
    return swapped && P.view === 'channel' && channel === P.active;
  }
  if (kind === 'clear') activity.delete(address);
  else if (kind === 'tool') activity.set(address, { summary, at });
  else activity.set(address, { ...current, at });
  if (dockActive) syncCopilotDock();
  return P.view === 'channel' && channel === P.active;
}

// 暂态流式输出：不进 tl.rows/tl.after/未读，局部更新末尾 .tl-stream 气泡，避免重建整条 #tl。
let pendingStreamPatch = null;
function queueStreamPatch(ch) {
  if (pendingStreamPatch) {
    pendingStreamPatch.channels.add(ch);
    return;
  }
  const page = P;
  const batch = pendingStreamPatch = { page, channels: new Set([ch]) };
  requestAnimationFrame(() => {
    if (pendingStreamPatch !== batch || page !== P) return;
    pendingStreamPatch = null;
    if (P.view === 'channel' && P.active && batch.channels.has(P.active)) patchStreamDom(P.active);
  });
}

function hasVisibleStream(stream) {
  return Boolean(stream?.text?.trim());
}

function syncStreamNode(sc, ch, { allowRemoveHeld = false } = {}) {
  const tlEl = sc?.querySelector('.tl');
  if (!tlEl || !timelineOf(ch).loaded) return false;
  const stream = P.streams.get(ch);
  let el = tlEl.querySelector('.tl-stream');
  if (!hasVisibleStream(stream)) {
    if (el) {
      if (!allowRemoveHeld && P.heldStreams.has(ch)) return false;
      el.remove();
      if (!timelineOf(ch).rows.length && !tlEl.querySelector('.empty')) {
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.innerHTML = '<p>暂无消息</p>';
        L.apply(empty, S.lang);
        tlEl.append(empty);
      }
      return true;
    }
    return false;
  }
  tlEl.querySelector('.empty')?.remove();
  if (!el) {
    el = document.createElement('div');
    el.className = 'msg bot tl-stream';
    el.innerHTML = '<span class="msg-bot-av" aria-hidden="true"><img src="assets/logo-small.png" width="24" height="24" alt=""></span><div class="msg-col"><div class="bubble"><div class="md" translate="no"></div></div></div>';
    tlEl.append(el);
  }
  el.dataset.streamId = stream.stream_id;
  const md = el.querySelector('.md');
  if (md) {
    stream.markdown = streamMarkdown(stream.text, stream.markdown);
    md.innerHTML = stream.markdown.html;
  }
  return true;
}

function patchStreamDom(ch) {
  const sc = $('#tl-scroll');
  if (!sc || sc.dataset.ch !== ch) return;
  const t = tabOf(ch);
  const stickBottom = (sc.scrollHeight - sc.scrollTop - sc.clientHeight < 24) || (t?.atBottom ?? false);
  if (!syncStreamNode(sc, ch)) return;
  if (stickBottom) {
    const bottom = Math.max(0, sc.scrollHeight - sc.clientHeight);
    sc.scrollTop = bottom;
    if (t) { t.scroll = bottom; t.atBottom = true; }
  }
}

function streamFrame(data) {
  const ch = data.channel;
  if (!ch) return;
  if (data.type === 'stream.snapshot') {
    if (!data.stream_id || !data.text) return;
    P.heldStreams.delete(ch);
    P.streams.set(ch, { stream_id: data.stream_id, seq: typeof data.seq === 'number' ? data.seq : 0, text: data.text, from: data.from ?? '' });
  } else if (data.type === 'stream.delta') {
    if (!data.stream_id || !data.delta) return;
    P.heldStreams.delete(ch);
    const cur = P.streams.get(ch);
    if (cur && cur.stream_id === data.stream_id) {
      if (typeof data.seq === 'number' && data.seq <= cur.seq) return;
      cur.seq = typeof data.seq === 'number' ? data.seq : cur.seq + 1;
      cur.text += data.delta;
    } else {
      P.streams.set(ch, { stream_id: data.stream_id, seq: typeof data.seq === 'number' ? data.seq : 1, text: data.delta, from: data.from ?? '' });
    }
  } else if (data.type === 'stream.reset') {
    const cur = P.streams.get(ch);
    if (!cur || cur.stream_id !== data.stream_id) return;
    P.streams.delete(ch);
    P.heldStreams.delete(ch);
  } else if (data.type === 'stream.end') {
    const cur = P.streams.get(ch);
    if (!cur || cur.stream_id !== data.stream_id) return;
    P.streams.delete(ch);
    if (data.message_id != null && (pendingRender || activeComposing())) {
      if (activeComposing()) P.heldStreams.add(ch);
      return;
    }
    P.heldStreams.delete(ch);
  }
  if (P.view === 'channel' && P.active === ch) queueStreamPatch(ch);
}

// 确认状态变化：重读列表；别处处理掉的卡片按执行记录重读结果。
async function approvalFrame({ id, state }) {
  const page = P;
  const prev = id != null ? pendingOf(id) : null;
  await refreshApprovals();
  if (state === 'waiting') return;
  if (prev && !P.decided.has(prev.id) && (state === 'rejected' || state === 'expired')) {
    const outcome = state === 'expired' ? 'expired' : 'deny';
    let note = null, decidedBy = null;
    if (prev.channel) {
      try {
        const row = await cmd('history.get', { id: prev.id });
        if (page !== P) return;
        note = row?.reject_reason ?? null;
        decidedBy = row?.decided_by ?? null;
      } catch {}
    }
    if (page === P && !P.decided.has(prev.id)) {
      P.decided.set(prev.id, { a: prev, outcome, note, decidedBy });
      queueRender({ background: true });
    }
  }
  refreshRules();
  if (!isOwner(P)) {
    void cmd('user.me', {}).then(me => {
      if (page === P && me) {
        P.me = me;
        queueRender({ background: true });
      }
    }, () => {});
  }
  refreshStaleCards();
}

// ---------- 会话 ----------
function endSession() {
  if (S.phase !== 'app') return;
  CAP?.cancel();
  pendingStreamPatch = null;
  clearComposing();
  closeMentionPop();
  clearTimeout(P.reconnectTimer);
  clearTimeout(P.syncTimer);
  clearTimeout(P.retryTimer);
  clearTimeout(P.inputSyncTimer);
  clearTimeout(P.canvasFlashTimer);
  clearTimeout(P.toastTimer);
  clearTimeout(P.flashTimer);
  const socket = P.socket;
  cursorLayer?.setSuppressed?.(false);
  cursorLayer?.clearAll?.();
  liveControl?.reset?.();
  copilotDock?.reset?.();
  clearTimeout(P.genRefreshTimer);
  hideGenShell();
  C?.unmountSandboxes?.();
  S.page = P = freshPage();
  socket?.close();
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  S.phase = 'login';
  syncTheme();
  S.login = { busy: false, err: null, user: S.login.user, pass: '' };
  S.focus = '#login-pass';
  render();
}
function startApp() {
  composingTarget = null;
  deferredRender = false;
  S.phase = 'app';
  S.page = P = freshPage();
  render();
  loadPage();
}
async function login() {
  composingTarget = null;
  deferredRender = false;
  const user = $('#login-user').value.trim(), pass = $('#login-pass').value;
  S.login = { busy: true, err: null, user, pass };
  render();
  try {
    await api.login(user, pass);
  } catch (error) {
    const e = error instanceof ApiError ? error : new ApiError(0, 'NETWORK');
    S.login = { busy: false, err: loginError(e.status, e.code, e.retryAfter), user, pass };
    S.focus = '#login-pass';
    render();
    return;
  }
  S.login = { busy: false, err: null, user, pass: '' };
  startApp();
}
async function logout() {
  CAP?.cancel();
  await api.logout();
  endSession();
}

// ---------- 侧栏和顶栏 ----------
const sideToggle = open => `<button class="icon side-toggle" id="side-${open ? 'open' : 'close'}" data-act="side" aria-label="${open ? '展开侧栏' : '收起侧栏'}" aria-expanded="${!open}" aria-controls="side">${I.panelLeft}</button>`;
const sidebarBrand = () => `<div class="brand"><img class="brand-logo" src="assets/logo-small.png" width="24" height="24" alt=""><span class="wordmark">Octopus</span><span class="brand-host" translate="no">&nbsp;${esc(P.host)}</span>${sideToggle(false)}</div>`;

function sidebar(entering = false, projPanelEntering = false, sideExpanding = false) {
  const p = curProject();
  const n = pendingList().length;
  const spec = currentSpec();
  const views = visibleCustomViews(spec, p?.id ?? P.projectId);
  const owner = isOwner(P);
  const canManageProj = owner || (p?.created_by && p.created_by === P.me?.id);
  const navMap = {
    approvals: !isHidden('sidebar.approvals') ? `<button class="nav-item" data-act="go" data-view="approvals" data-ai-id="nav.approvals" aria-current="${P.view === 'approvals' ? 'page' : 'false'}">${I.check}审批${n ? `<span class="count warn" aria-label="${n} 个待审批">${n}</span>` : ''}</button>` : '',
    schedules: p && owner && !isHidden('sidebar.schedules') ? `<button class="nav-item" data-act="go" data-view="schedules" data-ai-id="nav.schedules" aria-current="${P.view === 'schedules' ? 'page' : 'false'}">${I.listLeft}计划</button>` : '',
    'project-settings': p ? (owner
      ? `<button class="nav-item" data-act="go" data-view="project-settings" data-ai-id="nav.project-settings" aria-current="${P.view === 'project-settings' && P.psProject === p.id ? 'page' : 'false'}">${I.sliders}管理</button>`
      : `<button class="nav-item" data-act="go" data-view="project-settings" data-tab="skill" data-ai-id="nav.project-settings" aria-current="${P.view === 'project-settings' && P.psProject === p.id ? 'page' : 'false'}">${I.sliders}技能</button>`) : '',
  };
  for (const v of views) {
    navMap[`view:${v.id}`] = `<button class="nav-item" data-act="go" data-view="custom-view" data-view-id="${esc(v.id)}" data-ai-id="nav.view.${esc(v.id)}" aria-current="${P.view === 'custom-view' && P.viewId === v.id ? 'page' : 'false'}">${C.viewIcon(v.icon)}<span class="ellip" translate="no">${esc(v.title)}</span></button>`;
  }
  const defaultOrder = ['approvals', 'schedules', 'project-settings', ...views.map(v => `view:${v.id}`)];
  const ordered = C?.orderedNavItems?.(spec, defaultOrder, P.uiEscape) ?? defaultOrder;
  const navHtml = ordered.map(k => navMap[k] || '').join('');
  const sideInert = Boolean(P.sideCollapsed && !P.drawer);
  return `<aside class="side${entering ? ' is-entering' : ''}${sideExpanding ? ' is-expanding' : ''}" id="side" aria-label="导航"${sideInert ? ' inert' : ''}>
    ${sidebarBrand()}
    ${p && !isHidden('sidebar.projects') ? `<div class="project">
      <button class="project-btn" id="proj-btn" data-act="proj-panel" aria-expanded="${P.projPanel}" aria-controls="proj-panel">
        <span class="ellip" translate="no">${esc(p.name)}</span>${internalTag(p)}<span class="arrow">${I.chev}</span>
      </button>
      ${P.projPanel ? projectPanel(projPanelEntering) : ''}
    </div>` : ''}
    <nav class="nav" aria-label="区域">${navHtml}</nav>
    <div class="side-scroll">
      ${p ? `<div class="nav-sect"><span>频道</span><button class="icon" id="newch-btn" data-act="newch" data-ai-id="sidebar.new_channel" data-ai-safe-click="open_form" aria-label="新建频道">${I.plus}</button></div>
      ${activeChannelsOf(p.id).map(c => {
        const pinned = isPinnedChannel(c);
        const memberCount = Number(c.member_count) || 0;
        const chPrefix = memberCount > 1
          ? `<span class="hash is-shared" role="img" aria-label="多人频道（${memberCount}人）" title="多人频道（${memberCount}人）">#</span>`
          : `<span class="hash is-private" role="img" aria-label="单人频道" title="单人频道">${I.lock}</span>`;
        const mutedBadge = c.trigger_mode === 'muted' ? '<span class="ch-badge is-muted" aria-label="已静音">静音</span>' : '';
        return `<div class="nav-ch-row${pinned ? ' is-pinned' : ''}"><button class="nav-item ch" data-act="open" data-id="${esc(c.id)}" aria-current="${P.view === 'channel' && P.active === c.id && !P.canvasStage ? 'page' : 'false'}">
        ${chPrefix}<span class="ellip" translate="no">${esc(c.name)}</span>${mutedBadge}${isRunning(c.id) ? '<span class="pulse channel-running" aria-label="处理中"></span>' : ''}${c.unread ? `<span class="count" aria-label="${c.unread} 条未读">${c.unread}</span>` : ''}</button>${canManageProj ? `<button type="button" class="icon ch-pin-btn" data-act="ch-pin" data-id="${esc(c.id)}" aria-label="${pinned ? '取消固定' : '固定频道'}" aria-pressed="${pinned}"${P.busy[`ch-pin:${c.id}`] ? ' disabled' : ''}>${I.pin}</button>` : ''}</div>`;
      }).join('')}
      ${(() => {
        const pinned = P.pinnedCanvasesByProject[p.id]?.items ?? [];
        if (!pinned.length) return '';
        return `<div class="nav-sect"><span>固定画布</span></div>${pinned.map(cv => `<button class="nav-item ch pinned-canvas" data-act="pinned-canvas-open" data-canvas-id="${esc(cv.id)}" data-channel="${esc(cv.channel)}" data-canvas-version="${Number(cv.current_version) || 1}" aria-current="${P.view === 'channel' && P.canvasStage?.id === cv.id ? 'page' : 'false'}"><span class="nav-ico">${I.layers}</span><span class="ellip" translate="no">${esc(cv.title)}</span></button>`).join('')}`;
      })()}` : ''}
    </div>
    <div class="side-foot">
      <button class="nav-item" data-act="go" data-view="settings" data-ai-id="nav.settings" data-ai-safe-click="switch_tab" aria-current="${P.view === 'settings' ? 'page' : 'false'}">${I.gear}设置</button>
    </div>
  </aside>`;
}
// 用户项目在上，分隔线下是内部项目。
function projectPanel(entering = false) {
  const opt = p => `<li><button class="project-opt" data-act="proj" data-id="${esc(p.id)}" aria-current="${p.id === P.projectId}"><span class="ellip" translate="no">${esc(p.name)}</span>${internalTag(p)}</button></li>`;
  const internalProjects = P.projects.filter(p => p.kind === 'internal');
  return `<div class="project-panel${entering ? ' is-entering' : ''}" id="proj-panel">
    <ul>${P.projects.filter(p => p.kind !== 'internal').map(opt).join('')}</ul>
    ${internalProjects.length ? `<ul class="project-internal" aria-label="内部">${internalProjects.map(opt).join('')}</ul>` : ''}
    <div class="project-foot"><button class="btn ghost sm project-new" id="newproj-btn" data-act="newproj">${I.plus}新建项目</button></div>
  </div>`;
}
function tabsHtml() {
  const tabs = tabLabels(P.tabs.map(t => { const c = channelOf(t.id); return { id: t.id, name: c.name, project: projectOf(c.project)?.name ?? '' }; }));
  return tabs.map(t => {
    const active = P.view === 'channel' && P.active === t.id;
    const isNew = pendingNewTabIds.has(t.id);
    const n = channelOf(t.id).unread;
    const label = t.project ? `${t.project} / ${t.name}` : t.name;
    return `<div class="tab${active ? ' is-active' : ''}${isNew ? ' is-new' : ''}">
      <button class="tab-main" role="tab" id="tab-${esc(t.id)}" aria-selected="${active}" data-act="open" data-id="${esc(t.id)}">
        <span class="tab-label" translate="no">${t.project ? `<span class="tab-proj">${esc(t.project)} /</span>` : ''}<span class="tab-name">${esc(t.name)}</span></span>
        ${n ? `<span class="count" aria-label="${n} 条未读">${n}</span>` : ''}
      </button>
      <button class="icon tab-close" data-act="tab-close" data-id="${esc(t.id)}" aria-label="关闭 ${esc(label)}">${I.x}</button>
    </div>`;
  }).join('');
}
function topbar(canvasMenuEntering = false) {
  const showTabs = P.view === 'channel';
  const t = showTabs && P.active ? tabOf(P.active) : null;
  const n = pendingList().length;
  const hasPanelBtn = Boolean(t && !isHidden('channel.activity_drawer'));
  const canvasMenuHtml = t && CV ? CV.renderCanvasMenu(P.canvasesByChannel[P.active]?.items ?? [], { open: P.canvasMenuOpen, activeId: P.canvasStage?.id || '', entering: canvasMenuEntering }) : '';
  return `<div class="topbar${showTabs ? '' : ' no-tabs'}">
    <button class="icon menu-btn" data-act="drawer" aria-label="打开导航" aria-expanded="${P.drawer}">${I.menu}</button>
    ${showTabs && P.sideCollapsed ? `${sideToggle(true)}<span class="topbar-sep topbar-sep-left" aria-hidden="true"></span>` : ''}
    ${showTabs ? `<div class="tabs" role="tablist" aria-label="已打开的频道">${tabsHtml()}</div>` : ''}
    <div class="topbar-actions">
      ${showTabs && (hasPanelBtn || canvasMenuHtml) ? '<span class="topbar-sep topbar-sep-right" aria-hidden="true"></span>' : ''}
      ${t && P.canvasStage ? `<button type="button" class="btn sm only-mobile" data-act="chat-compact" aria-label="小窗">${I.compactChat}</button>` : ''}
      ${n ? `<button class="btn sm only-mobile warn-count" data-act="go" data-view="approvals" aria-label="${n} 个待审批">${n}</button>` : ''}
      ${canvasMenuHtml}
      ${hasPanelBtn ? `<button class="btn sm panel-toggle" id="panel-btn" data-act="panel" aria-pressed="${t.panel}" data-ai-id="channel.activity">${I.panelRight}<span>动态</span></button>` : ''}
    </div>
  </div>`;
}

// ---------- 频道页 ----------
const skeleton = () => '<div class="skeleton" role="status" aria-label="正在加载"><span></span><span></span><span></span><span></span><span></span></div>';
const failBlock = act => `<div class="empty" role="alert"><h2>暂时无法读取</h2><p>检查网络后重试。</p><button class="btn" data-act="${act}">重试</button></div>`;

function timelineContent(ch) {
  const tl = timelineOf(ch);
  let body;
  if (tl.failed) body = failBlock('tl-retry');
  else if (!tl.loaded) body = skeleton();
  else {
    const top = tl.loadingOlder
      ? '<div class="tl-more" role="status">加载中…</div>'
      : tl.olderFailed
        ? '<div class="tl-more is-err" role="alert"><span>加载历史失败</span><button class="btn sm" data-act="tl-older-retry">重试</button></div>'
        : '';
    const items = tl.rows.map(row => timelineItem(row, tl.decisions)).join('');
    body = items ? top + items : '';
  }
  body ||= '<div class="empty"><p>暂无消息</p></div>';
  return `<div class="tl" role="log" aria-label="消息">${body}</div>`;
}

function channelView(timeline) {
  if (!P.active) return '<div class="empty"><h2>没有打开的频道</h2><p>从侧栏选一个频道打开。</p></div>';
  const ch = P.active, chObj = channelOf(ch), t = tabOf(ch), archived = isArchivedChannel(chObj);
  const proj = chObj ? projectOf(chObj.project) : null;
  const canUnarchive = isOwner(P) || (proj?.created_by && proj.created_by === P.me?.id);
  const isMuted = chObj?.trigger_mode === 'muted';
  const groupBar = isMuted
    ? '<div class="composer-group-bar is-muted"><span class="pill s-idle">助手已静音（人工接管中）</span></div>'
    : '';
  const replyBar = !archived && t.replyTo ? `<div class="composer-reply" data-reply-id="${t.replyTo.id}">
        <span class="composer-reply-bar" aria-hidden="true"></span>
        <div class="composer-reply-body">
          <span class="composer-reply-label">回复</span>
          <strong class="composer-reply-sender" translate="no">${esc(t.replyTo.senderName)}</strong>
          ${t.replyTo.body ? `<span class="composer-reply-text" translate="no">${esc(t.replyTo.body)}</span>` : t.replyTo.hasAttachments ? '<span class="composer-reply-text">[附件]</span>' : ''}
        </div>
        <button type="button" class="icon composer-reply-close" data-act="cancel-reply" data-cid="${esc(ch)}" aria-label="取消回复" title="取消回复">${I.x}</button>
      </div>` : '';
  return `${slotWidgets('channel.top', { projectId: chObj?.project ?? P.projectId, channel: chObj ?? null })}<div class="scroll" id="tl-scroll" data-ch="${esc(ch)}">${timeline}</div>
    <div class="composer">
      ${archived ? `<div class="composer-archived"><span class="muted small">此频道已归档，仅可只读查看。</span>${canUnarchive ? `<button type="button" class="btn sm" data-act="ch-unarchive" data-id="${esc(ch)}"${P.busy[`ch-arch:${ch}`] ? ' disabled' : ''}>恢复频道</button>` : ''}</div>` : `
      ${attachmentList(t.attachments, true)}
      ${runbar(ch)}
      ${groupBar}
      ${P.sendErr[ch] ? '<span class="field-err" role="alert">发送失败，请重试。</span>' : ''}
      ${t.uploadError ? `<span class="field-err" role="alert">${t.uploadError}</span>` : ''}
      ${replyBar}
        <div class="composer-box">
          <div class="mention-pop" id="mention-pop" role="listbox" aria-label="提及成员" hidden></div>
          <button class="icon composer-attach${t.attachments?.some(file => file.pending) ? ' is-uploading' : ''}" data-act="attachment-pick" aria-label="添加附件">${I.plus}</button>
          <input id="attachment-picker" type="file" multiple hidden>
        <textarea id="composer" data-cid="${esc(ch)}" rows="1" placeholder="发消息…" aria-label="发消息" data-ai-id="channel.composer">${esc(t.draft)}</textarea>
        <button class="btn primary sm" data-act="send"${canSend(t) && !P.busy[`post:${ch}`] ? '' : ' disabled'}>发送</button>
      </div>`}
    </div>`;
}

const accountOf = caller => String(caller || '').replace(/^user:/, '');
const copyableTextOf = row => String(row?.body ?? '').trim();
const BOT_ORIGIN_NAMES = new Set(['main', 'chat', 'agent', 'bot']);
const isUserSender = row => Boolean(row && (row.origin === 'user' || String(row.from || '').startsWith('user:')));
const replySnippetOf = body => {
  const s = String(body ?? '')
    .replace(/^\s*```[^\n]*$/gm, ' ')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)\n]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\n]+\)/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/\*([^*\n]+)\*/g, (m, inner) => (inner.trim() === inner ? inner : m))
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s+|[-*+]\s+)/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > 120 ? `${s.slice(0, 120)}…` : s;
};

function senderNameOf(row) {
  if (!row) return '';
  if (isUserSender(row)) {
    const myCaller = myCallerOf(P);
    const myName = P.me?.display_name || P.me?.account || '';
    return row.sender_name || (myCaller && row.from === myCaller ? myName : '') || accountOf(row.from);
  }
  return 'Bot';
}

function previewSenderNameOf(preview) {
  if (!preview) return '';
  const rawName = String(preview.sender_name || '').trim();
  const origin = String(preview.origin || '').trim();
  const isBot = (origin && origin !== 'user') || (!origin && BOT_ORIGIN_NAMES.has(rawName.toLowerCase()));
  return isBot ? 'Bot' : rawName;
}

function markRecalledReferences(cid, id, recalledAt) {
  let touched = false;
  if (P.msgMenu?.id === id) {
    P.msgMenu = null;
    touched = true;
  }
  const tab = tabOf(cid);
  if (tab?.replyTo?.id === id) {
    tab.replyTo = null;
    touched = true;
  }
  const tl = P.timelines[cid];
  if (tl) {
    for (const row of tl.rows) {
      if (row.reply_to === id && row.reply_preview && !row.reply_preview.recalled_at) {
        row.reply_preview = { ...row.reply_preview, body: '', recalled_at: recalledAt };
        touched = true;
      }
    }
  }
  return touched;
}

function resolveQuote(ch, row) {
  if (!row?.reply_to || row.event_type === 'ui_answer') return null;
  const live = timelineOf(ch).rows.find(r => r.id === row.reply_to);
  if (live) {
    if (live.recalled_at) return { id: row.reply_to, recalled: true, senderName: '', body: '', hasAttachments: false };
    return {
      id: row.reply_to,
      recalled: false,
      senderName: senderNameOf(live),
      body: replySnippetOf(live.body),
      hasAttachments: Array.isArray(live.attachments) && live.attachments.length > 0,
    };
  }
  const preview = row.reply_preview;
  if (!preview) return null;
  if (preview.recalled_at) return { id: row.reply_to, recalled: true, senderName: '', body: '', hasAttachments: false };
  return {
    id: row.reply_to,
    recalled: false,
    senderName: previewSenderNameOf(preview),
    body: replySnippetOf(preview.body),
    hasAttachments: Boolean(preview.has_attachments),
  };
}

function msgMenuItems(row, ch) {
  const kind = timelineKind(row, myCallerOf(P));
  if (!['me', 'other', 'chat'].includes(kind)) return { canReply: false, canCopy: false, canRecall: false };
  const archived = isArchivedChannel(channelOf(ch));
  const myCaller = myCallerOf(P);
  const myRole = P.me?.role ?? (isOwner(P) ? 'owner' : 'member');
  const canReply = !archived && Number(row.id) > 0;
  const canCopy = Boolean(copyableTextOf(row));
  const canRecall = (kind === 'me' || kind === 'other') && canRecallMessage(row, { myCaller, myRole, archived });
  return { canReply, canCopy, canRecall };
}

function msgMenuPopover() {
  if (!P.msgMenu || P.view !== 'channel' || P.active !== P.msgMenu.ch || P.modal || P.preview || P.canvasStage) return '';
  const { ch, id } = P.msgMenu;
  const row = uiRowOf(ch, id);
  if (!row || row.recalled_at) return '';
  const { canReply, canCopy, canRecall } = msgMenuItems(row, ch);
  const items = [];
  if (canCopy) items.push(`<button type="button" class="msg-menu-item" role="menuitem" data-act="copy-msg" data-id="${row.id}" data-cid="${esc(ch)}">${I.copy}<span>复制</span></button>`);
  if (canReply) items.push(`<button type="button" class="msg-menu-item" role="menuitem" data-act="reply-msg" data-id="${row.id}" data-cid="${esc(ch)}">${I.reply}<span>回复</span></button>`);
  if (canRecall) {
    if (items.length) items.push('<div class="msg-menu-sep" role="separator"></div>');
    items.push(`<button type="button" class="msg-menu-item msg-menu-item-danger" role="menuitem" data-act="recall-msg" data-id="${row.id}" data-cid="${esc(ch)}"${P.recallingIds.has(row.id) ? ' disabled' : ''}>${I.recall}<span>撤回</span></button>`);
  }
  if (!items.length) return '';
  return `<div class="msg-menu" id="msg-menu" role="menu" aria-label="消息更多操作" data-cid="${esc(ch)}" data-id="${row.id}">${items.join('')}</div>`;
}

function positionMsgMenu() {
  const menu = $('#msg-menu');
  if (!menu || !P.msgMenu) return;
  const trigger = document.getElementById?.(`msg-more-${P.msgMenu.id}`) || $(`#msg-more-${P.msgMenu.id}`);
  const anchor = trigger?.getBoundingClientRect?.();
  const box = menu.getBoundingClientRect?.();
  if (!anchor || !box || (!anchor.width && !anchor.height && !anchor.top && !anchor.left)) return;
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const mw = box.width || 160;
  const mh = box.height || 120;
  const pad = 8;
  const gap = 6;
  let left = anchor.right - mw;
  if (left < pad) left = anchor.left;
  left = Math.max(pad, Math.min(left, vw - mw - pad));
  let top = anchor.bottom + gap;
  if (top + mh > vh - pad && anchor.top - gap - mh >= pad) {
    top = anchor.top - gap - mh;
  } else {
    top = Math.max(pad, Math.min(top, vh - mh - pad));
  }
  menu.style.setProperty('left', `${Math.round(left)}px`);
  menu.style.setProperty('top', `${Math.round(top)}px`);
}

function showToast(text, autoHideMs = 0) {
  clearTimeout(P.toastTimer);
  P.toastTimer = null;
  P.toast = text;
  if (autoHideMs > 0) {
    const page = P;
    page.toastTimer = setTimeout(() => {
      if (page !== P || page.toast !== text) return;
      page.toast = '';
      page.toastTimer = null;
      render();
    }, autoHideMs);
  }
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* 非安全上下文 HTTP 降级为 execCommand */ }
  }
  if (typeof document.createElement !== 'function' || typeof document.execCommand !== 'function') return false;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute?.('readonly', '');
  ta.className = 'sr-only';
  document.body.append(ta);
  ta.select?.();
  let ok = false;
  try { ok = Boolean(document.execCommand('copy')); } catch { ok = false; }
  ta.remove?.();
  return ok;
}

function flashMessage(id) {
  const sc = $('#tl-scroll');
  const target = sc?.querySelector?.(`[data-mark="${id}"]`);
  if (!target) return;
  target.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  for (const el of document.querySelectorAll?.('.msg.msg-flash') ?? []) el.classList.remove('msg-flash');
  clearTimeout(P.flashTimer);
  target.classList?.add?.('msg-flash');
  const page = P;
  page.flashTimer = setTimeout(() => {
    target.classList?.remove?.('msg-flash');
    if (page === P) page.flashTimer = null;
  }, 1400);
}

function clearOpenMessageActions() {
  for (const open of document.querySelectorAll?.('.msg.actions-open') ?? []) open.classList.remove('actions-open');
}

function recalledText(row) {
  const myCaller = myCallerOf(P);
  const senderName = row.sender_name || accountOf(row.from) || '';
  const recalledBy = row.recalled_by || row.from || '';
  const recalledByName = row.recalled_by_name || accountOf(recalledBy) || '';
  if (recalledBy === row.from) {
    return myCaller && row.from === myCaller ? '你撤回了一条消息' : `${senderName} 撤回了一条消息`;
  }
  return myCaller && recalledBy === myCaller
    ? `你撤回了 ${senderName} 的一条消息`
    : `${recalledByName} 撤回了 ${senderName} 的一条消息`;
}

function timelineItem(row, decisions) {
  const kind = timelineKind(row, myCallerOf(P));
  if (kind === 'notice') return noticeItem(row);
  if (kind === 'recalled') {
    const ch = row.channel || P.active;
    const archived = isArchivedChannel(channelOf(ch));
    const myCaller = myCallerOf(P);
    const recalledBy = row.recalled_by || row.from || '';
    const saved = P.recalledDrafts.get(row.id);
    const canReedit = !archived
      && recalledBy === row.from
      && Boolean(myCaller && row.from === myCaller)
      && Boolean(saved && ((saved.body && saved.body.length > 0) || (Array.isArray(saved.attachments) && saved.attachments.length > 0)));
    const reeditBtn = canReedit
      ? `<button type="button" class="msg-reedit-btn" data-act="reedit-msg" data-id="${row.id}" data-cid="${esc(ch)}">重新编辑</button>`
      : '';
    return `<div class="notice msg-recalled" data-mark="${row.id}"${row.id === timelineOf(row.channel).firstUnread ? ' id="first-unread"' : ''}><span>${esc(recalledText(row))}</span>${reeditBtn}</div>`;
  }
  if (kind === 'me' || kind === 'other' || kind === 'chat') {
    const uiHtml = row.ui && window.OCTO_GENUI
      ? window.OCTO_GENUI.renderUiBlock(row.ui, { messageId: row.id, answer: row.ui_answer, busy: Boolean(P.busy[`ui:${row.id}`]), error: P.uiErr[row.id], draft: P.uiDraft[row.id] })
      : '';
    const canvasHtml = row.canvas && CV
      ? CV.renderCanvasCard(row.canvas, { sandboxUrl: canvasSandboxUrl(row.canvas.id, row.canvas.version, 'inline') })
      : '';
    const sysI18n = row.ui?._system_i18n === true;
    const hideBody = Boolean(uiHtml && row.body && window.OCTO_GENUI?.isRedundantBody?.(row.body, row.ui));
    const bodyHtml = hideBody ? '' : `<div class="md"${sysI18n ? '' : ' translate="no"'}>${renderMarkdown(row)}</div>`;
    const myName = P.me?.display_name || P.me?.account || '';
    const ch = row.channel || P.active;
    const { canReply, canCopy, canRecall } = msgMenuItems(row, ch);
    const hasMore = canCopy || canReply || canRecall;
    const hasActions = canReply || hasMore;
    const menuOpen = Boolean(P.msgMenu && P.msgMenu.ch === ch && P.msgMenu.id === row.id);
    const senderHeader = kind === 'me'
      ? `<strong class="msg-sender" translate="no">${esc(row.sender_name || myName || accountOf(row.from))}</strong>`
      : kind === 'other'
        ? `<strong class="msg-sender" translate="no">${esc(row.sender_name || accountOf(row.from))}</strong>${row.sender_role === 'owner' ? '<span class="tag msg-role">所有者</span>' : ''}`
        : '';
    const metaInner = `${senderHeader}${time(row.created_at)}`;
    const actionsHtml = hasActions
      ? `<div class="msg-actions" role="toolbar" aria-label="消息操作">${canReply ? `<button type="button" class="msg-act-btn" data-act="reply-msg" data-id="${row.id}" data-cid="${esc(ch)}" aria-label="回复" title="回复">${I.reply}</button>` : ''}${hasMore ? `<button type="button" class="msg-act-btn${menuOpen ? ' is-open' : ''}" id="msg-more-${row.id}" data-act="msg-menu" data-id="${row.id}" data-cid="${esc(ch)}" aria-label="更多" title="更多" aria-haspopup="menu" aria-expanded="${menuOpen ? 'true' : 'false'}"${menuOpen ? ' aria-controls="msg-menu"' : ''}>${I.more}</button>` : ''}</div>`
      : '';
    const quote = resolveQuote(ch, row);
    const quoteHtml = quote
      ? (quote.recalled
        ? '<div class="msg-quote is-recalled"><span class="msg-quote-text">原消息已撤回</span></div>'
        : `<button type="button" class="msg-quote" data-act="jump-msg" data-id="${quote.id}" data-cid="${esc(ch)}"><span class="msg-quote-sender" translate="no">${esc(quote.senderName)}</span>${quote.body ? `<span class="msg-quote-text" translate="no">${esc(quote.body)}</span>` : quote.hasAttachments ? '<span class="msg-quote-text">[附件]</span>' : ''}</button>`)
      : '';
    const otherInitial = kind === 'other'
      ? ([...String(senderNameOf(row) || '?').trim()][0]?.toUpperCase() || '?')
      : '';
    const leftAvatar = kind === 'chat'
      ? '<span class="msg-bot-av" aria-hidden="true"><img src="assets/logo-small.png" width="24" height="24" alt=""></span>'
      : kind === 'other'
        ? `<span class="msg-other-av" aria-hidden="true" translate="no">${esc(otherInitial)}</span>`
        : '';
    const msgClass = kind === 'me' ? ' me' : kind === 'other' ? ' other' : ' bot';
    return `<div class="msg${msgClass}${menuOpen ? ' menu-open' : ''}" data-mark="${row.id}"${hasActions ? ' data-has-actions="1"' : ''}${row.id === timelineOf(row.channel).firstUnread ? ' id="first-unread"' : ''}>${leftAvatar}<div class="msg-col">
      <span class="meta">${metaInner}</span><div class="bubble-row"><div class="bubble">${quoteHtml}${bodyHtml}${uiHtml}${canvasHtml}${attachmentList(row.attachments)}</div>${actionsHtml}</div></div></div>`;
  }
  const card = APPR.cardOf(row, decisions);
  if (!card) return '';
  const compact = card.outcome === 'pending' ? `<div class="appr-compact"><span>${esc(approvalTitle(card.a))}</span><button class="btn sm" data-act="sheet" data-id="${row.id}">查看详情</button></div>` : '';
  return `<div class="tl-appr${compact ? ' has-compact' : ''}" data-mark="${row.id}"${row.id === timelineOf(row.channel).firstUnread ? ' id="first-unread"' : ''}>${compact}<div class="appr-full">${APPR.approvalCard(card, 'timeline')}</div></div>`;
}

function pauseTextPlain(names, reason) {
  const status = `${names.join('、')} 已暂停`;
  const text = `${status}${reason ? `：${reason}` : ''}`;
  const label = L.tr(status, S.lang) ?? status;
  const separator = S.lang === 'en' ? ': ' : '：';
  return L.tr(text, S.lang) ?? `${label}${reason ? separator + pauseReasonText(reason, S.lang) : ''}`;
}

const pauseText = (names, reason) => esc(pauseTextPlain(names, reason));

function noticeText(row) {
  const schedule = row.event_type?.startsWith('schedule.') || row.event_object?.startsWith('run_');
  return row.pause ? pauseTextPlain(row.pause.roles, row.pause.pause_message) : ((schedule ? L.tr(row.body, S.lang) : null) ?? row.body ?? '');
}

function noticeItem(row) {
  return `<div class="notice" data-mark="${row.id}"${row.id === timelineOf(row.channel).firstUnread ? ' id="first-unread"' : ''}><span translate="no">${esc(noticeText(row))}</span></div>`;
}

const providerPause = a => ['auth_required', 'auth_expired', 'quota_exceeded'].includes(a.pause_code);

function latestRunningAgent(agents, activities) {
  const lastActive = a => activities?.get(a.address)?.at ?? a.running_since;
  return agents.filter(a => agentState(a) === 'running').sort((a, b) => lastActive(b).localeCompare(lastActive(a)))[0];
}

const isRetryingAgent = a => Boolean(a.retry_at && Date.parse(a.retry_at) > Date.now());

function channelControl(ch) {
  const agents = agentsOf(ch);
  const hasRunning = agents.some(a => agentState(a) === 'running');
  const hasRetrying = agents.some(isRetryingAgent);
  const hasActive = hasRunning || hasRetrying || agents.some(a => agentState(a) === 'sleeping');
  const hasUnpausedMain = agents.some(a => a.role !== 'worker' && agentState(a) !== 'paused');
  return {
    paused: agents.some(a => agentState(a) === 'paused'),
    busy: P.busy[`control:${ch}`],
    canPause: hasActive && hasUnpausedMain,
    canStop: hasRunning || hasRetrying,
  };
}

function scheduleRetryRefresh() {
  const ch = S.phase === 'app' && P.view === 'channel' ? P.active : null;
  const nowMs = Date.now();
  let nextAt = null;
  if (ch) {
    for (const a of agentsOf(ch)) {
      const at = a.retry_at ? Date.parse(a.retry_at) : NaN;
      if (at > nowMs && (nextAt === null || at < nextAt)) nextAt = at;
    }
  }
  if (nextAt === P.retryAt) return;
  clearTimeout(P.retryTimer);
  P.retryTimer = null;
  P.retryAt = nextAt;
  if (nextAt !== null) {
    const page = P;
    P.retryTimer = setTimeout(() => {
      if (page !== P) return;
      P.retryTimer = null;
      P.retryAt = null;
      render();
    }, Math.min(Math.max(10, nextAt - nowMs + 20), 2_147_483_647));
  }
}

function runbarStatus(ch, { withElapsedId = true } = {}) {
  if (!ch) return { state: 'idle', detailHtml: '<span class="runbar-note">空闲</span>', paused: [], liveText: '' };
  const agents = agentsOf(ch);
  const activities = P.agentActivity.get(ch);
  const running = latestRunningAgent(agents, activities);
  const paused = agents.filter(a => agentState(a) === 'paused');
  const retrying = agents.find(isRetryingAgent);
  const sleeping = agents.find(a => agentState(a) === 'sleeping');
  const state = running ? 'running' : paused.length ? 'paused' : retrying ? 'sleeping' : sleeping ? 'sleeping' : 'idle';
  let detailHtml = '<span class="runbar-note">空闲</span>';
  let liveText = '';
  if (running) {
    const act = activities?.get(running.address);
    const summary = act?.summary;
    liveText = act?.line ?? '';
    const since = Date.parse(running.running_since);
    detailHtml = `<span class="runbar-note runbar-running"><span class="runbar-core"><code translate="no">${esc(agentName(running.address))}</code> <span>处理中</span></span>${summary ? `<span class="runbar-summary" translate="no">· ${esc(summary)}</span>` : ''}<span class="runbar-elapsed">· <span${withElapsedId ? ' id="elapsed"' : ''} data-elapsed="1" data-since="${since}">${fmtDur(Date.now() - since)}</span></span></span>`;
  } else if (paused.length) {
    const first = paused[0];
    const names = paused.filter(a => a.pause_message === first.pause_message).map(a => agentName(a.address));
    detailHtml = `<button type="button" class="link runbar-note" data-act="run-status"><span translate="no">${pauseText(names, first.pause_message)}</span></button>`;
  } else if (retrying) {
    detailHtml = `<span class="runbar-note"><code translate="no">${esc(agentName(retrying.address))}</code> · <span>等待重试</span> ${time(retrying.retry_at)}</span>`;
  } else if (sleeping) {
    detailHtml = `<span class="runbar-note"><code translate="no">${esc(agentName(sleeping.address))}</code> · ${time(sleeping.sleep_until)}</span>`;
  }
  if (P.agentsFailed[ch]) {
    detailHtml = '<span class="runbar-note">无法读取处理状态。</span><button class="btn sm" data-act="run-retry">重试</button>';
    liveText = '';
  }
  if (P.runMsg[ch] && !P.agentsFailed[ch]) {
    detailHtml = `<span class="runbar-note" role="alert">${P.runMsg[ch]}</span>`;
    liveText = '';
  }
  return { state, detailHtml, paused, liveText };
}

function runbar(ch, { dock = false } = {}) {
  const { state, detailHtml, paused, liveText } = runbarStatus(ch, { withElapsedId: !dock });
  const { busy, canPause, canStop, paused: canResume } = channelControl(ch);
  const icon = (act, label, glyph, kind = '', disabled = false, tip = false, aiId = '') => `<button type="button" class="icon${kind ? ` ${kind}` : ''}"${dock ? '' : ` id="${act}"`} data-act="${act}" aria-label="${label}"${tip ? ` title="${label}"` : ''}${!dock && aiId ? ` data-ai-id="${aiId}"` : ''}${disabled ? ' disabled' : ''}>${glyph}</button>`;
  const rec = CAP?.recording();
  const shot = CAP?.screenshotting?.();
  const capture = rec
    ? (dock
      ? `<span class="cap-rec" role="status" aria-label="正在录屏"><span class="cap-rec-dot" aria-hidden="true"></span><span data-cap-timer="1" translate="no">${CAP.clock(Date.now() - rec.startedAt)}</span></span>${icon('run-record-stop', '停止录屏', I.recStop, 'is-danger')}`
      : `<span class="cap-rec" role="status" aria-label="正在录屏"><span class="cap-rec-dot" aria-hidden="true"></span><span id="cap-timer" translate="no">${CAP.clock(Date.now() - rec.startedAt)}</span></span>${icon('run-record-stop', '停止录屏', I.recStop, 'is-danger')}`)
    : `${shot ? icon('run-shot', '取消截屏', I.x, 'is-active', false, true) : icon('run-shot', '截屏', I.scissors, '', !CAP || CAP.busy())}${icon('run-record', '录屏', I.record, '', !CAP || CAP.busy())}`;
  const compactBtn = dock ? '' : icon('chat-compact', '小窗', I.compactChat);
  const modelBtn = dock ? '' : icon('run-model', '频道设置', I.sliders, paused.some(a => providerPause(a) || ['no_model', 'model_unrecognized'].includes(a.pause_code)) ? 'is-warning' : '', false, false, 'channel.settings');
  const showLive = !dock && state === 'running' && !P.agentsFailed[ch] && !P.runMsg[ch];
  const liveHtml = showLive ? `<span class="runbar-live" id="runbar-live" translate="no">${esc(liveText)}</span>` : '';
  return `<div class="runbar${dock ? ' is-dock' : ''}${showLive ? ' is-running' : ''}">
    <div class="runbar-detail"><span class="runbar-indicator is-${state}" aria-hidden="true"></span>${detailHtml}</div>${liveHtml}
    <div class="runbar-actions">${capture}${compactBtn}<span class="runbar-sep" aria-hidden="true"></span>${modelBtn}${icon('run-pause', '暂停当前对话', I.pause, '', busy || !canPause)}${icon('run-resume', '恢复', I.play, canResume ? 'is-ready' : '', busy || !canResume)}${icon('run-emergency', '紧急急停', I.stop, 'is-danger', !canStop || P.busy[`emergency:${ch}`])}</div>
  </div>`;
}

// 写操作：同一个 key 同时只有一次；没收到响应时（不知道到没到 daemon）重试用同一个 request_id，daemon 不会做两次；
// 参数变了、拿到结果或明确失败（同一 request_id 会拿回同一个失败）就换新的。参数只记摘要：密码、凭证内容不留在页面状态里。
// 弹窗里发起的记在弹窗上，放弃这个弹窗时一并丢掉。
async function write(key, name, args) {
  const sig = digest(JSON.stringify([name, args]));
  let w = P.writes[key];
  P.modal?.writes.add(key);
  if (w?.sig !== sig) w = P.writes[key] = { sig, id: rid() };
  P.busy[key] = true;
  try {
    const result = await cmd(name, args, w.id);
    if (/^(project|channel|approval|schedule|app)\./.test(name)) refreshGenSources();
    if (P.writes[key] === w) delete P.writes[key];
    return result;
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 0) && P.writes[key] === w) delete P.writes[key];
    throw error;
  } finally {
    delete P.busy[key];
  }
}


// ---------- 设置 ----------
// 按功能分三组（ui.md 第 2 节）；各页在 pages/ 下。普通成员仅见“常规”。
const SET_GROUPS = [
  ['基础', [['general', '常规'], ['users', '用户'], ['tokens', '访问令牌']]],
  ['工作空间', [['projects', '项目'], ['providers', '模型'], ['roles', '角色']]],
  ['能力与安全', [['apps', '应用'], ['skills', '技能'], ['connectors', '连接器'], ['credentials', '凭证']]],
];
const SETS = SET_GROUPS.flatMap(([, items]) => items);
const LEGACY_SET = {
  system: 'general', about: 'general', account: 'general', accounts: 'general', agents: 'general', logs: 'general',
  project: 'projects', config: 'providers', models: 'providers',
  security: 'credentials',
};
const visibleSetGroups = () => (isOwner(P) ? SET_GROUPS : [['基础', [['general', '常规']]]]);
const normalizeSet = k => {
  if (!isOwner(P)) return 'general';
  const mapped = Object.hasOwn(LEGACY_SET, k) ? LEGACY_SET[k] : k;
  return SETS.some(([id]) => id === mapped) ? mapped : 'general';
};
const langSelect = id => `<label class="pref">语言<select class="sel" id="${id}"${id === 'lang-select' ? ' data-ai-id="settings.lang" data-ai-autosave="true"' : ''}>${LANGS.map(([v, l]) => `<option value="${v}" lang="${HTML_LANG[v]}" translate="no" ${S.lang === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>`;
// 个人偏好在常规页最上面，页面加载中或读取失败时也可用。
const prefsCard = () => `<section class="card"><div class="card-head"><h2>个人偏好</h2></div>
    <div class="prefs">${langSelect('lang-select')}
      <div class="pref">主题<div class="seg">${THEMES.map(([v, l]) => `<button data-act="theme" data-v="${v}" data-ai-id="settings.theme.${v}" data-ai-safe-click="select_option" aria-pressed="${S.theme === v}">${l}</button>`).join('')}</div></div>
    </div></section>`;
function settingsView(navEntering = false) {
  const groups = visibleSetGroups();
  const set = normalizeSet(P.set);
  P.set = set;
  const cur = SETS.find(([k]) => k === set)[1];
  const nav = `<nav class="settings-nav${P.navOpen ? ' open' : ''}" aria-label="设置" data-pl>
    <button class="settings-nav-btn" id="settings-nav-btn" data-act="set-nav" aria-expanded="${P.navOpen}" aria-controls="settings-nav-list"><span>${cur}</span><span class="role-caret" aria-hidden="true"></span></button>
    <ul id="settings-nav-list" class="settings-nav-list${navEntering ? ' is-entering' : ''}">${groups.map(([grp, items], gi) => `<li class="nav-grp-title${gi ? ' nav-grp' : ''}" role="presentation">${grp}</li>${items.map(([k, l]) => `<li><button id="setting-tab-${k}" data-act="go" data-view="settings" data-set="${k}" data-ai-id="settings.${k}" data-ai-safe-click="switch_tab" aria-current="${set === k ? 'page' : 'false'}">${l}</button></li>`).join('')}`).join('')}</ul></nav>`;
  return `<div class="settings-layout">${nav}<div class="settings-content">${VIEWS[set]()}</div></div>`;
}

// ---------- 登录页 ----------
function loginView() {
  const L0 = S.login;
  const resetIcon = C?.resetThemeIcon || '';
  return `<div class="login"><form class="card login-card" data-form="login" novalidate>
    <div class="login-head">
      <h1 translate="no"><img class="brand-logo" src="assets/logo-small.png" width="28" height="28" alt="">Octopus</h1>
      <button type="button" class="icon login-reset-theme" data-act="login-reset-theme" aria-label="重置主题" title="重置主题">${resetIcon}</button>
    </div>
    <div class="field"><label for="login-user">用户名</label><input id="login-user" class="txt" autocomplete="username" value="${esc(L0.user)}" ${L0.busy ? 'readonly' : ''}></div>
    <div class="field"><label for="login-pass">密码</label><input id="login-pass" class="txt" type="password" autocomplete="current-password" ${L0.busy ? 'readonly' : ''}></div>
    ${L0.err ? `<span class="field-err" role="alert">${esc(L0.err)}</span>` : ''}
    <button type="submit" class="btn primary" data-act="login" ${L0.busy ? 'disabled' : ''}>${L0.busy ? '正在登录…' : '登录'}</button>
    ${langSelect('login-lang')}
  </form></div>`;
}

// ---------- 弹窗 ----------
// 各页的弹窗由页面模块给出标题、内容和按钮；这里是外框、打开关闭、草稿和错误（ui.md 第 5 节“弹窗通用规则”）。
let modalWasOpen = false, sheetWasOpen = false, previewWasOpen = false, drawerWasOpen = false, panelWasOpen = false, brMenuWasOpen = false, brOverlayWasOpen = false, settingsNavWasOpen = false, canvasStageWasOpen = false, canvasMenuWasOpen = false, projPanelWasOpen = false, sideWasCollapsed = false, hadInitialAppRender = false, lastViewKey = null;
const pendingNewTabIds = new Set();
const prevIndicatorRects = new Map();
const openCollapseKeys = new Set();
let seenAlertKeys = new Set();
let indicatorResizeRaf = 0;
let indicatorResizeObserver = null;
let indicatorObservedTarget = null;
const ALERT_ENTRANCE_SELECTOR = '.canvas-stage-toast, .sys-alert, .offline, .rec-jump-notice, .modal-err, .cred-alert, .field-err';

function prefersReducedMotion() {
  try {
    return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  } catch { return false; }
}
function stripGhostAttrs(node) {
  if (!node || node.nodeType !== 1) return;
  node.removeAttribute?.('id');
  node.removeAttribute?.('role');
  node.removeAttribute?.('aria-modal');
  node.removeAttribute?.('data-field');
  node.removeAttribute?.('data-act');
  node.removeAttribute?.('name');
  for (const child of Array.from(node.children || [])) stripGhostAttrs(child);
}
function spawnExitGhost(el) {
  if (!el || typeof el.cloneNode !== 'function' || !document.body?.appendChild) return;
  if (prefersReducedMotion()) return;
  const ghost = el.cloneNode(true);
  stripGhostAttrs(ghost);
  ghost.setAttribute?.('aria-hidden', 'true');
  ghost.inert = true;
  ghost.classList?.remove?.('is-entering');
  ghost.classList?.add?.('is-leaving');
  const isFixed = Boolean(ghost.classList?.contains?.('scrim') || ghost.classList?.contains?.('drawer-scrim'));
  if (!isFixed && typeof el.getBoundingClientRect === 'function') {
    const r = el.getBoundingClientRect();
    if (!r || (!r.width && !r.height)) return;
    ghost.style.position = 'fixed';
    ghost.style.left = `${Math.round(r.left)}px`;
    ghost.style.top = `${Math.round(r.top)}px`;
    ghost.style.width = `${Math.round(r.width)}px`;
    if (r.height > 0) ghost.style.height = `${Math.round(r.height)}px`;
    ghost.style.right = 'auto';
    ghost.style.bottom = 'auto';
    ghost.style.margin = '0';
    ghost.style.zIndex = '60';
  }
  if (ghost.style) ghost.style.pointerEvents = 'none';
  document.body.appendChild(ghost);
  const done = () => ghost.remove?.();
  ghost.addEventListener?.('animationend', done, { once: true });
  setTimeout(done, 260);
}
function indicatorKey(box, idx) {
  if (box.classList?.contains?.('tabs')) return 'tabs';
  const btns = Array.from(box.querySelectorAll?.('button') ?? [])
    .map(b => b.id || b.dataset?.act || b.dataset?.tab || b.dataset?.v || '')
    .join(',');
  if (box.classList?.contains?.('seg-tabs')) {
    return `seg-tabs:${box.getAttribute?.('aria-label') || ''}:${btns}:${P?.view || ''}`;
  }
  return `seg:${box.getAttribute?.('aria-label') || ''}:${btns}:${idx}`;
}
function applyIndicatorRect(box, rect) {
  if (!box?.style?.setProperty) return;
  box.style.setProperty('--ind-x', `${Math.round(rect.x * 10) / 10}px`);
  box.style.setProperty('--ind-y', `${Math.round(rect.y * 10) / 10}px`);
  box.style.setProperty('--ind-w', `${Math.round(rect.w * 10) / 10}px`);
  box.style.setProperty('--ind-h', `${Math.round(rect.h * 10) / 10}px`);
}
function syncSlidingIndicators(containerRoot = $('#root')) {
  if (!containerRoot?.querySelectorAll) return;
  const roots = [containerRoot, genShell?.stage].filter(Boolean);
  const boxes = roots.flatMap(node => Array.from(node.querySelectorAll?.('.seg, .seg-tabs:not(.pg-tabs), .tabs') ?? []));
  const reduced = prefersReducedMotion();
  boxes.forEach((box, idx) => {
    const isTabs = Boolean(box.classList?.contains?.('tabs'));
    const isSegTabs = Boolean(box.classList?.contains?.('seg-tabs'));
    if (isSegTabs && box.classList?.contains?.('pg-tabs')) {
      box.classList?.remove?.('has-ind', 'is-ind-ready');
      return;
    }
    const active = isTabs
      ? box.querySelector?.('.tab.is-active')
      : isSegTabs
        ? box.querySelector?.('button[aria-selected="true"]')
        : box.querySelector?.('button[aria-pressed="true"]');
    const boxRect = box.getBoundingClientRect?.();
    const actRect = active?.getBoundingClientRect?.();
    if (!active || !boxRect || !actRect || !(actRect.width > 0) || !(actRect.height > 0)) {
      box.classList?.remove?.('has-ind', 'is-ind-ready');
      return;
    }
    let next;
    if (isTabs) {
      const inset = Math.min(10, Math.floor(actRect.width / 4));
      next = {
        x: actRect.left - boxRect.left + (box.scrollLeft || 0) + inset,
        y: 0,
        w: Math.max(0, actRect.width - inset * 2),
        h: 2,
      };
    } else if (isSegTabs) {
      next = {
        x: actRect.left - boxRect.left + (box.scrollLeft || 0),
        y: 0,
        w: actRect.width,
        h: 2,
      };
    } else {
      next = {
        x: actRect.left - boxRect.left - (box.clientLeft || 0),
        y: actRect.top - boxRect.top - (box.clientTop || 0),
        w: actRect.width,
        h: actRect.height,
      };
    }
    const key = indicatorKey(box, idx);
    const prev = prevIndicatorRects.get(key);
    prevIndicatorRects.set(key, next);
    const alreadyReady = Boolean(box.classList?.contains?.('is-ind-ready'));
    if (alreadyReady || reduced) {
      box.classList?.add?.('has-ind');
      if (!reduced) box.classList?.add?.('is-ind-ready');
      applyIndicatorRect(box, next);
      return;
    }
    const moved = Boolean(prev && (
      Math.abs(prev.x - next.x) > 0.5
      || Math.abs(prev.y - next.y) > 0.5
      || Math.abs(prev.w - next.w) > 0.5
    ));
    if (moved) {
      applyIndicatorRect(box, prev);
      box.classList?.add?.('has-ind');
      void box.offsetWidth;
      requestAnimationFrame(() => {
        if (box.isConnected === false) return;
        box.classList?.add?.('is-ind-ready');
        applyIndicatorRect(box, next);
      });
    } else {
      applyIndicatorRect(box, next);
      box.classList?.add?.('has-ind');
      requestAnimationFrame(() => {
        if (box.isConnected === false) return;
        box.classList?.add?.('is-ind-ready');
      });
    }
  });
}
function scheduleIndicatorSync() {
  if (indicatorResizeRaf) return;
  indicatorResizeRaf = requestAnimationFrame(() => {
    indicatorResizeRaf = 0;
    if (S.phase === 'app') syncSlidingIndicators($('#root'));
  });
}
function syncIndicatorObserver(containerRoot = $('#root')) {
  if (typeof ResizeObserver !== 'function' || !containerRoot) return;
  const target = containerRoot.querySelector?.('.main') || containerRoot;
  if (indicatorObservedTarget === target && indicatorResizeObserver) return;
  indicatorResizeObserver?.disconnect?.();
  indicatorResizeObserver = new ResizeObserver(scheduleIndicatorSync);
  indicatorResizeObserver.observe(target);
  indicatorObservedTarget = target;
}
function captureClosingCollapses(containerRoot) {
  const snapshots = new Map();
  if (!containerRoot?.querySelectorAll || prefersReducedMotion()) return snapshots;
  for (const el of Array.from(containerRoot.querySelectorAll('.octo-collapse.is-open[data-collapse-key]') ?? [])) {
    const key = el.dataset?.collapseKey;
    const inner = el.querySelector?.('.octo-collapse-inner');
    if (!key || !inner || typeof inner.cloneNode !== 'function') continue;
    const rect = el.getBoundingClientRect?.();
    if (!rect || !(rect.height > 0)) continue;
    const clone = inner.cloneNode(true);
    stripGhostAttrs(clone);
    snapshots.set(key, clone);
  }
  return snapshots;
}
function syncCollapses(containerRoot, closingSnapshots) {
  if (!containerRoot?.querySelectorAll) return;
  const nextOpen = new Set();
  const reduced = prefersReducedMotion();
  for (const el of Array.from(containerRoot.querySelectorAll('.octo-collapse[data-collapse-key]') ?? [])) {
    const key = el.dataset?.collapseKey;
    if (!key) continue;
    if (el.classList?.contains?.('is-open')) {
      nextOpen.add(key);
      if (hadInitialAppRender && !openCollapseKeys.has(key) && !reduced) {
        el.classList?.add?.('is-entering');
        const done = () => el.classList?.remove?.('is-entering');
        el.addEventListener?.('animationend', done, { once: true });
        setTimeout(done, 260);
      }
    } else if (hadInitialAppRender && openCollapseKeys.has(key) && closingSnapshots?.has(key) && !reduced) {
      const inner = el.querySelector?.('.octo-collapse-inner');
      const snap = closingSnapshots.get(key);
      if (inner && snap && !(inner.children?.length)) {
        inner.replaceChildren?.(...Array.from(snap.childNodes ?? []));
        el.classList?.add?.('is-leaving');
        const done = () => {
          if (!el.classList?.contains?.('is-leaving')) return;
          el.classList?.remove?.('is-leaving');
          if (!el.classList?.contains?.('is-open')) inner.replaceChildren?.();
        };
        el.addEventListener?.('animationend', done, { once: true });
        setTimeout(done, 240);
      }
    }
  }
  openCollapseKeys.clear();
  for (const key of nextOpen) openCollapseKeys.add(key);
}
function syncAlertEntrances(containerRoot) {
  if (!containerRoot?.querySelectorAll) return;
  const nextKeys = new Set();
  const reduced = prefersReducedMotion();
  for (const el of Array.from(containerRoot.querySelectorAll(ALERT_ENTRANCE_SELECTOR) ?? [])) {
    const cls = String(el.className || '').replace(/\bis-entering\b/g, '').trim();
    const sig = `${cls}|${el.id || ''}|${String(el.textContent || '').trim()}`;
    nextKeys.add(sig);
    if (hadInitialAppRender && !seenAlertKeys.has(sig) && !reduced) {
      el.classList?.add?.('is-entering');
      const done = () => el.classList?.remove?.('is-entering');
      el.addEventListener?.('animationend', done, { once: true });
      setTimeout(done, 240);
    }
  }
  seenAlertKeys = nextKeys;
}
function alertSection(title, rows, renderRow) {
  return rows.length ? `<section class="alert-sec"><div class="alert-sec-title">${title}</div><ul class="list alert-list">${rows.map(renderRow).join('')}</ul></section>` : '';
}

function alertsModal() {
  const alerts = visibleAlerts(P.alerts, P.alertDismissedAt, P.alertDismissedKeys);
  const paused = alerts?.paused_agents ?? [];
  const errors = groupAlertErrors(alerts?.recent_errors);
  const translateAlertReason = text => {
    if (!text) return '';
    const translated = pauseReasonText(text, S.lang);
    return translated !== text ? translated : (L.tr(text, S.lang) ?? text);
  };
  const pausedHtml = alertSection('已暂停的 Agent', paused, a => {
    const ch = channelOf(a.channel);
    const proj = ch ? projectOf(ch.project)?.name : a.project;
    const chLabel = ch ? `${proj ? `${proj} / ` : ''}#${ch.name}` : a.channel;
    const resolved = resolveWorkerAlertMessages(a.reason, P.workerStopErr[a.address]);
    const reasonText = translateAlertReason(resolved.message);
    const extraErrText = translateAlertReason(resolved.extraErr);
    const goBtn = ch ? `<button class="btn sm" data-act="alert-go-channel" data-ch="${esc(a.channel)}">前往频道</button>` : '';
    const dismissBtn = a.key
      ? `<button class="btn sm" id="alert-dismiss-${esc(a.address)}" data-act="alert-dismiss-item" data-key="${esc(a.key)}"${P.alertDismissingKeys.has(a.key) || P.alertDismissingAll ? ' disabled' : ''}>忽略</button>`
      : '';
    const needsRetry = a.role === 'worker' && Boolean(a.stopped_at && a.sweep_failed_at);
    const stopping = P.stoppingWorkers.has(a.address);
    const stopBtn = a.role === 'worker'
      ? needsRetry
        ? `<button class="btn sm danger" id="alert-stop-${esc(a.address)}" data-act="worker-stop-retry" data-addr="${esc(a.address)}" data-ch="${esc(a.channel)}"${stopping ? ' disabled' : ''}>重试清理</button>`
        : `<button class="btn sm danger" id="alert-stop-${esc(a.address)}" data-act="worker-stop-ask" data-scope="alerts" data-addr="${esc(a.address)}" data-ch="${esc(a.channel)}"${stopping ? ' disabled' : ''}>停止</button>`
      : '';
    const actsHtml = goBtn || dismissBtn || stopBtn ? `<div class="alert-item-acts">${goBtn}${dismissBtn}${stopBtn}</div>` : '';
    const askHtml = !needsRetry && P.confirm?.kind === 'worker-stop' && P.confirm.addr === a.address && P.confirm.scope === 'alerts'
      ? `<div class="inline-ask">停止后将清理工作区文件且不可恢复。<button type="button" class="btn sm danger-solid" data-act="worker-stop-ok" data-addr="${esc(a.address)}" data-ch="${esc(a.channel)}"${stopping ? ' disabled' : ''}>确认停止</button><button type="button" class="btn sm" data-act="confirm-cancel">取消</button></div>`
      : '';
    const msgHtml = reasonText
      ? resolved.messageIsErr
        ? `<div class="alert-msg is-err" role="alert" translate="no">${esc(reasonText)}</div>`
        : `<div class="alert-msg" translate="no">${esc(reasonText)}</div>`
      : '';
    const errHtml = extraErrText ? `<p class="field-err" role="alert" translate="no">${esc(extraErrText)}</p>` : '';
    return `<li class="alert-item"><div class="alert-item-head"><div class="alert-item-meta"><code translate="no">${esc(a.address)}</code><span class="tag" translate="no">${esc(chLabel)}</span></div>${actsHtml}</div>${msgHtml}${askHtml}${errHtml}</li>`;
  });
  const errorsHtml = alertSection('近期异常', errors, e => {
    const countTag = e.count > 1 ? `<span class="tag" translate="no">×${e.count}</span>` : '';
    const projTag = e.project ? `<span class="tag" translate="no">${esc(e.project)}</span>` : '';
    const t = e.time ? `<span class="alert-time muted small" translate="no">${esc(fmtTime(e.time))}</span>` : '';
    return `<li class="alert-item"><div class="alert-item-head"><div class="alert-item-meta"><code translate="no">${esc(e.source)}</code>${projTag}${countTag}</div>${t}</div><div class="alert-msg" translate="no">${esc(alertMessageText(e.message, S.lang))}</div></li>`;
  });
  const alertErrHtml = P.alertErr ? `<p class="field-err" role="alert">${esc(P.alertErr)}</p>` : '';
  const body = alertErrHtml + (pausedHtml + errorsHtml || '<div class="card-empty"><span>当前没有异常</span></div>');
  const actions = `<button class="btn" data-act="modal-close">关闭</button>${paused.length > 0 || errors.length > 0 ? `<button class="btn primary" id="sys-alert-dismiss-all" data-act="alert-dismiss-all"${P.alertDismissingAll ? ' disabled' : ''}>全部忽略</button>` : ''}`;
  return { title: '系统异常', close: true, cancel: false, modalClass: 'modal-md', fixed: true, body, actions };
}
function requestGrantModal(m) {
  const title = m.reqReRequest
    ? '重新申请权限'
    : m.reqCmd === 'project.create' ? '申请创建项目' : m.reqCmd === 'channel.create' ? '申请创建频道' : '按需申请权限';
  const projName = m.reqProject ? (projectOf(m.reqProject)?.name ?? m.reqProject) : '';
  const capParts = m.reqApp ? appDisplayParts(m.reqApp) : null;
  const capLine = capParts
    ? (capParts.translated
      ? `<span>${capParts.title}</span> <code translate="no">${esc(m.reqCmd)}</code>`
      : `<code translate="no">${esc(m.reqApp)}</code> · <code translate="no">${esc(m.reqCmd)}</code>`)
    : (m.reqCmd && m.reqCmd !== 'project.create' && m.reqCmd !== 'channel.create'
      ? `<code translate="no">${esc(m.reqCmd)}</code>`
      : '');
  const body = `<p class="muted small">当前账号暂无该操作权限，提交后需等待所有者审批。</p>`
    + (capLine ? `<p class="muted small"><span>申请能力：</span>${capLine}</p>` : '')
    + (projName ? `<p class="muted small">目标项目：<span translate="no">${esc(projName)}</span></p>` : '')
    + field('grantReason', '申请理由（可选）', { multi: true, ph: '例如：需要新建协作空间推进任务' }, m);
  return {
    title,
    modalClass: 'modal-sm',
    body,
    actions: `<button class="btn primary" data-act="request-grant-ok"${m.busy ? ' disabled' : ''}>提交申请</button>`,
  };
}
function openRequestGrantModal({ cmd: reqCmd, app = null, project = null, channel = null, reRequest = false }, trigger = null) {
  P.toast = '';
  openModal({ kind: 'request-grant', reqCmd, reqApp: app, reqProject: project, reqChannel: channel, reqReRequest: Boolean(reRequest) }, trigger);
  S.focus = '#f-grantReason';
}
function canCreateChannel(projectId) {
  if (isOwner(P)) return true;
  const p = projectOf(projectId);
  if (p?.created_by && p.created_by === P.me?.id) return true;
  const nowMs = Date.now();
  const grants = Array.isArray(P.rules) ? P.rules : (P.me?.grants ?? []);
  return grants.some(r =>
    r.cmd === 'channel.create'
    && (r.scope === 'all' || r.project === projectId)
    && (!r.expires_at || Date.parse(r.expires_at) > nowMs),
  );
}
async function submitRequestGrant() {
  const m = P.modal;
  if (!m || m.kind !== 'request-grant' || m.busy) return;
  readModal();
  const reason = (m.form.grantReason ?? '').trim();
  const args = {
    cmd: m.reqCmd,
    ...(m.reqApp ? { app: m.reqApp } : {}),
    ...(m.reqProject ? { project: m.reqProject } : {}),
    ...(m.reqChannel ? { channel: m.reqChannel } : {}),
    ...(reason ? { reason } : {}),
  };
  await submit(m, `request-grant:${m.reqCmd}:${m.reqApp ?? ''}:${m.reqProject ?? ''}`, 'approval.request_grant', args, {
    done() {
      P.toast = '已提交申请，等待所有者审批';
      refreshApprovals();
    },
    fail() { failModal({ _: '无法提交申请，请重试。' }, '.modal .btn.primary'); },
  });
}
function modal(m, entering = false) {
  const r = m.kind === 'newch'
    ? { title: '新建频道', body: field('chname', '频道名称', { req: true, aiId: 'modal.newch.name' }, m), actions: `<button class="btn primary" data-act="newch-ok" data-ai-id="modal.newch.submit" data-ai-human-only="true" ${m.busy ? 'disabled' : ''}>创建</button>` }
    : m.kind === 'request-grant' ? requestGrantModal(m)
    : m.kind === 'alerts' ? alertsModal()
    : MODALS[m.kind](m);
  const err = !r.foot && m.errs._ ? `<p class="field-err" role="alert">${esc(m.errs._)}</p>` : '';
  const actions = `${r.cancel === false ? '' : `<button class="btn" data-ai-id="modal.cancel" data-ai-safe-click="close_panel" data-act="modal-close"${m.busy ? ' disabled' : ''}>取消</button>`}${r.actions}`;
  const classes = (r.wide ? ` modal-wide${typeof r.wide === 'string' ? ` ${r.wide}` : ''}` : r.modalClass ? ` ${r.modalClass}` : '') + (r.fixed ? ' modal-fixed' : '');
  const heading = `<h2 id="m-title">${esc(r.title)}</h2>`;
  const head = r.close ? `<div class="modal-head">${heading}${r.meta ? `<span class="modal-meta">${esc(r.meta)}</span>` : ''}<button class="icon modal-x" data-ai-id="modal.close" data-ai-safe-click="close_panel" data-act="modal-close" aria-label="关闭"${m.busy ? ' disabled' : ''}>${I.x}</button></div>` : heading;
  const body = r.body + err;
  const foot = r.foot ? `<div class="modal-foot">${r.foot}<div class="modal-actions">${actions}</div></div>` : `<div class="modal-actions">${actions}</div>`;
  return `<div class="scrim${entering ? ' is-entering' : ''}" data-act="scrim"><div class="modal${classes}" role="dialog" aria-modal="true" aria-labelledby="m-title">
    ${head}${r.wide || r.fixed ? `<div class="modal-body">${body}</div>` : body}${foot}</div></div>`;
}
// 草稿有没有改过：界面状态（错误、提交中、展开、当前分类、搜索词）不算，空输入不算。
const draftOf = m => JSON.stringify(m, (k, v) => (['errs', 'busy', 'clean', 'back', 'ret', 'tab', 'step', 'more', 'q', 'filter', 'open', 'listTop', 'listTopByTab', 'resetListTop', 'original', 'origApps', 'origTriggerMode', 'edits', 'editor', 'writes', 'focusQ', 'keyFile', 'keyReading', 'keyReadSeq', 'secretVisible', 'secretDirty', 'revealedSecret', 'revealedHeaders', 'hdrVisible', 'hdrDirty', 'revealBusy', 'revealSeq', 'revealErr', 'advOpen', 'rsecVisible', 'rsecDirty', 'revealedRefreshSecrets', 'memberBusy', 'memberErr', 'grantBusy', 'grantErr', 'rgBusy', 'rgErr', 'infoSaved'].includes(k) ? undefined
  : k === 'form' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== '' && x != null)) : v));
function openModal(m, trigger) {
  clearComposing();
  P.modal = { errs: {}, form: {}, ...m, ret: trigger?.id ? `#${trigger.id}` : null, writes: new Set() };
  P.modal.clean = draftOf(P.modal);
  S.focus = '.modal input, .modal select, .modal button';
  bumpUiRev();
}
function closeModal() {
  clearComposing();
  if (P.modal) {
    P.modal.keyReadSeq = (P.modal.keyReadSeq ?? 0) + 1;
    P.modal.keyReading = false;
    P.modal.revealSeq = (P.modal.revealSeq ?? 0) + 1;
    P.modal.revealBusy = false;
    P.modal.revealedSecret = null;
    P.modal.revealedHeaders = null;
    P.modal.revealedRefreshSecrets = null;
  }
  for (const key of P.modal?.writes ?? []) delete P.writes[key];
  if (P.confirm?.kind === 'worker-stop' && P.confirm.scope === 'alerts') P.confirm = null;
  S.focus = P.modal?.ret ?? null; S.keepScroll = true; P.modal = P.modal?.back ?? null;
  bumpUiRev();
}
function closeStaleChannelSettings(targetCid = null) {
  if (P.modal?.kind === 'channel-settings' && !P.modal.busy && P.modal.cid !== targetCid) {
    closeModal();
    S.focus = null;
  }
}
// 弹窗里的提交：提交中再点或按 Enter 不重复提交；daemon 回来时弹窗已经关了或换了，就不再动它，只做 done 里不依赖弹窗的事（current 为 false）。
async function submit(m, key, name, args, { done, fail }) {
  if (m.busy) return;
  m.busy = true;
  m.errs = {};
  render();
  const page = P;
  try {
    const result = await write(key, name, args);
    if (page !== P) return;
    const current = P.modal === m;
    if (current) closeModal();
    done(result, current);
  } catch (error) {
    if (gone(error, page)) return;
    console.error(name, error.code);
    m.busy = false;
    if (P.modal === m) fail(error);
  }
  render();
}
function readModal() {
  for (const el of document.querySelectorAll('.modal [data-field]')) {
    if (el.closest?.('.is-leaving')) continue;
    P.modal.form[el.dataset.field] = el.value;
  }
}
// 错误留在弹窗，焦点到第一个出错的字段。
function failModal(errs, focus) {
  Object.assign(P.modal, { errs, busy: false });
  S.focus = focus ?? `#f-${Object.keys(errs)[0]}`;
}

async function createChannel() {
  const m = P.modal;
  if (m.busy) return;
  readModal();
  const name = normName(m.form.chname ?? '');
  m.form.chname = name;
  const err = channelNameError(name, channelsOf(m.pid));
  if (err) { failModal({ chname: err }); render(); return; }
  await submit(m, 'create:newch', 'channel.create', { project: m.pid, name }, {
    done(channel, current) {
      addChannel(channel);
      if (current) openTab(channel.id);
    },
    // daemon 的错误映射成用户能处理的提示；没想到的写通用提示，细节在控制台。
    fail(error) {
      if (error instanceof ApiError && (error.code === 'PERMISSION_DENIED' || error.canRequest)) {
        openRequestGrantModal({ cmd: 'channel.create', project: m.pid });
        return;
      }
      const dup = error instanceof ApiError && error.code === 'INVALID_ARGUMENTS' && /已存在/.test(error.detail);
      failModal({ chname: dup ? '已有同名频道' : '无法创建，请重试。' });
    },
  });
}

// ---------- 动作 ----------
function canSend(t) {
  return !t.attachments?.some(file => file.pending) && Boolean(t.draft.trim() || t.attachments?.some(file => file.ref));
}

function updateComposer(el, composing = false, cid = el?.dataset?.cid || P.active) {
  if (!composing) composerSize(el);
  if (!cid || cid !== P.active) return;
  const t = tabOf(cid);
  const button = $('.composer-box [data-act="send"]');
  if (button && t) button.disabled = !canSend(t) || !!P.busy[`post:${cid}`];
}

// 截屏、录屏的结果严格绑定发起时的频道与页面上下文，切频道、关标签页或退出登录后丢弃迟到回调。
function captureOpts(ch, { fromDock = false } = {}) {
  const page = P;
  const activeTarget = () => (page === P && (fromDock ? dockChannel() === ch : (P.view === 'channel' && P.active === ch)) ? tabOf(ch) : null);
  return {
    maxBytes: maxUploadBytes(),
    localize: el => L.apply(el, S.lang),
    cancelTarget: () => (fromDock ? document.getElementById('copilot-dock')?.querySelector?.('[data-act="run-shot"]') : $('#run-shot')),
    onChange: () => { if (page === P) render(); },
    onTick: text => {
      if (!activeTarget()) return;
      const el = $('#cap-timer');
      if (el) el.textContent = text;
      const dockEl = document.getElementById('copilot-dock')?.querySelector?.('[data-cap-timer]');
      if (dockEl) dockEl.textContent = text;
    },
    onError: message => {
      const t = activeTarget();
      if (t) { t.uploadError = message; render(); }
    },
    onFile: (file, info) => {
      const t = activeTarget();
      if (!t) return;
      const before = t.attachments?.length ?? 0;
      addAttachments([file], ch);
      if (info?.limited && (t.attachments?.length ?? 0) > before) { t.uploadError = `录屏已达 ${formatUploadLimit(maxUploadBytes())} 上限，已自动停止`; render(); }
    },
  };
}

async function addAttachments(files, ch = P.active) {
  const page = P, t = ensureTab(ch);
  if (!t) return;
  t.attachments ??= [];
  t.uploadError = '';
  const limit = maxUploadBytes();
  const limitText = formatUploadLimit(limit);
  const uploads = [];
  for (const file of files) {
    if (file.size > limit) { t.uploadError = `单个附件不能超过 ${limitText}`; continue; }
    if (t.attachments.length >= 10) { t.uploadError = '每条消息最多 10 个附件'; break; }
    const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[file.type];
    const kind = extension ? 'image' : ['video/webm', 'video/mp4'].includes(file.type) ? 'video' : 'file';
    const draft = { name: file.name || (extension ? `image.${extension}` : ''), size: file.size, kind, pending: true };
    t.attachments.push(draft);
    uploads.push([file, draft]);
  }
  render();
  await Promise.all(uploads.map(async ([file, draft]) => {
    try {
      const query = new URLSearchParams({ channel: ch, name: draft.name });
      const response = await fetch(`/assets?${query}`, { method: 'POST', credentials: 'same-origin', body: file });
      if (response.status === 401) {
        if (page === P) endSession();
        return;
      }
      if (response.status !== 201) {
        t.uploadError = response.status === 413 ? `单个附件不能超过 ${formatUploadLimit(maxUploadBytes())}` : '上传失败，请重新添加。';
        t.attachments = t.attachments.filter(item => item !== draft);
      } else Object.assign(draft, await response.json(), { pending: false });
    } catch (error) {
      console.error(error);
      t.uploadError = '上传失败，请重新添加。';
      t.attachments = t.attachments.filter(item => item !== draft);
    }
    if (tabOf(ch) === t && (P.active === ch || dockChannel() === ch)) render();
  }));
}

async function send() {
  const ch = P.active, t = tabOf(ch);
  closeMentionPop();
  const composerEl = $('#composer');
  if (composerEl && (!composerEl.dataset?.cid || composerEl.dataset.cid === ch)) t.draft = composerEl.value;
  const body = t.draft.trim();
  if (!canSend(t)) return;
  const attachments = t.attachments?.filter(file => file.ref) ?? [];
  if (P.busy[`post:${ch}`]) return;
  const startAct = document.activeElement;
  const startedFromComposer = Boolean(startAct && (startAct.id === 'composer' || startAct.dataset?.act === 'send'));
  delete P.sendErr[ch];
  const page = P;
  try {
    const members = P.data[`channelMembers:${ch}`]?.value?.members ?? [];
    const mentions = detectMentions(body, members);
    const replyToId = t.replyTo?.id ?? null;
    const row = await write(`post:${ch}`, 'channel.post', {
      channel: ch,
      ...(body ? { body } : {}),
      ...(mentions ? { mentions } : {}),
      ...(attachments.length ? { attachments: attachments.map(file => file.ref) } : {}),
      ...(replyToId ? { reply_to: replyToId } : {}),
    });
    if (page !== P) return;
    if (t.draft.trim() === body) {
      t.draft = '';
      t.draftClearSeq = (t.draftClearSeq ?? 0) + 1;
    }
    if (t.replyTo?.id === replyToId) t.replyTo = null;
    t.attachments = t.attachments?.filter(file => !attachments.includes(file));
    t.uploadError = '';
    const tl = timelineOf(ch);
    if (!tl.ids.has(row.id)) t.forceBottom = true;
    if (tl.loaded) addRows(tl, [row]);
    if (P.active === ch && startedFromComposer) {
      const curAct = document.activeElement;
      const composerNow = $('#composer');
      const fellToBody = !curAct || curAct === document.body || curAct === document.documentElement;
      const onSendBtn = Boolean(curAct?.dataset?.act === 'send');
      if (curAct !== composerNow && (fellToBody || onSendBtn)) S.focus = '#composer';
    }
  } catch (error) {
    if (error instanceof SessionEnded || page !== P) return;
    console.error(error);
    P.sendErr[ch] = true;
  }
  render();
}

async function recallMessage(cid, id) {
  if (P.recallingIds.has(id)) return;
  const page = P;
  P.recallingIds.add(id);
  render();
  try {
    const res = await cmd('channel.recall', { channel: cid, id });
    if (page !== P) return;
    if (res?.original_body !== undefined || (Array.isArray(res?.original_attachments) && res.original_attachments.length)) {
      P.recalledDrafts.set(id, {
        body: typeof res.original_body === 'string' ? res.original_body : '',
        attachments: Array.isArray(res.original_attachments) ? res.original_attachments : [],
      });
    }
    const tl = P.timelines[cid];
    if (tl && res?.message) addRows(tl, [res.message]);
    if (res?.message?.recalled_at) markRecalledReferences(cid, id, res.message.recalled_at);
    if (P.copilotActive && cid === dockChannel()) syncCopilotDock();
  } catch (error) {
    if (error instanceof SessionEnded || page !== P) return;
    console.error(error);
    showToast('撤回失败', 3000);
  } finally {
    if (page === P) {
      P.recallingIds.delete(id);
      render();
    }
  }
}

function uiRowOf(ch, msgId) {
  return timelineOf(ch).rows.find(r => r.id === msgId) ?? null;
}

function findFormBlockByKey(formKey) {
  const spec = currentSpec();
  if (!spec) return null;
  if (formKey.startsWith('widget-')) {
    const wid = formKey.slice('widget-'.length);
    const w = spec.widgets?.find(x => x.id === wid);
    return w?.ui?.blocks?.find(b => b.type === 'form') ?? null;
  }
  const walk = (blocks, viewId, prefix = '') => {
    for (let i = 0; i < (blocks?.length ?? 0); i++) {
      const b = blocks[i];
      const p = prefix ? `${prefix}.${i}` : String(i);
      if (b.type === 'form' && `view-${viewId}-${p}` === formKey) return b;
      if (b.blocks) { const r = walk(b.blocks, viewId, p); if (r) return r; }
      if (b.left) { const r = walk(b.left, viewId, `${p}.l`); if (r) return r; }
      if (b.right) { const r = walk(b.right, viewId, `${p}.r`); if (r) return r; }
      if (b.items) {
        for (const it of b.items) {
          if (it.blocks) { const r = walk(it.blocks, viewId, `${p}.${it.id}`); if (r) return r; }
        }
      }
    }
    return null;
  };
  for (const v of spec.views ?? []) {
    const found = walk(v.blocks, v.id);
    if (found) return found;
  }
  for (const w of spec.widgets ?? []) {
    const found = walk(w.blocks, `widget:${w.id}`);
    if (found) return found;
  }
  return null;
}

function collectFormValues(formKey, triggerEl, spec, draft) {
  const formEl = triggerEl?.closest?.('[data-genui-form]') ?? $(`[data-genui-form="${formKey}"]`);
  const values = Object.assign(Object.create(null), draft);
  if (spec) return formEl ? Object.assign(values, window.OCTO_GENUI.collectUiForm(formEl, spec)) : values;
  for (const el of formEl?.querySelectorAll?.('[data-genui-field]') ?? []) {
    const name = el.dataset.genuiField;
    if (!name || ['__proto__', 'constructor', 'prototype'].includes(name)) continue;
    values[name] = el.dataset.genuiType === 'checkbox' ? Boolean(el.checked) : el.value;
  }
  return values;
}

function submitCustomViewForm(formKey, triggerEl) {
  if (!window.OCTO_GENUI) return;
  const block = findFormBlockByKey(formKey);
  const specObj = block ? { version: 1, blocks: [block] } : null;
  const values = collectFormValues(formKey, triggerEl, specObj, P.cviewState.formValues[formKey]);
  P.cviewState.formValues[formKey] = values;
  if (specObj) {
    const err = window.OCTO_GENUI.validateUiForm(specObj, values);
    if (err) {
      P.cviewState.formErr[formKey] = err;
      render();
      return;
    }
  }
  delete P.cviewState.formErr[formKey];
  handleSandboxIntent({
    kind: 'confirm',
    label: block?.submit_label || '提交表单',
    value: JSON.stringify(values),
  });
}

function submitUiForm(msgId, triggerEl, chOverride = null) {
  if (typeof msgId === 'string' && (msgId.startsWith('view-') || msgId.startsWith('widget-'))) {
    submitCustomViewForm(msgId, triggerEl);
    return;
  }
  const numId = Number(msgId);
  const ch = chOverride || P.active;
  if (!ch || !numId || !window.OCTO_GENUI) return;
  const row = uiRowOf(ch, numId);
  if (!row?.ui || row.ui_answer || P.busy[`ui:${numId}`]) return;
  const values = collectFormValues(numId, triggerEl, row.ui, P.uiDraft[numId]);
  P.uiDraft[numId] = values;
  const err = window.OCTO_GENUI.validateUiForm(row.ui, values);
  if (err) {
    P.uiErr[numId] = err;
    render();
    return;
  }
  void respondUi(numId, { values }, ch);
}

async function respondUi(msgId, payload, chOverride = null) {
  const ch = chOverride || P.active;
  if (!ch) return;
  const row = uiRowOf(ch, msgId);
  const key = `ui:${msgId}`;
  if (!row?.ui || row.ui_answer || P.busy[key]) return;
  delete P.uiErr[msgId];
  P.busy[key] = true;
  render();
  const page = P;
  try {
    const res = await write(key, 'channel.ui_respond', { channel_id: ch, message_id: msgId, ...payload });
    if (page !== P) return;
    delete P.uiDraft[msgId];
    delete P.uiErr[msgId];
    const tl = timelineOf(ch);
    const t = tabOf(ch);
    if (res?.target) addRows(tl, [res.target]);
    if (res?.message) {
      if (t && keep(res.message) && !tl.ids.has(res.message.id)) t.forceBottom = true;
      addRows(tl, [res.message]);
    }
    if (res.execution?.mode === 'executed' && res.execution.cmd.startsWith('ui.version_')) {
      const before = P.uiState;
      cmd('ui.version_list').then(latest => {
        if (page !== P || P.uiState !== before) return;
        applyUiState(latest);
        render();
      }, ignore);
    }
  } catch (error) {
    if (error instanceof SessionEnded || page !== P) return;
    const detail = error.detail;
    if (error.code === 'CONFLICT') {
      P.uiErr[msgId] = detail === '草稿已变更，请刷新后重新确认。' ? detail : '该交互块已作答';
      cmd('history.get', { id: msgId }).then(latest => {
        if (page !== P || !latest?.ui_answer) return;
        addRows(timelineOf(ch), [latest]);
        delete P.uiErr[msgId];
        render();
      }, ignore);
    } else if (error.code === 'NOT_FOUND') {
      P.uiErr[msgId] = '操作目标已不存在，请刷新后重新确认。';
    } else if (error.code === 'FORBIDDEN') {
      P.uiErr[msgId] = '当前账号无法执行此操作。';
    } else if (error.code === 'INVALID_ARGUMENTS') {
      P.uiErr[msgId] = '无法提交，请检查所选操作或表单内容。';
    } else {
      P.uiErr[msgId] = '提交失败，请重试。';
    }
  } finally {
    if (page === P) {
      delete P.busy[key];
      render();
    }
  }
}

async function controlAgents(mode, ch = P.active) {
  const page = P, key = `${mode === 'emergency' ? 'emergency' : 'control'}:${ch}`;
  delete P.runMsg[ch];
  const pending = mode ? write(key, 'agent.interrupt', { channel: ch, mode }) : write(key, 'agent.resume', { channel: ch });
  render();
  try {
    const result = await pending;
    if (page !== P) return;
    if (result?.waiting > 0) {
      P.runMsg[ch] = '还在停止，请稍后再试。';
    }
  } catch (error) {
    if (gone(error, page)) return;
    console.error(error);
    P.runMsg[ch] = mode ? '无法停止，请重试。' : '无法继续，请重试。';
  }
  await refreshAgents({ channel: ch });

}

function go({ dataset: d }) {
  const nextSet = d.view === 'settings' && d.set ? normalizeSet(d.set) : null;
  const switching = P.view !== d.view
    || (nextSet && P.set !== nextSet)
    || (d.view === 'project-settings' && (d.pid ?? P.projectId) !== P.psProject);
  if (switching) { clearComposing(); closeMentionPop(); P.msgMenu = null; }
  if (d.view !== 'channel') { CAP?.cancel(); closeMentionPop(); P.msgMenu = null; }
  BROWSERS.close();
  ACTIVITY.dismissMenu();
  if (d.view === 'schedules' && d.pid && projectOf(d.pid)) {
    P.projectId = d.pid;
    if (d.sid) {
      const schedState = state('schedules', () => ({ selected: {}, expandedRuns: new Set(), busy: false, error: '' }));
      schedState.selected[d.pid] = d.sid;
    }
  }
  if (d.view === 'project-settings') {
    const pid = d.pid ?? P.projectId;
    // 换项目时回到“频道”，资源与记录筛选恢复默认（ui.md 第 2.3 节）。
    if (pid !== P.psProject) {
      delete P.st.project;
      if (pid) delete P.data[`projectAssets:${pid}`];
    }
    P.psProject = pid;
    if (!isOwner(P)) {
      if (P.st.project) P.st.project.tab = 'skill';
      else P.psTab = 'skill';
    } else if (d.tab && ['ch', 'app', 'skill', 'res', 'role', 'rec'].includes(d.tab)) {
      if (P.st.project) P.st.project.tab = d.tab;
      else P.psTab = d.tab;
    } else {
      P.psTab = null;
    }
    if (P.view !== 'project-settings') P.back = P.view;
  }
  if (d.view === 'channel' && !P.active) {
    const first = defaultChannelOf(P.projectId) ?? channelsOf(P.projectId)[0];
    if (first) openTab(first.id);
  } else if (d.view === 'channel' && P.active && P.view !== 'channel') {
    if (!P.starting) refreshAgents({ channel: P.active });
    void loadChannelCanvases(P.active);
    if (P.projectId) void loadProjectPinnedCanvases(P.projectId);
  }
  if (P.st.config && (P.view === 'settings' && P.set === 'roles' || nextSet === 'roles')) P.st.config.workerDraft = null;
  if (P.st.credentials && (d.view !== 'settings' || (nextSet && nextSet !== 'credentials'))) {
    Object.assign(P.st.credentials, { revealed: null, revealBusy: false, revealErr: '', revealSeq: (P.st.credentials.revealSeq ?? 0) + 1 });
  }
  P.view = d.view; P.drawer = false; P.projPanel = false; P.navOpen = false; P.confirm = null;
  closeStaleChannelSettings(P.view === 'channel' ? P.active : null);
  if (d.view === 'approvals') {
    P.apprTab = d.tab ?? P.apprTab;
    P.apprDetail = false;
    if (!P.starting) {
      refreshApprovals();
      refreshRules();
    }
  }
  if (nextSet) P.set = nextSet;
  if (d.view === 'custom-view') {
    P.viewId = d.viewId || d.id || null;
    const vSpec = visibleCustomViews().find(v => v.id === P.viewId);
    if (vSpec?.data_sources?.length) ensureOwnerSources(`view:${vSpec.id}`, vSpec.data_sources);
  }
  const keys = KEYS[d.view === 'settings' ? P.set : d.view] ?? [];
  refresh(...(typeof keys === 'function' ? keys() : keys));
  bumpUiRev();
}
const gone = (error, page) => error instanceof SessionEnded || page !== P;
const state = (name, init) => (P.st[name] ??= init());

const ACT = {
    'attachment-pick': () => { $('#attachment-picker')?.click(); return false; },
    'run-shot': () => { if (CAP?.screenshotting?.()) CAP.cancel(); else if (P.active && tabOf(P.active)) CAP.screenshot(captureOpts(P.active)); return false; },
    'run-record': () => { if (P.active && tabOf(P.active)) CAP.record(captureOpts(P.active)); return false; },
    'run-record-stop': () => { CAP.stop(); return false; },
    'attachment-remove': el => {
      const t = tabOf(P.active);
      t.attachments.splice(Number(el.dataset.index), 1);
      t.uploadError = '';
    },
    'asset-preview': el => { P.preview = { ...el.dataset }; S.focus = '#asset-close'; },
    'asset-close': () => { P.preview = null; },
    'asset-zoom': el => {
      if (!P.preview) return false;
      P.preview.zoom = !P.preview.zoom;
      const btn = el?.classList?.contains?.('asset-full') ? el : $('.asset-full');
      if (btn && btn.classList?.toggle && btn.setAttribute) {
        btn.classList.toggle('is-zoomed', Boolean(P.preview.zoom));
        btn.setAttribute('aria-pressed', String(Boolean(P.preview.zoom)));
        return false;
      }
    },
  login: (el, e) => { e?.preventDefault?.(); if (!S.login.busy) login(); return false; },
  'proj-panel': () => { P.projPanel = !P.projPanel; if (!P.projPanel) S.focus = '#proj-btn'; },
  proj: el => switchProject(el.dataset.id),
  open: el => { openTab(el.dataset.id); P.sheet = null; },
  'tab-close': el => closeTab(el.dataset.id),
  drawer: () => { P.drawer = !P.drawer; },
  side: () => { P.sideCollapsed = !P.sideCollapsed; P.projPanel = false; S.focus = P.sideCollapsed ? '#side-open' : '#side-close'; },
  go,
  send: () => { send(); return false; },
  'msg-menu': el => {
    const cid = el.dataset.cid || P.active;
    const id = Number(el.dataset.id);
    if (!cid || !(id > 0)) return false;
    if (P.msgMenu && P.msgMenu.ch === cid && P.msgMenu.id === id) {
      P.msgMenu = null;
      S.focus = `#msg-more-${id}`;
      S.keepScroll = true;
      return;
    }
    P.msgMenu = { ch: cid, id };
    S.focus = '#msg-menu [role="menuitem"]';
    S.keepScroll = true;
  },
  'copy-msg': el => {
    const cid = el.dataset.cid || P.active;
    const id = Number(el.dataset.id);
    P.msgMenu = null;
    clearOpenMessageActions();
    const row = cid && id > 0 ? uiRowOf(cid, id) : null;
    const text = copyableTextOf(row);
    if (!text) { render(); return false; }
    const page = P;
    void copyText(text).then(ok => {
      if (page !== P) return;
      showToast(ok ? '已复制' : '复制失败', 2400);
      render();
    });
    render();
    return false;
  },
  'reply-msg': el => {
    const cid = el.dataset.cid || P.active;
    const id = Number(el.dataset.id);
    P.msgMenu = null;
    clearOpenMessageActions();
    if (!cid || !(id > 0) || isArchivedChannel(channelOf(cid))) return;
    const row = uiRowOf(cid, id);
    if (!row || row.recalled_at) return;
    const t = tabOf(cid);
    if (!t) return;
    t.replyTo = {
      id: row.id,
      senderName: senderNameOf(row),
      body: replySnippetOf(row.body),
      hasAttachments: Array.isArray(row.attachments) && row.attachments.length > 0,
      origin: row.origin,
    };
    if (P.active === cid) S.focus = '#composer';
  },
  'cancel-reply': el => {
    const cid = el.dataset.cid || P.active;
    const t = cid ? tabOf(cid) : null;
    if (!t || !t.replyTo) return false;
    t.replyTo = null;
    if (P.active === cid) S.focus = '#composer';
  },
  'jump-msg': el => {
    const id = Number(el.dataset.id);
    if (id > 0) flashMessage(id);
    return false;
  },
  'recall-msg': el => {
    const cid = el.dataset.cid || P.active;
    const id = Number(el.dataset.id);
    P.msgMenu = null;
    clearOpenMessageActions();
    if (!cid || !(id > 0) || P.recallingIds.has(id)) { render(); return false; }
    void recallMessage(cid, id);
    return false;
  },
  'reedit-msg': el => {
    const cid = el.dataset.cid || P.active;
    const id = Number(el.dataset.id);
    if (!cid || !(id > 0) || isArchivedChannel(channelOf(cid))) return false;
    const saved = P.recalledDrafts.get(id);
    if (!saved) return false;
    const t = tabOf(cid);
    if (!t) return false;
    if (saved.body) {
      if (!t.draft || !t.draft.trim()) {
        t.draft = saved.body;
      } else if (t.draft !== saved.body) {
        t.draft = `${t.draft}\n${saved.body}`;
      }
    }
    if (Array.isArray(saved.attachments) && saved.attachments.length) {
      t.attachments ??= [];
      for (const a of saved.attachments) {
        if (!a?.ref || t.attachments.some(item => item.ref === a.ref)) continue;
        t.attachments.push({ ref: a.ref, name: a.name, size: a.size, kind: a.kind, pending: false });
      }
    }
    closeMentionPop();
    if (P.active === cid) S.focus = '#composer';
    render();
    if (P.active === cid) {
      const ta = $('#composer');
      if (ta) {
        if (ta.value !== t.draft) ta.value = t.draft;
        ta.focus?.();
        try { ta.setSelectionRange?.(ta.value.length, ta.value.length); } catch { /* ignore */ }
        updateComposer(ta, false, cid);
      }
    }
    return false;
  },
  'genui-action': (el, e) => {
    if (e && e.isTrusted === false) return false;
    const rawMsg = el.dataset.msg || '';
    if (rawMsg.startsWith('view-') || rawMsg.startsWith('widget-')) {
      handleSandboxIntent({ kind: 'confirm', action_id: el.dataset.action, label: el.textContent?.trim() || el.dataset.action, value: el.dataset.action });
      return false;
    }
    void respondUi(Number(rawMsg), { action_id: el.dataset.action });
    return false;
  },
  'genui-submit': (el, e) => {
    if (e && e.isTrusted === false) return false;
    const rawMsg = el.dataset.msg || '';
    submitUiForm(rawMsg.startsWith('view-') || rawMsg.startsWith('widget-') ? rawMsg : Number(rawMsg), el);
    return false;
  },
  'ui-degrade-retry': (_el, e) => {
    if (e?.isTrusted === false) return false;
    P.uiDegraded = false;
    applyUiState(P.uiState);
  },
  'cview-tab': el => {
    if (el.dataset.tabKey && el.dataset.tabId) P.cviewState.tabs[el.dataset.tabKey] = el.dataset.tabId;
  },
  'cview-retry': () => {
    const vSpec = visibleCustomViews().find(v => v.id === P.viewId);
    if (vSpec?.data_sources?.length) ensureOwnerSources(`view:${vSpec.id}`, vSpec.data_sources, { force: true });
  },
  'cview-action': el => {
    if (el.dataset.actionType === 'apply_preset') {
      const presetId = el.dataset.presetReset === 'true' ? null : (el.dataset.presetId || null);
      void applyUiPreset(presetId);
      return false;
    }
    const target = el.dataset.actionTargetChannel
      ? { channel: el.dataset.actionTargetChannel }
      : (el.dataset.actionTarget || undefined);
    void handleSandboxIntent({
      kind: 'confirm',
      label: el.dataset.actionLabel,
      value: el.dataset.actionValue,
      action_id: el.dataset.actionId,
      ...(target !== undefined ? { target } : {}),
    });
    return false;
  },
  'ui-action-err-dismiss': () => {
    P.uiActionErr = '';
  },
  'run-pause': () => { controlAgents('main'); return false; },
  'run-resume': () => { controlAgents(); return false; },
  'run-emergency': () => { controlAgents('emergency'); return false; },
  'run-provider-settings': () => { if (P.modal?.busy) return false; closeModal(); go({ dataset: { view: 'settings', set: 'providers' } }); },
  'run-retry': () => { refreshAgents({ channel: P.active }); return false; },
  'tl-retry': () => { const tl = timelineOf(P.active); tl.failed = false; loadTimeline(P.active); },
  'tl-older-retry': () => { const tl = timelineOf(P.active); tl.olderFailed = false; loadOlder(P.active); return false; },
  'appr-retry': () => { P.apprFailed = false; refreshApprovals(); },
  'rules-retry': () => { P.rulesFailed = false; refreshRules(); },
  retry: () => { P.failed = false; loadPage(); },
  newch: el => {
    const pid = el?.dataset?.pid || P.projectId;
    if (!canCreateChannel(pid)) {
      openRequestGrantModal({ cmd: 'channel.create', project: pid }, el);
      return;
    }
    openModal({ kind: 'newch', pid }, el);
  },
  'request-grant-ok': () => { void submitRequestGrant(); return false; },
  'toast-dismiss': () => { clearTimeout(P.toastTimer); P.toastTimer = null; P.toast = ''; },
  'ch-pin': el => {
    const id = el.dataset.id, c = channelOf(id), page = P;
    if (!c || isArchivedChannel(c) || P.busy[`ch-pin:${id}`]) return false;
    const nextPinned = !isPinnedChannel(c);
    void write(`ch-pin:${id}`, 'channel.update', { id, pinned: nextPinned }).then(updated => {
      if (page !== P) return;
      applyChannelUpdate(updated);
      render();
    }, error => {
      if (gone(error, page)) return;
      console.error('channel.update', error.code);
      render();
    });
    S.focus = `[data-act="ch-pin"][data-id="${CSS.escape(id)}"]`;
    render();
    return false;
  },
  'ch-unarchive': el => {
    const id = el.dataset.id, c = channelOf(id), page = P;
    if (!c || !isArchivedChannel(c) || P.busy[`ch-arch:${id}`]) return false;
    void write(`ch-arch:${id}`, 'channel.unarchive', { id }).then(updated => {
      if (page !== P) return;
      applyChannelUpdate(updated);
      render();
    }, error => {
      if (gone(error, page)) return;
      console.error('channel.unarchive', error.code);
      render();
    });
    render();
    return false;
  },
  'newch-ok': () => { createChannel(); return false; },
  'modal-close': () => { if (P.modal?.busy) return false; closeModal(); },
  // 填过内容或提交中时点遮罩不关闭。
  scrim: (el, e) => {
    if (e.target !== el || P.modal?.busy) return false;
    readModal();
    if (draftOf(P.modal) !== P.modal.clean) return false;
    closeModal();
  },
  'data-retry': () => { refresh(...Object.keys(P.data).filter(k => P.data[k].failed)); },
  'confirm-cancel': () => { if (P.confirm) S.focus = P.confirm.ret ?? `#rule-revoke-${P.confirm.id}`; P.confirm = null; },
  'set-nav': () => { P.navOpen = !P.navOpen; S.focus = P.navOpen ? '#settings-nav-list [aria-current="page"]' : '#settings-nav-btn'; },
  'alert-open': el => {
    P.alertErr = '';
    openModal({ kind: 'alerts' }, el);
    refreshAlerts();
  },
  'alert-dismiss': () => { dismissAlerts(); return false; },
  'alert-dismiss-item': el => { dismissPausedAlert(el.dataset.key); return false; },
  'alert-dismiss-all': () => { dismissAlerts({ closeOnSuccess: true }); return false; },
  'alert-go-channel': el => {
    const ch = el.dataset.ch;
    closeModal();
    if (ch && channelOf(ch)) openTab(ch);
  },
  'worker-stop-ask': el => {
    const addr = el.dataset.addr;
    const ch = el.dataset.ch || el.dataset.channel;
    const scope = el.dataset.scope || 'activity';
    if (!addr || P.stoppingWorkers.has(addr)) return false;
    delete P.workerStopErr[addr];
    P.confirm = { kind: 'worker-stop', addr, ch, scope, ret: el.id ? `#${el.id}` : null };
    S.focus = '.inline-ask .danger-solid';
  },
  'worker-stop-ok': el => {
    const addr = el.dataset.addr;
    const ch = el.dataset.ch || el.dataset.channel;
    if (P.confirm?.kind === 'worker-stop' && P.confirm.addr === addr) P.confirm = null;
    stopWorker(addr, ch);
    return false;
  },
  'worker-stop-retry': el => {
    const addr = el.dataset.addr;
    const ch = el.dataset.ch || el.dataset.channel;
    if (P.confirm?.kind === 'worker-stop' && P.confirm.addr === addr) P.confirm = null;
    stopWorker(addr, ch);
    return false;
  },
  theme: el => { S.theme = el.dataset.v; prefs.set('theme', S.theme); syncTheme(); },
  'chat-compact': () => {
    const activeEligible = isDockEligibleChannel(channelOf(P.active)) ? P.active : null;
    const channel = activeEligible || dockChannel();
    P.copilotActive = true;
    P.dockChannelId = channel || null;
    copilotDock?.setMode?.('dock');
    syncCopilotDock();
    sendUiState();
  },
  'canvas-menu': () => { P.canvasMenuOpen = !P.canvasMenuOpen; },
  'canvas-open': openCanvasFromEl,
  'pinned-canvas-open': openCanvasFromEl,
  'canvas-pin': el => {
    const id = el.dataset.canvasId || P.canvasStage?.id;
    const curPinned = el.dataset.pinned === '1' || Boolean(P.canvasStage?.data?.pinned);
    if (id) void toggleCanvasPin(id, !curPinned);
    return false;
  },
  'canvas-fix': el => {
    const id = el.dataset.canvasId || P.canvasStage?.id;
    const ver = Number(el.dataset.canvasVersion || P.canvasStage?.viewingVersion || 1);
    if (id) void requestCanvasFix(id, ver);
    return false;
  },
  'canvas-close': () => { closeCanvasStage(); return false; },
  'canvas-retry': () => {
    if (P.canvasStage) void fetchCanvasIntoStage(P.canvasStage.id, P.canvasStage.viewingVersion);
    return false;
  },
  'canvas-restore': el => {
    const id = el.dataset.canvasId || P.canvasStage?.id;
    const ver = Number(el.dataset.canvasVersion || P.canvasStage?.viewingVersion);
    if (id && ver) void restoreCanvasVersion(id, ver);
    return false;
  },
  'canvas-toggle-source': () => {
    if (!P.canvasStage) return false;
    P.canvasStage.showSource = !P.canvasStage.showSource;
  },
  'canvas-grants-toggle': () => {
    if (!P.canvasStage) return false;
    P.canvasStage.grantsOpen = !P.canvasStage.grantsOpen;
    if (P.canvasStage.grantsOpen) void loadCanvasGrants(P.canvasStage.id, P.canvasStage.viewingVersion);
  },
  'canvas-grant-revoke': el => {
    const grantId = el.dataset.grantId;
    if (grantId) void revokeCanvasGrant(grantId);
    return false;
  },
  'canvas-download': el => {
    const id = el.dataset.canvasId || P.canvasStage?.id;
    const ver = el.dataset.canvasVersion || P.canvasStage?.viewingVersion || '';
    if (id) triggerCanvasDownload(id, ver);
    return false;
  },
  'login-reset-theme': () => {
    C?.clearLoginTheme?.();
    S.theme = 'auto';
    prefs.set('theme', 'auto');
    syncTheme();
    return false;
  },
  logout: () => { logout(); return false; },
};

// 设置各页和项目设置（pages/）：拿到这些入口，给出各自的页面、弹窗、动作和进页面时要重读的数据。
const refreshRoles = key => refresh(...Object.keys(P.data).filter(k => k === key || k.startsWith(`${key}:`)));

const ctx = {
  floatDrawerBrowser: () => { ACTIVITY.floatTool(); render(); }, browserInstances: () => BROWSERS.instances(),
  openDrawerTool: (id, name) => ACTIVITY.openTool(id, name),
  hasProviderPause: ch => agentsOf(ch).some(a => agentState(a) === 'paused' && providerPause(a)),
  S, get P() { return P; }, cmd, revealCredential: id => api.revealCredential(id), write, submit, render, queueRender, showToast, gone, state, data, refresh, invalidateData, need, time, fmtTime, failBlock, skeleton, prefsCard,
  openModal, closeModal, readModal, failModal, openRequestGrantModal, refreshRoles, go: dataset => go({ dataset }), act: (name, el) => ACT[name](el), projectOf, channelOf, channelsOf, activeChannelsOf, isArchivedChannel, isPinnedChannel, isDefaultChannel, applyChannelUpdate, curProject, pendingList,
  addProject, openTab, deleteScope: api.deleteScope, applyDeletion, refreshAgents, refreshAlerts, refreshRules, refreshApprovals, sortProjects, pendingOf, needCall, tabOf,
  applyUiState, startUiPreview, exitUiPreview, slotWidgets, isHidden, maxUploadBytes, syncHealthLimits,
};
const APPR = approvalPages(ctx);
const BROWSERS = browsersPages(ctx);
const DRAWER_TOOLS = {
  browser: { id: 'browser', labelKey: '浏览器', icon: I.globe, wide: true, ...BROWSERS },
};
const ACTIVITY = activityPanel(ctx, DRAWER_TOOLS);
const ACCOUNTS = accountPages(ctx);
const PAGES = [APPR, ACTIVITY, BROWSERS, ACCOUNTS, userPages(ctx), systemPages(ctx, ACCOUNTS), credentialPages(ctx), ...[configPages, connectorPages, appPages, skillPages, projectPages].map(make => make(ctx)), schedulesPages(ctx, APPR.scheduleApprovals)];
const VIEWS = Object.assign({}, ...PAGES.map(p => p.views));
const MODALS = Object.assign({}, ...PAGES.map(p => p.modals ?? {}));
const KEYS = Object.assign({}, ...PAGES.map(p => p.keys ?? {}));
const ENTER = Object.assign({ 'f-chname': 'newch-ok' }, ...PAGES.map(p => p.enter ?? {}));
for (const p of PAGES) for (const [k, fn] of Object.entries(p.acts ?? {})) {
  if (ACT[k]) throw new Error(`动作重名：${k}`);
  ACT[k] = fn;
}

// ---------- 渲染 ----------
function view(timeline, { canvasStageEntering = false, settingsNavEntering = false } = {}) {
  if (P.failed) return failBlock('retry');
  if (!P.loaded) return `<div class="scroll"><div class="pad">${skeleton()}</div></div>`;
  used = new Set();
  let html;
  if (P.view === 'custom-view') {
    const vSpec = visibleCustomViews().find(v => v.id === P.viewId) ?? null;
    const ownerKey = vSpec ? `view:${vSpec.id}` : '';
    const entry = vSpec ? ensureOwnerSources(ownerKey, vSpec.data_sources ?? []) : null;
    html = C.renderViewPage(vSpec, {
      sources: entry?.data ?? {},
      state: P.cviewState,
      loading: Boolean(entry?.loading && !entry.hydrated),
      error: Boolean(entry?.error),
      sandboxUrl: buildSandboxUrl,
      onError: handleUiDegrade,
      activePresetId: activePresetId(),
    });
  } else if (P.view === 'channel' && P.canvasStage && CV) {
    const st = P.canvasStage;
    const ver = st.viewingVersion || st.data?.version || st.data?.current_version || 1;
    html = CV.renderCanvasStage(st.data, {
      viewingVersion: ver,
      showSource: Boolean(st.showSource),
      loading: Boolean(st.loading),
      error: st.error || '',
      busy: Boolean(st.busy),
      sandboxUrl: st.data ? canvasSandboxUrl(st.id, ver, 'full') : '',
      toast: st.toast || '',
      entering: Boolean(canvasStageEntering),
      liveFlash: Boolean(st.liveFlash),
      grants: st.grants ?? [],
      grantsOpen: Boolean(st.grantsOpen),
      pinned: Boolean(st.data?.pinned),
      runtimeError: st.runtimeError || '',
      readOnly: isArchivedChannel(channelOf(st.channel || P.active)),
      lang: S.lang,
    });
  } else {
    html = (P.view === 'approvals' || P.view === 'schedules') ? VIEWS[P.view]() : P.view === 'settings' ? settingsView(settingsNavEntering) : P.view === 'project-settings' ? VIEWS[P.view]() : channelView(timeline);
  }
  const stale = [...used].some(k => P.data[k].failed && P.data[k].value !== undefined);
  used = null;
  const banner = P.offline ? '<div class="offline" role="status">连接已断开，正在重连</div>'
    : stale ? '<div class="offline" role="alert">暂时无法读取最新数据 <button class="btn sm" data-act="data-retry">重试</button></div>'
    : P.uiDegraded ? '<div class="offline" role="alert">已恢复默认界面 <button class="btn sm" data-act="ui-degrade-retry" data-ai-human-only="true">重试</button></div>'
    : P.uiActionErr ? `<div class="offline" role="alert"><span>${esc(P.uiActionErr)}</span> <button type="button" class="btn sm" data-act="ui-action-err-dismiss">关闭</button></div>`
    : P.toast ? `<div class="toast-banner" role="status"><span>${esc(P.toast)}</span> <button type="button" class="btn sm" data-act="toast-dismiss">关闭</button></div>` : '';
  const alertBar = alertBanner();
  return banner + alertBar + html;
}

function stopWorker(addr, ch) {
  if (!addr || P.stoppingWorkers.has(addr)) return;
  const page = P;
  delete page.workerStopErr[addr];
  page.stoppingWorkers.add(addr);
  render();
  const refreshAfter = () => {
    if (page !== P) return;
    refreshAlerts();
    if (ch) refreshAgents({ channel: ch });
    else if (P.projectId) refreshAgents({ project: P.projectId });
    refresh('desktops');
  };
  void cmd('worker.stop', { address: addr })
    .then(refreshAfter)
    .catch(error => {
      if (page !== P || error instanceof SessionEnded) return;
      page.workerStopErr[addr] = workerStopErrorText(error);
      refreshAfter();
    })
    .finally(() => {
      page.stoppingWorkers.delete(addr);
      if (page === P) render();
    });
}

function alertBanner() {
  if (!isOwner(P)) return '';
  const current = visibleAlerts(P.alerts, P.alertDismissedAt, P.alertDismissedKeys);
  if (!current || !current.count) return '';
  if (isAlertBannerDismissed(current, P.alertDismissedAt, P.alertDismissedKeys)) return '';
  const summary = alertSummary(current);
  if (!summary) return '';
  const errHtml = P.alertErr ? `<span class="sys-alert-err">${esc(P.alertErr)}</span>` : '';
  const dismissBtn = `<button class="icon sys-alert-close" id="sys-alert-dismiss" data-act="alert-dismiss" aria-label="关闭告警"${P.alertDismissingAll ? ' disabled' : ''}>${I.x}</button>`;
  return `<div class="sys-alert" id="sys-alert" role="alert"><span class="sys-alert-msg">${esc(summary)}</span>${errHtml}<div class="sys-alert-acts"><button class="btn sm" id="sys-alert-open" data-act="alert-open">查看详情</button>${dismissBtn}</div></div>`;
}

function withSideOpen(html) {
  if (!P.sideCollapsed || P.view === 'channel') return html;
  const head = '<div class="head">';
  return html.includes(head) ? html.replace(head, () => head + sideToggle(true)) : `<div class="head side-head">${sideToggle(true)}</div>${html}`;
}

function capturePanelScroll() {
  const panel = $('.panel-body');
  if (!panel) return;
  const { channel, tab, historyPages, lastRecord } = panel.dataset;
  if (tab !== 'records') {
    const state = tabOf(channel);
    if (state) (state.panelScroll ??= {})[tab] = panel.scrollTop;
    return;
  }
  const { top, bottom } = panel.getBoundingClientRect();
  const anchor = Array.from(panel.querySelectorAll('.rec')).find(row => {
    const rect = row.getBoundingClientRect();
    return rect.bottom > top && rect.top < bottom;
  });
  return {
    channel, pages: historyPages, last: lastRecord,
    hasHistoryNotice: Boolean(panel.querySelector('.tl-more')),
    top: panel.scrollTop, height: panel.scrollHeight, viewport: panel.clientHeight,
    anchor: anchor?.dataset.id, offset: anchor && anchor.getBoundingClientRect().top - top,
  };
}

function restorePanelScroll(oldRecords) {
  const panel = $('.panel-body');
  if (!panel) return;
  const { channel, tab, historyPages, lastRecord } = panel.dataset;
  if (tab !== 'records') {
    panel.scrollTop = tabOf(channel)?.panelScroll?.[tab] ?? 0;
  } else if (oldRecords?.channel !== channel || oldRecords.pages == null) {
    panel.scrollTop = Math.max(0, panel.scrollHeight - panel.clientHeight);
  } else if (oldRecords.pages !== historyPages || oldRecords.hasHistoryNotice !== Boolean(panel.querySelector('.tl-more'))) {
    const anchor = oldRecords.anchor && panel.querySelector(`.rec[data-id="${oldRecords.anchor}"]`);
    panel.scrollTop = anchor
      ? panel.scrollTop + anchor.getBoundingClientRect().top - panel.getBoundingClientRect().top - oldRecords.offset
      : oldRecords.top + panel.scrollHeight - oldRecords.height;
  } else if (lastRecord && oldRecords.last !== lastRecord && oldRecords.height - oldRecords.viewport - oldRecords.top <= 48) {
    panel.scrollTop = Math.max(0, panel.scrollHeight - panel.clientHeight);
  } else {
    panel.scrollTop = oldRecords.top;
  }
}

let pendingRender, pendingRenderBg = false, renderedTimeline, composingTarget = null, composingStartValue = null, composingDraftSeq = 0, deferredRender = false, deferredBgRender = false;
const renderedMsgIds = new Map();
function clearComposing() {
  composingTarget = null;
  composingStartValue = null;
  composingDraftSeq = 0;
  deferredRender = false;
  deferredBgRender = false;
}
function activeComposing() {
  if (!composingTarget) return null;
  if (composingTarget.isConnected === false) { clearComposing(); return null; }
  return composingTarget;
}
function isComposingEvent(e) {
  return Boolean(
    e.isComposing || e.keyCode === 229 || e.key === 'Process'
    || (activeComposing() && (!e.target || e.target === composingTarget))
  );
}
function currentPageKey() {
  return [P.view, P.set, P.apprTab].join(':');
}
function isNonChannelFormFocused() {
  if (S.phase !== 'app') return false;
  const act = document.activeElement;
  if (!act || !root?.contains?.(act)) return false;
  const tag = act.tagName?.toUpperCase?.();
  if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return false;
  if (act.id === 'composer') return false;
  return S.pageKey === currentPageKey();
}
function queueRender({ background = false } = {}) {
  if (pendingRender) {
    if (!background) pendingRenderBg = false;
    return;
  }
  pendingRenderBg = Boolean(background);
  const pending = pendingRender = {};
  requestAnimationFrame(() => {
    if (pendingRender !== pending) return;
    const isBg = pendingRenderBg;
    pendingRender = null;
    pendingRenderBg = false;
    if (isBg && isNonChannelFormFocused()) {
      deferredBgRender = true;
      return;
    }
    render();
  });
}

function replaceSiblings(keep, next, end = null) {
  while (keep.previousSibling) keep.previousSibling.remove();
  while (keep.nextSibling && keep.nextSibling !== end) keep.nextSibling.remove();
  while (next.previousSibling) keep.before(next.parentNode.firstChild);
  while (next.nextSibling) keep.after(next.parentNode.lastChild);
}

const genFrameSelector = 'iframe.cview-sandbox-frame';
const genFrameKey = ({ dataset: { sandboxOwner, sandboxId, sandboxUrl } }) => `${sandboxOwner}\0${sandboxId}\0${sandboxUrl}`;

// A detached iframe loses its browsing context, even if the same DOM node is reinserted.
function patchGenChildren(parent, children, incoming, frames, end = null) {
  const pairs = incoming.map(next => {
    const nextFrames = next.matches?.(genFrameSelector) ? [next] : next.querySelectorAll?.(genFrameSelector) ?? [];
    for (const frame of nextFrames) {
      const old = frames.get(genFrameKey(frame));
      const child = old && children.find(node => node.nodeName === next.nodeName && node.contains(old));
      if (child) return [child, next];
    }
    return [null, next];
  });
  const keep = new Set(pairs.map(([child]) => child));
  for (const child of children) if (!keep.has(child)) child.remove();
  let cursor = end;
  for (const [child, next] of pairs.reverse()) {
    if (!child) {
      parent.insertBefore(next, cursor);
      cursor = next;
      continue;
    }
    if (!child.matches(genFrameSelector)) {
      syncAttrs(child, next);
      patchGenChildren(child, [...child.childNodes], [...next.childNodes], frames);
    }
    cursor = child;
  }
}

function precedingSiblings(node) {
  const siblings = [];
  for (let prev = node.previousSibling; prev; prev = prev.previousSibling) siblings.unshift(prev);
  return siblings;
}

function patchComposerBox(oldBox, nextBox) {
  const oldAttach = oldBox.querySelector('.composer-attach'), nextAttach = nextBox.querySelector('.composer-attach');
  if (oldAttach && nextAttach) {
    oldAttach.className = nextAttach.className;
    const label = nextAttach.getAttribute('aria-label');
    if (label != null) oldAttach.setAttribute('aria-label', label);
  }
  const oldTa = oldBox.querySelector('#composer'), nextTa = nextBox.querySelector('#composer');
  if (oldTa && nextTa) {
    for (const attr of ['placeholder', 'aria-label', 'data-cid']) {
      const val = nextTa.getAttribute(attr);
      if (val != null && oldTa.getAttribute(attr) !== val) oldTa.setAttribute(attr, val);
    }
    if (oldTa.value !== nextTa.value) oldTa.value = nextTa.value;
  }
  const oldBtn = oldBox.querySelector('[data-act="send"]'), nextBtn = nextBox.querySelector('[data-act="send"]');
  if (oldBtn && nextBtn) {
    oldBtn.disabled = nextBtn.disabled;
    if (oldBtn.textContent !== nextBtn.textContent) oldBtn.textContent = nextBtn.textContent;
  }
}

// 时间线增量更新：按消息 ID 复用未变化节点（保留视频播放状态、避免旧消息重播入场），仅为本次新增消息节点挂一次 .is-new。
function recordTimelineMarks(ch, tlEl) {
  const marks = new Set();
  if (tlEl?.children) {
    for (const child of Array.from(tlEl.children)) {
      const mark = child.dataset?.mark;
      if (mark) marks.add(mark);
    }
  }
  renderedMsgIds.set(ch, marks);
}

function patchTimeline(oldScroll, nextScroll) {
  const opts = arguments[2] || null;
  const oldTl = oldScroll.firstElementChild, nextTl = nextScroll.firstElementChild;
  if (!oldTl?.classList?.contains('tl') || !nextTl?.classList?.contains('tl')) {
    oldScroll.replaceChildren(...nextScroll.childNodes);
    return;
  }
  const prevSeen = opts?.seenMarks || null;
  const animateNew = Boolean(opts?.animateNew);
  const oldMsgs = new Map(), oldVideos = new Map(), oldCanvases = new Map();
  for (const child of Array.from(oldTl.children ?? [])) {
    const mark = child.dataset?.mark;
    if (!mark) continue;
    oldMsgs.set(mark, child);
    Array.from(child.querySelectorAll?.('video.attachment-video') ?? []).forEach((video, idx) => {
      const src = video.getAttribute('src');
      if (src) oldVideos.set(`${mark}\0${src}\0${idx}`, video);
    });
    Array.from(child.querySelectorAll?.('iframe.canvas-frame.is-inline[data-canvas-id][data-canvas-version]') ?? []).forEach((frame, idx) => {
      const cid = frame.dataset?.canvasId || frame.getAttribute?.('data-canvas-id') || '';
      const ver = frame.dataset?.canvasVersion || frame.getAttribute?.('data-canvas-version') || '';
      const src = frame.getAttribute?.('src') || '';
      if (cid && ver) oldCanvases.set(`${mark}\0${cid}\0${ver}\0${src}\0${idx}`, frame);
    });
  }
  const desired = [];
  for (const nextChild of Array.from(nextTl.children ?? [])) {
    const mark = nextChild.dataset?.mark;
    const prev = mark ? oldMsgs.get(mark) : null;
    if (prev) {
      if (mark && oldCanvases.size) {
        Array.from(nextChild.querySelectorAll?.('iframe.canvas-frame.is-inline[data-canvas-id][data-canvas-version]') ?? []).forEach((nextFrame, idx) => {
          const cid = nextFrame.dataset?.canvasId || nextFrame.getAttribute?.('data-canvas-id') || '';
          const ver = nextFrame.dataset?.canvasVersion || nextFrame.getAttribute?.('data-canvas-version') || '';
          const src = nextFrame.getAttribute?.('src') || '';
          const reused = (cid && ver) ? oldCanvases.get(`${mark}\0${cid}\0${ver}\0${src}\0${idx}`) : null;
          if (reused) {
            const h = reused.getAttribute?.('data-canvas-height');
            if (h) nextFrame.setAttribute?.('data-canvas-height', h);
            const inlineH = reused.style?.getPropertyValue?.('--canvas-inline-h');
            if (inlineH) nextFrame.style?.setProperty?.('--canvas-inline-h', inlineH);
          }
        });
      }
      const wasNew = Boolean(prev.classList?.contains?.('is-new'));
      if (wasNew) prev.classList.remove('is-new');
      const same = prev.outerHTML === nextChild.outerHTML;
      if (same) {
        if (wasNew) prev.classList.add('is-new');
        desired.push(prev);
        continue;
      }
    }
    if (mark && oldVideos.size) {
      Array.from(nextChild.querySelectorAll?.('video.attachment-video') ?? []).forEach((nextVideo, idx) => {
        const src = nextVideo.getAttribute('src');
        const reused = src ? oldVideos.get(`${mark}\0${src}\0${idx}`) : null;
        if (reused) nextVideo.replaceWith(reused);
      });
    }
    if (mark && oldCanvases.size) {
      Array.from(nextChild.querySelectorAll?.('iframe.canvas-frame.is-inline[data-canvas-id][data-canvas-version]') ?? []).forEach((nextFrame, idx) => {
        const cid = nextFrame.dataset?.canvasId || nextFrame.getAttribute?.('data-canvas-id') || '';
        const ver = nextFrame.dataset?.canvasVersion || nextFrame.getAttribute?.('data-canvas-version') || '';
        const src = nextFrame.getAttribute?.('src') || '';
        const reused = (cid && ver) ? oldCanvases.get(`${mark}\0${cid}\0${ver}\0${src}\0${idx}`) : null;
        if (reused) nextFrame.replaceWith(reused);
      });
    }
    if (animateNew && mark && prevSeen && !prevSeen.has(mark) && (nextChild.classList?.contains?.('msg') || nextChild.classList?.contains?.('notice') || nextChild.classList?.contains?.('tl-appr'))) {
      nextChild.classList.add('is-new');
      nextChild.addEventListener?.('animationend', () => nextChild.classList?.remove?.('is-new'), { once: true });
    }
    desired.push(nextChild);
  }
  const keepSet = new Set(desired);
  for (const child of Array.from(oldTl.childNodes ?? [])) {
    if (!keepSet.has(child)) child.remove();
  }
  let cursor = oldTl.firstChild;
  for (const node of desired) {
    if (node === cursor) cursor = cursor.nextSibling;
    else oldTl.insertBefore(node, cursor);
  }
  if (oldTl.attributes && nextTl.attributes) {
    for (const attr of Array.from(oldTl.attributes)) if (!nextTl.hasAttribute(attr.name)) oldTl.removeAttribute(attr.name);
    for (const { name, value } of nextTl.attributes) if (oldTl.getAttribute(name) !== value) oldTl.setAttribute(name, value);
  }
}

function render(replaceHash = false) {
  pendingRender = null;
  pendingRenderBg = false;
  deferredBgRender = false;
  const beforeHash = currentHash();
  const root = $('#root');
  const old = $('#tl-scroll');
  const prevTlKey = old ? channelKey(old.dataset.ch) : null;
  const prevTlHeight = old ? old.scrollHeight : 0;
  const prevTlTop = old ? old.scrollTop : 0;
  const prevTlDist = old ? Math.max(0, old.scrollHeight - old.scrollTop - old.clientHeight) : 0;
  if (old && renderedTimeline?.loaded) {
    const t = tabOf(old.dataset.ch);
    if (t) { t.scroll = old.scrollTop; t.atBottom = old.scrollHeight - old.scrollTop - old.clientHeight < 8; }
  }
  const act = document.activeElement;
  const keepFocus = !S.focus && act?.id ? { id: act.id, s: act.selectionStart, e: act.selectionEnd } : null;
  const tabsLeft = $('.tabs')?.scrollLeft ?? 0;
  const modalTop = $('.modal-body')?.scrollTop;
  const oldPgList = $('.modal-pg .pg-items, .app-wizard-list');
  if (P.modal?.kind === 'pg') {
    if (P.modal.resetListTop) P.modal.resetListTop = false;
    else if (oldPgList) (P.modal.listTopByTab ??= {})[oldPgList.dataset?.pgTab ?? P.modal.tab ?? 'opts'] = oldPgList.scrollTop;
  } else if (oldPgList && P.modal?.kind === 'svc' && P.modal.step) {
    P.modal.listTop = oldPgList.scrollTop;
  }
  const oldPages = $('.br-pages');
  const oldRecords = capturePanelScroll();
  const pageTop = $('.main .scroll:not(#tl-scroll)')?.scrollTop ?? 0, pageWas = S.pageKey;
  if (S.phase !== 'app') syncTheme();
  const nextLang = HTML_LANG[S.lang];
  if (document.documentElement.lang !== nextLang) document.documentElement.lang = nextLang;
  if (S.phase !== 'app') {
    if (S.phase === 'login' && activeComposing()) {
      deferredRender = true;
      return;
    }
    renderedTimeline = null;
    renderedMsgIds.clear();
    pendingNewTabIds.clear();
    prevIndicatorRects.clear();
    openCollapseKeys.clear();
    seenAlertKeys = new Set();
    modalWasOpen = false;
    sheetWasOpen = false;
    previewWasOpen = false;
    drawerWasOpen = false;
    panelWasOpen = false;
    brMenuWasOpen = false;
    brOverlayWasOpen = false;
    settingsNavWasOpen = false;
    canvasStageWasOpen = false;
    canvasMenuWasOpen = false;
    projPanelWasOpen = false;
    sideWasCollapsed = false;
    hadInitialAppRender = false;
    lastViewKey = null;
    clearComposing();
    const title = 'Octopus';
    document.title = title;
    if (S.phase === 'boot') { root.innerHTML = ''; return; }
    root.innerHTML = loginView();
    BROWSERS.after();
    L.apply(root, S.lang);
    // 密码只在内存里，渲染后写回输入框，不进页面 HTML。
    $('#login-pass').value = S.login.pass;
    if (S.focus) {
      const el = $(S.focus);
      if (el && document.activeElement !== el) el.focus();
      S.focus = null;
    } else if (keepFocus) {
      const el = document.getElementById(keepFocus.id);
      if (el && document.activeElement !== el) el.focus();
    }
    return;
  }
  // 任意输入框处于中文/日文等 IME 组字期间，延后整树/局部节点替换，避免重建输入框或祖先节点打断组字；
  // 流式输出由 patchStreamDom 直接增量写入 .tl-stream，不经过 render()。
  if (activeComposing()) {
    deferredRender = true;
    return;
  }
  renderingData = new Set();
  P.genOwners = new Set();
  const c = P.view === 'channel' && P.active ? channelOf(P.active) : null;
  const title = `Octopus · ${{ approvals: '审批', schedules: '计划', settings: '设置', 'project-settings': '管理' }[P.view] ?? (c ? `#${c.name}` : '频道')}`;
  document.title = c ? title : (L.tr(title, S.lang) ?? title);
  const panelOpen = c && P.loaded && tabOf(c.id).panel;
  const layout = panelOpen ? ACTIVITY.layout(c.id) : '';
  const timeline = c && P.loaded && !P.failed && !P.canvasStage ? timelineContent(c.id) : null;
  const preserveTimeline = old && old.parentElement?.parentElement && timeline !== null && old.dataset.ch === c.id;
  const timelineChanged = !preserveTimeline || renderedTimeline?.html !== timeline || renderedTimeline.lang !== S.lang;
  const modalClosing = !P.modal && modalWasOpen;
  const modalEntering = !!P.modal && !modalWasOpen;
  modalWasOpen = !!P.modal;
  const sheetOpen = Boolean(P.sheet && (pendingOf(P.sheet) || P.decided.has(P.sheet)));
  const sheetClosing = !sheetOpen && sheetWasOpen;
  const sheetEntering = sheetOpen && !sheetWasOpen;
  sheetWasOpen = sheetOpen;
  const previewClosing = !P.preview && previewWasOpen;
  const previewEntering = !!P.preview && !previewWasOpen;
  previewWasOpen = !!P.preview;
  const drawerClosing = !P.drawer && drawerWasOpen;
  const drawerEntering = !!P.drawer && !drawerWasOpen;
  drawerWasOpen = !!P.drawer;
  const panelClosing = !panelOpen && panelWasOpen;
  const panelEntering = !!panelOpen && !panelWasOpen;
  panelWasOpen = !!panelOpen;
  const brMenuOpen = Boolean(panelOpen && ACTIVITY.toolMenuOpen?.(c.id));
  const brMenuClosing = !brMenuOpen && brMenuWasOpen;
  const brMenuEntering = brMenuOpen && !brMenuWasOpen;
  brMenuWasOpen = brMenuOpen;
  const brOverlayOpen = Boolean(BROWSERS.overlayOpen());
  const brOverlayClosing = !brOverlayOpen && brOverlayWasOpen;
  const brOverlayEntering = brOverlayOpen && !brOverlayWasOpen;
  brOverlayWasOpen = brOverlayOpen;
  const settingsNavOpen = P.view === 'settings' && Boolean(P.navOpen);
  const settingsNavClosing = !settingsNavOpen && settingsNavWasOpen;
  const settingsNavEntering = settingsNavOpen && !settingsNavWasOpen;
  settingsNavWasOpen = settingsNavOpen;
  const sideCollapsing = Boolean(P.sideCollapsed && !sideWasCollapsed);
  const sideExpanding = Boolean(!P.sideCollapsed && sideWasCollapsed);
  sideWasCollapsed = Boolean(P.sideCollapsed);
  const canvasStageOpen = P.view === 'channel' && Boolean(P.canvasStage);
  const canvasStageEntering = canvasStageOpen && !canvasStageWasOpen;
  canvasStageWasOpen = canvasStageOpen;
  const canvasMenuOpen = P.view === 'channel' && Boolean(P.canvasMenuOpen);
  const canvasMenuClosing = !canvasMenuOpen && canvasMenuWasOpen;
  const canvasMenuEntering = canvasMenuOpen && !canvasMenuWasOpen;
  canvasMenuWasOpen = canvasMenuOpen;
  const projPanelClosing = !P.projPanel && projPanelWasOpen;
  const projPanelEntering = !!P.projPanel && !projPanelWasOpen;
  projPanelWasOpen = !!P.projPanel;
  const nextViewKey = P.view === 'settings'
    ? `settings:${P.set ?? ''}`
    : P.view === 'channel'
      ? `channel:${P.active ?? ''}:${canvasStageOpen ? 'canvas' : 'tl'}`
      : P.view === 'custom-view'
        ? `custom-view:${P.viewId ?? ''}`
        : P.view;
  if (modalClosing) spawnExitGhost($('.scrim:not(.asset-scrim):not(.sheet-scrim)'));
  if (sheetClosing) spawnExitGhost($('.sheet-scrim'));
  if (previewClosing) spawnExitGhost($('.asset-scrim'));
  if (canvasMenuClosing) spawnExitGhost($('#canvas-menu-pop'));
  if (projPanelClosing) spawnExitGhost($('#proj-panel'));
  if (panelClosing) spawnExitGhost($('.panel'));
  if (drawerClosing) {
    spawnExitGhost($('.drawer-scrim'));
    spawnExitGhost($('.app.drawer-open > .side'));
  }
  if (brMenuClosing) spawnExitGhost($('.drawer-tools .br-menu'));
  if (brOverlayClosing) spawnExitGhost($('.br-window'));
  if (settingsNavClosing) spawnExitGhost($('#settings-nav-list'));
  if (sideCollapsing && !preserveTimeline && !(typeof window !== 'undefined' && window.innerWidth <= 760)) spawnExitGhost($('#side'));
  const closingCollapses = captureClosingCollapses(root);
  // 重绘前保留存活的全幅画布 iframe，避免无关消息或 WS 事件触发沙盒重载并丢失交互状态。
  const oldCanvasFrame = !preserveTimeline ? root.querySelector?.('#canvas-stage iframe.canvas-frame.is-full') : null;
  let reusedCanvasFrame = null;
  if (oldCanvasFrame && P.view === 'channel' && P.canvasStage?.data && !P.canvasStage.showSource && !P.canvasStage.loading && !P.canvasStage.error) {
    const st = P.canvasStage;
    const targetVer = String(st.viewingVersion || st.data?.version || st.data?.current_version || 1);
    const targetSrc = canvasSandboxUrl(st.id, Number(targetVer), 'full');
    if (
      oldCanvasFrame.dataset?.canvasId === String(st.id)
      && oldCanvasFrame.dataset?.canvasVersion === targetVer
      && (!targetSrc || oldCanvasFrame.getAttribute?.('src') === targetSrc)
    ) {
      reusedCanvasFrame = oldCanvasFrame;
    }
  }
  const viewSwitching = lastViewKey !== null && nextViewKey !== lastViewKey && !preserveTimeline && !reusedCanvasFrame;
  lastViewKey = nextViewKey;
  // WebSocket 重绘不重建正在预览的同源视频/图片弹窗，保留播放进度与缩放过渡状态。
  const oldMedia = preserveTimeline && P.preview && renderedTimeline?.lang === S.lang
    ? (P.preview.kind === 'video' ? $('.asset-player') : $('.asset-full img'))
    : null;
  const keepPreview = oldMedia && oldMedia.getAttribute('src') === P.preview.url ? oldMedia.closest('.asset-scrim') : null;
  if (keepPreview && P.preview.kind !== 'video') {
    const fullBtn = keepPreview.querySelector?.('.asset-full');
    if (fullBtn) {
      fullBtn.classList?.toggle?.('is-zoomed', Boolean(P.preview.zoom));
      fullBtn.setAttribute?.('aria-pressed', String(Boolean(P.preview.zoom)));
    }
  }
  const panelHtml = panelOpen ? ACTIVITY.panel(c.id, { toolMenuEntering: brMenuEntering }) : '';
  const panelRendered = panelEntering ? panelHtml.replace('<aside class="panel"', '<aside class="panel is-entering"') : panelHtml;
  const sideLoadingInert = Boolean(P.sideCollapsed && !P.drawer);
  const html = `<div${layout} class="app${panelOpen ? ' has-panel' : ''}${P.drawer ? ' drawer-open' : ''}${P.sideCollapsed ? ' side-off' : ''}">
      ${P.loaded ? sidebar(drawerEntering, projPanelEntering, sideExpanding && !preserveTimeline) : `<aside class="side" id="side" aria-label="导航"${sideLoadingInert ? ' inert' : ''}>${sidebarBrand()}</aside>`}${P.drawer ? `<div class="drawer-scrim${drawerEntering ? ' is-entering' : ''}" data-act="drawer"></div>` : ''}
      <main class="main${viewSwitching ? ' is-switching' : ''}">${topbar(canvasMenuEntering)}${withSideOpen(view(timelineChanged ? timeline : '', { canvasStageEntering, settingsNavEntering }))}</main>${panelRendered}
    </div>${P.sheet ? APPR.sheet(sheetEntering) : ''}${BROWSERS.overlay(brOverlayEntering)}${P.modal ? modal(P.modal, modalEntering) : ''}${msgMenuPopover()}${keepPreview ? '' : lightbox(P.preview, previewEntering)}`;
  const prevWasLoaded = Boolean(renderedTimeline?.loaded);
  const genFrames = new Map(Array.from(root.querySelectorAll(genFrameSelector), frame => [genFrameKey(frame), frame]));
  if (preserveTimeline) {
    // 保留仍连接在文档里的滚动节点与聊天输入框，避免滚动条闪烁或重建 #composer 打断中文 IME 连续输入。
    const template = document.createElement('template');
    template.innerHTML = html;
    L.apply(template.content, S.lang);
    const next = $('#tl-scroll', template.content);
    const main = old.parentElement, app = main.parentElement, nextApp = next.parentElement.parentElement;
    const oldComposer = old.nextElementSibling, nextComposer = next.nextElementSibling;
    const oldBox = oldComposer?.classList?.contains('composer') ? oldComposer.querySelector('.composer-box') : null;
    const nextBox = nextComposer?.classList?.contains('composer') ? nextComposer.querySelector('.composer-box') : null;
    if (oldBox && nextBox) {
      patchGenChildren(main, precedingSiblings(old), precedingSiblings(next), genFrames, old);
      while (oldComposer.nextSibling) oldComposer.nextSibling.remove();
      replaceSiblings(oldBox, nextBox);
      patchComposerBox(oldBox, nextBox);
    } else {
      replaceSiblings(old, next);
    }
    const oldSide = app.querySelector?.('#side');
    const nextSide = nextApp.querySelector?.('#side');
    const keepSide = Boolean(oldSide && nextSide && oldSide.parentElement === app && nextSide.parentElement === nextApp && !drawerEntering);
    const oldPanel = main.nextElementSibling, nextPanel = next.parentElement.nextElementSibling;
    const keepPanel = ACTIVITY.patchRecordsPanel(oldPanel, nextPanel);
    if (keepPanel) nextPanel.remove();
    if (keepSide) {
      syncAttrs(oldSide, nextSide);
      oldSide.inert = Boolean(nextSide.hasAttribute?.('inert'));
      oldSide.replaceChildren?.(...Array.from(nextSide.childNodes ?? []));
      nextSide.remove();
      while (main.previousSibling && main.previousSibling !== oldSide) main.previousSibling.remove();
      while (main.nextSibling && main.nextSibling !== (keepPanel ? oldPanel : null)) main.nextSibling.remove();
      while (next.parentElement.previousSibling) main.before(next.parentElement.parentNode.firstChild);
      while (next.parentElement.nextSibling) main.after(next.parentElement.parentNode.lastChild);
    } else {
      replaceSiblings(main, next.parentElement, keepPanel ? oldPanel : null);
    }
    replaceSiblings(app, nextApp, keepPreview);
    syncAttrs(main, next.parentElement);
    for (const attr of Array.from(app.attributes)) if (!nextApp.hasAttribute(attr.name)) app.removeAttribute(attr.name);
    for (const { name, value } of nextApp.attributes) if (app.getAttribute(name) !== value) app.setAttribute(name, value);
    if (timelineChanged) {
      const tlState = timelineOf(c.id);
      patchTimeline(old, next, { seenMarks: renderedMsgIds.get(c.id) || null, animateNew: prevWasLoaded && Boolean(tlState.loaded) && !tlState.pendingPrepend });
      recordTimelineMarks(c.id, old.firstElementChild);
    }
  } else if (reusedCanvasFrame) {
    const oldBody = reusedCanvasFrame.parentElement;
    const oldStage = oldBody?.parentElement;
    const oldMain = oldStage?.parentElement;
    const oldApp = oldMain?.parentElement;
    const canKeepInPlace = oldApp?.parentElement === root && oldStage?.id === 'canvas-stage' && typeof document.createElement === 'function';
    if (canKeepInPlace) {
      const template = document.createElement('template');
      template.innerHTML = html;
      L.apply(template.content, S.lang);
      const nextFrame = $('#canvas-stage iframe.canvas-frame.is-full', template.content);
      const nextBody = nextFrame?.parentElement;
      const nextStage = nextBody?.parentElement;
      const nextMain = nextStage?.parentElement;
      const nextApp = nextMain?.parentElement;
      if (nextFrame && nextApp) {
        replaceSiblings(reusedCanvasFrame, nextFrame);
        syncAttrs(oldBody, nextBody);
        replaceSiblings(oldBody, nextBody);
        syncAttrs(oldStage, nextStage);
        replaceSiblings(oldStage, nextStage);
        syncAttrs(oldMain, nextMain);
        replaceSiblings(oldMain, nextMain);
        syncAttrs(oldApp, nextApp);
        replaceSiblings(oldApp, nextApp);
      } else {
        root.innerHTML = html;
        L.apply(root, S.lang);
        const nf = root.querySelector?.('#canvas-stage iframe.canvas-frame.is-full');
        if (nf) nf.replaceWith?.(reusedCanvasFrame);
      }
    } else {
      root.innerHTML = html;
      L.apply(root, S.lang);
      const nf = root.querySelector?.('#canvas-stage iframe.canvas-frame.is-full');
      if (nf) nf.replaceWith?.(reusedCanvasFrame);
    }
  } else {
    if (genFrames.size) {
      const template = document.createElement('template');
      template.innerHTML = html;
      L.apply(template.content, S.lang);
      patchGenChildren(root, [...root.childNodes], [...template.content.childNodes], genFrames);
    } else {
      root.innerHTML = html;
      L.apply(root, S.lang);
    }
    if (c && timeline !== null) {
      const scNow = $('#tl-scroll');
      if (scNow) recordTimelineMarks(c.id, scNow.firstElementChild);
    }
  }
  P.visibleData = renderingData;
  renderingData = null;
  renderedTimeline = timeline === null ? null : { html: timeline, lang: S.lang, loaded: timelineOf(c.id).loaded };
  if (P.loaded) syncHash(replaceHash || beforeHash === location.hash);
  // 页面的 CSP 不允许行内 style：图表的长度和颜色写在 data-css 里，渲染后经 CSSOM 设上。
  try { syncGenShell(); } catch { handleUiDegrade(); }
  for (const el of [root, genShell?.stage].filter(Boolean).flatMap(node => [...node.querySelectorAll('[data-css]')])) {
    for (const decl of el.dataset.css.split(';')) {
      const at = decl.indexOf(':');
      el.style.setProperty(decl.slice(0, at).trim(), decl.slice(at + 1).trim());
    }
  }
  // 密码和凭证内容只在弹窗状态里，渲染后写回输入框，不进页面 HTML。
  if (P.modal) for (const el of document.querySelectorAll('.modal [data-secret]')) el.value = P.modal.form[el.dataset.field] ?? '';
  const tabsEl = $('.tabs');
  if (tabsEl) tabsEl.scrollLeft = tabsLeft;
  S.pageKey = [P.view, P.set, P.apprTab].join(':');
  const pageScroll = $('.main .scroll:not(#tl-scroll)');
  if (pageScroll && S.pageKey === pageWas) pageScroll.scrollTop = pageTop;
  if (P.reveal && P.view === 'channel' && P.active) { document.getElementById(`tab-${P.active}`)?.parentElement.scrollIntoView({ block: 'nearest', inline: 'nearest' }); P.reveal = false; }
  composerSize($('#composer'));
  positionMsgMenu();
  restorePanelScroll(oldRecords);
  ACTIVITY.scrollHighlightedRecord($('.panel-body'));
  ACTIVITY.maybeAutoFill($('.panel-body'));
  const newPages = $('.br-pages');
  if (oldPages && newPages?.dataset.target === oldPages.dataset.target) newPages.scrollLeft = oldPages.scrollLeft;
  const modalBody = $('.modal-body');
  if (modalBody && modalTop !== undefined) modalBody.scrollTop = modalTop;
  const pgList = $('.modal-pg .pg-items, .app-wizard-list');
  if (pgList) pgList.scrollTop = P.modal?.kind === 'pg' ? (P.modal.listTopByTab?.[pgList.dataset?.pgTab ?? P.modal.tab] ?? 0) : (P.modal?.listTop ?? 0);
  const sc = $('#tl-scroll');
  if (sc) {
    const t = tabOf(sc.dataset.ch), tl = timelineOf(sc.dataset.ch);
    if (tl.loaded) {
      P.heldStreams.delete(sc.dataset.ch);
      const streamVisible = hasVisibleStream(P.streams.get(sc.dataset.ch));
      if (timelineChanged || (streamVisible && !sc.querySelector('.tl-stream')) || (!streamVisible && sc.querySelector('.tl-stream'))) {
        syncStreamNode(sc, sc.dataset.ch, { allowRemoveHeld: true });
      }
    }
    if (tl.loaded && timelineChanged) {
      const bottom = Math.max(0, sc.scrollHeight - sc.clientHeight);
      const curKey = channelKey(sc.dataset.ch);
      const sameChannel = prevTlKey !== null && prevTlKey === curKey;
      const prependKey = tl.pendingPrepend;
      const pendingTrim = tl.pendingTrim;
      tl.pendingPrepend = null;
      tl.pendingTrim = false;
      let top;
      if (prependKey && sameChannel && prependKey === curKey) {
        top = Math.max(0, Math.min(prevTlTop + (sc.scrollHeight - prevTlHeight), bottom));
      } else if (pendingTrim && sameChannel) {
        top = Math.max(0, Math.min(bottom - prevTlDist, bottom));
      } else {
        const first = t.scroll == null && $('#first-unread', sc);
        const target = first
          ? sc.scrollTop + first.getBoundingClientRect().top - sc.getBoundingClientRect().top - 16
          : t.scroll == null || t.atBottom || t.forceBottom ? bottom : t.scroll;
        top = Math.max(0, Math.min(target, bottom));
      }
      if (Math.abs(sc.scrollTop - top) > 1) sc.scrollTop = top;
      t.forceBottom = false;
      t.scroll = sc.scrollTop; t.atBottom = bottom - sc.scrollTop < 8;
    }
  }
  if (S.focus) {
    const el = $(S.focus);
    // 详情栏底部固定着操作按钮，步骤里的输入框和选项居中显示，避免被按钮区遮住。
    if (el && document.activeElement !== el) {
      if (el.closest('.appr-detail .appr-deny, .appr-detail .appr-scope')) { el.focus({ preventScroll: true }); el.scrollIntoView({ block: 'center' }); }
      else el.focus({ preventScroll: !!S.keepScroll });
    }
    S.focus = null;
  } else if (keepFocus) {
    const el = document.getElementById(keepFocus.id);
    if (el && document.activeElement !== el) { el.focus({ preventScroll: true }); if (el.setSelectionRange && keepFocus.s != null) el.setSelectionRange(keepFocus.s, keepFocus.e); }
  }
  S.keepScroll = false;
  BROWSERS.after();
  for (const owner of Object.keys(P.viewSourcesByOwner)) if (!P.genOwners.has(owner)) delete P.viewSourcesByOwner[owner];
  C?.mountSandboxes?.(root, {
    shell: genShell?.stage, version: currentSpecKey(), snapshot: buildGenSnapshot, currentVersion: currentSpecKey,
    onNavigate: dispatchGenIntent, onRuntimeError: handleUiDegrade, onIntent: handleSandboxIntent,
    allowResize: activeUiCapabilities().includes('js'),
    allowAssetBridge: activeUiCapabilities().includes('js'),
    maxAssetBytes: Math.min(maxUploadBytes(), SANDBOX_ASSET_BUFFER_CAP),
    createToken: () => rid().replaceAll('-', ''), win: window, doc: document,
  });
  canvasBridge?.syncFrames?.(root);
  syncCopilotDock();
  syncLiveControlContext();
  cursorLayer?.reposition?.();
  liveControl?.reposition?.();
  const sideEl = $('#side');
  if (sideEl) sideEl.inert = Boolean(P.sideCollapsed && !P.drawer);
  if (viewSwitching) {
    const mainEl = $('.main');
    if (mainEl?.classList?.contains?.('is-switching')) {
      const clearSwitch = () => mainEl.classList?.remove?.('is-switching');
      mainEl.addEventListener?.('animationend', clearSwitch, { once: true });
      setTimeout(clearSwitch, 260);
    }
  }
  if (pendingNewTabIds.size) {
    for (const tabEl of Array.from(root.querySelectorAll?.('.tab.is-new') ?? [])) {
      const clearNew = () => tabEl.classList?.remove?.('is-new');
      tabEl.addEventListener?.('animationend', clearNew, { once: true });
      setTimeout(clearNew, 220);
    }
    pendingNewTabIds.clear();
  }
  syncCollapses(root, closingCollapses);
  syncAlertEntrances(root);
  syncSlidingIndicators(root);
  syncIndicatorObserver(root);
  hadInitialAppRender = true;
  if (mentionPop.open) {
    if (!c || c.id !== mentionPop.channel || (c.member_count ?? 0) <= 1 || isArchivedChannel(c)) closeMentionPop();
    else if (!preserveTimeline) renderMentionPop($('#composer'));
  }
  scheduleRetryRefresh();
  requestAnimationFrame(() => { markRead(); markDockRead(); });
}

// ---------- @ 提及补全浮层（命令式更新，不触发整页 render） ----------
let mentionPop = { open: false, channel: null, start: 0, end: 0, query: '', items: [], index: 0 };

function closeMentionPop() {
  mentionPop = { open: false, channel: null, start: 0, end: 0, query: '', items: [], index: 0 };
  const pop = $('#mention-pop');
  if (pop) {
    pop.hidden = true;
    pop.innerHTML = '';
  }
  $('#composer')?.removeAttribute?.('aria-activedescendant');
}

function renderMentionPop(el) {
  const pop = $('#mention-pop');
  if (!pop || !mentionPop.open || !mentionPop.items.length) {
    if (pop) { pop.hidden = true; pop.innerHTML = ''; }
    el?.removeAttribute?.('aria-activedescendant');
    return;
  }
  pop.innerHTML = mentionPop.items.map((item, idx) => {
    const active = idx === mentionPop.index;
    if (item.kind === 'all') {
      return `<button type="button" class="mention-item${active ? ' on' : ''}" id="mention-opt-${idx}" role="option" aria-selected="${active}" data-mention-idx="${idx}"><span class="mention-all-av" aria-hidden="true">@</span><span class="mention-meta"><span class="mention-name">所有人 (${item.count})</span></span></button>`;
    }
    if (item.kind === 'bot') {
      return `<button type="button" class="mention-item${active ? ' on' : ''}" id="mention-opt-${idx}" role="option" aria-selected="${active}" data-mention-idx="${idx}"><span class="mention-bot-av" aria-hidden="true"><img src="assets/logo-small.png" width="22" height="22" alt=""></span><span class="mention-meta"><span class="mention-name" translate="no">Bot</span></span><span class="tag mention-badge">助手</span></button>`;
    }
    return `<button type="button" class="mention-item${active ? ' on' : ''}" id="mention-opt-${idx}" role="option" aria-selected="${active}" data-mention-idx="${idx}"><span class="mention-av" aria-hidden="true" translate="no">${esc(item.initial)}</span><span class="mention-meta"><span class="mention-name" translate="no">${esc(item.displayName)}</span><span class="mention-sub" translate="no">@${esc(item.account)}</span></span>${item.role === 'owner' ? '<span class="tag mention-badge">所有者</span>' : ''}</button>`;
  }).join('');
  pop.hidden = false;
  L.apply(pop, S.lang);
  el?.setAttribute?.('aria-activedescendant', `mention-opt-${mentionPop.index}`);
  pop.querySelector?.('.mention-item.on')?.scrollIntoView?.({ block: 'nearest' });
}

function updateMentionPop(el, { composing = false } = {}) {
  if (composing) return;
  if (S.phase !== 'app' || P.view !== 'channel' || !el || el.id !== 'composer') {
    if (mentionPop.open) closeMentionPop();
    return;
  }
  const ch = el.dataset?.cid || P.active;
  const chObj = ch ? channelOf(ch) : null;
  if (!chObj || (chObj.member_count ?? 0) <= 1 || isArchivedChannel(chObj)) {
    if (mentionPop.open) closeMentionPop();
    return;
  }
  preloadChannelMembers(ch);
  const val = String(el.value ?? '');
  const caret = typeof el.selectionStart === 'number' ? el.selectionStart : val.length;
  const match = parseMentionQuery(val, caret);
  if (!match) {
    if (mentionPop.open) closeMentionPop();
    return;
  }
  const members = P.data[`channelMembers:${ch}`]?.value?.members ?? [];
  const items = mentionCandidates({
    query: match.query,
    members,
    myAccount: P.me?.account ?? '',
    triggerMode: chObj.trigger_mode,
    lang: S.lang,
  });
  if (!items.length) {
    if (mentionPop.open) closeMentionPop();
    return;
  }
  const prevKey = mentionPop.open && mentionPop.channel === ch ? mentionPop.items[mentionPop.index]?.key : null;
  const preserved = prevKey ? items.findIndex(item => item.key === prevKey) : -1;
  mentionPop = {
    open: true,
    channel: ch,
    start: match.start,
    end: match.end,
    query: match.query,
    items,
    index: preserved >= 0 ? preserved : 0,
  };
  renderMentionPop(el);
}

function moveMentionIndex(delta) {
  if (!mentionPop.open || !mentionPop.items.length) return false;
  const len = mentionPop.items.length;
  mentionPop.index = (mentionPop.index + delta + len) % len;
  const pop = $('#mention-pop');
  const opts = pop?.querySelectorAll?.('.mention-item') ?? [];
  if (opts.length === len) {
    opts.forEach((node, idx) => {
      const on = idx === mentionPop.index;
      node.classList?.toggle?.('on', on);
      node.setAttribute?.('aria-selected', String(on));
    });
    opts[mentionPop.index]?.scrollIntoView?.({ block: 'nearest' });
    $('#composer')?.setAttribute?.('aria-activedescendant', `mention-opt-${mentionPop.index}`);
  } else {
    renderMentionPop($('#composer'));
  }
  return true;
}

function pickMention(index = mentionPop.index) {
  if (!mentionPop.open) return false;
  const item = mentionPop.items[index];
  if (!item) return false;
  const el = $('#composer');
  const ch = el?.dataset?.cid || mentionPop.channel || P.active;
  const t = ch ? tabOf(ch) : null;
  if (!el || !t) {
    closeMentionPop();
    return false;
  }
  const { value, caret } = applyMentionPick(String(el.value ?? t.draft ?? ''), mentionPop.start, mentionPop.end, item.token);
  el.value = value;
  t.draft = value;
  closeMentionPop();
  try { el.focus?.(); el.setSelectionRange?.(caret, caret); } catch { /* ignore */ }
  updateComposer(el, false, ch);
  return true;
}

// ---------- 事件 ----------
const root = $('#root');
function syncInputValue(target, { composing = false, compositionEnd = false, startValue = null, startDraftSeq = 0 } = {}) {
  if (!target || target.value === undefined) return false;
  if (S.phase === 'app') {
    // The DOM and revision stay current for Copilot RPCs during the debounce window.
    P.uiRev += 1;
    clearTimeout(P.inputSyncTimer);
    P.inputSyncTimer = setTimeout(sendUiState, 180);
    if (target.dataset?.cviewSearch) {
      P.cviewState.search[target.dataset.cviewSearch] = target.value;
      return false;
    }
  }
  if (target.id === 'composer') {
    if (S.phase !== 'app') return true;
    const cid = target.dataset?.cid || P.active;
    const t = cid ? tabOf(cid) : null;
    if (!t) return true;
    if ((compositionEnd || composing) && startValue !== null && (t.draftClearSeq ?? 0) !== startDraftSeq && target.value === startValue) {
      if (compositionEnd) {
        t.draft = '';
        target.value = '';
        updateComposer(target, false, cid);
        closeMentionPop();
      }
      return true;
    }
    t.draft = target.value;
    updateComposer(target, composing, cid);
    updateMentionPop(target, { composing });
    return true;
  }
  if (target.dataset?.deny) P.deny[target.dataset.deny] = target.value;
  if (S.phase === 'app' && target.dataset?.genuiField) {
    const form = target.closest?.('[data-genui-form]');
    const rawForm = form?.dataset?.genuiForm || '';
    if (rawForm.startsWith('view-') || rawForm.startsWith('widget-')) {
      if (!['__proto__', 'constructor', 'prototype'].includes(target.dataset.genuiField)) {
        const draft = (P.cviewState.formValues[rawForm] ??= Object.create(null));
        draft[target.dataset.genuiField] = target.dataset.genuiType === 'checkbox' ? Boolean(target.checked) : target.value;
        if (P.cviewState.formErr[rawForm]) {
          delete P.cviewState.formErr[rawForm];
          form.closest?.('[data-genui-msg]')?.querySelector?.('.genui-err')?.remove?.();
        }
      }
      return true;
    }
    const msgId = Number(rawForm);
    if (msgId && !['__proto__', 'constructor', 'prototype'].includes(target.dataset.genuiField)) {
      const draft = (P.uiDraft[msgId] ??= Object.create(null));
      draft[target.dataset.genuiField] = target.dataset.genuiType === 'checkbox' ? Boolean(target.checked) : target.value;
      if (P.uiErr[msgId]) {
        delete P.uiErr[msgId];
        form.closest?.('[data-genui-msg]')?.querySelector?.('.genui-err')?.remove?.();
      }
    }
    return true;
  }
  if (S.phase === 'app' && P.modal && target.dataset?.field) {
    const k = target.dataset.field;
    P.modal.form[k] = target.value;
    if (P.modal.errs?.[k]) {
      delete P.modal.errs[k];
      clearFieldError(target, k);
    }
  }
  return false;
}
function finishComposition(e) {
  if (!composingTarget) return;
  if (e && e.type !== 'compositionend' && e.target !== composingTarget) return;
  const target = composingTarget;
  const startValue = composingStartValue;
  const startDraftSeq = composingDraftSeq;
  composingTarget = null;
  composingStartValue = null;
  composingDraftSeq = 0;
  if (e?.type === 'compositionend') syncInputValue(target, { compositionEnd: true, startValue, startDraftSeq });
  if (deferredRender) {
    deferredRender = false;
    queueRender();
  }
}
function startComposition(e) {
  if (!e.target) return;
  composingTarget = e.target;
  composingStartValue = e.target.value ?? null;
  const cid = e.target.id === 'composer' ? (e.target.dataset?.cid || P.active) : null;
  composingDraftSeq = cid ? (tabOf(cid)?.draftClearSeq ?? 0) : 0;
}
root.addEventListener('compositionstart', startComposition);
root.addEventListener('compositionend', finishComposition);
root.addEventListener('focusout', e => {
  if (composingTarget && e.target === composingTarget) finishComposition(e);
  if (e.target?.id === 'composer' && mentionPop.open && !e.relatedTarget?.closest?.('.mention-pop')) {
    closeMentionPop();
  }
  if (deferredBgRender) {
    queueMicrotask(() => {
      if (deferredBgRender && !isNonChannelFormFocused()) {
        deferredBgRender = false;
        queueRender();
      }
    });
  }
});
document.addEventListener('compositionstart', e => { if (!root.contains?.(e.target)) startComposition(e); });
document.addEventListener('compositionend', e => { if (!root.contains?.(e.target)) finishComposition(e); });
document.addEventListener('focusout', e => {
  if (!root.contains?.(e.target) && composingTarget && e.target === composingTarget) finishComposition(e);
});
root.addEventListener('change', e => {
  if (e.target.id === 'attachment-picker') {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length) addAttachments(files);
  } else if (S.phase === 'app' && e.target?.dataset?.act === 'canvas-version-select' && P.canvasStage) {
    const nextVer = Number(e.target.value);
    if (nextVer > 0) {
      P.canvasStage.viewingVersion = nextVer;
      P.canvasStage.toast = '';
      void fetchCanvasIntoStage(P.canvasStage.id, nextVer);
    }
  } else if (S.phase === 'app' && e.target?.dataset?.genuiField) {
    syncInputValue(e.target);
  } else if (S.phase === 'app' && PAGES.some(p => p.onChange?.(e))) render();
});
for (const event of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) root.addEventListener(event, e => { if (ACTIVITY.resize(e)) scheduleIndicatorSync(); BROWSERS.pointer(e); });
root.addEventListener('transitionend', e => {
  if (e.propertyName === 'grid-template-columns' && e.target?.classList?.contains?.('app')) {
    scheduleIndicatorSync();
  }
});
window.addEventListener('resize', () => {
  BROWSERS.resizeWindow();
  cursorLayer?.reposition?.();
  scheduleIndicatorSync();
});
root.addEventListener('paste', e => {
  if (e.target.id !== 'composer' || !e.clipboardData?.files.length) return;
  e.preventDefault(); addAttachments(e.clipboardData.files);
});
root.addEventListener('dragover', e => {
  const box = e.target.closest('.composer, .key-drop');
  if (!box || !e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault(); box.classList.add(box.classList.contains('key-drop') ? 'is-dragging' : 'dragging');
});
root.addEventListener('dragleave', e => {
  const box = e.target.closest('.composer, .key-drop');
  if (box && !box.contains(e.relatedTarget)) box.classList.remove('dragging', 'is-dragging');
});
root.addEventListener('drop', e => {
  const box = e.target.closest('.composer, .key-drop');
  if (!box || !e.dataTransfer?.files?.length) return;
  e.preventDefault(); box.classList.remove('dragging', 'is-dragging');
  if (box.classList.contains('key-drop')) {
    if (S.phase === 'app' && PAGES.some(p => p.onDrop?.(e))) render();
  } else addAttachments(e.dataTransfer.files);
});
function handleRootClick(e) {
  if (e.target?.id === 'composer') updateMentionPop(e.target);
  const el = e.target.closest('[data-act]');
  if (!el || !ACT[el.dataset.act]) {
    if (S.phase === 'app' && !P.modal && !e.target?.closest?.('a, button, input, textarea, select, label, summary, video, audio, iframe, [data-act]')) {
      const bubble = e.target?.closest?.('.msg[data-has-actions="1"] .bubble');
      const isTouchLike = Boolean(window.matchMedia?.('(hover: none), (max-width: 760px)')?.matches || window.innerWidth <= 760);
      if (bubble && isTouchLike) {
        const msg = bubble.closest('.msg[data-has-actions="1"]');
        if (msg) {
          const wasOpen = msg.classList.contains('actions-open');
          for (const open of document.querySelectorAll('.msg.actions-open')) {
            if (open !== msg) open.classList.remove('actions-open');
          }
          msg.classList.toggle('actions-open', !wasOpen);
        }
      }
    }
    return;
  }
  if (e.isTrusted === false && (genShell || el.dataset.aiHumanOnly === 'true')) return;
  if ((el.dataset.act === 'scrim' || el.dataset.act === 'sheet-scrim' || el.classList?.contains('asset-scrim')) && e.target !== el) return;
  if (S.phase === 'app' && P.modal && !el.closest('.modal') && el.dataset.act !== 'scrim') return;
  if (ACT[el.dataset.act](el, e) !== false) render();
}
root.addEventListener('click', handleRootClick);
root.addEventListener('mousedown', e => {
  const opt = e.target?.closest?.('.mention-item[data-mention-idx]');
  if (!opt || !mentionPop.open) return;
  e.preventDefault();
  pickMention(Number(opt.dataset.mentionIdx));
});
root.addEventListener('keyup', e => {
  if (e.target?.id !== 'composer' || isComposingEvent(e)) return;
  if (['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) return;
  updateMentionPop(e.target);
});
function handleRootSubmit(e) {
  e.preventDefault();
  if (e.isTrusted === false && genShell) return;
  if (S.phase === 'login' && !S.login.busy) login();
  else if (S.phase === 'app' && e.target?.dataset?.genuiForm) {
    const rawForm = e.target.dataset.genuiForm;
    submitUiForm(rawForm.startsWith('view-') || rawForm.startsWith('widget-') ? rawForm : Number(rawForm), e.target);
  }
}
root.addEventListener('submit', handleRootSubmit);
function clearFieldError(el, key) {
  el.removeAttribute?.('aria-invalid');
  const err = el.closest?.('.field')?.querySelector?.('.field-err');
  const errId = err?.id || `e-${key}`;
  const describedBy = el.getAttribute?.('aria-describedby');
  if (describedBy) {
    const rest = describedBy.split(/\s+/).filter(id => id && id !== errId);
    if (rest.length) el.setAttribute?.('aria-describedby', rest.join(' '));
    else el.removeAttribute?.('aria-describedby');
  }
  err?.remove?.();
}

root.addEventListener('input', e => {
  const isTargetComposing = Boolean(composingTarget && composingTarget === e.target);
  const composing = Boolean(e.isComposing || isTargetComposing);
  if (e.target.id === 'lang-select' || e.target.id === 'login-lang') {
    S.lang = e.target.value; prefs.set('lang', S.lang); S.focus = `#${e.target.id}`;
    if (S.phase === 'login') S.login = { ...S.login, user: $('#login-user').value, pass: $('#login-pass').value };
    render();
    return;
  }
  if (syncInputValue(e.target, {
    composing,
    startValue: isTargetComposing ? composingStartValue : null,
    startDraftSeq: isTargetComposing ? composingDraftSeq : 0,
  })) return;
  if (S.phase === 'app' && (e.target.dataset?.cviewSearch || PAGES.some(p => p.onInput?.(e)))) {
    if (composing) deferredRender = true;
    else render();
  }
});
root.addEventListener('scroll', e => {
  if (e.target.id === 'tl-scroll') {
    if (P.msgMenu) { P.msgMenu = null; render(); }
    markRead();
    const sc = e.target, ch = sc.dataset.ch, t = tabOf(ch);
    const distFromBottom = Math.max(0, sc.scrollHeight - sc.scrollTop - sc.clientHeight);
    if (t) { t.scroll = sc.scrollTop; t.atBottom = distFromBottom < 8; }
    if (sc.scrollTop <= LOAD_OLDER_THRESHOLD) loadOlder(ch);
    else if (distFromBottom <= TRIM_BOTTOM_THRESHOLD && maybeTrimChannel(ch)) queueRender();
  } else if (e.target.id === 'activity-body') {
    ACTIVITY.onScroll(e.target);
  }
}, true);
root.addEventListener('keydown', e => {
  const id = e.target.id;
  if (id === 'composer' && mentionPop.open && !isComposingEvent(e)) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveMentionIndex(1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); moveMentionIndex(-1); return; }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickMention(); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation?.(); closeMentionPop(); return; }
  }
  if (id === 'composer' && e.key === 'Escape' && !isComposingEvent(e)) {
    const t = P.active ? tabOf(P.active) : null;
    if (t?.replyTo) {
      e.preventDefault();
      e.stopPropagation?.();
      t.replyTo = null;
      S.focus = '#composer';
      render();
      return;
    }
  }
  if (id === 'composer' && e.key === 'Enter' && !e.shiftKey && !isComposingEvent(e)) { e.preventDefault(); send(); return; }
  if (e.target?.closest?.('#msg-menu') && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
    const items = [...document.querySelectorAll('#msg-menu [role="menuitem"]:not([disabled])')];
    if (items.length) {
      e.preventDefault();
      const idx = items.indexOf(e.target);
      const next = e.key === 'Home' ? 0
        : e.key === 'End' ? items.length - 1
          : (idx + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
      items[next]?.focus?.();
    }
    return;
  }
  const enterAct = ENTER[id] ?? (e.target.dataset?.deny ? 'deny-ok' : null);
  if (enterAct && e.key === 'Enter' && !isComposingEvent(e)) { e.preventDefault(); if (ACT[enterAct]({ dataset: { id: e.target.dataset?.deny } }) !== false) render(); return; }
  // 待确认列表：上下键移动选中，宽屏右侧详情跟着切换。
  if (e.target.dataset?.apprItem && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault();
    const order = APPR.order(), i = order.findIndex(a => a.id === Number(e.target.dataset.id)) + (e.key === 'ArrowDown' ? 1 : -1);
    if (!order[i]) return;
    P.apprSel = order[i].id; S.focus = `#appr-i-${order[i].id}`;
    render();
    return;
  }
  if ((e.target.dataset?.act === 'pg-modal-tab' || e.target.dataset?.act === 'svc-detail-tab') && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
    e.preventDefault();
    const act = e.target.dataset.act;
    const order = ['opts', 'cmds', 'events'];
    const cur = act === 'svc-detail-tab' ? (P.st.apps?.detailTab ?? 'opts') : (P.modal?.tab ?? P.st.connectors?.preview?.tab ?? 'opts');
    const idx = Math.max(0, order.indexOf(cur));
    const v = e.key === 'Home' ? order[0] : e.key === 'End' ? order.at(-1) : order[(idx + (e.key === 'ArrowRight' ? 1 : order.length - 1)) % order.length];
    ACT[act]({ dataset: { v } });
    render();
    return;
  }
  const trap = P.preview ? '.asset-lightbox' : P.modal ? '.modal' : $('.sheet') ? '.sheet' : null;
  if (e.key === 'Tab' && trap) {
    const f = [...document.querySelectorAll(`${trap} :is(input, button, select, textarea, summary, a[href], [tabindex="0"]):not([disabled], [tabindex="-1"], [hidden])`)];
    if (!f.length) return;
    if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f.at(-1).focus(); }
    else if (!e.shiftKey && document.activeElement === f.at(-1)) { e.preventDefault(); f[0].focus(); }
  }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && e.target?.closest('.br-window .vnc')) return;
  if (e.key !== 'Escape' || S.phase !== 'app' || isComposingEvent(e)) return;
  if (mentionPop.open) {
    e.preventDefault();
    e.stopPropagation?.();
    closeMentionPop();
    return;
  }
  if (P.preview) { P.preview = null; render(); return; }
  if (P.msgMenu) {
    const prevId = P.msgMenu.id;
    P.msgMenu = null;
    S.focus = `#msg-more-${prevId}`;
    S.keepScroll = true;
    e.preventDefault?.();
    render();
    return;
  }
  if (P.modal?.kind === 'alerts' && P.confirm?.kind === 'worker-stop') ACT['confirm-cancel']();
  else if (P.modal) { if (P.modal.busy) return; closeModal(); }
  else if (P.navOpen) { P.navOpen = false; S.focus = '#settings-nav-btn'; }
  else if (P.sheet) APPR.closeSheet();
  else if (Object.keys(P.scope).length || Object.keys(P.deny).length) { P.scope = {}; P.deny = {}; }
  else if (PAGES.some(p => p.escape?.())) { /* 行内编辑、就地确认 */ }
  else if (P.confirm) ACT['confirm-cancel']();
  else if (P.view === 'approvals' && P.apprDetail && APPR.narrow()) ACT['appr-back']();
  else if (P.canvasMenuOpen) { P.canvasMenuOpen = false; S.focus = '#canvas-menu-btn'; }
  else if (P.canvasStage) { closeCanvasStage(); return; }
  else if (P.projPanel) { P.projPanel = false; S.focus = '#proj-btn'; }
  else if (P.drawer) P.drawer = false;
  else return;
  render();
}, true);
document.addEventListener('click', e => {
  if (S.phase !== 'app') return;
  if (mentionPop.open && !e.target?.closest?.('.composer-box')) closeMentionPop();
  if (P.msgMenu && !e.target?.closest?.('#msg-menu') && !e.target?.closest?.('[data-act="msg-menu"]')) { P.msgMenu = null; render(); }
  if (!e.target?.closest?.('.msg.actions-open') && !e.target?.closest?.('#msg-menu')) {
    for (const open of document.querySelectorAll('.msg.actions-open')) open.classList.remove('actions-open');
  }
  // 点在别的控件上焦点留在那里，否则回到项目切换按钮。
  if (P.projPanel && !e.target.closest('.project')) {
    P.projPanel = false;
    if (!e.target.closest('button, a, input, select, textarea, summary, [tabindex]')) S.focus = '#proj-btn';
    render();
  }
  if (P.navOpen && !e.target.closest('.settings-nav')) { P.navOpen = false; render(); }
  if (P.canvasMenuOpen && !e.target.closest('.canvas-menu-wrap')) { P.canvasMenuOpen = false; render(); }
  if (PAGES.some(p => p.outside?.(e))) render();
});
document.addEventListener('visibilitychange', () => { if (S.phase === 'app') { markRead(); markDockRead(); sendUiState(); } });
window.addEventListener('focus', () => { if (S.phase === 'app') sendUiState(); });
window.addEventListener('blur', () => { if (S.phase === 'app') sendUiState(); });
setInterval(() => {
  for (const el of document.querySelectorAll('[data-elapsed]')) {
    el.textContent = fmtDur(Date.now() - Number(el.dataset.since));
    L.apply(el, S.lang);
  }
}, 1000);

function hashPart(s) {
  try { return decodeURIComponent(s); } catch { return ''; }
}
function syncHash(replace = false) {
  const h = currentHash();
  if (h !== location.hash) history[replace ? 'replaceState' : 'pushState'](null, '', h || location.pathname + location.search);
}
function currentHash() {
  const enc = encodeURIComponent;
  const browserHash = BROWSERS.legacyHash();
  if (browserHash) return browserHash;
  if (P.view === 'settings') return P.set === 'providers' ? '#config' : `#${P.set}`;
  if (P.view === 'schedules') return `#schedules/${enc(P.projectId)}`;
  if (P.view === 'approvals') return P.apprTab === 'rules' ? '#rules' : '#approvals';
  if (P.view === 'project-settings') return P.psProject ? `#project-settings/${enc(P.psProject)}/${isOwner(P) ? (P.st.project?.tab ?? P.psTab ?? 'ch') : 'skill'}` : '#project-settings';
  if (P.view === 'custom-view' && P.viewId) return `#view/${enc(P.viewId)}`;
  return P.active ? `#channel/${enc(P.active)}` : '';
}
function route(hash) {
  const [view, raw = '', tab] = hash.slice(1).split('/'), id = hashPart(raw);
  const open = dataset => go({ dataset });
  const openDefault = () => {
    P.active = null;
    P.projectId = P.projects[0]?.id ?? null;
    open({ view: 'channel' });
  };
  if (view === 'view' && id) {
    open({ view: 'custom-view', viewId: id });
  } else if (view === 'browsers') {
    if (!isOwner(P)) {
      openDefault();
    } else {
      if (!P.active && P.view === 'channel') { P.projectId = P.projects[0]?.id ?? null; open({ view: 'channel' }); }
      BROWSERS.open(id, true);
    }
  } else if ((view === 'apps' || view === 'programs') && id === 'browser') {
    if (!isOwner(P)) openDefault();
    else ACT['svc-open']({ dataset: { v: id } });
  } else if (view === 'approvals' || view === 'rules') open({ view: 'approvals', tab: view === 'rules' ? 'rules' : 'pending' });
  else if (view === 'schedules' && (!raw || projectOf(id))) { if (id) P.projectId = id; open({ view }); }
  else if (view === 'settings') open({ view: 'settings', set: normalizeSet(id || 'general') });
  else if (Object.hasOwn(LEGACY_SET, view) || SETS.some(([k]) => k === view)) open({ view: 'settings', set: normalizeSet(view) });
  else if (view === 'project-settings' && (!raw || projectOf(id))) {
    const nextTab = isOwner(P) ? (['ch', 'app', 'skill', 'res', 'role', 'rec'].includes(tab) ? tab : 'ch') : 'skill';
    open({ view, pid: id || P.projects[0]?.id, tab: nextTab });
    if (isOwner(P)) ACT['ps-tab']({ dataset: { v: nextTab } });
  } else if (view === 'channel' && channelOf(id)) {
    openTab(id);
  } else if (view === 'channel-settings') {
    // 兼容历史频道设置链接：#channel-settings/<ch>[/<role|app>] 或 #channel-settings/<proj>/<ch>[/<role|app>]
    const parts = hash.slice(1).split('/').slice(1).map(hashPart);
    let target = null, csTab = 'role';
    if (channelOf(parts[0])) {
      target = parts[0];
      if (parts[1] === 'app' || parts[1] === 'role') csTab = parts[1];
    } else if (projectOf(parts[0]) && channelOf(parts[1])) {
      target = parts[1];
      if (parts[2] === 'app' || parts[2] === 'role') csTab = parts[2];
    }
    if (target) {
      openTab(target);
      ACT['run-model']({ id: 'run-model', dataset: { cid: target, tab: csTab } });
    } else {
      openDefault();
    }
  } else {
    openDefault();
  }
  closeStaleChannelSettings(P.view === 'channel' && !BROWSERS.overlayOpen() ? P.active : null);
}
window.addEventListener('hashchange', () => {
  if (S.phase !== 'app' || !P.loaded) return;
  const prev = [P.view, P.active, P.projectId, P.set, P.psProject];
  route(location.hash);
  if (prev.some((v, i) => v !== [P.view, P.active, P.projectId, P.set, P.psProject][i])) clearComposing();
  render(true);
});

// 先看会话还在不在：在就进频道，不在就显示登录页。
api.check().then(() => startApp(), error => {
  if (S.phase !== 'boot') return;
  if (!(error instanceof SessionEnded)) console.error(error);
  S.phase = 'login';
  syncTheme();
  S.focus = '#login-user';
  render();
});
