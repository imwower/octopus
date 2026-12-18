// 设置 · 连接器
import { connectorNameError, httpUrlError } from '../model.js';
import { esc, field, opt, TYPE_LABEL, appFieldLabel, resourceList, isOfficialConnector, managedConnectorTag, connectorDescription, isOfficialCommandText, isOfficialParamText, matchConnectorQuery, peerEventTags } from '../ui.js';

const TAG = { added: '新增', changed: '说明有变化' };
const AUTH_TAG = { required: '必填', optional: '可选', none: '无需凭证' };
// 指令多于这个数时显示搜索框，弹窗定高、指令列表单独滚动。
const LONG = 6;
const isChange = i => !!(i.change || i.op_changed || i.removed);
const paramRow = (name, p, required) => ({
  name, required, description: typeof p?.description === 'string' ? p.description : '',
  type: Array.isArray(p?.type) ? p.type.filter(v => typeof v === 'string' && v).join(' | ') : typeof p?.type === 'string' ? p.type : '',
});
// 输入 schema 里的参数：名称、类型、是否必填、说明；OpenAPI requestBody 包装的 body 对象展开其字段。
export function paramsOf(schema) {
  const props = schema?.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return [];
  const required = Array.isArray(schema.required) ? schema.required : [];
  const out = [];
  for (const [name, p] of Object.entries(props)) {
    const bodyProps = name === 'body' && p?.type === 'object' && p.properties && typeof p.properties === 'object' && !Array.isArray(p.properties)
      ? p.properties : null;
    if (bodyProps && Object.keys(bodyProps).length) {
      const bodyReq = Array.isArray(p.required) ? p.required : [];
      for (const [fieldName, fieldSchema] of Object.entries(bodyProps)) out.push(paramRow(fieldName, fieldSchema, bodyReq.includes(fieldName)));
      continue;
    }
    out.push(paramRow(name, p, required.includes(name)));
  }
  return out;
}
function rawPayloadJson(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || !Object.keys(schema).length) return '';
  try { return JSON.stringify(schema, null, 2) ?? ''; } catch { return ''; }
}
const fullDesc = i => i.description?.trim() ?? '';
const fieldTypes = { text: '文本', url: '地址', number: '数字', boolean: '是 / 否', select: '选项', list: '列表' };
const argsOf = m => ({ spec: String(m.form.spec ?? '').trim(), ...(m.form.readCred ? { credential: m.form.readCred } : {}) });
const readKey = m => JSON.stringify(argsOf(m));
const paramList = (label, params, official = false) => `<span class="pg-sub">${label}</span><ul class="pg-params">${params.map(p => `<li><code translate="no">${esc(p.name)}</code>${p.type ? `<span class="muted small" translate="no">${esc(p.type)}</span>` : ''}${p.required ? '<span class="tag">必填</span>' : ''}${p.description ? `<span class="muted small"${isOfficialParamText(official, p.description) ? '' : ' translate="no"'}>${esc(p.description)}</span>` : ''}</li>`).join('')}</ul>`;

function connectorEventsOf(schema) {
  const defs = new Map((Array.isArray(schema?.event_defs) ? schema.event_defs : []).filter(d => typeof d?.name === 'string' && d.name).map(d => [d.name, d]));
  const names = [...(Array.isArray(schema?.events) ? schema.events : []), ...defs.keys()];
  const seen = new Set(), list = [];
  for (const name of names) {
    if (typeof name !== 'string' || !name || seen.has(name)) continue;
    seen.add(name);
    const def = defs.get(name);
    const description = typeof def?.description === 'string' ? def.description.trim() : '';
    const payload = paramsOf(def?.payload_schema);
    const payloadJson = payload.length ? '' : rawPayloadJson(def?.payload_schema);
    list.push({ name, description, payload, payloadJson });
  }
  return list;
}

