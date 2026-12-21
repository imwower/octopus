// 设置 · 用户管理与统一预授权选择器（owner 专用）。
// 用到的 cmd：user.list、user.create、user.update、user.reset_password、user.disable、user.enable、rule.grant、rule.revoke、app.list。
import { userAccountError, isOwner } from '../model.js';
import { esc, field, opt, ask } from '../ui.js';

const USER_ROLES = [['member', '成员'], ['owner', 'Owner']];
const PREGRANT_MODES = [['none', '未授权'], ['read', '应用只读'], ['all', '整个应用'], ['custom', '自选命令']];
export const FORBIDDEN_PREGRANT_APPS = new Set([
  'daemon', 'schedule', 'schedules', 'credential', 'user', 'rule', 'approval',
  'account', 'app', 'connector', 'browsers', 'role', 'event', 'log',
  'system', 'desktop', 'node', 'token', 'peer', 'provider', 'target', 'grant_token',
]);

export function isGrantableApp(app) {
  if (!app || app.enabled === false || app.kind === 'node') return false;
  if (app.grantable === false) return false;
  const lower = String(app.name ?? '').toLowerCase();
  const prefix = lower.split('.')[0];
  if (FORBIDDEN_PREGRANT_APPS.has(lower) || FORBIDDEN_PREGRANT_APPS.has(prefix)) return false;
  if (app.connector && FORBIDDEN_PREGRANT_APPS.has(String(app.connector).toLowerCase())) return false;
  return true;
}

export function grantableAppCmds(app) {
  const cmds = Array.isArray(app?.cmds) ? app.cmds : [];
  return cmds.filter(c => c && c.owner_only !== true && c.ownerOnly !== true && c.grantable !== false);
}

function removePregrantItem(pg, item) {
  if (!pg || !item) return;
  if (!item.app && (item.cmd === 'project.create' || item.cmd === 'channel.create')) {
    pg.caps = (pg.caps ?? []).filter(c => c !== item.cmd);
    return;
  }
  if (item.app && pg.apps?.[item.app]) {
    const cur = pg.apps[item.app];
    if (item.cmd === '*:read' || item.cmd === '*') {
      pg.apps = { ...pg.apps, [item.app]: { mode: 'none', cmds: [] } };
    } else if (cur.mode === 'custom') {
      const cmds = (cur.cmds ?? []).filter(c => c !== item.cmd);
      pg.apps = { ...pg.apps, [item.app]: cmds.length ? { mode: 'custom', cmds } : { mode: 'none', cmds: [] } };
    }
  }
}

export function createPregrantState(open = false) {
  return { open, project: '', caps: [], apps: {} };
}

export function pregrantCount(pg) {
  if (!pg) return 0;
  let n = pg.caps?.length ?? 0;
  for (const cfg of Object.values(pg.apps ?? {})) {
    if (cfg?.mode === 'read' || cfg?.mode === 'all') n += 1;
    else if (cfg?.mode === 'custom') n += (cfg.cmds?.length ?? 0);
  }
  return n;
}

export function collectPregrants(pg, { mode = 'user' } = {}) {
  if (!pg) return [];
  const out = [];
  const scope = mode === 'channel' ? 'project' : (pg.project ? 'project' : 'all');
  const projectPart = mode === 'user' && pg.project ? { project: pg.project } : {};
  for (const cap of pg.caps ?? []) {
    if (cap === 'project.create') {
      out.push({ scope: 'all', cmd: 'project.create' });
    } else if (cap === 'channel.create') {
      out.push({ scope, ...projectPart, cmd: 'channel.create' });
    }
  }
  for (const [appName, cfg] of Object.entries(pg.apps ?? {})) {
    if (!cfg || cfg.mode === 'none') continue;
    if (cfg.mode === 'read') out.push({ scope, ...projectPart, app: appName, cmd: '*:read' });
    else if (cfg.mode === 'all') out.push({ scope, ...projectPart, app: appName, cmd: '*' });
    else if (cfg.mode === 'custom') {
      for (const cmdName of cfg.cmds ?? []) {
        out.push({ scope, ...projectPart, app: appName, cmd: cmdName });
      }
    }
  }
  return out;
}

