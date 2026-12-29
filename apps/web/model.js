// 界面的纯逻辑：不碰 DOM 和网络，app.js 用它们算显示内容，测试直接导入（docs/ui.md 第 2–4 节）。
// 返回的界面文字是中文原文，由 i18n.js 按当前语言替换。

export const HTML_LANG = { en: 'en', zh: 'zh-CN', ja: 'ja' };
export const NAME_MAX = 64;

// 名称规则同 daemon：去掉首尾空格、转小写、空格换成 -。
export const normName = value => value.trim().toLowerCase().replace(/\s+/g, '-');

export function channelNameError(name, siblings) {
  if (!name) return '请填写频道名称';
  if (name.length > NAME_MAX) return '频道名称最长 64 个字符';
  if (/\p{Cc}/u.test(name)) return '频道名称不能含控制字符';
  if (siblings.some(c => c.name === name)) return '已有同名频道';
  return null;
}

// octopus 是内部项目，conductor 是保留名（docs/ui.md 第 2.2 节）。
export function projectNameError(name, projects) {
  if (!name) return '请填写项目名称';
  if (name.length > NAME_MAX) return '项目名称最长 64 个字符';
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return '只能用小写字母、数字和 -，以字母或数字开头';
  if (name === 'conductor' || projects.some(p => p.name === name)) return '已有同名项目';
  return null;
}

// 登录失败的提示（docs/ui.md 第 2.1 节），不写指令、路径和状态码。
export function loginError(status, code, retryAfter) {
  if (status === 401 && code === 'LOGIN_FAILED') return '账号或密码不正确';
  if (status === 403) return '请先修改管理员密码，再登录';
  if (status === 429) {
    const s = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : 60;
    return s < 60 ? `请 ${s} 秒后再试` : `请 ${Math.ceil(s / 60)} 分钟后再试`;
  }
  return '暂时无法登录，请重试';
}

// 身份辅助：未加载页面状态（如旧单测传 {}）按 owner 兼容；页面加载后缺 user.me 默认 fail-closed 为非 owner。
export const isOwner = page => (page?.me ? page.me.role === 'owner' : !page?.loaded);
export const myCallerOf = page => (page?.me?.account ? `user:${page.me.account}` : null);
export function canCreateProject(page, nowMs = Date.now()) {
  if (isOwner(page)) return true;
  if (page?.me?.can_create_project) return true;
  const myId = page?.me?.id;
  if (!myId || !Array.isArray(page?.rules)) return false;
  return page.rules.some(r =>
    r
    && r.cmd === 'project.create'
    && r.scope === 'all'
    && r.grantee_type === 'user'
    && r.grantee_id === myId
    && (!r.expires_at || Date.parse(r.expires_at) > nowMs),
  );
}

const ASCII_BOT_MENTION_RE = /(?:^|[^a-zA-Z0-9_.-])@(?:main|octopus|bot)(?=$|[^a-zA-Z0-9_.-])/i;
const CJK_BOT_MENTION_RE = /(?:^|[^a-zA-Z0-9_.-])@(?:主控|机器人)/;
const ASCII_ALL_MENTION_RE = /(?:^|[^a-zA-Z0-9_.-])@all(?=$|[^a-zA-Z0-9_.-])/i;
const CJK_ALL_MENTION_RE = /(?:^|[^a-zA-Z0-9_.-])@(?:所有人|全員)(?=$|\s|[，。！？、；：,.!?;:)])/;
const ALL_MENTION_KEYWORDS = ["all", "所有人", "全体", "全員", "everyone"];
const BOT_MENTION_KEYWORDS = ["机器人", "bot", "octopus", "main", "主控", "助手", "ボット", "ai"];
export function detectBotMentions(body) {
  const text = String(body ?? '');
  return (ASCII_BOT_MENTION_RE.test(text) || CJK_BOT_MENTION_RE.test(text)) ? ['main'] : null;
}

