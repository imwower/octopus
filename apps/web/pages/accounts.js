// 设置 · 账号：账号条（修改密码、退出登录）和令牌（docs/ui.md 第 5、5.3 节；design.md 第 6.8 节“令牌”）。
// 用到的 cmd：user.set_password、account.token_issue/list/update/revoke、connector.list、app.list；退出登录走外壳的 /logout。
import { passwordErrors } from '../model.js';
import { esc, field, ask, opt } from '../ui.js';

const POLICIES = [['local', '本机审批'], ['delegate', '委派审批'], ['auto', '自动执行']];
const policyLabels = Object.fromEntries(POLICIES);
const scopeLabel = projects => projects.includes('*') ? '所有项目' : `${projects.length} 个项目`;

export function accountPages(ctx) {
  const st = () => ctx.state('accounts', () => ({ pwDone: false, open: new Set(), err: null, nodeBusy: false, nodeError: false, uiBusy: false, uiErr: '' }));
  const tokens = () => ctx.data('tokens').value ?? [];
  const projectName = id => ctx.projectOf(id)?.name ?? id;

  // ---------- 账号条和令牌卡片 ----------
  function tokenRow(t) {
    const S = st(), open = S.open.has(t.id), live = t.revoked_at === null;
    const names = list => (list.length ? list.map(x => `<code translate="no">${esc(x)}</code>`).join(' ') : '—');
    const asking = ctx.P.confirm?.kind === 'token' && ctx.P.confirm.id === t.id;
    return `<li class="token-row"><div class="item-row">
        <span class="item-main"><span class="item-name" translate="no">${esc(t.label)}</span><span class="muted small"><span>${scopeLabel(t.projects)}</span> · <span>${policyLabels[t.approval_policy]}</span></span></span>
        ${live ? '<span class="pill s-ok">有效</span>' : '<span class="pill s-idle">已撤销</span>'}
        <button class="btn sm" id="tok-scope-${esc(t.id)}" data-act="tok-scope" data-id="${esc(t.id)}" aria-expanded="${open}">查看范围</button>
        ${live ? `<button class="btn sm" id="tok-edit-${esc(t.id)}" data-act="tok-edit" data-id="${esc(t.id)}">编辑令牌</button><button class="btn sm danger" id="tok-revoke-${esc(t.id)}" data-act="tok-revoke" data-id="${esc(t.id)}">撤销</button>` : ''}</div>
      ${asking ? ask('使用这个令牌的所有连接都将无法再连接本机。', 'tok-revoke-ok', t.id, '撤销') + (S.err === t.id ? '<span class="field-err" role="alert">无法撤销，请重试。</span>' : '') : ''}
      <div class="octo-collapse${open ? ' is-open' : ''}" data-collapse-key="tok-scope:${esc(t.id)}"${open ? '' : ' aria-hidden="true" inert'}><div class="octo-collapse-inner">${open ? `<dl class="kv token-scope"><dt>标识</dt><dd><code translate="no">${esc(t.id)}</code></dd><dt>创建时间</dt><dd>${ctx.time(t.created_at)}</dd>${live ? '' : `<dt>撤销时间</dt><dd>${ctx.time(t.revoked_at)}</dd>`}
        <dt>项目</dt><dd>${t.projects.includes('*') ? '所有项目' : names(t.projects.map(projectName))}</dd><dt>审批策略</dt><dd>${policyLabels[t.approval_policy]}</dd></dl>` : ''}</div></div></li>`;
  }
  function tokensCard() {
    const got = ctx.need('tokens');
    const body = got.block ?? (got.values[0].length ? `<ul class="list token-list">${got.values[0].map(tokenRow).join('')}</ul>` : '<div class="card-empty"><span>还没有访问令牌</span><span class="small">点击「创建访问令牌」生成新令牌</span></div>');
    return `<section class="card"><div class="card-head"><h2>访问令牌</h2><button class="btn sm" id="tok-add" data-act="tok-add">创建访问令牌</button></div>${body}</section>`;
  }
  function tokensView() {
    return `<div class="scroll"><div class="pad">${nodeAccessCard()}${tokensCard()}</div></div>`;
  }
  function nodeAccessCard() {
    const status = ctx.need('nodeAccess');
    const state = st();
    const confirm = ctx.P.confirm?.kind === 'node-access' ? ask('其他节点将无法连接本机，令牌保留。', 'node-access-off', '', '禁用') : '';
    const control = status.block ?? `<div class="item-row"><label class="item-main" for="node-access">允许其他节点连接</label><input id="node-access" type="checkbox" class="toggle" role="switch" data-act="node-access"${status.values[0].enabled ? ' checked' : ''}${state.nodeBusy ? ' disabled' : ''}></div>`;
    return `<section class="card pad-s">${control}${confirm}${state.nodeError ? '<p class="field-err" role="alert">无法保存，请重试。</p>' : ''}</section>`;
  }

  async function setNodeAccess(enabled) {
    const state = st(), page = ctx.P;
    if (state.nodeBusy) return;
    state.nodeBusy = true;
    state.nodeError = false;
    ctx.render();
    try {
      await ctx.write('node-access', 'account.node_access_update', { enabled });
      if (page.confirm?.kind === 'node-access') page.confirm = null;
      await ctx.refresh('nodeAccess');
    } catch (error) {
      if (!ctx.gone(error, page)) state.nodeError = true;
    } finally {
      state.nodeBusy = false;
      if (ctx.P === page) {
        ctx.S.focus = '#node-access';
        ctx.render();
      }
    }
  }

  async function runUiVersionAction(cmdName, args, e) {
    if (e && e.isTrusted === false) return false;
    const state = st(), page = ctx.P;
    if (state.uiBusy) return false;
    state.uiBusy = true;
    state.uiErr = '';
    ctx.render();
    try {
      const res = await ctx.cmd(cmdName, args);
      if (ctx.P !== page) return false;
      if (cmdName === 'ui.version_delete' && page.confirm?.kind === 'ui-version-delete') {
        page.confirm = null;
      }
      if (cmdName === 'ui.version_rollback' || cmdName === 'ui.version_reset' || cmdName === 'ui.version_publish' || cmdName === 'ui.version_discard') {
        page.uiPreview = null;
      }
      if (res?.state) ctx.applyUiState?.(res.state, { rollback: cmdName === 'ui.version_rollback' && res.changed });
    } catch (error) {
      if (!ctx.gone(error, page)) {
        if (error?.code === 'CONFLICT' && (cmdName === 'ui.version_publish' || cmdName === 'ui.version_rollback' || cmdName === 'ui.version_reset')) {
          state.uiErr = cmdName === 'ui.version_publish' ? '草稿已更新，请重新确认后发布。' : '草稿已更新，请重新确认。';
          ctx.cmd('ui.version_list').then(latest => {
            if (ctx.P === page && latest) { ctx.applyUiState?.(latest); ctx.render(); }
          }, () => {});
        } else if (error?.code === 'CONFLICT' && cmdName === 'ui.version_delete') {
          state.uiErr = '当前生效的界面版本不能删除。';
        } else {
          state.uiErr = '无法操作界面版本，请重试。';
        }
      }
    } finally {
      state.uiBusy = false;
      if (ctx.P === page) ctx.render();
    }
    return false;
  }

  function uiVersionsCard() {
    const uiState = ctx.P.uiState;
    const state = st();
    return window.OCTO_COPILOT?.renderUiVersionsCard(uiState, {
      escapeMode: ctx.P.uiEscape,
      preview: ctx.P.uiPreview,
      busy: state.uiBusy,
      error: state.uiErr,
      confirmDeleteId: ctx.P.confirm?.kind === 'ui-version-delete' ? ctx.P.confirm.id : null,
      fmtTime: ctx.fmtTime,
    }) ?? '';
  }

  function accountCard() {
    const me = ctx.P.me;
    const name = me?.display_name || me?.account || 'admin';
    const showAccount = me?.account && me.account !== name;
    const roleTag = me?.role ? `<span class="tag">${me.role === 'owner' ? 'Owner' : '成员'}</span>` : '';
    return `<section class="card"><div class="card-head"><h2>账号</h2></div><div class="pad-s"><div class="item-row"><span class="item-main"><span class="user-title"><span class="item-name" translate="no">${esc(name)}</span>${showAccount ? ` <code class="muted small" translate="no">@${esc(me.account)}</code>` : ''} ${roleTag}</span></span>
      ${st().pwDone ? '<span class="muted" role="status">密码已修改</span>' : ''}<button class="btn sm" id="pw-open" data-ai-id="accounts.password" data-ai-human-only="true" data-act="pw-open">修改密码</button><button class="btn sm" id="logout-btn" data-ai-id="accounts.logout" data-ai-human-only="true" data-act="logout">退出登录</button></div></div></section>`;
  }

  // ---------- 签发和编辑令牌（同一个弹窗） ----------
  function tokenModal(m) {
    const projects = ctx.P.projects;
    const choices = projects.map(p => `<li class="svc-item"><label><input type="checkbox" data-act="tok-pick" data-v="${esc(p.id)}"${m.projects.includes(p.id) ? ' checked' : ''}><span translate="no">${esc(p.name)}</span></label></li>`).join('');
    const scope = `<fieldset class="field tok-scope-field"><legend>授权范围 <span class="req" aria-hidden="true">*</span></legend><label class="tok-all"><input type="checkbox" id="tok-all-projects" data-act="tok-all-projects"${m.all ? ' checked' : ''}>所有项目</label>${m.all ? '' : `<div class="tok-list"><ul class="svc-items">${choices}</ul></div>`}${m.errs.picks ? `<span class="field-err" id="e-picks">${esc(m.errs.picks)}</span>` : ''}</fieldset>`;
    const policy = `<label class="field"><span>审批策略</span><select class="sel" id="tok-policy" data-field="approval_policy">${POLICIES.map(([key,label]) => opt(key, label, m.form.approval_policy)).join('')}</select></label>`;
    return { title: m.id ? '编辑令牌' : '创建访问令牌', body: (m.id ? `<p translate="no">${esc(m.label)}</p>` : field('label', '标签', { req: true }, m)) + scope + policy,
      actions: `<button class="btn primary" data-act="tok-save"${m.busy ? ' disabled' : ''}>${m.id ? '保存' : '确定'}</button>` };
  }
  // 原文只在这个弹窗里，关闭后任何地方都读不到。上次没收到响应、同一请求重试时 daemon 只返回令牌记录，原文拿不回来：撤销后重新创建（design.md 第 6.8 节）。
  const onceModal = m => ({
    title: m.ingest ? '入站令牌已签发' : '令牌已创建', modalClass: m.ingest ? 'modal-sm' : undefined, cancel: false,
    body: m.key == null
      ? `<p role="alert">${m.ingest ? '没有收到令牌，请重置入站令牌。' : '没有收到令牌原文，无法再查看。请撤销这枚令牌后重新创建。'}</p>`
      : `<p>只显示这一次，关闭后无法再查看。</p><div class="token-once"><code id="token-val" translate="no">${esc(m.key)}</code><button class="btn sm" id="tok-copy" data-act="tok-copy">${m.copied ? '已复制' : '复制'}</button></div>${m.copyErr ? '<span class="field-err" role="alert">无法复制，请手动选中复制</span>' : ''}`,
    actions: '<button class="btn primary" data-act="modal-close">完成</button>',
  });

  function failToken(error) {
    const gone = error.code === 'INVALID_ARGUMENTS' && /不存在或不可选/.test(error.detail ?? '');
    const revoked = error.code === 'INVALID_ARGUMENTS' && /已撤销/.test(error.detail ?? '');
    if (gone || revoked) ctx.refresh('tokens');
    const e = gone ? { picks: '所选项目已不存在，请重新选择' } : revoked ? { _: '令牌已撤销' } : { _: '无法保存，请重试。' };
    ctx.failModal(e, gone ? '#tok-all-projects' : '.modal .btn.primary');
  }
  async function saveToken() {
    const m = ctx.P.modal;
    if (m.busy) return;
    const label = (m.form.label ?? '').trim();
    const errs = {};
    if (!m.id && !label) errs.label = '请填写标签';
    if (!m.id && label.length > 100) errs.label = '标签最长 100 个字符';
    if (!m.all && !m.projects.length) errs.picks = '至少选择一个项目';
    if (Object.keys(errs).length) { ctx.failModal(errs, errs.label ? '#f-label' : '#tok-all-projects'); ctx.render(); return; }
    const grant = { projects: m.all ? ['*'] : m.projects, approval_policy: m.form.approval_policy };
    if (m.id) {
      await ctx.submit(m, `token:${m.id}`, 'account.token_update', { id: m.id, ...grant }, { done: () => ctx.refresh('tokens'), fail: failToken });
      return;
    }
    await ctx.submit(m, 'token:issue', 'account.token_issue', { label, ...grant }, {
      done(result, current) {
        ctx.refresh('tokens');
        if (!current) return;
        ctx.openModal({ kind: 'token-once', key: result.key }, { id: 'tok-add' });
        // 有原文时点遮罩不关闭：草稿基准置空，总算改过。
        ctx.P.modal.clean = '';
        ctx.S.focus = '#tok-copy';
      },
      fail: failToken,
    });
  }
  async function revoke(id) {
    const S = st(), page = ctx.P;
    S.err = null;
    try {
      await ctx.write(`token-revoke:${id}`, 'account.token_revoke', { id });
      if (ctx.P.confirm?.id === id) ctx.P.confirm = null;
      ctx.S.focus = `#tok-scope-${id}`;
      await ctx.refresh('tokens');
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      S.err = id;
    }
    ctx.render();
  }

  // ---------- 修改密码 ----------
  const pwModal = m => ({
    title: '修改密码',
    body: field('pwCurrent', '当前密码', { req: true, type: 'password', secret: true, ac: 'current-password' }, m)
      + field('pwNew', '新密码', { req: true, type: 'password', secret: true, ac: 'new-password' }, m)
      + field('pwConfirm', '确认新密码', { req: true, type: 'password', secret: true, ac: 'new-password' }, m)
      + `<input type="text" autocomplete="username" value="${esc(ctx.P.me?.account || 'admin')}" hidden>`,
    actions: `<button class="btn primary" data-act="pw-save" data-ai-id="accounts.password.save" data-ai-human-only="true" ${m.busy ? 'disabled' : ''}>保存</button>`,
  });
  async function savePassword() {
    const m = ctx.P.modal;
    if (m.busy) return;
    const errs = passwordErrors(m.form);
    if (Object.keys(errs).length) { ctx.failModal(errs); ctx.render(); return; }
    await ctx.submit(m, 'password', 'user.set_password', { current_password: m.form.pwCurrent, new_password: m.form.pwNew }, {
      done: () => { st().pwDone = true; },
      fail(error) {
        const e = error.code === 'CURRENT_PASSWORD_INCORRECT' ? { pwCurrent: '当前密码不正确' }
          : error.code === 'TOO_MANY_ATTEMPTS' ? { pwCurrent: '尝试次数过多，请稍后再试' }
            : error.code === 'INVALID_ARGUMENTS' ? { pwNew: '不能用默认密码' } : { _: '无法保存，请重试。' };
        ctx.failModal(e, e._ ? '.modal .btn.primary' : undefined);
      },
    });
  }

  return {
    views: { tokens: tokensView },
    keys: { tokens: ['tokens', 'nodeAccess'] },
    accountCard, uiVersionsCard, nodeAccessCard, tokensCard,
    modals: { password: pwModal, token: tokenModal, 'token-once': onceModal },
    enter: { 'f-pwCurrent': 'pw-save', 'f-pwNew': 'pw-save', 'f-pwConfirm': 'pw-save', 'f-label': 'tok-save' },
    acts: {
      'ui-version-publish': (el, e) => {
        const draftId = el?.dataset?.draftId || ctx.P.uiState?.draft?.id || '';
        const rawRev = el?.dataset?.draftRev ?? ctx.P.uiState?.draft?.rev;
        const draftRev = Number(rawRev);
        const args = { draft_id: draftId, ...(draftId ? { expected_draft_id: draftId } : {}) };
        if (Number.isInteger(draftRev) && draftRev > 0) args.expected_draft_rev = draftRev;
        return runUiVersionAction('ui.version_publish', args, e);
      },
      'ui-version-discard': (el, e) => {
        const draftId = el?.dataset?.draftId || ctx.P.uiState?.draft?.id || '';
        const rawRev = el?.dataset?.draftRev ?? ctx.P.uiState?.draft?.rev;
        const draftRev = Number(rawRev);
        const args = {};
        if (draftId) {
          args.draft_id = draftId;
          args.expected_draft_id = draftId;
        }
        if (Number.isInteger(draftRev) && draftRev > 0) args.expected_draft_rev = draftRev;
        return runUiVersionAction('ui.version_discard', args, e);
      },
      'ui-version-rollback': (el, e) => {
        const args = { version_id: el?.dataset?.versionId };
        if (el?.dataset?.fromPreview === '1') {
          args.expected_draft_id = ctx.P.uiState?.draft?.id ?? null;
          args.expected_draft_rev = ctx.P.uiState?.draft?.rev ?? null;
        }
        return runUiVersionAction('ui.version_rollback', args, e);
      },
      'ui-version-reset': (el, e) => {
        const args = {};
        if (el?.dataset?.fromPreview === '1') {
          args.expected_draft_id = ctx.P.uiState?.draft?.id ?? null;
          args.expected_draft_rev = ctx.P.uiState?.draft?.rev ?? null;
        }
        return runUiVersionAction('ui.version_reset', args, e);
      },
      'ui-version-preview': el => { ctx.startUiPreview?.(el?.dataset?.versionId || ''); return false; },
      'ui-version-preview-exit': () => { ctx.exitUiPreview?.(); return false; },
      'ui-version-delete': el => {
        const id = el?.dataset?.versionId;
        if (!id) return false;
        ctx.P.confirm = { kind: 'ui-version-delete', id: String(id), ret: `#uiver-del-${id}` };
        st().uiErr = '';
        ctx.S.focus = '.inline-ask .danger-solid';
      },
      'ui-version-delete-ok': (el, e) => {
        const id = el?.dataset?.versionId;
        if (!id) return false;
        return runUiVersionAction('ui.version_delete', { id: String(id) }, e);
      },
      'node-access': () => {
        if (!ctx.data('nodeAccess').value?.enabled) { setNodeAccess(true); return false; }
        ctx.P.confirm = { kind: 'node-access', ret: '#node-access' };
        ctx.S.focus = '.inline-ask .danger-solid';
      },
      'node-access-off': () => { setNodeAccess(false); return false; },
      'pw-open': el => { st().pwDone = false; ctx.openModal({ kind: 'password' }, el); ctx.S.focus = '#f-pwCurrent'; },
      'pw-save': () => { savePassword(); return false; },
      'tok-add': el => ctx.openModal({ kind: 'token', projects: [], all: false, form: { approval_policy: 'local' } }, el),
      'tok-edit': el => {
        const t = tokens().find(x => x.id === el.dataset.id);
        if (!t) return;
        ctx.P.confirm = null;
        ctx.openModal({ kind: 'token', id: t.id, label: t.label, projects: t.projects.filter(id => id !== '*'), all: t.projects.includes('*'), form: { approval_policy: t.approval_policy } }, el);
      },
      'tok-pick': el => {
        ctx.readModal();
        const m = ctx.P.modal, id = el.dataset.v;
        m.projects = m.projects.includes(id) ? m.projects.filter(p => p !== id) : [...m.projects, id];
        delete m.errs.picks;
        ctx.S.focus = `.modal [data-act="tok-pick"][data-v="${id}"]`;
      },
      'tok-all-projects': () => {
        ctx.readModal();
        const m = ctx.P.modal;
        m.all = !m.all;
        delete m.errs.picks;
        ctx.S.focus = '#tok-all-projects';
      },
      'tok-save': () => { ctx.readModal(); saveToken(); return false; },
      'tok-copy': () => {
        const m = ctx.P.modal;
        Promise.resolve().then(() => navigator.clipboard?.writeText ? navigator.clipboard.writeText(m.key) : (() => {
          const range = document.createRange(), selection = window.getSelection();
          range.selectNodeContents(document.getElementById('token-val'));
          selection.removeAllRanges(); selection.addRange(range);
          if (!document.execCommand('copy')) throw new Error('Copy failed');
          selection.removeAllRanges();
        })())
          .then(() => { m.copied = true; m.copyErr = false; }, () => { m.copyErr = true; })
          .finally(() => { if (ctx.P.modal === m) ctx.render(); });
        return false;
      },
      'tok-scope': el => { const { open } = st(), id = el.dataset.id; if (open.has(id)) open.delete(id); else open.add(id); ctx.S.focus = `#tok-scope-${id}`; },
      'tok-revoke': el => { ctx.P.confirm = { kind: 'token', id: el.dataset.id, ret: `#tok-revoke-${el.dataset.id}` }; st().err = null; ctx.S.focus = '.inline-ask .danger-solid'; },
      'tok-revoke-ok': el => { revoke(el.dataset.id); return false; },
    },
  };
}