export function applyPregrantAction(pg, kind, { v, app, cmd }) {
  if (!pg) return false;
  if (kind === 'toggle') {
    pg.open = !pg.open;
    return true;
  }
  if (kind === 'cap') {
    pg.caps = pg.caps.includes(v) ? pg.caps.filter(x => x !== v) : [...pg.caps, v];
    return true;
  }
  if (kind === 'mode' && app) {
    const prev = pg.apps[app] ?? { mode: 'none', cmds: [] };
    pg.apps = { ...pg.apps, [app]: { mode: v, cmds: v === 'custom' ? (prev.cmds ?? []) : [] } };
    return true;
  }
  if (kind === 'cmd' && app && cmd) {
    const prev = pg.apps[app] ?? { mode: 'custom', cmds: [] };
    const cmds = prev.cmds.includes(cmd) ? prev.cmds.filter(x => x !== cmd) : [...prev.cmds, cmd];
    pg.apps = { ...pg.apps, [app]: { mode: 'custom', cmds } };
    return true;
  }
  return false;
}

export function renderPregrantPicker(pg, { prefix, title, apps = [], projects = [], mode = 'user', disabled = false } = {}) {
  const count = pregrantCount(pg);
  const dis = disabled ? ' disabled' : '';
  const enabledApps = apps.filter(isGrantableApp);
  const scopeSelect = mode === 'user'
    ? `<label class="field"><span>适用范围</span><select class="sel" id="${esc(prefix)}-scope" data-pg-scope="${esc(prefix)}"${dis}>${opt('', '所有项目', pg.project ?? '')}${projects.filter(p => p.kind !== 'internal').map(p => opt(p.id, esc(p.name), pg.project ?? '', true)).join('')}</select></label>`
    : '';
  const caps = mode === 'channel'
    ? [['channel.create', '允许在本项目创建频道']]
    : [['project.create', '允许创建项目'], ['channel.create', '允许创建频道']];
  const capChecks = `<fieldset class="field checks pg-caps"><legend>特殊能力</legend>${caps.map(([cmdName, label]) => `<label><input type="checkbox" data-act="${esc(prefix)}-cap" data-v="${esc(cmdName)}"${pg.caps.includes(cmdName) ? ' checked' : ''}${dis}><span>${label}</span><code translate="no">${esc(cmdName)}</code></label>`).join('')}</fieldset>`;
  const appRows = enabledApps.length
    ? `<div class="pg-apps"><ul class="list pg-app-list">${enabledApps.map(app => {
        const cur = pg.apps[app.name] ?? { mode: 'none', cmds: [] };
        const cmds = grantableAppCmds(app);
        const choices = cmds.length ? PREGRANT_MODES : PREGRANT_MODES.filter(([k]) => k !== 'custom');
        const customBox = cur.mode === 'custom' && cmds.length
          ? `<div class="pg-custom-cmds">${cmds.map(c => `<label class="pg-cmd-check"><input type="checkbox" data-act="${esc(prefix)}-cmd" data-app="${esc(app.name)}" data-cmd="${esc(c.name)}"${cur.cmds.includes(c.name) ? ' checked' : ''}${dis}><code translate="no">${esc(c.name)}</code></label>`).join('')}</div>`
          : '';
        return `<li class="pg-app-row"><div class="pg-app-head"><code class="pg-app-name" translate="no">${esc(app.name)}</code><div class="seg pg-mode-seg" role="group" aria-label="${esc(app.name)}">${choices.map(([k, label]) => `<button type="button" data-act="${esc(prefix)}-mode" data-app="${esc(app.name)}" data-v="${k}" aria-pressed="${cur.mode === k}"${dis}>${label}</button>`).join('')}</div></div>${customBox}</li>`;
      }).join('')}</ul></div>`
    : '<p class="muted small">当前没有可预授权的应用</p>';
  return `<div class="pregrant-box">
    <button type="button" class="link pregrant-toggle" id="${esc(prefix)}-toggle" data-act="${esc(prefix)}-toggle" aria-expanded="${Boolean(pg.open)}"${dis}><span class="role-caret" aria-hidden="true"></span><span>${title}</span>${count ? `<span class="tag">${count}</span>` : ''}</button>
    <div class="pregrant-body"${pg.open ? '' : ' hidden'}>${pg.open ? `${scopeSelect}${capChecks}${appRows}` : ''}</div>
  </div>`;
}