export function detectMentions(body, members = []) {
  const text = String(body ?? '');
  const result = [];
  if (ASCII_ALL_MENTION_RE.test(text) || CJK_ALL_MENTION_RE.test(text)) result.push('all');
  if (detectBotMentions(text)) result.push('main');
  if (Array.isArray(members) && members.length && text.includes('@')) {
    for (const m of members) {
      if (m?.status === 'disabled') continue;
      const account = String(m?.account ?? '').trim();
      if (!account) continue;
      const names = [account];
      const display = String(m?.display_name ?? '').trim();
      if (display && display.toLowerCase() !== account.toLowerCase()) names.push(display);
      const matched = names.some(name => {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = /^[a-zA-Z0-9_.-]+$/.test(name)
          ? new RegExp(`(?:^|[^a-zA-Z0-9_.-])@${escaped}(?=$|[^a-zA-Z0-9_.-])`, 'i')
          : new RegExp(`(?:^|[^a-zA-Z0-9_.-])@${escaped}(?=$|\\s|[，。！？、；：,.!?;:)])`, 'i');
        return re.test(text);
      });
      if (matched && !result.includes(account)) result.push(account);
      if (result.length >= 20) break;
    }
  }
  return result.length ? result : null;
}

export function parseMentionQuery(value, caret) {
  const text = String(value ?? '');
  const end = typeof caret === 'number' && caret >= 0 ? Math.min(caret, text.length) : text.length;
  const before = text.slice(0, end);
  const match = /@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const query = match[1];
  const start = end - query.length - 1;
  return { start, end, query };
}

export function mentionCandidates({ query = '', members = [], myAccount = '', triggerMode = 'normal', lang = 'zh' } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  const me = String(myAccount ?? '').trim().toLowerCase();
  const otherMembers = [];
  for (const m of Array.isArray(members) ? members : []) {
    if (!m || m.status === 'disabled') continue;
    const account = String(m.account ?? '').trim();
    if (!account) continue;
    if (me && account.toLowerCase() === me) continue;
    otherMembers.push(m);
  }
  const items = [];
  if (otherMembers.length > 0 && (!q || ALL_MENTION_KEYWORDS.some(k => k.includes(q)))) {
    items.push({
      kind: 'all',
      key: 'all',
      count: otherMembers.length,
      token: lang === 'zh' ? "@所有人 " : lang === 'ja' ? "@全員 " : "@all ",
    });
  }
  if (triggerMode !== 'muted') {
    if (!q || BOT_MENTION_KEYWORDS.some(k => k.includes(q))) {
      items.push({
        kind: 'bot',
        key: 'bot',
        label: 'Bot',
        tag: '助手',
        token: '@Bot ',
      });
    }
  }
  for (const m of otherMembers) {
    const account = String(m.account ?? '').trim();
    const displayName = String(m.display_name || account).trim();
    if (q && !displayName.toLowerCase().includes(q) && !account.toLowerCase().includes(q)) continue;
    const initial = [...displayName][0]?.toUpperCase() || '?';
    items.push({
      kind: 'member',
      key: account,
      account,
      displayName,
      role: m.role ?? 'member',
      initial,
      token: `@${displayName} `,
    });
  }
  return items;
}

export function applyMentionPick(value, start, end, token) {
  const text = String(value ?? '');
  const next = `${text.slice(0, start)}${token}${text.slice(end)}`;
  return { value: next, caret: start + token.length };
}

const RESERVED_ACCOUNTS = new Set(['daemon', 'system', 'main', 'chat', 'channel', 'all', 'owner', 'member', 'bot', 'octopus']);
export function userAccountError(raw) {
  const account = String(raw ?? '').trim().toLowerCase();
  if (!account) return '请填写账号';
  if (account.length > NAME_MAX) return '账号最长 64 个字符';
  if (!/^[a-z][a-z0-9_.-]*$/.test(account) || RESERVED_ACCOUNTS.has(account)) return '账号须以小写字母开头，仅含小写字母、数字和 _.-，且不能使用保留名';
  return null;
}