export function connectorPages(ctx) {
  const st = () => ctx.state('connectors', () => ({ sel: null, q: '', preview: null, busy: null, errs: {} }));
  const all = () => ctx.data('connectors').value ?? [];
  const find = name => all().find(x => x.name === name);
  function schemaPreview(schema, official = false) {
    if (!schema) return '<span class="muted small">该连接器无需额外配置</span>';
    const { auth, fields = [], project_options = [] } = schema;
    const types = auth.mode === 'none' ? [] : auth.types ?? [];
    const rows = list => list.map(f => `<li>${appFieldLabel(f, official)}${f.required ? '<span class="tag">必填</span>' : ''}<span class="muted small">${fieldTypes[f.type] ?? esc(f.type)}</span>${f.default !== undefined && f.default !== '' ? `<span class="muted small"><span>默认值</span> <code translate="no">${esc(String(f.default))}</code></span>` : ''}</li>`).join('');
    return `<dl class="pg-req"><dt>凭证</dt><dd><span class="tag">${AUTH_TAG[auth.mode]}</span>${types.length ? `<span class="muted small">${types.map(t => `<span>${TYPE_LABEL[t]}</span>`).join(' / ')}</span>` : ''}</dd>${fields.length ? `<dt>配置项</dt><dd><ul class="pg-schema-fields">${rows(fields)}</ul></dd>` : ''}${project_options.length ? `<dt>项目选项</dt><dd><ul class="pg-schema-fields">${rows(project_options)}</ul></dd>` : ''}</dl>`;
  }
  // 一条指令：收起时一行名称和操作、一行摘要；有完整说明或参数时可展开。
  function cmdItem(m, i, n, official = false) {
    const params = paramsOf(i.input_schema), desc = fullDesc(i), open = m.open?.has(i.name);
    const write = /^(POST|PUT|PATCH|DELETE) /.test(i.op ?? '');
    const tags = (i.removed ? '<span class="tag">已移除</span>' : `${i.change ? `<span class="tag">${TAG[i.change]}</span>` : ''}${i.op_changed ? '<span class="tag">接口变更</span>' : ''}`)
      + (i.supported === false ? '<span class="tag warn">不受支持</span>' : '');
    const sumAttr = isOfficialCommandText(official, i.summary) ? '' : ' lang="en" translate="no"';
    const descAttr = isOfficialCommandText(official, desc) ? '' : ' lang="en" translate="no"';
    const head = `<span class="pg-item-head"><code id="pg-i-${n}" translate="no">${esc(i.name)}</code>${i.op ? `<code class="pg-op${write ? ' is-write' : ''}" translate="no">${esc(i.op)}</code>` : ''}${tags}${desc || params.length ? '<span class="role-caret" aria-hidden="true"></span>' : ''}</span>${i.summary ? `<span class="pg-item-sum muted small"${sumAttr}>${esc(i.summary)}</span>` : ''}`;
    if (!desc && !params.length) return `<li class="${i.removed ? 'is-removed' : ''}"><div class="pg-item-main">${head}</div></li>`;
    const detail = !open ? '' : `<div class="pg-item-detail" id="pg-d-${n}">${desc ? `<p class="pg-desc"${descAttr}>${esc(desc)}</p>` : ''}${params.length ? paramList('参数', params, official) : ''}</div>`;
    return `<li class="${i.removed ? 'is-removed' : ''}"><button type="button" class="pg-item-main" id="pg-t-${n}" data-act="pg-cmd-open" data-v="${esc(i.name)}" aria-expanded="${!!open}"${open ? ` aria-controls="pg-d-${n}"` : ''}>${head}</button>${detail}</li>`;
  }
  function eventItem(m, ev, n) {
    const key = `event:${ev.name}`, open = m.open?.has(key), hasPayload = !!(ev.payload.length || ev.payloadJson);
    const head = `<span class="pg-item-head"><code id="pg-ev-i-${n}" translate="no">${esc(ev.name)}</code>${hasPayload ? '<span class="role-caret" aria-hidden="true"></span>' : ''}</span>${ev.description ? `<span class="app-event-desc muted small" translate="no">${esc(ev.description)}</span>` : ''}`;
    if (!hasPayload) return `<li><div class="pg-item-main">${head}</div></li>`;
    const detail = !open ? '' : `<div class="pg-item-detail" id="pg-ev-d-${n}">${ev.payload.length ? paramList('载荷', ev.payload, false) : `<span class="pg-sub">载荷</span><pre translate="no">${esc(ev.payloadJson)}</pre>`}</div>`;
    return `<li><button type="button" class="pg-item-main" id="pg-ev-t-${n}" data-act="pg-cmd-open" data-v="${esc(key)}" aria-expanded="${!!open}"${open ? ` aria-controls="pg-ev-d-${n}"` : ''}>${head}</button>${detail}</li>`;
  }
  function cmdList(m, editing, schema, official = false, connector = null) {
    const tab = ['opts', 'cmds', 'events'].includes(m.tab) ? m.tab : 'opts';
    const items = m.items ?? [];
    const events = connectorEventsOf(schema);
    const isPeerConnector = Boolean(connector?.builtin && connector?.name === 'peer');
    const diff = editing && m.read ? {
      add: items.filter(i => i.change === 'added').length,
      mod: items.filter(i => !i.removed && (i.change === 'changed' || i.op_changed)).length,
      del: items.filter(i => i.removed).length,
    } : null;
    const changed = diff && diff.add + diff.mod + diff.del > 0;
    const only = changed && m.filter;
    const q = items.length > LONG ? String(m.q ?? '').trim().toLowerCase() : '';
    const rows = items.map((i, n) => [i, n]).filter(([i]) => (!only || isChange(i))
      && (!q || matchConnectorQuery(q, { command: i, official, lang: ctx.S?.lang })));
    const count = !items.length ? '' : `<span class="pg-count muted small">${rows.length === items.length ? items.length : `${rows.length} / ${items.length}`}</span>`;
    const eventCount = !events.length ? '' : `<span class="pg-count muted small">${events.length}</span>`;
    const summary = !changed ? '' : `<span class="pg-diff muted small" translate="no">${[diff.add && `+${diff.add}`, diff.mod && `~${diff.mod}`, diff.del && `−${diff.del}`].filter(Boolean).join(' · ')}</span>`
      + `<button type="button" class="link pg-only" id="pg-only" data-act="pg-only" aria-pressed="${!!only}">仅看变更</button>`;
    const search = items.length > LONG ? `<input class="txt pg-cq" id="pg-cq" type="search" value="${esc(m.q ?? '')}" placeholder="搜索功能" aria-label="搜索功能">` : '';
    const tabs = [['opts', '选项', ''], ['cmds', '功能', count], ['events', '事件', eventCount]].map(([key, label, badge]) => `<button type="button" role="tab" id="pg-tab-${key}" aria-selected="${tab === key}"${tab === key ? '' : ' tabindex="-1"'} aria-controls="pg-panel-${key}" data-act="pg-modal-tab" data-v="${key}"><span>${label}</span>${badge}</button>`).join('');
    const eventsBody = isPeerConnector
      ? `${events.length ? peerEventTags(events.map(ev => ev.name)) : ''}<p class="peer-events-note muted small">自定义事件按具体节点应用动态发现</p>`
      : events.length
        ? `<ul class="pg-items" data-pg-tab="events">${events.map((ev, n) => eventItem(m, ev, n)).join('')}</ul>`
        : '<span class="muted small">无自定义事件</span>';
    return `${m.errs.items ? `<span class="field-err" id="e-items">${esc(m.errs.items)}</span>` : ''}
      <div class="pg-tabbar"><div class="seg-tabs" role="tablist">${tabs}</div>${tab === 'cmds' ? summary + search : ''}</div>
      <section class="pg-panel" role="tabpanel" tabindex="0" id="pg-panel-opts" aria-labelledby="pg-tab-opts"${tab === 'opts' ? '' : ' hidden'}>${tab === 'opts' ? schemaPreview(schema, official) : ''}</section>
      <section class="pg-panel pg-cmd-panel" role="tabpanel" id="pg-panel-cmds" aria-labelledby="pg-tab-cmds"${tab === 'cmds' ? '' : ' hidden'}>${tab !== 'cmds' ? '' : `
        ${!items.length ? '<span class="muted small">还没有功能</span>' : editing && m.read && !changed ? '<span class="muted small">读取结果和上次一致</span>' : ''}
        ${!items.length ? '' : rows.length ? `<ul class="pg-items" data-pg-tab="cmds">${rows.map(([i, n]) => cmdItem(m, i, n, official)).join('')}</ul>` : '<span class="muted small">没有匹配的功能</span>'}`}</section>
      <section class="pg-panel pg-cmd-panel" role="tabpanel" id="pg-panel-events" aria-labelledby="pg-tab-events"${tab === 'events' ? '' : ' hidden'}>${tab !== 'events' ? '' : eventsBody}</section>`;
  }

  function view() {
    const head = '<div class="head"><h1>连接器</h1><button class="btn sm" id="pg-new" data-act="pg-new">添加</button></div>';
    const got = ctx.need('connectors');
    if (got.block) return `${head}<div class="scroll"><div class="pad">${got.block}</div></div>`;
    return resourceList({ head, items: all(), state: st(), searchId: 'pg-q', searchLabel: '搜索连接器或功能', select: 'pg-sel',
      matches: (c, q) => matchConnectorQuery(q, { connector: c, lang: ctx.S?.lang }),
      rowClass: c => c.managed && c.state === 'stopped' ? ' is-off' : '',
      rowTag: c => managedConnectorTag(c),
      noMatch: '没有匹配的连接器或功能', empty: '<li class="card-empty"><span>还没有连接器</span><button class="btn sm primary" id="pg-new-empty" data-act="pg-new">添加连接器</button></li>',
      detail: c => `<div class="card prog-detail">${detail(c)}</div>`,
    });
  }

  function managedLastError(raw) {
    const detail = String(raw ?? '').trim();
    if (!detail) return null;
    if (/镜像构建失败/.test(detail)) return { text: '连接器镜像构建失败，请检查容器环境或网络后重试。', translatable: true };
    if (/容器运行环境不可用|Docker/i.test(detail)) return { text: '容器运行环境不可用，请确认 Docker 已启动后重试。', translatable: true };
    return { text: detail, translatable: false };
  }

  function detail(c) {
    const id = esc(c.name), refs = c.used_by ?? [];
    const S = st();
    const busy = S.busy === c.name;
    const starting = Boolean(c.managed && c.state === 'starting');
    const err = starting ? '' : (S.errs?.[c.name] ?? '');
    const lastErr = !err && c.managed && c.state === 'stopped' ? managedLastError(c.last_error) : null;
    const errHtml = err
      ? `<p class="field-err" role="alert">${esc(err)}</p>`
      : lastErr
        ? `<p class="field-err" role="alert"${lastErr.translatable ? '' : ' translate="no"'}>${esc(lastErr.text)}</p>`
        : '';
    const official = isOfficialConnector(c);
    const descInfo = c.description ? connectorDescription(c, c.description) : null;
    const descHtml = descInfo
      ? `<dt>描述</dt><dd${descInfo.translatable ? '' : ' translate="no"'}>${esc(descInfo.text)}</dd>`
      : '';
    if (c.managed && c.state !== 'running') {
      const caps = Array.isArray(c.capabilities) && c.capabilities.length
        ? `<dt>能力概要</dt><dd class="pg-caps">${c.capabilities.map(cap => `<code translate="no">${esc(cap)}</code>`).join('')}</dd>`
        : '';
      const used = refs.length
        ? `<dt id="pg-used">关联应用</dt><dd class="svc-chips">${refs.map(n => `<button class="link" data-act="svc-open" data-v="${esc(n)}"><code translate="no">${esc(n)}</code></button>`).join('')}</dd>`
        : '';
      const disabled = busy || starting;
      return `<div class="item-row"><h2 class="item-main"><code translate="no">${id}</code></h2><button class="btn sm primary" id="pg-start" data-act="pg-start" data-v="${id}"${disabled ? ' disabled' : ''}>${disabled ? '启动中…' : '启动'}</button></div>${errHtml}
        <dl class="kv"><dt>状态</dt><dd>${managedConnectorTag(c)}</dd>${descHtml}${caps}${used}</dl>`;
    }
    if (S.preview?.id !== c.name) S.preview = { id: c.name, tab: 'opts', errs: {}, open: new Set() };
    S.preview.items = c.cmds;
    const metadata = [c.version, c.protocol].filter(Boolean).map(esc).join(' · ');
    const actions = c.managed
      ? `<button class="btn sm" id="pg-stop" data-act="pg-stop" data-v="${id}"${busy ? ' disabled' : ''}>${busy ? '停止中' : '停止'}</button>`
      : c.builtin ? '' : `<button class="btn sm" id="pg-edit" data-act="pg-edit" data-v="${id}">更新</button><button class="btn sm danger" id="pg-del" data-act="pg-del" data-v="${id}"${refs.length ? ' disabled aria-describedby="pg-used"' : ''}>卸载</button>`;
    const specRow = !c.managed && c.spec ? `<dt>连接器地址</dt><dd><code translate="no">${esc(c.spec)}</code></dd>` : '';
    return `<div class="item-row"><h2 class="item-main"><code translate="no">${id}</code></h2><span class="muted small" translate="no">${metadata}</span>${actions}</div>${errHtml}
      <dl class="kv">${specRow}${descHtml}${c.read_at ? `<dt>最近读取</dt><dd translate="no">${ctx.time(c.read_at)}</dd>` : ''}
      <dt id="pg-used">关联应用</dt><dd class="svc-chips">${refs.length ? refs.map(n => `<button class="link" data-act="svc-open" data-v="${esc(n)}"><code translate="no">${esc(n)}</code></button>`).join('') : `<button class="link" data-act="svc-add-from-connector" data-v="${id}">去添加应用</button>`}</dd></dl>${cmdList(S.preview, false, c.options_schema, official, c).replaceAll('id="pg-', 'id="pg-detail-').replaceAll('aria-controls="pg-', 'aria-controls="pg-detail-').replaceAll('aria-labelledby="pg-', 'aria-labelledby="pg-detail-')}`;
  }

  function modal(m) {
    const editing = find(m.id), preview = m.preview;
    const creds = (ctx.data('credentials').value ?? []).filter(c => c.type !== 'key');
    const body = `<div class="pg-spec">${field('spec', '连接器地址', { req: true, type: 'url' }, m)}<label class="field pg-cred"><span>读取凭证</span><select class="sel" id="f-readCred" data-field="readCred">${opt('', '无', m.form.readCred)}${creds.map(c => opt(c.id, esc(c.name), m.form.readCred, true)).join('')}</select></label><button class="btn sm" id="pg-read" data-act="pg-read"${m.reading || m.busy ? ' disabled' : ''}>读取</button></div>`
      + (preview ? `<div class="connector-preview-meta">${field('name', '名称', { req: true }, m).replace('<input ', editing ? '<input readonly ' : '<input ')}<span class="muted small" translate="no">${esc(preview.version)} · ${esc(preview.protocol)}</span></div>${cmdList(m, editing, preview.options_schema)}`
        : '<div class="modal-empty">填写连接器地址后点击读取</div>');
    return { title: editing ? '更新连接器' : '添加连接器', modalClass: 'modal-md modal-pg', fixed: true, close: true, body,
      actions: `<button class="btn primary" id="pg-save" data-act="pg-save"${m.busy || m.reading || !preview || readKey(m) !== m.readWith ? ' disabled' : ''}>${editing ? '更新' : '安装'}</button>` };
  }

  async function read() {
    ctx.readModal();
    const page = ctx.P, m = page.modal, key = readKey(m), args = argsOf(m);
    if (m.reading || m.busy) return;
    const error = args.spec ? httpUrlError(args.spec) : '请填写此项';
    if (error) { ctx.failModal({ spec: error }); ctx.render(); return; }
    m.reading = true;
    m.errs = {};
    ctx.render();
    try {
      const r = await ctx.cmd('connector.read', { ...args, ...(m.id ? { existing_name: m.id } : {}) });
      if (ctx.P.modal !== m || readKey(m) !== key) return;
      const saved = find(m.id)?.cmds ?? [];
      m.items = [...r.cmds, ...(r.removed ?? []).map(n => ({ ...saved.find(c => c.name === n), name: n, removed: true }))];
      m.form.name ||= m.id ?? r.suggested_name;
      Object.assign(m, { preview: r, read: true, readWith: key, q: '', open: new Set(), listTopByTab: {}, resetListTop: true });
    } catch (error) {
      if (!ctx.gone(error, page) && ctx.P.modal === m && readKey(m) === key) ctx.failModal({ spec: '无法读取连接器，请检查地址和读取凭证。' }, '#f-spec');
    } finally {
      m.reading = false;
      if (ctx.P.modal === m) ctx.render();
    }
  }

  async function save() {
    ctx.readModal();
    const m = ctx.P.modal;
    if (m.busy || m.reading || !m.preview || m.readWith !== readKey(m)) return;
    const name = m.id ?? m.form.name.trim();
    const error = !m.id && connectorNameError(name, all());
    if (error) { ctx.failModal({ name: error }); ctx.render(); return; }
    await ctx.submit(m, `connector:${name}`, m.id ? 'connector.update' : 'connector.install', { name, ...argsOf(m) }, {
      done(_, current) {
        if (current) Object.assign(st(), { sel: name, q: '', preview: null });
        ctx.refresh('connectors', 'apps');
        ctx.refreshRules();
        ctx.refreshApprovals();
      },
      fail(error) {
        if (error.code === 'INVALID_ARGUMENTS' && /名称已使用/.test(error.detail)) ctx.failModal({ name: '这个名称不能用' });
        else ctx.failModal({ _: '无法保存，请重新读取后重试。' });
      },
    });
  }

  async function remove() {
    const m = ctx.P.modal, c = find(m.id);
    if (!c || c.builtin || c.used_by.length) return;
    await ctx.submit(m, `connector-uninstall:${c.name}`, 'connector.uninstall', { name: c.name }, {
      done(_, current) { if (current) st().sel = null; ctx.refresh('connectors'); },
      fail(error) {
        ctx.failModal({ _: error.usedBy?.length ? '请先删除关联应用。' : '无法卸载，请重试。' });
        ctx.refresh('connectors');
      },
    });
  }

  function managedStartError(error) {
    const detail = String(error?.detail ?? '');
    if (/镜像构建失败/.test(detail)) return '连接器镜像构建失败，请检查容器环境或网络后重试。';
    if (/容器运行环境不可用|Docker/i.test(detail)) return '容器运行环境不可用，请确认 Docker 已启动后重试。';
    return '无法启动连接器，请检查容器运行环境后重试。';
  }

  async function toggleManaged(name, action) {
    const S = st();
    const c = find(name);
    if (!c?.managed || S.busy || (action === 'start' && c.state === 'starting')) return;
    S.busy = name;
    S.errs = { ...S.errs, [name]: '' };
    ctx.render();
    try {
      await ctx.cmd(action === 'start' ? 'connector.start' : 'connector.stop', { name });
      S.errs = { ...S.errs, [name]: '' };
      ctx.refresh('connectors', 'apps');
    } catch (error) {
      if (!ctx.gone(error, ctx.P)) {
        S.errs = {
          ...S.errs,
          [name]: action === 'start' ? managedStartError(error) : '无法停止连接器，请重试。',
        };
      }
    } finally {
      if (S.busy === name) S.busy = null;
      ctx.render();
    }
  }

  const previewState = () => ctx.P.modal?.kind === 'pg' ? ctx.P.modal : st().preview;
  return {
    views: { connectors: view }, keys: { connectors: ['connectors', 'credentials'] },
    modals: { pg: modal, 'pg-del': m => ({ title: `卸载 ${m.id}？`, body: '', actions: `<button class="btn danger-solid" id="pg-del-ok" data-act="pg-del-ok"${m.busy || find(m.id)?.used_by.length ? ' disabled' : ''}>卸载</button>` }) },
    acts: {
      'pg-sel': el => { st().sel = el.dataset.v; },
      'pg-goto': el => { ctx.go({ view: 'settings', set: 'connectors' }); Object.assign(st(), { sel: el.dataset.v, q: '' }); },
      'pg-start': el => { toggleManaged(el.dataset.v, 'start'); return false; },
      'pg-stop': el => { toggleManaged(el.dataset.v, 'stop'); return false; },
      'pg-new': el => { ctx.openModal({ kind: 'pg', tab: 'opts', listTopByTab: {} }, el); ctx.S.focus = '#f-spec'; },
      'pg-edit': el => { const c = find(el.dataset.v); if (!c || c.builtin) return false; ctx.openModal({ kind: 'pg', tab: 'opts', id: c.name, form: { spec: c.spec, name: c.name }, listTopByTab: {} }, el); ctx.S.focus = '#f-spec'; },
      'pg-read': () => { read(); return false; },
      'pg-modal-tab': el => { previewState().tab = el.dataset.v; ctx.S.focus = `#pg-${ctx.P.modal?.kind === 'pg' ? '' : 'detail-'}tab-${el.dataset.v}`; },
      'pg-cmd-open': el => {
        const open = previewState().open ??= new Set(), v = el.dataset.v;
        if (open.has(v)) open.delete(v); else open.add(v);
        ctx.S.focus = `#${el.id}`;
      },
      'pg-only': () => { const m = previewState(); m.filter = !m.filter; ctx.S.focus = '#pg-only'; },
      'pg-save': () => { save(); return false; },
      'pg-del': el => { const c = find(el.dataset.v); if (c && !c.builtin && !c.used_by.length) ctx.openModal({ kind: 'pg-del', id: el.dataset.v }, el); },
      'pg-del-ok': () => { remove(); return false; },
    },
    onInput(e) {
      if (e.target.id === 'pg-q') { st().q = e.target.value; return true; }
      if (['pg-cq', 'pg-detail-cq'].includes(e.target.id)) { previewState().q = e.target.value; return true; }
      return ctx.P.modal?.kind === 'pg' && ['spec', 'readCred'].includes(e.target.dataset?.field) && !!ctx.P.modal.preview;
    },
  };
}