export function renderGrantSummaryRow(r, { projectName, time, canRevoke = false, busy = false } = {}) {
  const scope = r.scope === 'all' ? '所有项目' : `<span translate="no">${esc(projectName(r.project))}</span>`;
  const target = r.app ? `<code translate="no">${esc(r.app)}</code> · <code translate="no">${esc(r.cmd)}</code>` : `<code translate="no">${esc(r.cmd)}</code>`;
  const source = r.source === 'pregrant' ? '预授权' : '审批授权';
  const exp = r.expires_at ? `<span class="muted small">有效期至 ${time(r.expires_at)}</span>` : '';
  return `<li class="grant-row"><div class="item-row">
    <span class="item-main"><span class="grant-cmd">${target}</span><span class="muted small">${scope} · ${source}${exp ? ` · ${exp}` : ''}</span></span>
    ${canRevoke ? `<button type="button" class="btn sm danger" data-act="user-grant-revoke" data-id="${r.id}"${busy ? ' disabled' : ''}>撤销</button>` : ''}
  </div></li>`;
}

export function userPages(ctx) {
  const st = () => ctx.state('users', () => ({ busyId: null, err: '', notice: '' }));
  const users = () => ctx.data('users').value ?? [];
  const activeOwnerCount = () => users().filter(u => u.role === 'owner' && u.status === 'active').length;
  const projectName = id => ctx.projectOf(id)?.name ?? id ?? '';

  function userRow(u) {
    const S = st();
    const isSelf = ctx.P.me?.id === u.id;
    const lastOwner = u.role === 'owner' && u.status === 'active' && activeOwnerCount() <= 1;
    const disabled = u.status === 'disabled';
    const busy = S.busyId === u.id;
    const asking = ctx.P.confirm?.kind === 'user-disable' && ctx.P.confirm.id === u.id;
    const grantCount = u.grant_count ?? u.grants?.length ?? 0;
    return `<li class="user-row${disabled ? ' is-off' : ''}" data-user-id="${esc(u.id)}">
      <div class="item-row">
        <span class="item-main">
          <span class="user-title"><span class="item-name" translate="no">${esc(u.display_name)}</span> <code class="muted small" translate="no">@${esc(u.account)}</code></span>
          <span class="user-tags">
            <span class="tag">${u.role === 'owner' ? 'Owner' : '成员'}</span>
            ${disabled ? '<span class="tag warn">已禁用</span>' : ''}
            ${u.has_password === false ? '<span class="tag">无 Web 密码</span>' : ''}
            ${grantCount ? `<span class="muted small">${grantCount} 条授权</span>` : ''}
          </span>
        </span>
        <div class="item-actions">
          <button type="button" class="btn sm" id="user-detail-${esc(u.id)}" data-act="user-detail" data-id="${esc(u.id)}"${busy ? ' disabled' : ''}>详情 / 授权</button>
          <button type="button" class="btn sm" id="user-reset-${esc(u.id)}" data-act="user-reset-pw" data-id="${esc(u.id)}"${busy ? ' disabled' : ''}>重置密码</button>
          ${disabled
            ? `<button type="button" class="btn sm" id="user-toggle-${esc(u.id)}" data-act="user-enable" data-id="${esc(u.id)}"${busy ? ' disabled' : ''}>启用</button>`
            : `<button type="button" class="btn sm danger" id="user-toggle-${esc(u.id)}" data-act="user-disable" data-id="${esc(u.id)}"${busy || isSelf || lastOwner ? ' disabled' : ''}>禁用</button>`}
        </div>
      </div>
      ${asking ? ask('禁用后将立即吊销该用户的登录会话与连接。', 'user-disable-ok', u.id, '禁用') : ''}
    </li>`;
  }

  function usersView() {
    if (!isOwner(ctx.P)) return '<div class="head"><h1 data-pl>用户</h1></div><div class="scroll"><div class="pad"><div class="card-empty"><span>仅 Owner 可管理用户</span></div></div></div>';
    const S = st();
    const got = ctx.need('users');
    const head = '<div class="head"><h1 data-pl>用户</h1><button class="btn primary sm" id="user-add-btn" data-act="user-add">开通账号</button></div>';
    if (got.block) return `${head}<div class="scroll"><div class="pad">${got.block}</div></div>`;
    const list = got.values[0];
    const body = list.length
      ? `<ul class="list user-list">${list.map(userRow).join('')}</ul>`
      : '<div class="card-empty"><span>还没有用户</span></div>';
    return `${head}<div class="scroll"><div class="pad">
      ${S.notice ? `<div class="banner" role="status">${esc(S.notice)}</div>` : ''}
      ${S.err ? `<p class="field-err" role="alert">${esc(S.err)}</p>` : ''}
      <section class="card">${body}</section>
    </div></div>`;
  }

  // ---------- 开通账号弹窗 ----------
  function createModal(m) {
    const role = m.form.uRole || 'member';
    const apps = ctx.data('apps').value ?? [];
    const pregrantHtml = role === 'member'
      ? renderPregrantPicker(m.pg, { prefix: 'ucpg', title: '预授权应用与功能', apps, projects: ctx.P.projects, mode: 'user', disabled: m.busy })
      : '';
    const body = field('uAccount', '账号', { req: true, ph: '例如 alice' }, m)
      + field('uDisplayName', '显示名', { req: true }, m)
      + `<label class="field"><span>身份</span><select class="sel" id="f-uRole" data-field="uRole"${m.busy ? ' disabled' : ''}>${USER_ROLES.map(([v, l]) => opt(v, l, role)).join('')}</select></label>`
      + field('uPassword', '初始密码', { type: 'password', secret: true, ac: 'new-password', ph: '留空表示仅外部身份，稍后可重置密码' }, m)
      + field('uDingtalkId', '钉钉 Staff ID（可选）', { ph: '用于映射钉钉外部账号' }, m)
      + pregrantHtml;
    return {
      title: '开通账号',
      modalClass: 'modal-md',
      fixed: true,
      body,
      actions: `<button class="btn primary" data-act="user-create-ok"${m.busy ? ' disabled' : ''}>开通</button>`,
    };
  }

  async function submitCreate() {
    const m = ctx.P.modal;
    if (!m || m.kind !== 'user-create' || m.busy) return;
    ctx.readModal();
    const account = (m.form.uAccount ?? '').trim().toLowerCase();
    const display_name = (m.form.uDisplayName ?? '').trim();
    const role = m.form.uRole || 'member';
    const password = m.form.uPassword ?? '';
    const dingtalk = (m.form.uDingtalkId ?? '').trim();
    const errs = {};
    const accErr = userAccountError(account);
    if (accErr) errs.uAccount = accErr;
    if (!display_name) errs.uDisplayName = '请填写显示名';
    if (password && password === 'admin') errs.uPassword = '不能用默认密码';
    if (Object.keys(errs).length) { ctx.failModal(errs); ctx.render(); return; }
    const pregrants = role === 'member' ? collectPregrants(m.pg, { mode: 'user' }) : [];
    const args = {
      account,
      display_name,
      role,
      ...(password ? { password } : {}),
      ...(dingtalk ? { external_ids: { dingtalk_staff_id: dingtalk } } : {}),
      ...(pregrants.length ? { pregrants } : {}),
    };
    await ctx.submit(m, 'user:create', 'user.create', args, {
      done() {
        st().notice = '';
        st().err = '';
        ctx.refresh('users', 'userDirectory');
        ctx.refreshRules();
      },
      fail(error) {
        if (error?.code === 'CONFLICT') {
          ctx.failModal({ uAccount: '该账号已存在' }, '#f-uAccount');
          return;
        }
        const detail = (error?.code === 'FORBIDDEN' || error?.code === 'INVALID_ARGUMENTS') && error?.detail ? error.detail : '';
        ctx.failModal({ _: detail || '无法开通账号，请重试。' }, '.modal .btn.primary');
      },
    });
  }

  // ---------- 重置密码弹窗 ----------
  function resetPwModal(m) {
    const u = users().find(x => x.id === m.uid);
    const label = u ? `${u.display_name} (@${u.account})` : m.uid;
    return {
      title: '重置密码',
      modalClass: 'modal-sm',
      body: `<p class="muted small" translate="no">${esc(label)}</p>`
        + field('uResetPw', '新密码', { req: true, type: 'password', secret: true, ac: 'new-password' }, m)
        + field('uResetPwConfirm', '确认新密码', { req: true, type: 'password', secret: true, ac: 'new-password' }, m),
      actions: `<button class="btn primary" data-act="user-reset-pw-ok"${m.busy ? ' disabled' : ''}>重置</button>`,
    };
  }

  async function submitResetPw() {
    const m = ctx.P.modal;
    if (!m || m.kind !== 'user-reset-pw' || m.busy) return;
    ctx.readModal();
    const pw = m.form.uResetPw ?? '', confirm = m.form.uResetPwConfirm ?? '';
    const errs = {};
    if (!pw) errs.uResetPw = '请填写新密码';
    else if (pw === 'admin') errs.uResetPw = '不能用默认密码';
    if (pw && pw !== confirm) errs.uResetPwConfirm = '两次输入的新密码不一致';
    if (Object.keys(errs).length) { ctx.failModal(errs); ctx.render(); return; }
    await ctx.submit(m, `user:reset:${m.uid}`, 'user.reset_password', { id: m.uid, new_password: pw }, {
      done() {
        st().notice = '密码已重置，该用户现有会话已失效。';
        ctx.refresh('users');
      },
      fail() { ctx.failModal({ _: '无法重置密码，请重试。' }, '.modal .btn.primary'); },
    });
  }

  // ---------- 用户详情与授权弹窗 ----------
  function detailModal(m) {
    const u = users().find(x => x.id === m.uid);
    if (!u) return { title: '用户详情', modalClass: 'modal-md', body: '<p class="muted">用户不存在</p>', actions: '' };
    const lastOwner = u.role === 'owner' && u.status === 'active' && activeOwnerCount() <= 1;
    const role = m.form.udRole || u.role;
    const apps = ctx.data('apps').value ?? [];
    const rulesSource = Array.isArray(ctx.P.rules)
      ? ctx.P.rules.filter(r => r.grantee_type === 'user' && r.grantee_id === u.id)
      : (u.grants ?? []);
    const grantsHtml = rulesSource.length
      ? `<ul class="list grant-list">${rulesSource.map(r => renderGrantSummaryRow(r, { projectName, time: ctx.time, canRevoke: true, busy: m.busy || m.grantBusy })).join('')}</ul>`
      : '<div class="card-empty"><span>暂无生效授权</span></div>';
    const addGrantHtml = u.role === 'member'
      ? `<div class="user-grant-add">
          ${renderPregrantPicker(m.pg, { prefix: 'udpg', title: '+ 添加预授权', apps, projects: ctx.P.projects, mode: 'user', disabled: m.busy || m.grantBusy })}
          ${m.pg.open ? `<div class="row user-grant-add-acts"><button type="button" class="btn primary sm" data-act="user-grant-add-ok"${m.busy || m.grantBusy || !pregrantCount(m.pg) ? ' disabled' : ''}>添加授权</button></div>` : ''}
        </div>`
      : '<p class="muted small">Owner 默认拥有全局管理与审批权限。</p>';
    const body = `<section class="user-detail-sec">
        <div class="user-detail-meta"><strong translate="no">${esc(u.display_name)}</strong> <code translate="no">@${esc(u.account)}</code> <span class="tag">${u.status === 'disabled' ? '已禁用' : '已启用'}</span></div>
        ${field('udDisplayName', '显示名', { req: true }, m)}
        <label class="field"><span>身份</span><select class="sel" id="f-udRole" data-field="udRole"${m.busy || lastOwner ? ' disabled' : ''}>${USER_ROLES.map(([v, l]) => opt(v, l, role)).join('')}</select></label>
        ${field('udDingtalkId', '钉钉 Staff ID（可选）', {}, m)}
        <div class="row"><button type="button" class="btn sm primary" data-act="user-update-ok"${m.busy ? ' disabled' : ''}>保存信息</button>${m.infoSaved ? '<span class="muted small" role="status">已保存</span>' : ''}</div>
      </section>
      <section class="user-detail-sec">
        <h3 class="sub-h">生效授权</h3>
        ${m.grantErr ? `<p class="field-err" role="alert">${esc(m.grantErr)}</p>` : ''}
        <div class="card">${grantsHtml}</div>
        ${addGrantHtml}
      </section>`;
    return {
      title: '用户详情与授权',
      modalClass: 'modal-md',
      fixed: true,
      close: true,
      cancel: false,
      body,
      actions: '<button class="btn" data-act="modal-close">关闭</button>',
    };
  }

  async function saveUserInfo() {
    const m = ctx.P.modal, page = ctx.P;
    if (!m || m.kind !== 'user-detail' || m.busy) return;
    ctx.readModal();
    const u = users().find(x => x.id === m.uid);
    if (!u) return;
    const display_name = (m.form.udDisplayName ?? '').trim();
    const role = m.form.udRole || u.role;
    const dingtalk = (m.form.udDingtalkId ?? '').trim();
    if (!display_name) { ctx.failModal({ udDisplayName: '请填写显示名' }); ctx.render(); return; }
    const external_ids = { ...(u.external_ids ?? {}) };
    if (dingtalk) external_ids.dingtalk_staff_id = dingtalk;
    else delete external_ids.dingtalk_staff_id;
    m.busy = true;
    m.errs = {};
    m.infoSaved = false;
    ctx.render();
    try {
      await ctx.write(`user:update:${u.id}`, 'user.update', { id: u.id, display_name, role, external_ids });
      if (page !== ctx.P) return;
      m.infoSaved = true;
      await ctx.refresh('users', 'userDirectory');
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      m.errs = { _: error?.code === 'CONFLICT' ? '不能降级系统最后一个活跃 Owner' : '无法保存，请重试。' };
    } finally {
      m.busy = false;
      if (page === ctx.P) ctx.render();
    }
  }

  async function addUserGrants() {
    const m = ctx.P.modal, page = ctx.P;
    if (!m || m.kind !== 'user-detail' || m.grantBusy) return;
    const items = collectPregrants(m.pg, { mode: 'user' });
    if (!items.length) return;
    m.grantBusy = true;
    m.grantErr = '';
    ctx.render();
    let written = 0;
    try {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        await ctx.write(`grant:${m.uid}:${i}:${Date.now()}`, 'rule.grant', {
          grantee_type: 'user',
          grantee_id: m.uid,
          scope: item.scope,
          ...(item.project ? { project: item.project } : {}),
          ...(item.app ? { app: item.app } : {}),
          cmd: item.cmd,
        });
        if (page !== ctx.P) return;
        written++;
        removePregrantItem(m.pg, item);
      }
      m.pg = createPregrantState(false);
      await Promise.all([ctx.refresh('users'), ctx.refreshRules()]);
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      const detail = (error?.code === 'FORBIDDEN' || error?.code === 'INVALID_ARGUMENTS') && error?.detail ? error.detail : '';
      m.grantErr = detail || '无法添加授权，请重试。';
      if (written > 0) await Promise.all([ctx.refresh('users'), ctx.refreshRules()]);
    } finally {
      m.grantBusy = false;
      if (page === ctx.P) ctx.render();
    }
  }

  async function revokeUserGrant(ruleId) {
    const m = ctx.P.modal, page = ctx.P;
    if (!m || m.kind !== 'user-detail' || m.grantBusy) return;
    m.grantBusy = true;
    m.grantErr = '';
    ctx.render();
    try {
      await ctx.write(`revoke:${ruleId}`, 'rule.revoke', { id: Number(ruleId) });
      if (page !== ctx.P) return;
      ctx.P.rules = (ctx.P.rules ?? []).filter(r => r.id !== Number(ruleId));
      await Promise.all([ctx.refresh('users'), ctx.refreshRules()]);
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      m.grantErr = '无法撤销授权，请重试。';
    } finally {
      m.grantBusy = false;
      if (page === ctx.P) ctx.render();
    }
  }

  async function toggleUserStatus(id, enable) {
    const S = st(), page = ctx.P;
    if (S.busyId) return;
    S.busyId = id;
    S.err = '';
    S.notice = '';
    ctx.render();
    try {
      await ctx.write(`user:${enable ? 'enable' : 'disable'}:${id}`, enable ? 'user.enable' : 'user.disable', { id });
      if (page !== ctx.P) return;
      if (ctx.P.confirm?.id === id) ctx.P.confirm = null;
      await ctx.refresh('users', 'userDirectory');
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      S.err = enable ? '无法启用该用户，请重试。' : '无法禁用该用户，请重试。';
    } finally {
      S.busyId = null;
      if (page === ctx.P) ctx.render();
    }
  }

  function pregrantActs(prefix, modalKind) {
    return {
      [`${prefix}-toggle`]: () => {
        const m = ctx.P.modal;
        if (m?.kind !== modalKind) return false;
        ctx.readModal();
        applyPregrantAction(m.pg, 'toggle', {});
        ctx.S.focus = `#${prefix}-toggle`;
      },
      [`${prefix}-cap`]: el => {
        const m = ctx.P.modal;
        if (m?.kind !== modalKind) return false;
        ctx.readModal();
        applyPregrantAction(m.pg, 'cap', { v: el.dataset.v });
      },
      [`${prefix}-mode`]: el => {
        const m = ctx.P.modal;
        if (m?.kind !== modalKind) return false;
        ctx.readModal();
        applyPregrantAction(m.pg, 'mode', { app: el.dataset.app, v: el.dataset.v });
      },
      [`${prefix}-cmd`]: el => {
        const m = ctx.P.modal;
        if (m?.kind !== modalKind) return false;
        ctx.readModal();
        applyPregrantAction(m.pg, 'cmd', { app: el.dataset.app, cmd: el.dataset.cmd });
      },
    };
  }

  return {
    views: { users: usersView },
    keys: { users: ['users', 'apps'] },
    modals: { 'user-create': createModal, 'user-reset-pw': resetPwModal, 'user-detail': detailModal },
    enter: { 'f-uAccount': 'user-create-ok', 'f-uDisplayName': 'user-create-ok', 'f-uResetPw': 'user-reset-pw-ok', 'f-uResetPwConfirm': 'user-reset-pw-ok' },
    acts: {
      'user-add': el => {
        st().notice = '';
        st().err = '';
        ctx.data('apps');
        ctx.openModal({ kind: 'user-create', form: { uRole: 'member' }, pg: createPregrantState(false) }, el);
        ctx.S.focus = '#f-uAccount';
      },
      'user-create-ok': () => { submitCreate(); return false; },
      'user-reset-pw': el => {
        st().notice = '';
        ctx.openModal({ kind: 'user-reset-pw', uid: el.dataset.id }, el);
        ctx.S.focus = '#f-uResetPw';
      },
      'user-reset-pw-ok': () => { submitResetPw(); return false; },
      'user-detail': el => {
        const u = users().find(x => x.id === el.dataset.id);
        if (!u) return false;
        ctx.data('apps');
        ctx.refreshRules();
        ctx.openModal({
          kind: 'user-detail',
          uid: u.id,
          form: { udDisplayName: u.display_name, udRole: u.role, udDingtalkId: u.external_ids?.dingtalk_staff_id ?? '' },
          pg: createPregrantState(false),
          grantBusy: false,
          grantErr: '',
          infoSaved: false,
        }, el);
      },
      'user-update-ok': () => { saveUserInfo(); return false; },
      'user-grant-add-ok': () => { addUserGrants(); return false; },
      'user-grant-revoke': el => { revokeUserGrant(el.dataset.id); return false; },
      'user-disable': el => {
        ctx.P.confirm = { kind: 'user-disable', id: el.dataset.id, ret: `#user-toggle-${el.dataset.id}` };
        st().err = '';
        ctx.S.focus = '.inline-ask .danger-solid';
      },
      'user-disable-ok': el => { toggleUserStatus(el.dataset.id, false); return false; },
      'user-enable': el => { toggleUserStatus(el.dataset.id, true); return false; },
      ...pregrantActs('ucpg', 'user-create'),
      ...pregrantActs('udpg', 'user-detail'),
    },
    onInput(e) {
      const m = ctx.P.modal;
      if (!m) return false;
      if (e.target.id === 'f-uRole' && m.kind === 'user-create') {
        m.form.uRole = e.target.value;
        ctx.S.focus = '#f-uRole';
        return true;
      }
      const pgScope = e.target.dataset?.pgScope;
      if ((pgScope === 'ucpg' && m.kind === 'user-create') || (pgScope === 'udpg' && m.kind === 'user-detail')) {
        m.pg.project = e.target.value;
        ctx.S.focus = `#${pgScope}-scope`;
        return true;
      }
      return false;
    },
    onChange(e) {
      return this.onInput(e);
    },
  };
}