// 消息表里时间线上能看到的五种：当前用户消息（me）、其他成员消息（other）、main（含历史 chat）的回复（chat）、daemon 的系统通知（notice）、已撤回消息（recalled）。
// 只进 inbox 的系统事件 channel 为空，channel.read 读不到；执行记录、Agent 之间的消息以及交互卡片作答回执（ui_answer，仅更新原卡锁定态）不上时间线。
export function timelineKind(row, myCaller = null) {
  if (!row) return null;
  if (row.event_type === 'ui_answer' || row.ui_response) return null;
  if (row.recalled_at) return 'recalled';
  if (row.kind === 'report') return row.channel ? 'notice' : null;
  if (row.kind !== 'message' || row.hops !== 0) return null;
  if (row.origin === 'user' || row.from.startsWith('user:')) {
    return !myCaller || row.from === myCaller ? 'me' : 'other';
  }
  return row.to === 'channel' ? 'chat' : null;
}
// 未读只数别人发到时间线上的（含其他人类成员、助手与系统通知），已撤回不计未读。
export const countsUnread = (row, myCaller = null) => Boolean(row && !row.recalled_at) && ['chat', 'notice', 'other'].includes(timelineKind(row, myCaller));

export function canRecallMessage(row, { myCaller, myRole, archived } = {}) {
  if (archived || !row || row.recalled_at) return false;
  if (!(Number(row.id) > 0) || row.kind !== 'message' || (row.hops ?? 0) !== 0) return false;
  if (row.origin !== 'user' && !String(row.from || '').startsWith('user:')) return false;
  if (row.event_type === 'ui_answer') return false;
  return (Boolean(myCaller) && row.from === myCaller) || myRole === 'owner';
}

// Agent 地址形如 w1.<频道 id>.local。
export const agentName = address => address.split('.')[0];
export const peerSource = (item, channelSource) => item.source?.peer ?? item.peer ?? (item.source?.kind === 'peer' ? '' : undefined) ?? (channelSource?.kind === 'peer' ? channelSource.peer ?? '' : null);
export const approvalRunner = item => peerSource(item) ?? agentName(item.from);
export function httpUrlError(value) {
  const url = /^https?:\/\/[^/?#\s\\]/i.test(value) && !/[\s\\]/.test(value) ? URL.parse(value) : null;
  if (!url) return '请输入完整的 HTTP 或 HTTPS 地址';
  if (url.username || url.password) return '地址不能包含用户名或密码';
  return null;
}

export function fmtDur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
}

export const waitMinutes = (createdAt, now) => Math.max(1, Math.floor((now - Date.parse(createdAt)) / 60000));

// 时间线里第一条未读：从末尾往前数 unread 条会计入未读的消息。
export function firstUnreadId(rows, unread, myCaller = null) {
  if (!unread) return null;
  let left = unread;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (!countsUnread(rows[i], myCaller)) continue;
    if (--left === 0) return rows[i].id;
  }
  return rows.find(r => countsUnread(r, myCaller))?.id ?? null;
}

// 不同项目的同名频道同时开着时，tab 上带项目名。
export function tabLabels(tabs) {
  const names = {};
  for (const t of tabs) names[t.name] = (names[t.name] ?? 0) + 1;
  return tabs.map(t => ({ ...t, project: names[t.name] > 1 ? t.project : null }));
}

// ---------- 确认 ----------

// 规则匹配的键：会中断 Agent 的 cmd 只按 cmd，其余按 cmd × 目标（design.md 第 7 节）。
// 只投影目标标识，不把 URL、命令参数或节点令牌给自定义视图。
export function approvalTargetLabel(target) {
  return typeof target === 'string' && /^(?!oct_[a-z0-9_-]{43}$)[a-z0-9][a-z0-9._-]{0,63}$/i.test(target) ? target : null;
}

const ruleKey = a => (a.risk === 'interrupt' ? null : a.target);

export const BUILTIN_APP_LABELS = {
  '*': '全部非敏感能力',
  artifact: '产出物',
  ui: '界面',
  canvas: '画布',
  fs: '文件',
  shell: '命令行',
  browser: '浏览器',
  fetch: '网络请求',
  schedules: '定时任务',
  schedule: '定时任务',
  desktop: '工作区环境',
  event: '项目事件',
  log: '运行日志',
  peer: '跨节点委托',
  browsers: '宿主机浏览器',
};

