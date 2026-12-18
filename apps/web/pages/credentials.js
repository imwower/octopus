// 设置 · 凭证（docs/ui.md 第 5.2 节）。凭证默认掩码，管理员可按需点击查看。
import { credentialNameError, httpUrlError } from '../model.js';
import { esc, I, opt, field, statusPill, TYPE_LABEL } from '../ui.js';

const TYPES = ['token', 'password', 'key', 'headers'];
const SECRET_LABEL = { password: '密码', token: '令牌', key: '密钥' };
const REFRESH_MODE_LABEL = { oauth2: 'OAuth2', login: '账号密码登录' };
const REFRESH_CONFIG_KEYS = ['mode', 'url', 'client_id', 'scope', 'username', 'body_template', 'token_path', 'expires_in_path', 'header_name'];
const REFRESH_SECRET_MAP = { clientSecret: 'client_secret', refreshToken: 'refresh_token', loginPassword: 'password' };
const REFRESH_SECRET_LABEL = { clientSecret: 'Client Secret', refreshToken: 'Refresh Token', loginPassword: '密码' };
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const FORBIDDEN_PATH_SEGS = new Set(['__proto__', 'prototype', 'constructor']);
const AUTH_ERROR_RE = /invalid_grant|invalid_client|unauthorized_client|access_denied|\b401\b|\b403\b|被撤销|已失效|密码错误|密钥无效|无效凭据|凭据无效|刷新认证失败|请编辑更新/i;
const MASK = '••••••••';
const MAX_KEY_BYTES = 64 * 1024;
const IN_USE = '请先在引用应用中解绑或更换凭证。';
const hasUsername = type => type === 'password' || type === 'key';
const isAutoRefresh = c => Boolean(c && c.type === 'token' && c.fields?.refresh);
const isRefreshFailed = c => isAutoRefresh(c) && c.refresh_status === 'failed';
const revealKeyOf = c => (c ? `${c.id}:${c.version}:${c.refreshed_at ?? ''}` : '');

let hdrRowSeq = 0;
const makeHdrRow = (origKey = '') => ({ id: `h${++hdrRowSeq}`, origKey });
const headerRows = m => m.hdrs.map((row, i) => [m.form[`hdrK${i}`] ?? row.origKey, m.form[`hdrV${i}`] ?? '', row, i]);
const secretEyeBtn = ({ id, act, visible, label, disabled = false, extra = '' }) =>
  `<button type="button" class="icon cred-eye" id="${id}" data-act="${act}"${extra} aria-label="${visible ? `隐藏${label}` : `查看${label}`}" aria-pressed="${Boolean(visible)}"${disabled ? ' disabled' : ''}>${visible ? I.eyeOff : I.eye}</button>`;

function formatTokenExpiry(iso) {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const remain = at - Date.now();
  if (remain <= 0) return { text: '已过期', expired: true };
  if (remain >= 86400_000) {
    const d = Math.floor(remain / 86400_000);
    const h = Math.floor((remain % 86400_000) / 3600_000);
    return { text: h ? `剩余 ${d} 天 ${h} 小时` : `剩余 ${d} 天`, expired: false };
  }
  if (remain >= 3600_000) {
    const h = Math.floor(remain / 3600_000);
    const mins = Math.floor((remain % 3600_000) / 60_000);
    return { text: mins ? `剩余 ${h} 小时 ${mins} 分` : `剩余 ${h} 小时`, expired: false };
  }
  if (remain >= 60_000) return { text: `剩余 ${Math.floor(remain / 60_000)} 分钟`, expired: false };
  return { text: '剩余不足 1 分钟', expired: false };
}

function isValidDotPath(path) {
  if (!path || path.length > 256 || /[\x00-\x1f\x7f]/.test(path)) return false;
  const segs = path.split('.');
  if (!segs.length || segs.length > 16) return false;
  return segs.every(s => s && !/\s/.test(s) && !FORBIDDEN_PATH_SEGS.has(s));
}

function refreshConfigEqual(a, b) {
  return REFRESH_CONFIG_KEYS.every(k => String(a?.[k] ?? '') === String(b?.[k] ?? ''));
}

function buildRefreshDraft(m) {
  const form = m.form ?? {};
  const mode = m.refreshMode === 'login' ? 'login' : 'oauth2';
  const url = String(form.refreshUrl ?? '').trim();
  const headerName = m.injectMode === 'header' ? String(form.headerName ?? '').trim() : '';
  if (mode === 'oauth2') {
    const clientId = String(form.clientId ?? '').trim();
    const scope = String(form.scope ?? '').trim();
    return {
      mode,
      url,
      ...(clientId ? { client_id: clientId } : {}),
      ...(scope ? { scope } : {}),
      ...(headerName ? { header_name: headerName } : {}),
    };
  }
  const username = String(form.loginUsername ?? '').trim();
  const bodyTemplate = String(form.bodyTemplate ?? '').trim();
  const tokenPath = String(form.tokenPath ?? '').trim();
  const expiresInPath = String(form.expiresInPath ?? '').trim();
  return {
    mode,
    url,
    ...(username ? { username } : {}),
    ...(bodyTemplate ? { body_template: bodyTemplate } : {}),
    ...(tokenPath ? { token_path: tokenPath } : {}),
    ...(expiresInPath ? { expires_in_path: expiresInPath } : {}),
    ...(headerName ? { header_name: headerName } : {}),
  };
}

function inspectRefreshSecret(m, editing, formKey) {
  const apiKey = REFRESH_SECRET_MAP[formKey];
  const mode = m.refreshMode === 'login' ? 'login' : 'oauth2';
  const sameMode = Boolean(editing && isAutoRefresh(editing) && editing.fields.refresh.mode === mode);
  const stored = Boolean(sameMode && editing.refresh_secret_keys?.includes(apiKey));
  const cleared = Boolean(m.clearedRefreshSecrets?.[apiKey]);
  const raw = String(m.form?.[formKey] ?? '');
  const visible = Boolean(m.rsecVisible?.[formKey]);
  const dirty = Boolean(m.rsecDirty?.[formKey]);
  if (cleared && !raw) return { action: 'clear', effective: false, stored };
  const changed = !stored || (visible ? dirty && raw !== (m.revealedRefreshSecrets?.[apiKey] ?? '') : raw !== '');
  if (changed && raw) return { action: 'set', value: raw, effective: true, stored };
  return { action: 'keep', effective: stored && !cleared, stored };
}

function willChangeRefresh(m, editing) {
  if (!editing || m.type !== 'token') return false;
  const wasAuto = isAutoRefresh(editing);
  const nowAuto = Boolean(m.autoRefresh);
  if (wasAuto !== nowAuto) return true;
  if (!nowAuto) return false;
  const nextCfg = buildRefreshDraft(m);
  if (!refreshConfigEqual(nextCfg, editing.fields.refresh)) return true;
  const keys = nextCfg.mode === 'oauth2' ? ['clientSecret', 'refreshToken'] : ['loginPassword'];
  return keys.some(k => inspectRefreshSecret(m, editing, k).action !== 'keep');
}

function hasRootRefreshWarning(m, editing) {
  return Boolean(editing && editing.used_by?.length > 0 && willChangeRefresh(m, editing));
}

function serverError(error, type, autoRefresh, m) {
  if (error.code === 'EXECUTION_FAILED') {
    return error.detail ? { _raw: error.detail } : { _: '刷新验证失败，请检查刷新配置后重试。' };
  }
  if (error.code === 'CONFLICT') return { _: '凭证已变更，请重新编辑。' };
  const detail = error.code === 'INVALID_ARGUMENTS' ? String(error.detail ?? '') : '';
  if (/已有同名凭证/.test(detail)) return { name: '已有同名凭证' };
  if (autoRefresh) {
    if (/刷新地址.*用户名|密码/.test(detail)) return { refreshUrl: '刷新地址不能包含用户名或密码' };
    if (/刷新地址/.test(detail)) return { refreshUrl: '刷新地址格式不正确' };
    if (/client_id/i.test(detail)) return { clientId: '请检查 Client ID' };
    if (/scope/i.test(detail)) { if (m) m.advOpen = true; return { scope: '请检查 Scope' }; }
    if (/client_secret|refresh_token/i.test(detail)) return { clientSecret: '请检查 Client Secret 或 Refresh Token' };
    if (/用户名|username/i.test(detail)) return { loginUsername: '请检查用户名' };
    if (/密码|password/i.test(detail)) return { loginPassword: '请检查密码' };
    if (/请求头名称|保留头/.test(detail)) { if (m) m.advOpen = true; return { headerName: '请检查请求头名称' }; }
    if (/请求体模板/.test(detail)) { if (m) m.advOpen = true; return { bodyTemplate: '请求体模板必须是合法 JSON' }; }
    if (/令牌.*路径/.test(detail)) { if (m) m.advOpen = true; return { tokenPath: '令牌路径格式不正确' }; }
    if (/有效期.*路径/.test(detail)) { if (m) m.advOpen = true; return { expiresInPath: '有效期路径格式不正确' }; }
    return detail ? { _raw: detail } : { _: '无法保存，请重试。' };
  }
  if (/用户名/.test(detail)) return { username: '用户名不能含空白' };
  if (/请求头/.test(detail)) return { hdrs: '请检查请求头名称和值' };
  if (SECRET_LABEL[type] && /令牌|密码|密钥|secret/.test(detail)) return { secret: '请检查凭证内容' };
  return { _: '无法保存，请重试。' };
}

