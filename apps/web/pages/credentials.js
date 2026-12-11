// 设置 · 凭证（docs/ui.md 第 5.2 节）。凭证默认掩码，管理员可按需点击查看。
import { credentialNameError } from '../model.js';
import { esc, I, opt, field, statusPill, TYPE_LABEL } from '../ui.js';

const TYPES = ['token', 'password', 'key', 'headers'];
const SECRET_LABEL = { password: '密码', token: '令牌', key: '密钥' };
const MASK = '••••••••';
const MAX_KEY_BYTES = 64 * 1024;
const IN_USE = '请先在引用应用中解绑或更换凭证。';
const hasUsername = type => type === 'password' || type === 'key';
let hdrRowSeq = 0;
const makeHdrRow = (origKey = '') => ({ id: `h${++hdrRowSeq}`, origKey });
const headerRows = m => m.hdrs.map((row, i) => [m.form[`hdrK${i}`] ?? row.origKey, m.form[`hdrV${i}`] ?? '', row, i]);
const secretEyeBtn = ({ id, act, visible, label, disabled = false, extra = '' }) =>
  `<button type="button" class="icon cred-eye" id="${id}" data-act="${act}"${extra} aria-label="${visible ? `隐藏${label}` : `查看${label}`}" aria-pressed="${Boolean(visible)}"${disabled ? ' disabled' : ''}>${visible ? I.eyeOff : I.eye}</button>`;

function serverError(error, type) {
  const detail = error.code === 'INVALID_ARGUMENTS' ? error.detail : '';
  if (/已有同名凭证/.test(detail)) return { name: '已有同名凭证' };
  if (/用户名/.test(detail)) return { username: '用户名不能含空白' };
  if (/请求头/.test(detail)) return { hdrs: '请检查请求头名称和值' };
  if (SECRET_LABEL[type] && /令牌|密码|密钥|secret/.test(detail)) return { secret: '请检查凭证内容' };
  return { _: '无法保存，请重试。' };
}
const focusOf = e => e._ ? '.modal .btn.primary' : e.hdrs ? '#hdr-k-new' : undefined;