export const GRANT_CMD_LABELS = {
  'project.create': '创建项目',
  'channel.create': '创建频道',
  'schedule.create': '创建定时任务',
  'schedule.update': '修改定时任务',
  'schedule.delete': '删除定时任务',
  'schedule.run_now': '运行定时任务',
  'schedule.list': '查看定时任务',
  'schedule.get': '查看定时任务',
  'peer.delegate': '跨节点委托',
  'shell.exec': '执行命令行',
  'desktop.restart': '重启工作区',
  'desktop.recycle': '回收工作区',
  'fs.read': '读取文件',
  'fs.write': '写入文件',
  'fetch.get': '发起网络请求',
  'fetch.page': '抓取网页',
  'browser.open': '使用浏览器',
  'browsers.list': '查看宿主机浏览器',
};

export const scheduleActions = {
  'schedule.create': '创建计划', 'schedule.update': '修改计划', 'schedule.delete': '删除计划', 'schedule.run_now': '运行计划',
};

export function approvalTitle(a) {
  if (a.schedule_summary) return `${scheduleActions[a.cmd]} · ${a.schedule_summary.name}`;
  if (a.request_kind === 'grant') {
    const who = a.requested_by_name || a.requested_by || '成员';
    const cmdLabel = GRANT_CMD_LABELS[a.cmd];
    if (cmdLabel) return `${who} 申请${cmdLabel}权限`;
    const appKey = String(a.app ?? '').trim().toLowerCase();
    const appLabel = BUILTIN_APP_LABELS[appKey];
    if (a.cmd === '*') {
      if (appLabel) return `${who} 申请「${appLabel}」权限`;
      if (a.app) return `${who} 申请 ${a.app} 权限`;
    }
    if (a.cmd === '*:read') {
      if (appLabel) return `${who} 申请「${appLabel}」只读权限`;
      if (a.app) return `${who} 申请 ${a.app} 只读权限`;
    }
    if (appLabel) return `${who} 申请「${appLabel}」的 ${a.cmd} 权限`;
    return a.app ? `${who} 申请 ${a.app} 的 ${a.cmd} 权限` : `${who} 申请 ${a.cmd} 权限`;
  }
  const runner = approvalRunner(a) || '来访节点';
  return a.target ? `${runner} 要在 ${a.target} 上执行 ${a.cmd}` : `${runner} 要执行 ${a.cmd}`;
}