const focusOf = e => (e._ || e._raw ? '.modal .btn.primary' : e.hdrs ? '#hdr-k-new' : undefined);

export function credentialPages(ctx) {
  const st = () => ctx.state('credentials', () => ({
    q: '', type: 'all', sel: null, shownKey: '', revealed: null, revealBusy: false, revealErr: '', revealSeq: 0,
    refreshingIds: new Set(), refreshErr: {},
  }));
  const clearRevealed = () => {
    const S = st();
    Object.assign(S, { revealed: null, revealBusy: false, revealErr: '', revealSeq: (S.revealSeq ?? 0) + 1 });
  };
  const creds = () => ctx.data('credentials').value ?? [];
  const byId = id => creds().find(c => c.id === id);
  const serviceLinks = names => names.map(n => `<button class="link" data-act="svc-open" data-v="${esc(n)}"><code translate="no">${esc(n)}</code></button>`).join('');

  function credentialsSection() {
    const got = ctx.need('credentials');
    if (got.block) return got.block;
    const [list] = got.values, F = st();
    const q = F.q.trim().toLowerCase();
    const filtered = list.filter(c => (F.type === 'all' || c.type === F.type)
      && (!q || [c.name, TYPE_LABEL[c.type], isAutoRefresh(c) ? '自动刷新' : ''].some(x => x.toLowerCase().includes(q))));
    const sel = filtered.find(c => c.id === F.sel) ?? filtered[0];
    const shownKey = revealKeyOf(sel);
    if (F.shownKey !== shownKey) {
      F.shownKey = shownKey;
      clearRevealed();
    }
    const rows = filtered.map(c => {
      const chip = isAutoRefresh(c) ? '自动刷新' : TYPE_LABEL[c.type];
      const dot = isRefreshFailed(c) ? '<span class="dot-bad" aria-label="刷新失败"></span>' : '';
      return `<li><div class="pg-row"><button class="grp-item conn-item${c.status === 'down' ? ' is-off' : ''}" data-act="cred-sel" data-id="${esc(c.id)}" aria-current="${sel?.id === c.id}"><code translate="no">${esc(c.name)}</code>${dot}<span class="tag">${chip}</span></button></div></li>`;
    }).join('');
    const side = `<div class="card prog-list conn-list"><div class="search cred-search"><input class="txt" id="cred-q" value="${esc(F.q)}" placeholder="搜索凭证" aria-label="搜索凭证">
        <select class="sel" id="cred-type" aria-label="类型">${opt('all', '全部类型', F.type)}${TYPES.map(t => opt(t, TYPE_LABEL[t], F.type)).join('')}</select></div>
        <ul>${rows || (list.length ? '<li class="pad-s muted small">没有匹配的凭证</li>' : '<li class="card-empty"><span>还没有凭证</span><button class="btn sm primary" id="cred-new-empty" data-act="cred-new">添加凭证</button></li>')}</ul></div>`;
    return `<div class="split prog-split">${side}
        ${sel ? `<div class="prog-detail-col">${detail(sel).map(part => `<div class="card prog-detail">${part}</div>`).join('')}</div>` : ''}
      </div>`;
  }

  function credentialsView() {
    const head = '<div class="head"><h1>凭证</h1><button class="btn sm" id="cred-add" data-act="cred-add">添加凭证</button></div>';
    return `${head}<div class="scroll"><div class="pad">${credentialsSection()}</div></div>`;
  }

  function detail(c) {
    const S = st();
    const curKey = revealKeyOf(c);
    const shown = S.revealed && S.revealed.key === curKey ? S.revealed : null;
    const errHtml = S.revealErr ? `<span class="field-err" role="alert">${esc(S.revealErr)}</span>` : '';

    if (isAutoRefresh(c)) {
      const cfg = c.fields.refresh;
      const failed = isRefreshFailed(c);
      const localErr = !failed ? S.refreshErr?.[c.id] : '';
      const refreshing = Boolean(S.refreshingIds?.has(c.id));
      const badge = failed ? '<span class="pill s-bad">刷新失败</span>' : '';
      const refreshBtn = `<button type="button" class="btn sm${refreshing ? ' is-spinning' : ''}" id="cred-refresh" data-act="cred-refresh" data-id="${esc(c.id)}"${refreshing ? ' disabled' : ''}>${I.refresh}<span>${refreshing ? '刷新中…' : '立即刷新'}</span></button>`;
      const alertErrorText = failed ? c.refresh_error : localErr;
      const alertHtml = (failed || localErr)
        ? `<div class="cred-alert" role="alert">${alertErrorText
            ? `<span class="cred-alert-msg" translate="no">${esc(alertErrorText)}</span>`
            : '<span class="cred-alert-msg">自动刷新失败，请检查凭据配置。</span>'}${AUTH_ERROR_RE.test(alertErrorText ?? '')
            ? `<button type="button" class="btn sm" id="cred-alert-edit" data-act="cred-edit" data-id="${esc(c.id)}">编辑更新</button>`
            : `<button type="button" class="btn sm" id="cred-alert-retry" data-act="cred-refresh" data-id="${esc(c.id)}"${refreshing ? ' disabled' : ''}>重试</button>`}</div>`
        : '';
      const modeLabel = REFRESH_MODE_LABEL[cfg.mode] ?? 'OAuth2';
      const hdrTag = cfg.header_name ? `<span class="tag">${esc(cfg.header_name)} 头</span>` : '';
      const eyeBtn = secretEyeBtn({ id: 'cred-reveal', act: 'cred-reveal', extra: ` data-id="${esc(c.id)}"`, visible: shown, label: '当前令牌', disabled: S.revealBusy });
      const exp = c.has_secret ? formatTokenExpiry(c.token_expires_at) : null;
      const expHtml = exp ? `<span class="cred-expiry${exp.expired ? ' is-expired' : ''}">${exp.text}</span>` : '';
      const tokDisplay = c.has_secret
        ? `<code class="cred-secret-val" translate="no">${shown ? esc(shown.secret ?? '') : MASK}</code>${eyeBtn}${expHtml}`
        : '<span class="muted">未获取</span>';
      return [`<div class="item-row"><h2 class="item-main cred-title"><code translate="no">${esc(c.name)}</code>${badge}</h2>${refreshBtn}
          <button class="btn sm" id="cred-edit-${esc(c.id)}" data-act="cred-edit" data-id="${esc(c.id)}">编辑</button><button class="btn sm danger" id="cred-del" data-act="cred-del" data-id="${esc(c.id)}"${c.used_by.length ? ' disabled aria-describedby="cred-used"' : ''}>删除</button></div>
        ${alertHtml}
        <dl class="svc-facts">
          <dt>类型</dt><dd>令牌 · 自动刷新</dd>
          <dt>刷新方式</dt><dd><div class="cred-refresh-meta"><div class="cred-refresh-head"><span>${modeLabel}</span>${hdrTag}</div><span class="cred-refresh-url" translate="no">${esc(cfg.url)}</span></div></dd>
          <dt>当前令牌</dt><dd class="cred-secret-dd"><div class="cred-secret-row">${tokDisplay}</div>${errHtml}</dd>
          <dt>最近使用</dt><dd>${c.last_used_at ? `<span translate="no">${ctx.time(c.last_used_at)}</span>` : '还没用过'}</dd>
        </dl>`,
      `<h3 class="card-title" id="cred-used">关联应用</h3><div class="svc-chips">${serviceLinks(c.used_by) || '—'}</div>`];
    }

    const eyeBtn = secretEyeBtn({ id: 'cred-reveal', act: 'cred-reveal', extra: ` data-id="${esc(c.id)}"`, visible: shown, label: '凭证内容', disabled: S.revealBusy });
    const contentRow = c.type === 'headers'
      ? `<dt>凭证内容</dt><dd>${TYPE_LABEL.headers} · <code translate="no">v${c.version}</code></dd>`
      : c.has_secret
        ? c.type === 'key' && shown
          ? `<dt>凭证内容</dt><dd class="cred-secret-dd"><div class="cred-secret-row"><span>${SECRET_LABEL[c.type]} · <code translate="no">v${c.version}</code></span>${eyeBtn}</div><pre class="cred-secret-block" translate="no">${esc(shown.secret ?? '')}</pre>${errHtml}</dd>`
          : `<dt>凭证内容</dt><dd class="cred-secret-dd"><div class="cred-secret-row"><code class="cred-secret-val" translate="no">${shown ? esc(shown.secret ?? '') : MASK}</code><span class="muted small">· <code translate="no">v${c.version}</code></span>${eyeBtn}</div>${errHtml}</dd>`
        : `<dt>凭证内容</dt><dd>未设置 · <code translate="no">v${c.version}</code></dd>`;
    const headersRow = c.header_names.length
      ? `<dt>请求头</dt><dd class="cred-secret-dd"><div class="cred-secret-row"><ul class="cred-hdr-list">${c.header_names.map(n => `<li><code translate="no">${esc(n)}</code><span class="muted">:</span> <code class="cred-secret-val" translate="no">${shown ? esc(shown.headers?.[n] ?? '') : MASK}</code></li>`).join('')}</ul>${eyeBtn}</div>${errHtml}</dd>`
      : '';
    return [`<div class="item-row"><h2 class="item-main"><code translate="no">${esc(c.name)}</code></h2>${c.status === 'ok' ? '' : statusPill(c.status)}
        <button class="btn sm" id="cred-edit-${esc(c.id)}" data-act="cred-edit" data-id="${esc(c.id)}">编辑</button><button class="btn sm danger" id="cred-del" data-act="cred-del" data-id="${esc(c.id)}"${c.used_by.length ? ' disabled aria-describedby="cred-used"' : ''}>删除</button></div>
      <dl class="svc-facts"><dt>类型</dt><dd>${TYPE_LABEL[c.type]}</dd>
        ${hasUsername(c.type) && c.fields.username ? `<dt>用户名</dt><dd translate="no">${esc(c.fields.username)}</dd>` : ''}
        ${contentRow}
        ${headersRow}
        <dt>最近使用</dt><dd>${c.last_used_at ? `<span translate="no">${ctx.time(c.last_used_at)}</span>` : '还没用过'}</dd></dl>`,
    `<h3 class="card-title" id="cred-used">关联应用</h3><div class="svc-chips">${serviceLinks(c.used_by) || '—'}</div>`];
  }

  async function manualRefresh(id) {
    const S = st(), c = byId(id);
    if (!c || !isAutoRefresh(c)) return;
    S.refreshingIds ??= new Set();
    S.refreshErr ??= {};
    if (S.refreshingIds.has(id)) return;
    const page = ctx.P;
    S.refreshingIds.add(id);
    delete S.refreshErr[id];
    ctx.render();
    try {
      const updated = await ctx.cmd('credential.refresh', { id });
      if (ctx.P !== page) return;
      clearRevealed();
      const store = ctx.data('credentials');
      if (Array.isArray(store.value)) {
        store.value = store.value.map(item => (item.id === updated.id ? updated : item));
      }
      ctx.S.focus = '#cred-refresh';
      ctx.refresh('credentials');
    } catch (error) {
      if (ctx.gone(error, page)) return;
      S.refreshErr[id] = error.detail || '刷新失败，请重试。';
      ctx.refresh('credentials');
    } finally {
      if (ctx.P === page) {
        S.refreshingIds.delete(id);
        ctx.render();
      }
    }
  }

  async function revealDetail(id) {
    const S = st(), c = byId(id);
    if (!c || S.revealBusy) return;
    const key = revealKeyOf(c);
    if (S.revealed?.key === key) {
      clearRevealed();
      ctx.S.focus = '#cred-reveal';
      ctx.render();
      return;
    }
    const page = ctx.P, seq = (S.revealSeq = (S.revealSeq ?? 0) + 1);
    S.revealBusy = true;
    S.revealErr = '';
    ctx.render();
    try {
      const data = await ctx.revealCredential(c.id);
      if (ctx.P !== page || S.revealSeq !== seq) return;
      S.revealed = { key, id: c.id, version: c.version, ...data };
      ctx.S.focus = '#cred-reveal';
    } catch (error) {
      if (ctx.gone(error, page) || S.revealSeq !== seq) return;
      S.revealErr = '无法读取凭证内容，请重试。';
    } finally {
      if (ctx.P === page && S.revealSeq === seq) {
        S.revealBusy = false;
        ctx.render();
      }
    }
  }

  function cancelKeyRead(m) {
    if (!m) return;
    m.keyReadSeq = (m.keyReadSeq ?? 0) + 1;
    m.keyReading = false;
  }

  const modalSecretEye = m => secretEyeBtn({ id: 'cred-secret-toggle', act: 'cred-secret-toggle', visible: m.secretVisible, label: '凭证内容', disabled: m.busy || m.revealBusy });

  function keyField(m, editing) {
    const err = m.errs.secret, masked = Boolean(editing?.has_secret && !m.secretDirty && !m.secretVisible);
    const attrs = `id="f-secret" data-field="secret" data-secret="1"${err ? ' aria-invalid="true" aria-describedby="e-secret"' : ''}`;
    const loaded = m.keyFile ? `<div class="key-file-row"><span class="muted small"><span>已载入</span>：<code translate="no">${esc(m.keyFile)}</code></span><button type="button" class="link" id="cred-key-clear" data-act="cred-key-clear"${m.busy ? ' disabled' : ''}>清除</button></div>` : '';
    return `<div class="field key-drop"><div class="field-head"><label for="f-secret">密钥${editing ? '' : ' <span class="req" aria-hidden="true">*</span>'}</label><div class="field-head-actions">${modalSecretEye(m)}<button type="button" class="btn sm" id="cred-key-pick" data-act="cred-key-pick"${m.busy ? ' disabled' : ''}>选择私钥文件</button></div></div>
      <textarea class="txt area${m.secretVisible ? '' : ' secret'}${masked ? ' is-masked' : ''}" ${attrs} autocomplete="off" spellcheck="false" placeholder="${masked ? MASK : ''}"></textarea>${loaded}${err ? `<span class="field-err" id="e-secret">${esc(err)}</span>` : ''}</div>`;
  }

  function secretInputField(m, editing, label) {
    const hasStatic = Boolean(editing && !isAutoRefresh(editing) && editing.has_secret);
    const err = m.errs.secret, masked = Boolean(hasStatic && !m.secretDirty && !m.secretVisible);
    const attrs = `id="f-secret" data-field="secret" data-secret="1"${m.busy ? ' disabled' : ''}${err ? ' aria-invalid="true" aria-describedby="e-secret"' : ''}`;
    return `<div class="field"><label for="f-secret">${label}${hasStatic ? '' : ' <span class="req" aria-hidden="true">*</span>'}</label>
      <div class="secret-input"><input class="txt${masked ? ' is-masked' : ''}" ${attrs} type="${m.secretVisible ? 'text' : 'password'}" autocomplete="off" spellcheck="false" value="" placeholder="${masked ? MASK : ''}">${modalSecretEye(m)}</div>${err ? `<span class="field-err" id="e-secret">${esc(err)}</span>` : ''}</div>`;
  }

  function refreshSecretField(m, editing, formKey, { req = false, hint = '', clearBtn = false } = {}) {
    const label = REFRESH_SECRET_LABEL[formKey];
    const apiKey = REFRESH_SECRET_MAP[formKey];
    const mode = m.refreshMode === 'login' ? 'login' : 'oauth2';
    const sameMode = Boolean(editing && isAutoRefresh(editing) && editing.fields.refresh.mode === mode);
    const stored = Boolean(sameMode && editing.refresh_secret_keys?.includes(apiKey) && !m.clearedRefreshSecrets?.[apiKey]);
    const visible = Boolean(m.rsecVisible?.[formKey]);
    const dirty = Boolean(m.rsecDirty?.[formKey]);
    const masked = Boolean(stored && !dirty && !visible);
    const err = m.errs[formKey];
    const eye = secretEyeBtn({
      id: `cred-eye-${formKey}`, act: 'cred-rsec-toggle', extra: ` data-k="${formKey}"`,
      visible, label, disabled: m.busy || m.revealBusy,
    });
    const clear = clearBtn && stored
      ? `<button type="button" class="link small" id="cred-clear-rt" data-act="cred-clear-rt"${m.busy ? ' disabled' : ''}>清除</button>`
      : '';
    const head = clear
      ? `<div class="field-head"><label for="f-${formKey}">${label}${req ? ' <span class="req" aria-hidden="true">*</span>' : ''}</label>${clear}</div>`
      : `<label for="f-${formKey}">${label}${req ? ' <span class="req" aria-hidden="true">*</span>' : ''}</label>`;
    const attrs = `id="f-${formKey}" data-field="${formKey}" data-secret="1"${m.busy ? ' disabled' : ''}${err ? ` aria-invalid="true" aria-describedby="e-${formKey}"` : ''}`;
    return `<div class="field">${head}
      <div class="secret-input"><input class="txt mono${masked ? ' is-masked' : ''}" ${attrs} type="${visible ? 'text' : 'password'}" autocomplete="off" spellcheck="false" value="" placeholder="${masked ? MASK : esc(hint)}">${eye}</div>${err ? `<span class="field-err" id="e-${formKey}">${esc(err)}</span>` : ''}</div>`;
  }

  async function toggleRefreshSecret(formKey) {
    const m = ctx.P.modal;
    if (!m || m.kind !== 'cred' || m.busy || m.revealBusy || !REFRESH_SECRET_MAP[formKey]) return;
    ctx.readModal();
    m.rsecVisible ??= {};
    m.rsecDirty ??= {};
    const editing = byId(m.id);
    const apiKey = REFRESH_SECRET_MAP[formKey];
    const mode = m.refreshMode === 'login' ? 'login' : 'oauth2';
    const sameMode = Boolean(editing && isAutoRefresh(editing) && editing.fields.refresh.mode === mode);
    const stored = Boolean(sameMode && editing.refresh_secret_keys?.includes(apiKey) && !m.clearedRefreshSecrets?.[apiKey]);
    if (m.rsecVisible[formKey]) {
      m.rsecVisible[formKey] = false;
      if (stored && !m.rsecDirty[formKey]) m.form[formKey] = '';
      ctx.S.focus = `#cred-eye-${formKey}`;
      ctx.render();
      return;
    }
    if (!stored || m.rsecDirty[formKey] || m.revealedRefreshSecrets !== null) {
      if (stored && !m.rsecDirty[formKey] && m.revealedRefreshSecrets !== null) {
        m.form[formKey] = m.revealedRefreshSecrets[apiKey] ?? '';
      }
      m.rsecVisible[formKey] = true;
      ctx.S.focus = `#cred-eye-${formKey}`;
      ctx.render();
      return;
    }
    const page = ctx.P, seq = (m.revealSeq = (m.revealSeq ?? 0) + 1);
    m.revealBusy = true;
    delete m.errs[formKey];
    ctx.render();
    try {
      const data = await ctx.revealCredential(editing.id);
      if (ctx.P !== page || ctx.P.modal !== m || m.revealSeq !== seq) return;
      m.revealedRefreshSecrets = data.refresh_secrets ?? {};
      if (!m.rsecDirty[formKey]) m.form[formKey] = m.revealedRefreshSecrets[apiKey] ?? '';
      m.rsecVisible[formKey] = true;
      ctx.S.focus = `#cred-eye-${formKey}`;
    } catch (error) {
      if (ctx.gone(error, page) || ctx.P.modal !== m || m.revealSeq !== seq) return;
      m.errs = { ...m.errs, [formKey]: '无法读取凭证内容，请重试。' };
    } finally {
      if (ctx.P === page && ctx.P.modal === m && m.revealSeq === seq) {
        m.revealBusy = false;
        ctx.render();
      }
    }
  }

  async function toggleModalSecret() {
    const m = ctx.P.modal;
    if (!m || m.kind !== 'cred' || m.busy || m.revealBusy) return;
    ctx.readModal();
    const editing = byId(m.id);
    const hasStatic = Boolean(editing && !isAutoRefresh(editing) && editing.has_secret);
    if (m.secretVisible) {
      m.secretVisible = false;
      if (hasStatic && !m.secretDirty) m.form.secret = '';
      ctx.S.focus = '#cred-secret-toggle';
      ctx.render();
      return;
    }
    if (!hasStatic || m.secretDirty || m.revealedSecret !== null) {
      if (hasStatic && !m.secretDirty && m.revealedSecret !== null) m.form.secret = m.revealedSecret;
      m.secretVisible = true;
      ctx.S.focus = '#cred-secret-toggle';
      ctx.render();
      return;
    }
    const page = ctx.P, seq = (m.revealSeq = (m.revealSeq ?? 0) + 1);
    m.revealBusy = true;
    delete m.errs.secret;
    ctx.render();
    try {
      const data = await ctx.revealCredential(editing.id);
      if (ctx.P !== page || ctx.P.modal !== m || m.revealSeq !== seq) return;
      m.revealedSecret = data.secret ?? '';
      if (!m.secretDirty) m.form.secret = m.revealedSecret;
      m.secretVisible = true;
      ctx.S.focus = '#cred-secret-toggle';
    } catch (error) {
      if (ctx.gone(error, page) || ctx.P.modal !== m || m.revealSeq !== seq) return;
      m.errs = { ...m.errs, secret: '无法读取凭证内容，请重试。' };
    } finally {
      if (ctx.P === page && ctx.P.modal === m && m.revealSeq === seq) {
        m.revealBusy = false;
        ctx.render();
      }
    }
  }

  async function toggleModalHeader(index) {
    const m = ctx.P.modal;
    if (!m || m.kind !== 'cred' || m.busy || m.revealBusy) return;
    ctx.readModal();
    m.hdrVisible ??= {};
    m.hdrDirty ??= {};
    const editing = byId(m.id), isNew = index === 'new', idx = isNew ? 'new' : Number(index);
    const row = isNew ? null : m.hdrs[idx];
    if (!isNew && !row) return;
    const rowKey = isNew ? 'new' : row.id;
    const original = row?.origKey ?? '';
    const name = String(m.form[`hdrK${idx}`] ?? original).trim();
    const keep = Boolean(editing && original && name === original);
    if (m.hdrVisible[rowKey]) {
      m.hdrVisible[rowKey] = false;
      if (keep && !m.hdrDirty[rowKey]) m.form[`hdrV${idx}`] = '';
      ctx.S.focus = `#hdr-eye-${idx}`;
      ctx.render();
      return;
    }
    if (!keep || m.hdrDirty[rowKey] || m.revealedHeaders !== null) {
      if (keep && !m.hdrDirty[rowKey] && m.revealedHeaders !== null) m.form[`hdrV${idx}`] = m.revealedHeaders[original] ?? '';
      m.hdrVisible[rowKey] = true;
      ctx.S.focus = `#hdr-eye-${idx}`;
      ctx.render();
      return;
    }
    const page = ctx.P, seq = (m.revealSeq = (m.revealSeq ?? 0) + 1);
    m.revealBusy = true;
    delete m.errs.hdrs;
    ctx.render();
    try {
      const data = await ctx.revealCredential(editing.id);
      if (ctx.P !== page || ctx.P.modal !== m || m.revealSeq !== seq) return;
      const latestIdx = m.hdrs.findIndex(item => item.id === row.id);
      if (latestIdx < 0) return;
      const latestName = String(m.form[`hdrK${latestIdx}`] ?? row.origKey).trim();
      if (latestName !== original) return;
      m.revealedHeaders = data.headers ?? {};
      if (!m.hdrDirty[row.id]) m.form[`hdrV${latestIdx}`] = m.revealedHeaders[original] ?? '';
      m.hdrVisible[row.id] = true;
      ctx.S.focus = `#hdr-eye-${latestIdx}`;
    } catch (error) {
      if (ctx.gone(error, page) || ctx.P.modal !== m || m.revealSeq !== seq) return;
      m.errs = { ...m.errs, hdrs: '无法读取凭证内容，请重试。' };
    } finally {
      if (ctx.P === page && ctx.P.modal === m && m.revealSeq === seq) {
        m.revealBusy = false;
        ctx.render();
      }
    }
  }

  function keyFileError(m, message) {
    m.errs = { ...m.errs, secret: message };
    ctx.S.focus = '#f-secret';
    ctx.render();
  }

  function loadKeyFile(file, target = ctx.P.modal) {
    const m = target;
    if (!m || ctx.P.modal !== m || m.kind !== 'cred' || m.type !== 'key' || m.busy || !file) return;
    ctx.readModal();
    const seq = (m.keyReadSeq = (m.keyReadSeq ?? 0) + 1);
    if (file.size > MAX_KEY_BYTES) {
      m.keyReading = false;
      keyFileError(m, '私钥文件过大（上限 64 KB）');
      return;
    }
    if (file.size === 0) {
      m.keyReading = false;
      keyFileError(m, '请选择非空的私钥文件');
      return;
    }
    m.keyReading = true;
    ctx.render();
    const reader = new FileReader();
    reader.onload = () => {
      if (ctx.P.modal !== m || m.type !== 'key' || m.busy || m.keyReadSeq !== seq) return;
      m.keyReading = false;
      const text = String(reader.result ?? '');
      if (!text.trim()) {
        keyFileError(m, '请选择非空的私钥文件');
      } else if (text.includes('\0')) {
        keyFileError(m, '请选择文本格式的私钥文件');
      } else {
        m.form.secret = text;
        m.secretDirty = true;
        m.keyFile = file.name;
        delete m.errs.secret;
        ctx.S.focus = '#f-secret';
        ctx.render();
      }
    };
    reader.onerror = () => {
      if (ctx.P.modal !== m || m.type !== 'key' || m.busy || m.keyReadSeq !== seq) return;
      m.keyReading = false;
      keyFileError(m, '无法读取私钥文件');
    };
    reader.readAsText(file);
  }

  function autoRefreshFields(m, editing) {
    const mode = m.refreshMode === 'login' ? 'login' : 'oauth2';
    const injectMode = m.injectMode === 'header' ? 'header' : 'bearer';
    const injectFields = `<div class="cred-field-row">
      <div class="field"><label for="f-inject-mode">注入方式</label>
        <select class="sel" id="f-inject-mode"${m.busy ? ' disabled' : ''}>${opt('bearer', 'Authorization: Bearer', injectMode)}${opt('header', '自定义请求头', injectMode)}</select></div>
      ${injectMode === 'header' ? field('headerName', '请求头名称', { req: true, hint: 'Token', disabled: m.busy }, m) : ''}
    </div>`;

    const modeSeg = `<div class="field"><span class="field-label">刷新方式</span>
      <div class="seg" role="group" aria-label="刷新方式">
        <button type="button" id="cred-mode-oauth2" data-act="cred-refresh-mode" data-mode="oauth2" aria-pressed="${mode === 'oauth2'}"${m.busy ? ' disabled' : ''}>OAuth2</button>
        <button type="button" id="cred-mode-login" data-act="cred-refresh-mode" data-mode="login" aria-pressed="${mode === 'login'}"${m.busy ? ' disabled' : ''}>账号密码登录</button>
      </div></div>`;

    if (mode === 'oauth2') {
      const advOpen = Boolean(m.advOpen);
      const adv = `<div class="cred-adv-wrap">
        <button type="button" class="cred-adv-toggle" id="cred-adv-toggle" data-act="cred-adv-toggle" aria-expanded="${advOpen}"${m.busy ? ' disabled' : ''}>${I.chev}<span>高级选项</span></button>
        <div class="octo-collapse${advOpen ? ' is-open' : ''}" data-collapse-key="cred-adv:oauth2"${advOpen ? '' : ' aria-hidden="true" inert'}><div class="octo-collapse-inner">${advOpen ? `<div class="cred-adv-panel">${field('scope', 'Scope', { hint: '可选，多个以空格分隔', disabled: m.busy }, m)}${injectFields}</div>` : ''}</div></div>
      </div>`;
      return modeSeg
        + field('refreshUrl', '刷新地址', { req: true, type: 'url', hint: 'https://auth.example.com/oauth2/token', disabled: m.busy }, m)
        + `<div class="cred-field-row">${field('clientId', 'Client ID', { req: true, hint: 'client_id', disabled: m.busy }, m)}${refreshSecretField(m, editing, 'clientSecret', { req: false, hint: 'Client Secret' })}</div>`
        + refreshSecretField(m, editing, 'refreshToken', { req: false, hint: '留空则使用客户端凭证模式', clearBtn: Boolean(editing) })
        + adv;
    }

    const sameLogin = Boolean(editing && isAutoRefresh(editing) && editing.fields.refresh.mode === 'login');
    const hasPass = Boolean(sameLogin && editing.refresh_secret_keys?.includes('password'));
    const advOpen = Boolean(m.advOpen);
    const adv = `<div class="cred-adv-wrap">
      <button type="button" class="cred-adv-toggle" id="cred-adv-toggle" data-act="cred-adv-toggle" aria-expanded="${advOpen}"${m.busy ? ' disabled' : ''}>${I.chev}<span>高级选项</span></button>
      <div class="octo-collapse${advOpen ? ' is-open' : ''}" data-collapse-key="cred-adv:login"${advOpen ? '' : ' aria-hidden="true" inert'}><div class="octo-collapse-inner">${advOpen ? `<div class="cred-adv-panel">
        ${injectFields}
        ${field('bodyTemplate', '请求体模板', { multi: true, hint: '{"username":"{{username}}","password":"{{password}}"}', disabled: m.busy }, m)}
        <div class="cred-field-row">
          ${field('tokenPath', '令牌路径', { hint: '自动识别 token / access_token', disabled: m.busy }, m)}
          ${field('expiresInPath', '有效期路径', { hint: '自动识别 expires_in', disabled: m.busy }, m)}
        </div>
      </div>` : ''}</div></div>
    </div>`;
    return modeSeg
      + field('refreshUrl', '刷新地址', { req: true, type: 'url', hint: 'https://api.example.com/auth/login', disabled: m.busy }, m)
      + `<div class="cred-field-row">${field('loginUsername', '用户名', { req: true, disabled: m.busy }, m)}${refreshSecretField(m, editing, 'loginPassword', { req: !hasPass })}</div>`
      + adv;
  }

  function credModal(m) {
    const editing = byId(m.id), label = SECRET_LABEL[m.type];
    const typeField = editing ? '' : `<div class="field"><label for="f-cred-type">类型</label><select class="sel" id="f-cred-type"${m.busy ? ' disabled' : ''}>${TYPES.map(t => opt(t, TYPE_LABEL[t], m.type)).join('')}</select></div>`;
    const hdrRow = (name, index, row) => {
      const draft = index === 'new', original = row?.origKey ?? '', rowKey = draft ? 'new' : row.id;
      const keep = Boolean(editing && original && name.trim() === original);
      const visible = Boolean(m.hdrVisible?.[rowKey]);
      const masked = Boolean(keep && !m.hdrDirty?.[rowKey] && !visible);
      const eyeBtn = secretEyeBtn({ id: `hdr-eye-${index}`, act: 'hdr-secret-toggle', extra: ` data-i="${index}"`, visible, label: '请求头的值', disabled: m.busy || m.revealBusy });
      return `<div class="attr-row"><input class="txt" id="hdr-k-${index}" data-field="hdrK${index}" value="${esc(name)}" placeholder="X-API-Key" aria-label="请求头名称" autocomplete="off" spellcheck="false"><span class="attr-eq" aria-hidden="true">:</span><div class="secret-input"><input class="txt${masked ? ' is-masked' : ''}" type="${visible ? 'text' : 'password'}" data-secret="1" data-field="hdrV${index}" value="" placeholder="${masked ? MASK : '值'}" aria-label="请求头的值" autocomplete="off" spellcheck="false">${eyeBtn}</div>${draft ? '<button class="btn sm" id="hdr-add" data-act="hdr-add" aria-label="添加请求头">+</button>' : `<button class="btn sm" data-act="hdr-del" data-i="${index}" aria-label="删除请求头">−</button>`}</div>`;
    };
    const headers = m.type === 'headers' ? `<fieldset class="field cred-hdrs"><legend>请求头 <span class="req" aria-hidden="true">*</span></legend>${headerRows(m).map(([name, , row], i) => hdrRow(name, i, row)).join('')}${hdrRow(m.form.hdrKnew ?? '', 'new')}${m.errs.hdrs ? `<span class="field-err" id="e-hdrs">${esc(m.errs.hdrs)}</span>` : ''}</fieldset>` : '';

    let typeSpecific = '';
    if (m.type === 'token') {
      const toggleRow = `<label class="cred-toggle-row" for="f-auto-refresh"><span>自动刷新</span><input type="checkbox" role="switch" class="toggle" id="f-auto-refresh" data-auto-refresh="1"${m.autoRefresh ? ' checked' : ''}${m.busy ? ' disabled' : ''}></label>`;
      typeSpecific = toggleRow + (m.autoRefresh ? autoRefreshFields(m, editing) : secretInputField(m, editing, label));
    } else {
      const secretField = m.type === 'key' ? keyField(m, editing) : label ? secretInputField(m, editing, label) : '';
      typeSpecific = (hasUsername(m.type) ? field('username', '用户名', { req: m.type === 'password', disabled: m.busy }, m) : '') + secretField + headers;
    }

    const body = typeField + field('name', '名称', { req: true, disabled: m.busy }, m) + typeSpecific;
    const showNotice = hasRootRefreshWarning(m, editing);
    const errHtml = m.errs._raw
      ? `<div class="modal-err" role="alert" translate="no">${esc(m.errs._raw)}</div>`
      : m.errs._ ? `<div class="modal-err" role="alert">${esc(m.errs._)}</div>` : '';
    const noticeHtml = editing?.used_by?.length > 0 && m.type === 'token'
      ? `<div class="modal-notice" id="cred-root-notice" role="status"${showNotice ? '' : ' hidden'}>修改刷新凭据将重置关联应用的长期规则</div>`
      : '';
    const foot = errHtml + noticeHtml;
    const verifying = Boolean(m.busy && m.type === 'token' && m.autoRefresh && (!editing || willChangeRefresh(m, editing)));
    return {
      title: editing ? `编辑 ${editing.name}` : '添加凭证', modalClass: 'modal-cred modal-md', fixed: true, close: true,
      meta: editing ? TYPE_LABEL[m.type] : '', body, foot,
      actions: `<button class="btn primary" data-act="cred-save" ${m.busy || m.keyReading ? 'disabled' : ''}>${verifying ? '验证并保存中…' : '保存'}</button>`,
    };
  }

  function collectHeaders(m, editing, errs) {
    const rawRows = [...headerRows(m), [m.form.hdrKnew ?? '', m.form.hdrVnew ?? '', null, 'new']];
    const rows = rawRows
      .map(([key, value, row]) => {
        const trimmedKey = key.trim();
        const original = row?.origKey ?? '';
        const dirty = row ? Boolean(m.hdrDirty?.[row.id]) : true;
        const visible = row ? Boolean(m.hdrVisible?.[row.id]) : Boolean(m.hdrVisible?.new);
        const unchanged = Boolean(editing && original && trimmedKey === original
          && (visible ? !dirty || value === (m.revealedHeaders?.[original] ?? '') : !value.trim()));
        const renamedWithRevealedOnly = Boolean(editing && original && trimmedKey !== original && !dirty);
        return [trimmedKey, unchanged || renamedWithRevealedOnly ? '' : value, original];
      })
      .filter(([key, value]) => key || value);
    const names = rows.map(([key]) => key.toLowerCase());
    if (!rows.length) errs.hdrs = '请填写至少一项请求头';
    else if (names.includes('')) errs.hdrs = '请填写请求头名称';
    else if (new Set(names).size !== rows.length) errs.hdrs = '请求头名称不能重复';
    else if (rows.some(([key, value, original]) => !value.trim() && key !== original)) errs.hdrs = '请填写请求头的值';
    const changed = !editing || rows.length !== editing.header_names.length
      || rows.some(([key, value]) => value.trim() || !editing.header_names.includes(key));
    return changed ? Object.fromEntries(rows.map(([key, value]) => [key, value.trim() ? value : null])) : undefined;
  }

  async function save() {
    const m = ctx.P.modal;
    if (m.busy || m.keyReading) return;
    ctx.readModal();
    const editing = byId(m.id), { type, form } = m, errs = {};
    const name = String(form.name ?? '').trim();
    const nameError = credentialNameError(name, creds().filter(c => c.id !== m.id));
    if (nameError) errs.name = nameError;

    let args;
    if (type === 'token' && m.autoRefresh) {
      const mode = m.refreshMode === 'login' ? 'login' : 'oauth2';
      const url = String(form.refreshUrl ?? '').trim();
      if (!url) errs.refreshUrl = '请填写刷新地址';
      else {
        const urlErr = httpUrlError(url);
        if (urlErr) errs.refreshUrl = urlErr;
      }

      const refreshSecrets = {};
      if (mode === 'oauth2') {
        const clientId = String(form.clientId ?? '').trim();
        if (!clientId) errs.clientId = '请填写 Client ID';
        const cs = inspectRefreshSecret(m, editing, 'clientSecret');
        const rt = inspectRefreshSecret(m, editing, 'refreshToken');
        if (!cs.effective && !rt.effective) errs.clientSecret = '请填写 Client Secret 或 Refresh Token';
        if (cs.action === 'set') refreshSecrets.client_secret = cs.value;
        if (rt.action === 'set') refreshSecrets.refresh_token = rt.value;
        else if (rt.action === 'clear' && editing) refreshSecrets.refresh_token = null;
      } else {
        const loginUsername = String(form.loginUsername ?? '').trim();
        if (!loginUsername) errs.loginUsername = '请填写用户名';
        const pw = inspectRefreshSecret(m, editing, 'loginPassword');
        if (!pw.effective) errs.loginPassword = '请填写密码';
        if (pw.action === 'set') refreshSecrets.password = pw.value;
        const bodyTemplate = String(form.bodyTemplate ?? '').trim();
        if (bodyTemplate) {
          try { JSON.parse(bodyTemplate); } catch { errs.bodyTemplate = '请求体模板必须是合法 JSON'; m.advOpen = true; }
        }
        const tokenPath = String(form.tokenPath ?? '').trim();
        if (tokenPath && !isValidDotPath(tokenPath)) { errs.tokenPath = '令牌路径格式不正确'; m.advOpen = true; }
        const expiresInPath = String(form.expiresInPath ?? '').trim();
        if (expiresInPath && !isValidDotPath(expiresInPath)) { errs.expiresInPath = '有效期路径格式不正确'; m.advOpen = true; }
      }

      if (m.injectMode === 'header') {
        const headerName = String(form.headerName ?? '').trim();
        if (!headerName) { errs.headerName = '请填写请求头名称'; m.advOpen = true; }
        else if (!HEADER_NAME_RE.test(headerName)) { errs.headerName = '请检查请求头名称'; m.advOpen = true; }
      }

      if (Object.keys(errs).length) {
        ctx.failModal(errs, Object.keys(errs).length === 1 ? focusOf(errs) : undefined);
        ctx.render();
        return;
      }

      const nextRefresh = buildRefreshDraft(m);
      const hasSecretsPayload = Object.keys(refreshSecrets).length > 0;
      if (!editing) {
        args = { name, fields: { refresh: nextRefresh }, refresh_secrets: refreshSecrets };
      } else {
        const configChanged = !isAutoRefresh(editing) || !refreshConfigEqual(nextRefresh, editing.fields.refresh);
        args = {
          ...(name !== editing.name ? { name } : {}),
          ...(configChanged ? { fields: { refresh: nextRefresh } } : {}),
          ...(hasSecretsPayload ? { refresh_secrets: refreshSecrets } : {}),
        };
      }
    } else {
      const username = String(form.username ?? '').trim();
      if (type === 'password' && !username) errs.username = '请填写用户名';
      const switchingOffRefresh = Boolean(editing && type === 'token' && isAutoRefresh(editing));
      const rawSecret = SECRET_LABEL[type] ? (form.secret ?? '') : '';
      const secretChanged = !editing || switchingOffRefresh || (m.secretVisible ? Boolean(m.secretDirty) && rawSecret !== (m.revealedSecret ?? '') : Boolean(rawSecret));
      const secret = secretChanged ? rawSecret : '';
      if ((!editing || switchingOffRefresh) && SECRET_LABEL[type] && !secret) errs.secret = `请填写${SECRET_LABEL[type]}`;
      const headers = type === 'headers' ? collectHeaders(m, editing, errs) : undefined;
      if (Object.keys(errs).length) {
        ctx.failModal(errs, Object.keys(errs).length === 1 ? focusOf(errs) : undefined);
        ctx.render();
        return;
      }
      const fields = hasUsername(type) && username ? { username } : {};
      args = {
        ...(!editing || name !== editing.name ? { name } : {}),
        ...(!editing || switchingOffRefresh || fields.username !== editing.fields.username ? { fields } : {}),
        ...(secret ? { secret } : {}),
        ...(headers === undefined ? {} : { headers }),
      };
    }

    await ctx.submit(m, editing ? `credential:${m.id}` : 'credential:new', editing ? 'credential.update' : 'credential.add',
      { ...(editing ? { id: m.id } : { type }), ...args }, {
        done(saved, current) {
          clearRevealed();
          delete st().refreshErr?.[saved.id];
          if (current && m.back) {
            const data = ctx.data('credentials');
            data.value = [...(data.value ?? []).filter(c => c.id !== saved.id), saved];
            m.back.cred = saved.id;
            delete m.back.errs.cred;
            delete m.back.errs.node;
            ctx.S.focus = '#svc-credential';
          } else if (current) st().sel = saved.id;
          ctx.refresh('credentials', 'apps');
          if (editing && saved.version !== editing.version) {
            ctx.refreshRules();
            ctx.refreshApprovals();
          }
        },
        fail(error) {
          const e = serverError(error, type, Boolean(type === 'token' && m.autoRefresh), m);
          ctx.failModal(e, focusOf(e));
        },
      });
  }

  function delModal(m) {
    const c = byId(m.id), blocked = c.used_by.length > 0;
    return {
      title: `删除 ${c.name}？`,
      body: blocked ? `<p>${IN_USE}</p><div class="svc-chips">${serviceLinks(c.used_by)}</div>` : '',
      actions: blocked ? '' : `<button class="btn danger-solid" id="cred-del-ok" data-act="cred-del-ok" data-id="${esc(m.id)}" ${m.busy ? 'disabled' : ''}>删除</button>`,
    };
  }

  async function remove(id) {
    if (byId(id).used_by.length) return;
    await ctx.submit(ctx.P.modal, `credential-delete:${id}`, 'credential.delete', { id }, {
      done(_, current) {
        clearRevealed();
        if (st().sel === id) st().sel = null;
        if (current) ctx.S.focus = '#cred-add';
        ctx.refresh('credentials');
      },
      fail(error) {
        if (error.code === 'INVALID_ARGUMENTS' && error.usedBy?.length) {
          ctx.failModal({ _: IN_USE });
          ctx.refresh('credentials');
        } else ctx.failModal({ _: '无法删除，请重试。' }, '#cred-del-ok');
      },
    });
  }

  function addCredential(el) {
    ctx.openModal({
      kind: 'cred', type: TYPES[0], autoRefresh: false, refreshMode: 'oauth2', injectMode: 'bearer', advOpen: false,
      hdrs: [], secretVisible: false, secretDirty: true, revealedSecret: null, revealedHeaders: null, hdrVisible: {}, hdrDirty: {},
      clearedRefreshSecrets: {}, rsecVisible: {}, rsecDirty: {}, revealedRefreshSecrets: null,
    }, el);
    ctx.S.focus = '#f-name';
  }

  function syncRootNoticeLive(m) {
    if (!m || m.kind !== 'cred' || !m.id) return;
    const notice = globalThis.document?.getElementById?.('cred-root-notice');
    if (notice) notice.hidden = !hasRootRefreshWarning(m, byId(m.id));
  }

  function handleAutoRefreshToggle(target) {
    const m = ctx.P.modal;
    if (!m || m.kind !== 'cred' || m.type !== 'token' || m.busy) return false;
    const next = Boolean(target.checked);
    if (Boolean(m.autoRefresh) === next) return false;
    ctx.readModal();
    m.autoRefresh = next;
    m.errs = {};
    if (m.secretVisible && !m.secretDirty) m.form.secret = '';
    for (const k of Object.keys(REFRESH_SECRET_MAP)) {
      if (m.rsecVisible?.[k] && !m.rsecDirty?.[k]) m.form[k] = '';
    }
    m.secretVisible = false;
    m.rsecVisible = {};
    m.revealSeq = (m.revealSeq ?? 0) + 1;
    m.revealBusy = false;
    ctx.S.focus = '#f-auto-refresh';
    return true;
  }

  function handleInjectModeChange(target) {
    const m = ctx.P.modal;
    if (!m || m.kind !== 'cred' || m.busy) return false;
    const next = target.value === 'header' ? 'header' : 'bearer';
    if (m.injectMode === next) return false;
    ctx.readModal();
    m.injectMode = next;
    delete m.errs.headerName;
    ctx.S.focus = '#f-inject-mode';
    return true;
  }

  return {
    views: { credentials: credentialsView },
    keys: { credentials: ['credentials'] },
    modals: { cred: credModal, 'cred-del': delModal },
    acts: {
      'cred-sel': el => { if (st().sel !== el.dataset.id) clearRevealed(); st().sel = el.dataset.id; },
      'cred-reveal': el => { revealDetail(el.dataset.id); return false; },
      'cred-refresh': el => { manualRefresh(el.dataset.id); return false; },
      'cred-secret-toggle': () => { toggleModalSecret(); return false; },
      'cred-rsec-toggle': el => { toggleRefreshSecret(el.dataset.k); return false; },
      'hdr-secret-toggle': el => { toggleModalHeader(el.dataset.i); return false; },
      'cred-refresh-mode': el => {
        const m = ctx.P.modal;
        const mode = el.dataset.mode === 'login' ? 'login' : 'oauth2';
        if (!m || m.kind !== 'cred' || m.busy || m.refreshMode === mode) return false;
        ctx.readModal();
        m.refreshMode = mode;
        m.errs = {};
        m.clearedRefreshSecrets = {};
        m.rsecVisible = {};
        m.rsecDirty = {};
        m.revealedRefreshSecrets = null;
        m.revealSeq = (m.revealSeq ?? 0) + 1;
        m.revealBusy = false;
        delete m.form.clientSecret;
        delete m.form.refreshToken;
        delete m.form.loginPassword;
        ctx.S.focus = `#cred-mode-${mode}`;
      },
      'cred-adv-toggle': () => {
        const m = ctx.P.modal;
        if (!m || m.kind !== 'cred' || m.busy) return false;
        ctx.readModal();
        m.advOpen = !m.advOpen;
        ctx.S.focus = '#cred-adv-toggle';
      },
      'cred-clear-rt': () => {
        const m = ctx.P.modal;
        if (!m || m.kind !== 'cred' || m.busy) return false;
        ctx.readModal();
        m.clearedRefreshSecrets = { ...(m.clearedRefreshSecrets ?? {}), refresh_token: true };
        m.form.refreshToken = '';
        if (m.rsecVisible) m.rsecVisible.refreshToken = false;
        if (m.rsecDirty) m.rsecDirty.refreshToken = false;
        delete m.errs.refreshToken;
        delete m.errs.clientSecret;
        ctx.S.focus = '#f-refreshToken';
      },
      'cred-add': addCredential,
      'cred-new': addCredential,
      'cred-edit': el => {
        const c = byId(el.dataset.id);
        const auto = isAutoRefresh(c);
        const cfg = auto ? c.fields.refresh : null;
        ctx.openModal({
          kind: 'cred', back: el.dataset.quick ? ctx.P.modal : null, id: c.id, type: c.type,
          autoRefresh: auto,
          refreshMode: cfg?.mode === 'login' ? 'login' : 'oauth2',
          injectMode: cfg?.header_name ? 'header' : 'bearer',
          advOpen: false,
          form: {
            name: c.name,
            ...(c.type !== 'token' ? c.fields : {}),
            ...(cfg ? {
              refreshUrl: cfg.url ?? '',
              clientId: cfg.client_id ?? '',
              scope: cfg.scope ?? '',
              loginUsername: cfg.username ?? '',
              bodyTemplate: cfg.body_template ?? '',
              tokenPath: cfg.token_path ?? '',
              expiresInPath: cfg.expires_in_path ?? '',
              headerName: cfg.header_name ?? '',
            } : {}),
          },
          hdrs: c.header_names.map(name => makeHdrRow(name)),
          secretVisible: false, secretDirty: auto || !c.has_secret, revealedSecret: null, revealedHeaders: null, hdrVisible: {}, hdrDirty: {},
          clearedRefreshSecrets: {}, rsecVisible: {}, rsecDirty: {}, revealedRefreshSecrets: null,
        }, el);
        ctx.S.focus = '#f-name';
      },
      'hdr-add': () => {
        ctx.readModal();
        const m = ctx.P.modal, i = m.hdrs.length;
        if (m.form.hdrKnew || m.form.hdrVnew) {
          const row = makeHdrRow('');
          m.hdrs.push(row);
          m.form[`hdrK${i}`] = m.form.hdrKnew ?? '';
          m.form[`hdrV${i}`] = m.form.hdrVnew ?? '';
          m.hdrDirty ??= {};
          m.hdrDirty[row.id] = true;
          if (m.hdrVisible) m.hdrVisible.new = false;
          m.form.hdrKnew = ''; m.form.hdrVnew = '';
        }
        ctx.S.focus = '#hdr-k-new';
      },
      'hdr-del': el => {
        ctx.readModal();
        const m = ctx.P.modal, rows = headerRows(m), delIdx = +el.dataset.i;
        m.revealSeq = (m.revealSeq ?? 0) + 1;
        m.revealBusy = false;
        const [removed] = rows.splice(delIdx, 1);
        if (removed) {
          delete m.hdrVisible?.[removed[2].id];
          delete m.hdrDirty?.[removed[2].id];
        }
        m.form = Object.fromEntries(Object.entries(m.form).filter(([key]) => !/^hdr[KV]\d+$/.test(key)));
        rows.forEach(([name, value], i) => {
          m.form[`hdrK${i}`] = name;
          m.form[`hdrV${i}`] = value;
        });
        m.hdrs = rows.map(([, , row]) => row);
        ctx.S.focus = '#hdr-k-new';
      },
      'cred-key-pick': () => {
        const m = ctx.P.modal;
        if (!m || m.kind !== 'cred' || m.type !== 'key' || m.busy) return false;
        const input = document.createElement('input');
        input.type = 'file';
        input.addEventListener('change', () => {
          const file = input.files?.[0];
          input.value = '';
          loadKeyFile(file, m);
        }, { once: true });
        input.click();
        return false;
      },
      'cred-key-clear': () => {
        const m = ctx.P.modal;
        if (!m || m.kind !== 'cred' || m.busy) return false;
        ctx.readModal();
        cancelKeyRead(m);
        const editing = byId(m.id);
        m.form.secret = '';
        m.secretDirty = !editing?.has_secret;
        m.secretVisible = false;
        m.keyFile = '';
        delete m.errs.secret;
        ctx.S.focus = '#f-secret';
      },
      'cred-save': () => { save(); return false; },
      'cred-del': el => {
        const id = el.dataset.id;
        ctx.openModal({ kind: 'cred-del', id }, el);
        if (!byId(id).used_by.length) ctx.S.focus = '#cred-del-ok';
      },
      'cred-del-ok': el => { remove(el.dataset.id); return false; },
      'svc-cred': el => { clearRevealed(); ctx.go({ view: 'settings', set: 'credentials' }); Object.assign(st(), { q: '', type: 'all', sel: el.dataset.id }); },
    },
    onChange(e) {
      if (e.target.id === 'f-auto-refresh') return handleAutoRefreshToggle(e.target);
      if (e.target.id === 'f-inject-mode') return handleInjectModeChange(e.target);
      if (e.target.id !== 'f-cred-type') return false;
      ctx.readModal();
      const m = ctx.P.modal;
      cancelKeyRead(m);
      Object.assign(m, {
        type: e.target.value, autoRefresh: false, refreshMode: 'oauth2', injectMode: 'bearer', advOpen: false,
        form: { name: m.form.name }, hdrs: [], errs: {}, keyFile: '',
        secretVisible: false, secretDirty: true, revealedSecret: null, revealedHeaders: null, hdrVisible: {}, hdrDirty: {},
        clearedRefreshSecrets: {}, rsecVisible: {}, rsecDirty: {}, revealedRefreshSecrets: null,
        revealBusy: false, revealSeq: (m.revealSeq ?? 0) + 1,
      });
      ctx.S.focus = '#f-cred-type';
      return true;
    },
    onDrop(e) {
      const m = ctx.P.modal;
      if (!m || m.kind !== 'cred' || m.type !== 'key' || m.busy) return false;
      const file = e.dataTransfer?.files?.[0];
      if (!file) return false;
      loadKeyFile(file, m);
      return false;
    },
    onInput(e) {
      if (e.target.id === 'cred-q') { st().q = e.target.value; return true; }
      if (e.target.id === 'cred-type') { st().type = e.target.value; return true; }
      if (e.target.id === 'f-auto-refresh') return handleAutoRefreshToggle(e.target);
      if (e.target.id === 'f-inject-mode') return handleInjectModeChange(e.target);
      const m = ctx.P.modal;
      if (e.target.id === 'f-secret' && m?.kind === 'cred') {
        const editing = byId(m.id);
        const hasStatic = Boolean(editing && !isAutoRefresh(editing) && editing.has_secret);
        m.secretDirty = !hasStatic || (m.secretVisible ? e.target.value !== (m.revealedSecret ?? '') : e.target.value !== '');
        if (m.type === 'key' && (m.keyFile || m.keyReading)) {
          cancelKeyRead(m);
          m.keyFile = '';
          return true;
        }
        syncRootNoticeLive(m);
        return false;
      }
      const fieldKey = e.target.dataset?.field;
      if (fieldKey && REFRESH_SECRET_MAP[fieldKey] && m?.kind === 'cred') {
        const editing = byId(m.id);
        const apiKey = REFRESH_SECRET_MAP[fieldKey];
        const mode = m.refreshMode === 'login' ? 'login' : 'oauth2';
        const sameMode = Boolean(editing && isAutoRefresh(editing) && editing.fields.refresh.mode === mode);
        const stored = Boolean(sameMode && editing.refresh_secret_keys?.includes(apiKey));
        if (e.target.value && m.clearedRefreshSecrets?.[apiKey]) {
          m.clearedRefreshSecrets[apiKey] = false;
        }
        m.rsecDirty ??= {};
        m.rsecDirty[fieldKey] = !stored || (m.rsecVisible?.[fieldKey] ? e.target.value !== (m.revealedRefreshSecrets?.[apiKey] ?? '') : e.target.value !== '');
        syncRootNoticeLive(m);
        return false;
      }
      if (fieldKey && m?.kind === 'cred' && ['refreshUrl', 'clientId', 'scope', 'loginUsername', 'bodyTemplate', 'tokenPath', 'expiresInPath', 'headerName'].includes(fieldKey)) {
        syncRootNoticeLive(m);
        return false;
      }
      if (fieldKey?.startsWith('hdrK') && m?.kind === 'cred') {
        const idx = fieldKey.slice(4);
        if (idx !== 'new') {
          const i = Number(idx), row = m.hdrs[i];
          const wasBusy = Boolean(m.revealBusy);
          m.revealSeq = (m.revealSeq ?? 0) + 1;
          m.revealBusy = false;
          if (row?.origKey) {
            const renamed = e.target.value.trim() !== row.origKey;
            const wasVisible = Boolean(m.hdrVisible?.[row.id]);
            if (renamed && !m.hdrDirty?.[row.id]) {
              m.form[`hdrV${i}`] = '';
              if (m.hdrVisible) m.hdrVisible[row.id] = false;
            }
            if (wasBusy || wasVisible || renamed) return true;
          } else if (wasBusy) {
            return true;
          }
        }
        return false;
      }
      if (fieldKey?.startsWith('hdrV') && m?.kind === 'cred') {
        const idx = fieldKey.slice(4);
        if (idx !== 'new') {
          const i = Number(idx), row = m.hdrs[i];
          if (row) {
            const original = row.origKey;
            const curName = String(m.form[`hdrK${i}`] ?? original).trim();
            const keep = Boolean(original && curName === original);
            m.hdrDirty ??= {};
            m.hdrDirty[row.id] = !keep || (m.hdrVisible?.[row.id] ? e.target.value !== (m.revealedHeaders?.[original] ?? '') : e.target.value !== '');
          }
        }
        return false;
      }
      return false;
    },
  };
}