export function credentialPages(ctx) {
  const st = () => ctx.state('credentials', () => ({ q: '', type: 'all', sel: null, shownKey: '', revealed: null, revealBusy: false, revealErr: '', revealSeq: 0 }));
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
      && (!q || [c.name, TYPE_LABEL[c.type]].some(x => x.toLowerCase().includes(q))));
    const sel = filtered.find(c => c.id === F.sel) ?? filtered[0];
    const shownKey = sel ? `${sel.id}:${sel.version}` : '';
    if (F.shownKey !== shownKey) {
      F.shownKey = shownKey;
      clearRevealed();
    }
    const rows = filtered.map(c => `<li><div class="pg-row"><button class="grp-item conn-item${c.status === 'down' ? ' is-off' : ''}" data-act="cred-sel" data-id="${esc(c.id)}" aria-current="${sel?.id === c.id}"><code translate="no">${esc(c.name)}</code><span class="tag">${TYPE_LABEL[c.type]}</span></button></div></li>`).join('');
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
    const shown = S.revealed && S.revealed.id === c.id && S.revealed.version === c.version ? S.revealed : null;
    const eyeBtn = secretEyeBtn({ id: 'cred-reveal', act: 'cred-reveal', extra: ` data-id="${esc(c.id)}"`, visible: shown, label: '凭证内容', disabled: S.revealBusy });
    const errHtml = S.revealErr ? `<span class="field-err" role="alert">${esc(S.revealErr)}</span>` : '';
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

  async function revealDetail(id) {
    const S = st(), c = byId(id);
    if (!c || S.revealBusy) return;
    if (S.revealed?.id === c.id && S.revealed?.version === c.version) {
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
      S.revealed = { id: c.id, version: c.version, ...data };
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
    const err = m.errs.secret, masked = Boolean(editing?.has_secret && !m.secretDirty && !m.secretVisible);
    const attrs = `id="f-secret" data-field="secret" data-secret="1"${err ? ' aria-invalid="true" aria-describedby="e-secret"' : ''}`;
    return `<div class="field"><label for="f-secret">${label}${editing ? '' : ' <span class="req" aria-hidden="true">*</span>'}</label>
      <div class="secret-input"><input class="txt${masked ? ' is-masked' : ''}" ${attrs} type="${m.secretVisible ? 'text' : 'password'}" autocomplete="off" spellcheck="false" value="" placeholder="${masked ? MASK : ''}">${modalSecretEye(m)}</div>${err ? `<span class="field-err" id="e-secret">${esc(err)}</span>` : ''}</div>`;
  }

  async function toggleModalSecret() {
    const m = ctx.P.modal;
    if (!m || m.kind !== 'cred' || m.busy || m.revealBusy) return;
    ctx.readModal();
    const editing = byId(m.id);
    if (m.secretVisible) {
      m.secretVisible = false;
      if (editing && !m.secretDirty) m.form.secret = '';
      ctx.S.focus = '#cred-secret-toggle';
      ctx.render();
      return;
    }
    if (!editing || !editing.has_secret || m.secretDirty || m.revealedSecret !== null) {
      if (editing && !m.secretDirty && m.revealedSecret !== null) m.form.secret = m.revealedSecret;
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
      m.revealedHeaders = data.headers ?? {};
      const curIdx = m.hdrs.indexOf(row);
      if (curIdx === -1) return;
      const curName = String(m.form[`hdrK${curIdx}`] ?? row.origKey).trim();
      if (!row.origKey || curName !== row.origKey) return;
      if (!m.hdrDirty[row.id]) m.form[`hdrV${curIdx}`] = m.revealedHeaders[row.origKey] ?? '';
      m.hdrVisible[row.id] = true;
      ctx.S.focus = `#hdr-eye-${curIdx}`;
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

  function credModal(m) {
    const editing = byId(m.id), label = SECRET_LABEL[m.type];
    const typeField = editing ? '' : `<div class="field"><label for="f-cred-type">类型</label><select class="sel" id="f-cred-type">${TYPES.map(t => opt(t, TYPE_LABEL[t], m.type)).join('')}</select></div>`;
    const hdrRow = (name, index, row) => {
      const draft = index === 'new', original = row?.origKey ?? '', rowKey = draft ? 'new' : row.id;
      const keep = Boolean(editing && original && name.trim() === original);
      const visible = Boolean(m.hdrVisible?.[rowKey]);
      const masked = Boolean(keep && !m.hdrDirty?.[rowKey] && !visible);
      const eyeBtn = secretEyeBtn({ id: `hdr-eye-${index}`, act: 'hdr-secret-toggle', extra: ` data-i="${index}"`, visible, label: '请求头的值', disabled: m.busy || m.revealBusy });
      return `<div class="attr-row"><input class="txt" id="hdr-k-${index}" data-field="hdrK${index}" value="${esc(name)}" placeholder="X-API-Key" aria-label="请求头名称" autocomplete="off" spellcheck="false"><span class="attr-eq" aria-hidden="true">:</span><div class="secret-input"><input class="txt${masked ? ' is-masked' : ''}" type="${visible ? 'text' : 'password'}" data-secret="1" data-field="hdrV${index}" value="" placeholder="${masked ? MASK : '值'}" aria-label="请求头的值" autocomplete="off" spellcheck="false">${eyeBtn}</div>${draft ? '<button class="btn sm" id="hdr-add" data-act="hdr-add" aria-label="添加请求头">+</button>' : `<button class="btn sm" data-act="hdr-del" data-i="${index}" aria-label="删除请求头">−</button>`}</div>`;
    };
    const headers = m.type === 'headers' ? `<fieldset class="field cred-hdrs"><legend>请求头 <span class="req" aria-hidden="true">*</span></legend>${headerRows(m).map(([name, , row], i) => hdrRow(name, i, row)).join('')}${hdrRow(m.form.hdrKnew ?? '', 'new')}${m.errs.hdrs ? `<span class="field-err" id="e-hdrs">${esc(m.errs.hdrs)}</span>` : ''}</fieldset>` : '';
    const secretField = m.type === 'key' ? keyField(m, editing)
      : label ? secretInputField(m, editing, label) : '';
    const body = typeField + field('name', '名称', { req: true }, m)
      + (hasUsername(m.type) ? field('username', '用户名', { req: m.type === 'password' }, m) : '')
      + secretField
      + headers;
    return {
      title: editing ? `编辑 ${editing.name}` : '添加凭证', modalClass: 'modal-cred modal-md', fixed: true, close: true,
      meta: editing ? TYPE_LABEL[m.type] : '', body,
      actions: `<button class="btn primary" data-act="cred-save" ${m.busy || m.keyReading ? 'disabled' : ''}>保存</button>`,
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
    const name = String(form.name ?? '').trim(), username = String(form.username ?? '').trim();
    const nameError = credentialNameError(name, creds().filter(c => c.id !== m.id));
    if (nameError) errs.name = nameError;
    if (type === 'password' && !username) errs.username = '请填写用户名';
    const rawSecret = SECRET_LABEL[type] ? (form.secret ?? '') : '';
    const secretChanged = !editing || (m.secretVisible ? Boolean(m.secretDirty) && rawSecret !== (m.revealedSecret ?? '') : Boolean(rawSecret));
    const secret = secretChanged ? rawSecret : '';
    if (!editing && SECRET_LABEL[type] && !secret) errs.secret = `请填写${SECRET_LABEL[type]}`;
    const headers = type === 'headers' ? collectHeaders(m, editing, errs) : undefined;
    if (Object.keys(errs).length) { ctx.failModal(errs, Object.keys(errs).length === 1 ? focusOf(errs) : undefined); ctx.render(); return; }
    const fields = hasUsername(type) && username ? { username } : {};
    const args = {
      ...(!editing || name !== editing.name ? { name } : {}),
      ...(!editing || fields.username !== editing.fields.username ? { fields } : {}),
      ...(secret ? { secret } : {}), ...(headers === undefined ? {} : { headers }),
    };
    await ctx.submit(m, editing ? `credential:${m.id}` : 'credential:new', editing ? 'credential.update' : 'credential.add',
      { ...(editing ? { id: m.id } : { type }), ...args }, {
        done(saved, current) {
          clearRevealed();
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
          const e = serverError(error, type);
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
    ctx.openModal({ kind: 'cred', type: TYPES[0], hdrs: [], secretVisible: false, secretDirty: true, revealedSecret: null, revealedHeaders: null, hdrVisible: {}, hdrDirty: {} }, el);
    ctx.S.focus = '#f-name';
  }

  return {
    views: { credentials: credentialsView },
    keys: { credentials: ['credentials'] },
    modals: { cred: credModal, 'cred-del': delModal },
    acts: {
      'cred-sel': el => { if (st().sel !== el.dataset.id) clearRevealed(); st().sel = el.dataset.id; },
      'cred-reveal': el => { revealDetail(el.dataset.id); return false; },
      'cred-secret-toggle': () => { toggleModalSecret(); return false; },
      'hdr-secret-toggle': el => { toggleModalHeader(el.dataset.i); return false; },
      'cred-add': addCredential,
      'cred-new': addCredential,
      'cred-edit': el => {
        const c = byId(el.dataset.id);
        ctx.openModal({
          kind: 'cred', back: el.dataset.quick ? ctx.P.modal : null, id: c.id, type: c.type,
          form: { name: c.name, ...c.fields }, hdrs: c.header_names.map(name => makeHdrRow(name)),
          secretVisible: false, secretDirty: !c.has_secret, revealedSecret: null, revealedHeaders: null, hdrVisible: {}, hdrDirty: {},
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
      if (e.target.id !== 'f-cred-type') return false;
      ctx.readModal();
      const m = ctx.P.modal;
      cancelKeyRead(m);
      Object.assign(m, { type: e.target.value, form: { name: m.form.name }, hdrs: [], errs: {}, keyFile: '', secretVisible: false, secretDirty: true, revealedSecret: null, revealedHeaders: null, hdrVisible: {}, hdrDirty: {}, revealBusy: false, revealSeq: (m.revealSeq ?? 0) + 1 });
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
      const m = ctx.P.modal;
      if (e.target.id === 'f-secret' && m?.kind === 'cred') {
        const editing = byId(m.id);
        m.secretDirty = !editing || !editing.has_secret || (m.secretVisible ? e.target.value !== (m.revealedSecret ?? '') : e.target.value !== '');
        if (m.type === 'key' && (m.keyFile || m.keyReading)) {
          cancelKeyRead(m);
          m.keyFile = '';
          return true;
        }
        return false;
      }
      if (e.target.dataset?.field?.startsWith('hdrK') && m?.kind === 'cred') {
        const idx = e.target.dataset.field.slice(4);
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
      if (e.target.dataset?.field?.startsWith('hdrV') && m?.kind === 'cred') {
        const idx = e.target.dataset.field.slice(4);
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