const SENSITIVE_ARG_KEY_RE = /^(?:password|passwd|pwd|pgpassword|token|(?:access|refresh|id|auth)[-_]?token|api[-_]?key|apikey|authorization|proxy-authorization|secret|client[-_]?secret|private[-_]?key|key|cookie|set-cookie|x-api-key|x-auth-token)$|(?:^|[_-])(?:password|passwd|pwd|secret|api[-_]?key|apikey)$/i;
const URL_CREDS_RE = /([a-z][a-z0-9+.-]*:\/\/)(?:[^/\s:@?#]+(?::[^/\s@?#]*)?|:[^/\s@?#]+)@/gi;
const COOKIE_HEADER_RE = /((?:^|[\s"'`?&;]|--)(?:set-)?cookie["']?\s*:\s*)([^\r\n"'`]+)/gi;
const KV_SECRET_RE = /((?:^|[\s"'`?&;,{[(]|--)(?:x-api-key|x-auth-token|proxy-authorization|set-cookie|cookie|api[-_]?key|apikey|(?:access|refresh|id|auth)[-_]?token|token|client[-_]?secret|secret|private[-_]?key|pgpassword|password|passwd|pwd|authorization)["']?\s*[:=]\s*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|(?:Bearer|Basic)[ \t]+[\w.~+/-]+=*|\[REDACTED\]|[^\s&"'`,;\]}#]+)/gi;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)([ \t]+)[\w.~+/-]+=*/gi;
const TOKEN_PREFIX_RE = /\b(?:oct_|ocn_|sk-|ghp_)[\w-]+/gi;
const PREVIEW_KEYS = ['command', 'cmd', 'sql', 'query', 'script', 'code', 'url', 'path', 'file_path', 'body', 'content', 'text', 'message', 'prompt', 'selector', 'action'];
const PREVIEW_MAX = 2000;

export function redactApprovalText(text) {
  return String(text)
    .replace(URL_CREDS_RE, '$1[REDACTED]@')
    .replace(COOKIE_HEADER_RE, '$1[REDACTED]')
    .replace(KV_SECRET_RE, (_m, key, value) => (value.startsWith('"') && value.endsWith('"') ? `${key}"[REDACTED]"`
      : value.startsWith("'") && value.endsWith("'") ? `${key}'[REDACTED]'` : `${key}[REDACTED]`))
    .replace(AUTH_SCHEME_RE, '$1$2[REDACTED]')
    .replace(TOKEN_PREFIX_RE, '[REDACTED]');
}

export function redactApprovalValue(value, depth = 0, seen = new WeakSet()) {
  if (depth > 8) return '[TRUNCATED]';
  if (typeof value === 'string') return redactApprovalText(value);
  if (value && typeof value === 'object') {
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    try {
      if (Array.isArray(value)) return value.map(item => redactApprovalValue(item, depth + 1, seen));
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = SENSITIVE_ARG_KEY_RE.test(k) ? '[REDACTED]' : redactApprovalValue(v, depth + 1, seen);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

const clipPreview = text => (text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX)}…` : text);

export function approvalPreview(a) {
  if (typeof a?.preview === 'string' && a.preview.trim()) return clipPreview(redactApprovalText(a.preview.trim()));
  const args = redactApprovalValue(a?.arguments);
  if (typeof args === 'string') return args.trim() ? clipPreview(args.trim()) : '';
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  for (const key of PREVIEW_KEYS) {
    const raw = args[key];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const text = raw.trim();
    if (key === 'url' && typeof args.method === 'string' && args.method.trim()) {
      return clipPreview(`${args.method.trim().toUpperCase()} ${text}`);
    }
    return clipPreview(text);
  }
  const entries = Object.entries(args).filter(([, v]) => v !== undefined && v !== null && v !== '');
  const filtered = entries.length > 1 && a?.target ? entries.filter(([k, v]) => !(k === 'host' && v === a.target)) : entries;
  if (!filtered.length) return '';
  return clipPreview(filtered.map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n'));
}

export function approvalReason(a) {
  if (typeof a?.reason === 'string' && a.reason.trim()) return a.reason.trim();
  if (a?.risk === 'interrupt') return '会中断正在运行的 Agent';
  if (a?.risk === 'external') return '影响外部或不可逆';
  return '';
}

// 选了某个范围后，新规则还会一并放行的其他等待中请求。
export function alsoReleased(pending, a, scope) {
  return pending.filter(o => o.id !== a.id && !o.source && o.peer == null && o.cmd === a.cmd && ruleKey(o) === ruleKey(a) && (scope === 'all' || o.project === a.project));
}

export function scopeLine(a, scope, projectName) {
  const where = scope === 'all' ? '所有项目' : ` ${projectName} `;
  return `以后在${where}里，${a.target ? `${a.target} 上的` : ''}任意 ${a.cmd} 都不再询问`;
}

// 列表顺序：当前项目在前，其余按项目列表的顺序；组内按等待时间从早到晚（ui.md 第 4 节）。
export function approvalGroups(pending, projects, current) {
  const order = [current, ...projects.map(p => p.id).filter(id => id !== current)];
  for (const a of pending) if (!order.includes(a.project)) order.push(a.project);
  return order
    .map(project => ({ project, items: pending.filter(a => a.project === project).sort((x, y) => x.created_at.localeCompare(y.created_at) || x.id - y.id) }))
    .filter(g => g.items.length);
}

export const OUTCOME = { once: '已同意这次', project: '已同意项目内', all: '已始终同意', channel: '已授权给本频道', rule: '按规则允许', deny: '已拒绝', expired: '已失效' };
// approval.decide 的选项对应的结果。
export const DECISION_OUTCOME = { once: 'once', project: 'project', all: 'all', channel: 'channel', reject: 'deny' };

export function nextStep(a, outcome) {
  if (a.request_kind === 'grant') {
    if (outcome === 'deny') return '申请已拒绝';
    if (outcome === 'expired') return '申请已失效';
    return '已授予对应权限';
  }
  const runner = approvalRunner(a) || '来访节点';
  if (outcome === 'deny') return `${runner} 收到拒绝结果，自己决定下一步`;
  if (outcome === 'expired') return `${runner} 收到请求失效的结果`;
  return `${runner} 继续执行`;
}

// approval.decide 的执行记录（user 调用，记在请求所在的频道）推出每条请求的结果：处理的那条按 decision，
// 新规则一并放行的其他请求为“按规则允许”。只认成功的记录；规则之后被撤销也不影响。
export function decisionsOf(rows) {
  const out = new Map();
  for (const row of rows) {
    if (row.kind !== 'call' || row.cmd !== 'approval.decide' || row.outcome !== 'succeeded' || !row.from.startsWith('user:')) continue;
    const id = row.arguments?.id, outcome = DECISION_OUTCOME[row.arguments?.decision];
    if (id == null || !outcome) continue;
    out.set(id, outcome);
    for (const other of row.result?.released ?? []) if (other !== id) out.set(other, 'rule');
  }
  return out;
}

// 已处理的确认请求从记下的结果推出；推不出的（按已有规则直接放行、普通调用）不是确认卡片，返回 null。
// 失效优先：已同意、等发起者重试的请求，之后可能因停止而失效。
export function callOutcome(row, decisions) {
  if (row.kind !== 'call') return null;
  if (row.outcome === 'expired') return 'expired';
  const decided = decisions.get(row.id);
  if (decided) return decided;
  if (row.outcome === 'rejected') return 'deny';
  if (row.authorization === 'once') return 'once';
  return null;
}

// RFC 4122 第 4 版 UUID，bytes 是 16 个随机字节。
export function uuid(bytes) {
  const b = [...bytes];
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.map(x => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------- 设置各页 ----------

// Agent 页和系统页的状态（ui.md 第 7.1 节）：已停止的 worker 不再运行；暂停、运行、睡眠按这个顺序判断。
export const AGENT_STATE = { running: '处理中', idle: '空闲', sleeping: '睡眠中', paused: '已暂停', recycled: '已停止' };
export function agentState(a) {
  if (a.stopped_at) return 'recycled';
  if (a.paused_report) return 'paused';
  if (a.running_since) return 'running';
  if (a.sleep_until) return 'sleeping';
  return 'idle';
}

// 项目设置“记录”的结果（ui.md 第 2.3 节）：执行记录按 outcome；还没有结果的，在等确认就是“待确认”，否则是“运行中”。系统事件没有结果。
export const RECORD_RESULT = { done: '完成', running: '运行中', pending: '待确认', fail: '失败', uncertain: '结果未知', cancelled: '已取消', rejected: '已拒绝', expired: '已失效' };
const PEER_STATES = { running: 'running', waiting_approval: 'pending', completed: 'done', failed: 'fail', cancelled: 'cancelled', uncertain: 'uncertain' };
export const peerCommand = row => ['peer.delegate', 'peer.status', 'peer.cancel'].includes(row.cmd);
export const peerResult = row => {
  let data, peer;
  if (row.kind === 'message' && row.origin === 'node') {
    try { data = JSON.parse(row.body ?? row.preview); } catch { return null; }
    if (data?.type !== 'peer.result') return null;
    peer = row.from.split('.').at(-1);
  } else if (peerCommand(row)) {
    let call = row;
    if (!call.result && row.preview) {
      try { call = JSON.parse(row.preview); } catch { return null; }
    }
    data = call?.result;
    peer = call?.arguments?.host ?? row.target;
  }
  return Object.hasOwn(PEER_STATES, data?.state) && peer ? { ...data, peer, status: PEER_STATES[data.state] } : null;
};
export function recordResult(row, pendingIds) {
  if (row.kind !== 'call') return null;
  if (peerCommand(row) && row.outcome === 'succeeded') return peerResult(row)?.status ?? null;
  if (row.outcome === null) return pendingIds.has(row.id) ? 'pending' : 'running';
  return { succeeded: 'done', failed: 'fail', uncertain: 'uncertain', rejected: 'rejected', expired: 'expired' }[row.outcome];
}
// 记录的来源只写名字：用户写“用户”，daemon 写“系统”，Agent 写角色名（w1、main）。
export const recordSource = (row, channelSource) => row.from.startsWith('user:') ? '用户' : row.from === 'daemon' ? '系统' : peerSource(row, channelSource) ?? (row.origin === 'node' ? '来访节点' : agentName(row.from));

// 凭证名称（同 daemon 的规则）：小写字母开头，不能和 Agent 地址的名称部分重名。
export function credentialNameError(name, credentials) {
  if (!name) return '请填写名称';
  if (name.length > NAME_MAX) return '名称最长 64 个字符';
  if (!/^[a-z][a-z0-9_-]*$/.test(name)) return '只能用小写字母、数字、_ 和 -，以字母开头';
  if (name === 'chat' || name === 'main' || /^w\d+$/.test(name)) return '这个名称不能用';
  if (credentials.some(c => c.name === name)) return '已有同名凭证';
  return null;
}

// 应用与连接器名称的校验。
export function appNameError(name, services, peer = false) {
  if (!name) return '请填写名称';
  if (name.length > NAME_MAX) return '名称最长 64 个字符';
  if (peer && (!/^[a-z][a-z0-9-]*$/.test(name) || name === 'local')) return '节点名称只能用小写字母、数字和连字符，以字母开头，且不能为 local';
  if (!peer && !/^[a-z][a-z0-9_]*$/.test(name)) return '只能用小写字母、数字和 _，以字母开头';
  if (services.some(s => s.name === name)) return '已有同名应用';
  return null;
}
export function connectorNameError(name, programs) {
  if (!name) return '请填写名称';
  if (name.length > NAME_MAX) return '名称最长 64 个字符';
  if (!/^[a-z][a-z0-9_]*$/.test(name)) return '只能用小写字母、数字和 _，以字母开头';
  if (programs.some(p => p.name === name)) return '已有同名连接器';
  return null;
}

// 修改密码弹窗的校验（ui.md 第 5 节），错误放在对应字段下；返回 { 字段: 提示 }。
export function passwordErrors({ pwCurrent = '', pwNew = '', pwConfirm = '' }) {
  const errs = {};
  if (!pwCurrent) errs.pwCurrent = '请填写当前密码';
  if (!pwNew) errs.pwNew = '请填写新密码';
  else if (pwNew === 'admin') errs.pwNew = '不能用默认密码';
  if (pwNew && pwConfirm !== pwNew) errs.pwConfirm = '两次输入的新密码不一致';
  return errs;
}

// 写操作参数的摘要（cyrb53，53 位）：同一参数得到同一摘要，推不回原文；只用来判断重试时参数变没变。
export function digest(text) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

// 顶部条件告警条（system.alerts）：按 (source, message) 折叠同类异常，使顶部计数与明细一致；按 latest_at 生成关闭键。
export function groupAlertErrors(errors) {
  if (!Array.isArray(errors) || !errors.length) return [];
  const byKey = new Map();
  for (const item of errors) {
    if (!item) continue;
    const source = String(item.source ?? '');
    const message = String(item.message ?? '');
    const n = Number.isInteger(item.count) && item.count > 0 ? item.count : 1;
    const key = `${source}\0${message}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.count += n;
      if (item.time && (!existing.time || Date.parse(item.time) > Date.parse(existing.time))) {
        existing.time = item.time;
        if (item.project) existing.project = item.project;
      }
      continue;
    }
    byKey.set(key, {
      time: item.time ?? '',
      source,
      message,
      count: n,
      ...(item.project ? { project: item.project } : {}),
    });
  }
  return [...byKey.values()];
}
export function isIsoTimestamp(value) {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));
}
export function maxIsoTimestamp(...values) {
  let best = '';
  let bestMs = -Infinity;
  for (const value of values) {
    if (!isIsoTimestamp(value)) continue;
    const ms = Date.parse(value);
    if (ms > bestMs) {
      bestMs = ms;
      best = value;
    }
  }
  return best;
}
export function filterAlertErrors(errors, dismissedAt) {
  if (!Array.isArray(errors) || !errors.length) return [];
  if (!isIsoTimestamp(dismissedAt)) return errors;
  const cutoff = Date.parse(dismissedAt);
  return errors.filter(item => {
    const t = item?.time;
    return !isIsoTimestamp(t) || Date.parse(t) > cutoff;
  });
}
export function visibleAlerts(alerts, dismissedAt, dismissedKeys) {
  if (!alerts) return null;
  const watermark = maxIsoTimestamp(dismissedAt, alerts.dismissed_at);
  const hidden = dismissedKeys ? (dismissedKeys instanceof Set ? dismissedKeys : new Set(dismissedKeys)) : null;
  const paused_agents = (Array.isArray(alerts.paused_agents) ? alerts.paused_agents : [])
    .filter(item => !(hidden && item?.key && hidden.has(item.key)));
  const recent_errors = filterAlertErrors(alerts.recent_errors, watermark);
  return {
    ...alerts,
    paused_agents,
    recent_errors,
    count: paused_agents.length + recent_errors.length,
    dismissed_at: watermark || alerts.dismissed_at || null,
  };
}
export function isAlertBannerDismissed(alerts, dismissedAt, dismissedKeys) {
  const visible = visibleAlerts(alerts, dismissedAt, dismissedKeys);
  return !visible || visible.count === 0;
}
const GENERIC_CLEANUP_REASON = '工作区清理未完成，请重试清理';
const CLEANUP_ERROR_REASONS = new Set([
  GENERIC_CLEANUP_REASON,
  '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理',
  '本机没有可用的 Docker，请安装并启动 Docker 后重试清理',
  'Docker 服务不可用，请确认 Docker 已运行后重试清理',
  '工作区卷不属于当前实例，请管理员检查 Docker 卷配置',
  '工作区目录权限不足，请检查目录权限或 Docker 服务后重试清理',
  '工作区清理超时或资源被占用，请稍后重试清理',
  '仍有进行中的调用未结束，请稍后重试清理',
  '未能结束正在运行的任务，请重试清理',
  '未能结束终端命令，请重试清理',
  '关闭浏览器会话失败，请重试清理',
  '清理工作区容器或目录失败，请检查 Docker 后重试清理',
  '清理工作目录失败，请重试清理',
]);

export function workerStopErrorText(error) {
  const code = error?.code;
  if (code === 'NETWORK') return '网络连接异常，请重试';
  if (code === 'FORBIDDEN') return '没有权限停止该 worker';
  if (code === 'NOT_FOUND' || code === 'INVALID_ARGUMENTS') return '未找到该 worker';
  const detail = typeof error?.detail === 'string' ? error.detail : '';
  const match = detail.match(/已停止，但[^；（）]*没有完成（([^（）]+)）/);
  if (match?.[1] && CLEANUP_ERROR_REASONS.has(match[1])) return match[1];
  if (/已停止，但.*desktop 还在/.test(detail)) return '仍有进行中的调用未结束，请稍后重试清理';
  if (/已停止，但.*没有完成/.test(detail)) return GENERIC_CLEANUP_REASON;
  return '停止失败，请重试';
}

export function resolveWorkerAlertMessages(persistedReason, retryErr) {
  const reason = typeof persistedReason === 'string' ? persistedReason.trim() : '';
  const err = typeof retryErr === 'string' ? retryErr.trim() : '';
  if (!err) return { message: reason, messageIsErr: false, extraErr: '' };
  if (!reason) return { message: '', messageIsErr: false, extraErr: err };
  if (reason === err) return { message: reason, messageIsErr: true, extraErr: '' };
  if (err === GENERIC_CLEANUP_REASON && CLEANUP_ERROR_REASONS.has(reason)) {
    return { message: reason, messageIsErr: true, extraErr: '' };
  }
  if (reason === GENERIC_CLEANUP_REASON && CLEANUP_ERROR_REASONS.has(err)) {
    return { message: err, messageIsErr: true, extraErr: '' };
  }
  return { message: reason, messageIsErr: false, extraErr: err };
}
export function alertSummary(alerts) {
  if (!alerts || !alerts.count) return '';
  const paused = alerts.paused_agents?.length ?? 0;
  const errors = groupAlertErrors(alerts.recent_errors).length;
  if (paused && errors) return `${paused} 个 Agent 已暂停 · ${errors} 条近期异常`;
  if (paused) return `${paused} 个 Agent 已暂停`;
  if (errors) return `${errors} 条近期异常`;
  return `${alerts.count} 条系统异常`;
}
export function alertDismissKey(alerts) {
  if (!alerts || !alerts.count) return '';
  return alerts.latest_at ? String(alerts.latest_at) : `count:${alerts.count}`;
}
