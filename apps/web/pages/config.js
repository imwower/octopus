// 设置 · 角色和提供商（docs/ui.md 第 5.1、7.2 节）；账号页在 accounts.js。
import { esc, field, enabledModels, modelDisabled, modelChecks, toggleModel, dutyHtml, effortSelect } from '../ui.js';
import { ROLES, BAD_MODEL, roleModelSelect, roleDutyDraft, roleDraftActions, rolePromptChange } from './role-editor.js';
const PROV = {
  available: ['s-ok', '可用'], unchecked: ['s-idle', '未检查'],
  not_installed: ['s-idle', '未安装', '请在终端安装对应 CLI，然后刷新。'],
  login_required: ['s-idle', '需在终端登录', '请在终端登录对应 CLI，然后刷新。'],
  unavailable: ['s-paused', '不可用', '无法检查，请重试。'],
};
const CLI = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
const isCli = p => p.auth !== 'api_key';
const provKind = p => isCli(p) ? `<span translate="no">CLI · ${CLI[p.runtime]}</span>` : '<span>接口地址</span> · <span translate="no">Claude</span>';
const page = (title, body) => `<div class="head"><h1>${title}</h1></div><div class="scroll"><div class="pad">${body}</div></div>`;

export function configPages(ctx) {
  const st = () => ctx.state('config', () => ({ open: new Set(), edit: null, draft: '', restore: false, err: {}, saving: {}, checking: new Set(), toggling: new Set(), clearingQuota: new Set(), quotaError: false, providerError: false, toggleError: false, workerDraft: null }));

  // ---------- 角色（系统默认，ui.md 第 7.2 节） ----------
  // main 是一个模型下拉，worker 是“可用模型”多选（design.md 第 8.2 节），改了立即保存。
  function rolesView() {
    const got = ctx.need('roles', 'providers');
    if (got.block) return page('角色', got.block);
    const [cfg, providers] = got.values, S = st();
    const rows = ROLES.map(r => {
      const { model, models, prompt, effort } = cfg.roles[r];
      const editing = S.edit === r, open = editing || S.open.has(r), custom = prompt.configured != null;
      const bad = r === 'worker' ? models.invalid.some(i => BAD_MODEL.includes(i.error)) : model.configured != null && BAD_MODEL.includes(model.error);
      const select = r === 'worker' ? '' : roleModelSelect(r, `sys-model-${r}`, `data-role-model="${r}" data-ai-id="settings.role.model.${r}" data-ai-autosave="true" data-ai-human-only="true"${S.saving[r] ? ' disabled' : ''}`, model.configured == null ? '<option value="" selected>—</option>' : '', providers, model.configured, model.error);
      const duty = editing
        ? `${roleDutyDraft(r, 'role-edit', 'data-draft="role"', S.draft)}${roleDraftActions('role-save', 'role-cancel', S.saving[r])}`
        : `${dutyHtml(prompt)}<div class="row"><button class="btn sm" id="role-edit-${r}" data-act="role-edit" data-role="${r}" data-ai-id="settings.role.edit.${r}" data-ai-safe-click="open_form">编辑</button>${custom ? `<button class="btn sm" data-act="role-builtin" data-role="${r}" data-ai-human-only="true">恢复内置职责</button>` : ''}</div>`;
      const err = S.err[r] ? `<span class="field-err" role="alert">${S.err[r]}</span>` : bad ? '<span class="field-err">这个模型已不可用，请重新选择</span>'
        : (r === 'worker' ? !models.effective.length : model.configured == null) ? '<span class="field-err">请选择模型</span>' : '';
      const pool = r === 'worker' ? `<div class="role-pool" role="group" aria-labelledby="role-models-worker" data-ai-human-only="true">${modelChecks(providers, S.workerDraft ?? models.configured ?? [], 'data-pool-pick', !!S.saving.worker, models.invalid)}${S.workerDraft ? '<div class="row"><span class="field-err">取消勾选已禁用模型后保存</span><button class="btn sm" data-act="role-pool-cancel">取消</button></div>' : ''}</div>` : '';
      return `<li class="role-cfg role-row"><h3>${r}</h3><div class="role-body">
        <div class="role-line">
          <span class="role-model"><span class="cfg-k" id="role-models-${r}">${r === 'worker' ? '可用模型' : '模型'}</span>${select}</span>
          <label class="role-model"><span class="cfg-k">思考强度</span>${effortSelect(`sys-effort-${r}`, r, effort.configured, `data-role-effort="${r}" data-ai-id="settings.role.effort.${r}" data-ai-autosave="true" data-ai-human-only="true" ${S.saving[r] ? 'disabled' : ''}`)}</label>
          <button class="link role-toggle" id="role-toggle-${r}" data-act="role-toggle" data-role="${r}" data-ai-id="settings.role.toggle.${r}" data-ai-safe-click="expand" aria-expanded="${open}" aria-controls="role-duty-${r}" ${editing ? 'disabled' : ''}><span class="role-caret" aria-hidden="true"></span>职责提示词</button>${custom ? '<span class="tag">自定义</span>' : ''}</div>
        ${pool}${r === 'worker' ? '<p class="muted small" id="role-net">网络：开启</p>' : ''}${err}
        <div class="role-duty" id="role-duty-${r}" ${open ? '' : 'hidden'}>${duty}</div>
      </div></li>`;
    }).join('');
    // 公共规则每个角色都带，只读。
    const rules = `<section class="card"><div class="card-head"><h2>公共规则</h2></div><div class="pad-s"><p class="prompt">${cfg.public_rules.map(esc).join('<br>')}</p></div></section>`;
    return page('角色', `<section class="card"><ul class="role-list">${rows}</ul></section>${rules}`);
  }

  async function saveRole(role, change, after) {
    const S = st(), page = ctx.P;
    delete S.err[role];
    S.saving[role] = true;
    ctx.render();
    try {
      await ctx.write(`role:${role}`, 'role.update', { role, ...change });
      if (page !== ctx.P) return;
      after?.();
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      S.err[role] = error.code === 'INVALID_ARGUMENTS' && /模型/.test(error.detail) ? '这个模型已不可用，请重新选择' : '无法保存，请重试。';
    } finally {
      delete S.saving[role];
    }
    await ctx.refreshRoles('roles');
  }
  function editRole(r, restore) {
    const S = st(), prompt = ctx.data('roles').value.roles[r].prompt;
    Object.assign(S, { edit: r, draft: restore ? prompt.builtin : prompt.effective, restore });
    delete S.err[r];
    S.open.add(r);
    ctx.S.focus = '#role-edit';
  }
  function endEdit() {
    const S = st();
    if (S.edit) ctx.S.focus = `#role-edit-${S.edit}`;
    S.edit = null;
  }

  // ---------- AI 提供商（ui.md 第 5.1 节） ----------
  function providersView() {
    const got = ctx.need('providers'), S = st();
    const refreshingAll = S.checking.has('');
    const refresh = (id = '', disabled = false, label = '刷新') => `<button class="btn sm" id="prov-discover${id ? `-${esc(id)}` : ''}" data-act="prov-discover"${id ? ` data-id="${esc(id)}"` : ''}${disabled || S.checking.has(id) || (id && refreshingAll) ? ' disabled' : ''}>${label}</button>`;
    const head = `<div class="head"><h1>AI 提供商</h1></div>`;
    if (got.block) return `${head}<div class="scroll"><div class="pad">${got.block}</div></div>`;
    const [providers] = got.values;
    const rows = providers.map(p => {
      const id = esc(p.id), cli = isCli(p), enabled = p.enabled !== false, toggling = S.toggling.has(p.id);
      const models = enabledModels(p), total = p.models.length, enabledCount = models.length;
      const tags = models.slice(0, 2).map(model => `<code class="tag" translate="no">${esc(model)}</code>`).join('');
      const countBtn = total > 0 && (total > 2 || enabledCount < total)
        ? `<button type="button" class="tag prov-model-count" id="prov-models-${id}" data-act="prov-edit" data-id="${id}" aria-label="编辑 ${esc(p.name)} 的模型（已启用 ${enabledCount} / ${total}）">${enabledCount === 0 ? '已全部禁用' : `${enabledCount} / ${total}`}</button>`
        : '';
      const quota = Date.parse(p.quota_reset_at);
      const cooldown = enabled && quota > Date.now() ? `<span class="tag warn">额度受限 · ${new Date(quota).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} 恢复</span>` : '';
      const clearQuota = cooldown ? `<button class="btn sm" data-act="prov-clear-quota" data-id="${id}"${S.clearingQuota.has(p.id) ? ' disabled' : ''}>清除冷却</button>` : '';
      const [cls, label, defaultHint] = PROV[p.status] ?? PROV.unchecked;
      const hint = p.status === 'unavailable' && p.error === 'probe_timeout' ? '检查超时，请重试。' : defaultHint;
      const rawErr = (p.status === 'unavailable' || p.status === 'error') && typeof p.error === 'string' ? p.error.trim() : '';
      const showTip = Boolean(rawErr && (!cli || rawErr !== 'probe_timeout'));
      const tipText = rawErr === 'probe_timeout' ? '检查超时，请重试。' : rawErr;
      const tipId = `prov-tip-${id}`;
      const pillHtml = showTip
        ? `<span class="pill ${cls} has-tip" tabindex="0" aria-describedby="${tipId}">${label}</span>`
        : `<span class="pill ${cls}">${label}</span>`;
      const tipHtml = showTip
        ? `<span class="prov-tip" id="${tipId}" role="tooltip"${rawErr === 'probe_timeout' ? '' : ' translate="no"'}>${esc(tipText)}</span>`
        : '';
      const statusHtml = !enabled
        ? '<span class="pill s-idle">已禁用</span>'
        : (cooldown || `<span class="prov-status-wrap">${pillHtml}${cli && hint ? `<span class="muted small">${hint}</span>` : ''}${tipHtml}</span>`);
      const check = cli ? refresh(p.id, !enabled) : `<button class="btn sm" data-ai-human-only="true" id="prov-check-${id}" data-act="prov-check" data-id="${id}"${!enabled || S.checking.has(p.id) || refreshingAll ? ' disabled' : ''}>刷新</button>`;
      const enableSwitch = `<input type="checkbox" class="toggle" role="switch" data-ai-id="settings.providers.toggle.${id}" data-ai-human-only="true" id="prov-enable-${id}" data-act="prov-toggle" data-id="${id}" aria-label="启用 ${esc(p.name)}"${enabled ? ' checked' : ''}${toggling ? ' disabled' : ''}>`;
      return `<li class="item-row prov-row${enabled ? '' : ' is-off'}" role="row">
        <div class="item-main" role="rowheader"><span class="item-name" translate="no">${esc(p.name)}</span></div>
        <span class="prov-kind muted" role="cell">${provKind(p)}${cli && p.cli_version ? ` <code translate="no">${esc(p.cli_version)}</code>` : ''}</span>
        <span class="prov-model-tags" role="cell">${tags}${countBtn}</span>
        <div class="prov-status" role="cell">${statusHtml}</div>
        <div class="prov-enable" role="cell">${enableSwitch}</div>
        <div class="prov-acts" role="cell">${check}${clearQuota}<button class="btn sm" data-ai-id="settings.providers.edit.${id}" data-ai-safe-click="open_form" id="prov-edit-${id}" data-act="prov-edit" data-id="${id}">编辑</button></div></li>`;
    }).join('');
    const columns = '<li class="prov-head muted small" role="row"><span role="columnheader">名称</span><span role="columnheader">接入方式</span><span role="columnheader">模型</span><span role="columnheader">状态</span><span role="columnheader">启用</span><span role="columnheader">操作</span></li>';
    const body = rows ? `<ul class="list prov-list" role="table" aria-label="AI 提供商">${columns}${rows}</ul>` : '<div class="card-empty"><span>还没有 AI 提供商</span><button class="btn sm primary" data-ai-id="settings.providers.add_empty" data-ai-safe-click="open_form" id="prov-add-empty" data-act="prov-add">添加提供商</button></div>';
    return `${head}<div class="scroll"><div class="pad">${S.quotaError ? '<p class="field-err" role="alert">无法清除冷却，请重试。</p>' : ''}${S.providerError ? '<p class="field-err" role="alert">无法检查，请重试。</p>' : ''}${S.toggleError ? '<p class="field-err" role="alert">无法保存，请重试。</p>' : ''}<section class="card"><div class="card-head prov-card-head">${refresh('', false, '全部刷新')}<button class="btn sm" data-ai-id="settings.providers.add" data-ai-safe-click="open_form" id="prov-add" data-act="prov-add">添加</button></div>${body}</section></div></div>`;
  }
  function refreshProviders() {
    st().workerDraft = null;
    return Promise.all([ctx.refresh('providers'), ctx.refreshRoles('roles')]);
  }
  async function toggleProvider(id) {
    const S = st(), page = ctx.P, p = provOf(id);
    if (!p || S.toggling.has(id)) return;
    const enabled = p.enabled === false;
    S.toggleError = false;
    S.toggling.add(id);
    ctx.render();
    try {
      await ctx.write(`prov-toggle:${id}`, 'account.update', { id, enabled });
      if (page !== ctx.P) return;
      await refreshProviders();
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      S.toggleError = true;
    } finally {
      S.toggling.delete(id);
      if (page === ctx.P) {
        if (!page.modal && page.set === 'providers') ctx.S.focus = `#prov-enable-${CSS.escape(id)}`;
        ctx.render();
      }
    }
  }

  async function checkProviders(id, discover) {
    const S = st(), page = ctx.P;
    S.providerError = false;
    S.checking.add(id);
    ctx.render();
    try {
      if (discover && !id) {
        const apiKeyIds = (ctx.data('providers').value ?? [])
          .filter(p => !isCli(p) && p.enabled !== false)
          .map(p => p.id);
        let addedModels = 0;
        let anyRpcError = false;
        let anyUnavailable = false;
        const discoverTask = ctx.cmd('account.discover', {}).catch(error => {
          if (ctx.gone(error, page)) throw error;
          console.error(error);
          anyRpcError = true;
        });
        const queue = [...apiKeyIds];
        const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
          while (queue.length) {
            const nextId = queue.shift();
            try {
              const res = await ctx.cmd('account.check', { id: nextId });
              if (res?.added_models > 0) addedModels += res.added_models;
              if (res?.provider && res.provider.status !== 'available') anyUnavailable = true;
            } catch (error) {
              if (ctx.gone(error, page)) throw error;
              console.error(error);
              anyRpcError = true;
            }
          }
        });
        await Promise.all([discoverTask, ...workers]);
        if (page !== ctx.P) return;
        await refreshProviders();
        if (anyRpcError) S.providerError = true;
        if (addedModels > 0) {
          const msg = anyRpcError || anyUnavailable
            ? `刷新失败，已新增 ${addedModels} 个模型`
            : `刷新完成，新增 ${addedModels} 个模型`;
          ctx.showToast?.(msg, 4500);
        } else if (!anyRpcError) {
          ctx.showToast?.('已刷新全部提供商', 3500);
        }
      } else {
        const res = await ctx.cmd(discover ? 'account.discover' : 'account.check', id ? { id } : {});
        if (page !== ctx.P) return;
        await refreshProviders();
        if (!discover && res?.added_models > 0) {
          const msg = res.provider?.status === 'available'
            ? `刷新完成，新增 ${res.added_models} 个模型`
            : `刷新失败，已新增 ${res.added_models} 个模型`;
          ctx.showToast?.(msg, 4500);
        }
      }
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      S.providerError = true;
    } finally {
      S.checking.delete(id);
    }
    if (page === ctx.P) {
      if (!ctx.P.modal) ctx.S.focus = `#prov-${discover ? 'discover' : 'check'}${id ? `-${CSS.escape(id)}` : ''}`;
      ctx.render();
    }
  }
  async function clearProviderQuota(id) {
    const S = st(), page = ctx.P;
    if (S.clearingQuota.has(id)) return;
    S.quotaError = false;
    S.clearingQuota.add(id);
    ctx.render();
    try {
      const updated = await ctx.cmd('account.clear_quota', { id });
      if (page !== ctx.P) return;
      const providers = ctx.data('providers');
      providers.value = providers.value.map(p => p.id === id ? updated : p);
      await ctx.refresh('providers');
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      S.quotaError = true;
    } finally {
      S.clearingQuota.delete(id);
      if (page === ctx.P) {
        if (!page.modal && page.set === 'providers') ctx.S.focus = `#prov-edit-${CSS.escape(id)}`;
        ctx.render();
      }
    }
  }
  const provOf = id => ctx.data('providers').value?.find(p => p.id === id);
  function shouldShowProbeBtn(m, p) {
    if (!p) return true;
    if (isCli(p)) return false;
    if (m.readingModels) return true;
    const urlNow = (m.form.url ?? '').trim();
    const origUrl = (p.base_url ?? '').trim();
    const keyNow = (m.form.key ?? '').trim();
    return Boolean(keyNow || urlNow !== origUrl);
  }
  function visibleModels(m) {
    const filter = (m.filter ?? '').toLowerCase();
    const on = [], off = [], manual = [];
    for (let index = 0; index < m.models.length; index++) {
      const model = m.models[index];
      if (model.manual) { manual.push({ model, index }); continue; }
      if (filter && !model.name.toLowerCase().includes(filter)) continue;
      (model.on ? on : off).push({ model, index });
    }
    return [...on, ...off, ...manual];
  }
  function syncManualModels(m) {
    for (let i = 0; i < m.models.length; i++) {
      if (m.models[i].manual && Object.hasOwn(m.form, `model${i}`)) {
        m.models[i].name = m.form[`model${i}`];
      }
    }
  }
  function clearModelFields(m) {
    for (const k of Object.keys(m.form)) {
      if (/^model\d+$/.test(k)) delete m.form[k];
    }
    m.models.forEach((x, i) => {
      if (x.manual) m.form[`model${i}`] = x.name;
    });
  }
  const CAP_OPTIONS = [
    { key: 'agent', label: 'Agent' },
    { key: 'web_search', label: '联网' },
    { key: 'image_generation', label: '生图' },
  ];
  function modelCapState(p, name) {
    const raw = p?.model_capabilities?.[name];
    return {
      agent: raw?.agent !== false,
      web_search: raw?.web_search === true,
      image_generation: raw?.image_generation === true,
    };
  }
  function defaultCapState() {
    return { agent: true, web_search: false, image_generation: false };
  }
  function renderModelCaps(x, j, busy, flush = false) {
    const caps = x.caps ?? defaultCapState();
    const items = CAP_OPTIONS.map(({ key, label }) => {
      const checked = key === 'agent' ? caps.agent !== false : caps[key] === true;
      return `<label class="pm-cap"><input type="checkbox" id="pm-cap-${key}-${j}" data-pm-cap="${key}" data-i="${j}"${checked ? ' checked' : ''}${busy ? ' disabled' : ''}><span>${label}</span></label>`;
    }).join('');
    return `<div class="pm-caps${flush ? ' pm-caps-flush' : ''}">${items}</div>`;
  }
  function buildCapabilitiesPatch(models, serverProvider) {
    const patch = {};
    for (const item of models) {
      const name = item.name.trim();
      if (!name) continue;
      const caps = item.caps ?? defaultCapState();
      const delta = {};
      if (serverProvider) {
        const edited = item.capDirty;
        if (!edited) continue;
        const base = modelCapState(serverProvider, name);
        for (const { key } of CAP_OPTIONS) {
          if (!Object.hasOwn(edited, key)) continue;
          const cur = key === 'agent' ? caps.agent !== false : caps[key] === true;
          if (cur !== base[key]) delta[key] = cur;
        }
      } else {
        if (caps.agent === false) delta.agent = false;
        if (caps.web_search === true) delta.web_search = true;
        if (caps.image_generation === true) delta.image_generation = true;
      }
      if (Object.keys(delta).length) patch[name] = delta;
    }
    return Object.keys(patch).length ? patch : null;
  }
  function provModal(m) {
    const p = m.id ? provOf(m.id) : null;
    const editing = !!p;
    const cli = editing && isCli(p);
    const busy = Boolean(m.busy || m.readingModels);
    const conn = cli
      ? `<div class="field"><span class="field-label">类型</span><span>${provKind(p)}${p.cli_version ? ` <code translate="no">${esc(p.cli_version)}</code>` : ''}</span></div>`
      : field('name', '名称', { req: true, hint: editing ? '' : 'DeepSeek', disabled: busy, aiId: 'modal.provider.name' }, m)
        + field('url', '接口地址', { req: true, type: 'url', hint: 'https://', disabled: busy, aiId: 'modal.provider.url' }, m)
        + field('key', 'API 密钥', { req: !editing, type: 'password', secret: true, sensitive: true, hint: editing && p.key_set ? '已配置，留空表示不更换' : '', disabled: busy, aiId: 'modal.provider.key' }, m);
    const count = m.models.filter(x => x.on && x.name.trim()).length;
    const total = m.models.filter(x => !x.manual || x.name.trim()).length;
    const showProbe = shouldShowProbeBtn(m, p);
    const fetchBtn = cli
      ? `<button type="button" class="btn sm" data-ai-human-only="true" id="prov-cli-refresh" data-act="prov-cli-refresh"${busy || p.enabled === false ? ' disabled' : ''}>${m.readingModels ? '刷新中…' : '刷新'}</button>`
      : `<button type="button" class="btn sm" data-ai-human-only="true" id="prov-read" data-act="prov-read"${busy ? ' disabled' : ''}${showProbe ? '' : ' hidden'}>${m.readingModels ? '探测中…' : '探测模型'}</button>`;
    const selectActs = m.models.some(x => !x.manual) ? `<div class="row prov-model-actions"><button type="button" class="link" data-ai-id="modal.provider.select_all" data-ai-safe-click="select_option" id="prov-select-all" data-act="prov-select-all"${busy ? ' disabled' : ''}>全选</button><button type="button" class="link" data-ai-id="modal.provider.select_none" data-ai-safe-click="select_option" id="prov-select-none" data-act="prov-select-none"${busy ? ' disabled' : ''}>全不选</button></div>` : '';
    const rows = visibleModels(m).map(({ model: x, index: j }) => {
      if (cli) {
        return `<li class="prov-m${x.on ? '' : ' pm-off'}"><div class="pm-row"><label class="pm-pick"><input type="checkbox" id="pm-on-${j}" data-pm-on="${j}"${x.on ? ' checked' : ''}${busy ? ' disabled' : ''}><code translate="no">${esc(x.name)}</code></label></div>${renderModelCaps(x, j, busy)}</li>`;
      }
      if (x.manual) {
        return `<li class="prov-m"><div class="pm-row pm-row-edit"><input class="txt" id="pm-name-${j}" data-field="model${j}" value="${esc(m.form[`model${j}`] ?? x.name)}" placeholder="模型名称" aria-label="模型名称" autocomplete="off" spellcheck="false"${busy ? ' disabled' : ''}><button type="button" class="btn sm" data-act="pm-del" data-i="${j}" aria-label="删除模型"${busy ? ' disabled' : ''}>−</button></div>${renderModelCaps(x, j, busy, true)}</li>`;
      }
      return `<li class="prov-m${x.on ? '' : ' pm-off'}"><div class="pm-row pm-row-edit"><label class="pm-pick"><input type="checkbox" id="pm-on-${j}" data-pm-on="${j}"${x.on ? ' checked' : ''}${busy ? ' disabled' : ''}><code translate="no">${esc(x.name)}</code></label><button type="button" class="btn sm" data-act="pm-del" data-i="${j}" aria-label="删除模型"${busy ? ' disabled' : ''}>−</button></div>${renderModelCaps(x, j, busy)}</li>`;
    }).join('');
    const models = `<fieldset class="prov-edit" aria-labelledby="prov-models-l">
      <div class="prov-pane-head"><span class="field-label" id="prov-models-l" data-pl>模型${cli ? '' : ' <span class="req" aria-hidden="true">*</span>'}</span>${total ? `<span class="tag">已启用 ${count} / ${total}</span>` : ''}
        ${m.models.length > 6 ? `<input class="txt" id="prov-filter" type="text" data-ai-id="modal.provider.filter" aria-label="筛选模型" placeholder="筛选模型" value="${esc(m.filter ?? '')}">` : ''}
        ${selectActs}${fetchBtn}</div>
      ${rows ? `<ul class="pool-list prov-models">${rows}</ul>` : (cli ? '' : '<div class="prov-empty">未探测模型</div>')}
      ${cli ? '' : `<div class="row"><button type="button" class="btn sm" data-ai-id="modal.provider.add_model" data-ai-safe-click="open_form" id="pm-add" data-act="pm-add"${busy ? ' disabled' : ''}>手动添加模型</button></div>`}
      ${m.errs.models ? `<span class="field-err" id="e-models" role="alert">${esc(m.errs.models)}</span>` : ''}</fieldset>`;
    const delBtn = editing && !cli ? `<button class="btn danger modal-left" data-ai-id="modal.provider.delete" data-ai-human-only="true" id="prov-del" data-act="prov-del" data-id="${esc(p.id)}"${busy ? ' disabled' : ''}>删除提供商</button>` : '';
    const actions = `${delBtn}<button class="btn primary" data-ai-id="modal.provider.save" data-ai-human-only="true" id="prov-save" data-act="prov-save"${busy ? ' disabled' : ''}>保存</button>`;
    return {
      title: editing ? `编辑 ${p.name}` : '添加提供商',
      modalClass: 'modal-md',
      fixed: true,
      body: `<div class="prov-top">${conn}</div>${models}`,
      actions,
    };
  }
  function provDelModal(m) {
    const p = provOf(m.id);
    return {
      title: `删除 ${p?.name ?? m.id}？`,
      body: '<p>删除后将同时移除该提供商的密钥。</p>',
      actions: `<button class="btn danger-solid" data-ai-id="modal.provider.delete_confirm" data-ai-human-only="true" id="prov-del-ok" data-act="prov-del-ok" data-id="${esc(m.id)}"${m.busy ? ' disabled' : ''}>删除</button>`,
    };
  }
  function mergeDisabledModels(serverDisabled, overrides) {
    const next = new Set(serverDisabled ?? []);
    if (overrides) {
      for (const [name, on] of overrides) {
        if (on) next.delete(name);
        else next.add(name);
      }
    }
    return [...next];
  }
  function selectModels(on) {
    const m = ctx.P.modal;
    if (!m || m.busy || m.readingModels) return;
    ctx.readModal();
    const overrides = m.toggledOverrides ??= new Map();
    for (const { model } of visibleModels(m)) {
      if (!model.manual) {
        model.on = on;
        if (model.name) overrides.set(model.name, on);
      }
    }
    ctx.S.focus = on ? '#prov-select-all' : '#prov-select-none';
  }
  async function fetchModels() {
    const m = ctx.P.modal, page = ctx.P;
    if (!m || m.busy || m.readingModels) return;
    ctx.readModal();
    syncManualModels(m);
    const p = m.id ? provOf(m.id) : null;
    const url = (m.form.url ?? '').trim();
    const key = (m.form.key ?? '').trim();
    const origUrl = m.original?.url ?? p?.base_url ?? '';
    const urlChanged = Boolean(p && url !== origUrl);
    const errs = {};
    if (!url) errs.url = '请填写接口地址';
    if (!key && (!(p && p.key_set) || urlChanged)) {
      errs.key = urlChanged ? '修改接口地址时须重新填写 API 密钥' : '请填写 API 密钥';
    }
    if (Object.keys(errs).length) { ctx.failModal(errs, errs.url ? '#f-url' : '#f-key'); ctx.render(); return; }
    m.errs = {};
    const seq = (m.probeSeq ?? 0) + 1;
    m.probeSeq = seq;
    m.readingModels = true;
    ctx.render();
    try {
      const payload = { base_url: url, ...(key ? { api_key: key } : {}), ...(p ? { id: p.id } : {}) };
      const { models } = await ctx.cmd('account.fetch_models', payload);
      if (page !== ctx.P || ctx.P.modal !== m || m.probeSeq !== seq) return;
      const existing = new Set(m.models.map(x => x.name.trim()).filter(Boolean));
      for (const name of models) {
        if (!existing.has(name)) {
          m.models.push({ name, on: true, caps: defaultCapState() });
          existing.add(name);
        }
      }
      if (!models.length && !m.models.some(x => x.name.trim())) {
        m.errs = { models: '未探测到模型，请手动添加' };
      }
      ctx.S.focus = '#prov-read';
    } catch (error) {
      if (ctx.gone(error, page)) return;
      if (page === ctx.P && ctx.P.modal === m && m.probeSeq === seq) {
        const msg = error.detail || '探测模型失败';
        if (msg.includes('密钥')) {
          ctx.failModal({ key: msg }, '#f-key');
        } else if (/地址|重定向|连不上/.test(msg)) {
          ctx.failModal({ url: msg, models: `${msg}，可手动添加模型` }, '#f-url');
        } else {
          ctx.failModal({ models: `${msg}，可手动添加模型` }, '#pm-add');
        }
      }
    } finally {
      if (m.probeSeq === seq) m.readingModels = false;
      if (page === ctx.P && ctx.P.modal === m && m.probeSeq === seq) ctx.render();
    }
  }
  async function refreshCliInModal() {
    const m = ctx.P.modal, page = ctx.P;
    if (!m || m.busy || m.readingModels) return;
    const p = m.id ? provOf(m.id) : null;
    if (!p || !isCli(p) || p.enabled === false) return;
    ctx.readModal();
    m.errs = {};
    const seq = (m.probeSeq ?? 0) + 1;
    m.probeSeq = seq;
    m.readingModels = true;
    ctx.render();
    try {
      await ctx.cmd('account.discover', { id: p.id });
      if (page !== ctx.P) return;
      await refreshProviders();
      if (page !== ctx.P || ctx.P.modal !== m || m.probeSeq !== seq) return;
      const latest = provOf(p.id);
      if (latest) {
        const latestDisabled = new Set(latest.disabled_models ?? []);
        const overrides = m.toggledOverrides ?? new Map();
        const capOverrides = m.capOverrides ?? new Map();
        m.models = latest.models.map(name => {
          const dirty = capOverrides.get(name);
          return {
            name,
            on: overrides.has(name) ? overrides.get(name) : !latestDisabled.has(name),
            caps: { ...modelCapState(latest, name), ...(dirty ?? {}) },
            ...(dirty ? { capDirty: { ...dirty } } : {}),
          };
        });
        m.disabledModels = [...latestDisabled];
      }
      ctx.S.focus = '#prov-cli-refresh';
    } catch (error) {
      if (ctx.gone(error, page)) return;
      if (page === ctx.P && ctx.P.modal === m && m.probeSeq === seq) {
        ctx.failModal({ models: error.detail || '无法检查，请重试。' }, '#prov-cli-refresh');
      }
    } finally {
      if (m.probeSeq === seq) m.readingModels = false;
      if (page === ctx.P && ctx.P.modal === m && m.probeSeq === seq) ctx.render();
    }
  }
  async function saveProvider() {
    const m = ctx.P.modal;
    if (!m || m.busy || m.readingModels) return;
    ctx.readModal();
    syncManualModels(m);
    const p = m.id ? provOf(m.id) : null;
    if (p && isCli(p)) {
      const disabled_models = mergeDisabledModels(p.disabled_models ?? m.disabledModels, m.toggledOverrides);
      const model_capabilities = buildCapabilitiesPatch(m.models, p);
      const args = {
        id: m.id,
        disabled_models,
        ...(model_capabilities ? { model_capabilities } : {}),
      };
      await ctx.submit(m, `prov:${m.id}`, 'account.update', args, {
        done: refreshProviders,
        fail: error => ctx.failModal({ _: error.detail || '无法保存，请重试。' }, '.modal .btn.primary'),
      });
      return;
    }
    const name = (m.form.name ?? '').trim();
    const url = (m.form.url ?? '').trim();
    const key = (m.form.key ?? '').trim();
    const rows = m.models
      .map(x => ({ name: x.name.trim(), on: x.manual ? true : x.on, caps: x.caps ?? defaultCapState(), capDirty: x.capDirty }))
      .filter(x => x.name);
    const seen = new Set();
    const unique = rows.filter(x => !seen.has(x.name) && seen.add(x.name));
    const errs = {};
    if (!name) errs.name = '请填写名称';
    if (!url) errs.url = '请填写接口地址';
    if (!p && !key) errs.key = '请填写 API 密钥';
    if (!unique.length) errs.models = '请至少添加一个模型';
    if (Object.keys(errs).length) {
      ctx.failModal(errs, errs.name ? '#f-name' : errs.url ? '#f-url' : errs.key ? '#f-key' : '#pm-add');
      ctx.render();
      return;
    }
    const models = unique.map(x => x.name);
    const current = new Set(models);
    const disabled_models = [...new Set([
      ...unique.filter(x => !x.on).map(x => x.name),
      ...(p ? m.disabledModels.filter(x => !current.has(x)) : []),
    ])];
    const model_capabilities = buildCapabilitiesPatch(unique, p);
    if (p) {
      const orig = m.original ?? { name: p.name, url: p.base_url, models: p.models };
      const urlChanged = url !== orig.url;
      if (urlChanged && !key) {
        ctx.failModal({ key: '修改接口地址时须同时填写新的 API 密钥' }, '#f-key');
        ctx.render();
        return;
      }
      const modelsChanged = models.length !== orig.models.length || models.some((x, i) => x !== orig.models[i]);
      const args = {
        id: p.id,
        disabled_models,
        ...(name !== orig.name ? { name } : {}),
        ...(urlChanged ? { base_url: url } : {}),
        ...(modelsChanged ? { models } : {}),
        ...(key ? { api_key: key } : {}),
        ...(model_capabilities ? { model_capabilities } : {}),
      };
      await ctx.submit(m, `prov:${p.id}`, 'account.update', args, {
        done: refreshProviders,
        fail: error => {
          const msg = error.detail || '无法保存，请重试。';
          ctx.failModal(msg.includes('密钥') ? { key: msg } : { _: msg }, msg.includes('密钥') ? '#f-key' : '.modal .btn.primary');
        },
      });
    } else {
      const args = {
        name,
        base_url: url,
        api_key: key,
        models,
        disabled_models,
        ...(model_capabilities ? { model_capabilities } : {}),
      };
      await ctx.submit(m, 'prov:create', 'account.create', args, {
        done: refreshProviders,
        fail: error => ctx.failModal({ _: error.detail || '无法保存，请重试。' }, '.modal .btn.primary'),
      });
    }
  }
  async function deleteProviderConfirm() {
    const m = ctx.P.modal;
    if (!m || m.busy) return;
    const targetId = m.id;
    await ctx.submit(m, `prov-del:${targetId}`, 'account.delete', { id: targetId }, {
      done: () => {
        if (ctx.P.modal?.kind === 'prov' && ctx.P.modal.id === targetId) ctx.closeModal();
        refreshProviders();
      },
      fail: error => ctx.failModal({ _: error.detail || '无法删除，请重试。' }, '#prov-del-ok'),
    });
  }

  return {
    views: { roles: rolesView, providers: providersView },
    keys: { roles: ['roles', 'providers'], providers: ['providers'] },
    modals: { prov: provModal, 'prov-del': provDelModal },
    acts: {
      'role-toggle': el => { const r = el.dataset.role, open = st().open; if (open.has(r)) open.delete(r); else open.add(r); },
      'role-edit': el => editRole(el.dataset.role, false),
      'role-cancel': () => endEdit(),
      'role-pool-cancel': () => { st().workerDraft = null; },
      // “恢复内置职责”只把内置正文填进草稿，保存时才清除自定义（prompt: null）；之后手动改过就按写的正文保存（design.md 第 8.2 节）。
      'role-builtin': el => editRole(el.dataset.role, true),
      'role-save': () => {
        const S = st(), r = S.edit, change = rolePromptChange(S.draft, S.restore);
        if (!change) { S.err[r] = '请填写职责提示词'; ctx.S.focus = '#role-edit'; return; }
        saveRole(r, change, endEdit);
        return false;
      },
      'prov-add': el => {
        ctx.openModal({ kind: 'prov', models: [], disabledModels: [], toggledOverrides: new Map(), capOverrides: new Map() }, el);
        ctx.S.focus = '#f-name';
      },
      'prov-edit': el => {
        const p = provOf(el.dataset.id);
        ctx.openModal({
          kind: 'prov', id: p.id, disabledModels: [...(p.disabled_models ?? [])],
          toggledOverrides: new Map(),
          capOverrides: new Map(),
          form: isCli(p) ? {} : { name: p.name, url: p.base_url, key: '' },
          original: isCli(p) ? null : { name: p.name, url: p.base_url, models: [...p.models] },
          models: p.models.map(name => ({
            name,
            on: !p.disabled_models?.includes(name),
            caps: modelCapState(p, name),
          })),
        }, el);
      },
      'prov-read': () => { fetchModels(); return false; },
      'prov-cli-refresh': () => { refreshCliInModal(); return false; },
      'pm-add': () => {
        const m = ctx.P.modal;
        if (!m || m.busy || m.readingModels) return;
        ctx.readModal();
        syncManualModels(m);
        const idx = m.models.length;
        m.models.push({ name: '', on: true, manual: true, caps: defaultCapState() });
        m.form[`model${idx}`] = '';
        delete m.errs.models;
        ctx.S.focus = `#pm-name-${idx}`;
      },
      'pm-del': el => {
        const m = ctx.P.modal;
        if (!m || m.busy || m.readingModels) return;
        ctx.readModal();
        syncManualModels(m);
        m.models.splice(+el.dataset.i, 1);
        clearModelFields(m);
        ctx.S.focus = '#pm-add';
      },
      'prov-del': el => {
        const p = provOf(el.dataset.id);
        if (!p || isCli(p)) return;
        ctx.readModal();
        syncManualModels(ctx.P.modal);
        ctx.openModal({ kind: 'prov-del', id: p.id, back: ctx.P.modal }, el);
        ctx.S.focus = '#prov-del-ok';
      },
      'prov-del-ok': () => { deleteProviderConfirm(); return false; },
      'prov-discover': el => { checkProviders(el.dataset.id ?? '', true); return false; },
      'prov-clear-quota': el => { clearProviderQuota(el.dataset.id); return false; },
      'prov-check': el => { checkProviders(el.dataset.id, false); return false; },
      'prov-toggle': el => { toggleProvider(el.dataset.id); return false; },
      'prov-select-all': () => selectModels(true),
      'prov-select-none': () => selectModels(false),
      'prov-save': () => { saveProvider(); return false; },
    },
    onInput(e) {
      if (ctx.P.modal?.kind === 'prov' && (e.target.dataset?.field === 'url' || e.target.dataset?.field === 'key')) {
        const btn = document.getElementById('prov-read');
        if (btn) btn.hidden = !shouldShowProbeBtn(ctx.P.modal, provOf(ctx.P.modal.id));
        return false;
      }
      if (e.target.dataset?.pmCap) {
        const m = ctx.P.modal;
        if (!m) return false;
        ctx.readModal();
        syncManualModels(m);
        const idx = +e.target.dataset.i;
        const key = e.target.dataset.pmCap;
        const model = m.models[idx];
        if (!model) return false;
        const checked = Boolean(e.target.checked);
        model.caps = { ...(model.caps ?? defaultCapState()), [key]: checked };
        model.capDirty = { ...(model.capDirty ?? {}), [key]: checked };
        if (model.name) {
          const capOverrides = m.capOverrides ??= new Map();
          capOverrides.set(model.name, { ...(capOverrides.get(model.name) ?? {}), [key]: checked });
        }
        return false;
      }
      if (e.target.id === 'prov-filter' || e.target.dataset?.pmOn !== undefined) {
        ctx.readModal();
        const m = ctx.P.modal;
        if (e.target.id === 'prov-filter') m.filter = e.target.value;
        else {
          const model = m.models[+e.target.dataset.pmOn];
          model.on = e.target.checked;
          if (model.name) (m.toggledOverrides ??= new Map()).set(model.name, model.on);
        }
        if (e.target.id !== 'prov-filter') ctx.S.focus = `#pm-on-${e.target.dataset.pmOn}`;
        return true;
      }
      const effort = e.target.dataset?.roleEffort;
      if (effort) {
        if (e && e.isTrusted === false) return false;
        saveRole(effort, { effort: e.target.value || null });
        return false;
      }
      const role = e.target.dataset?.roleModel;
      if (role) {
        if (e && e.isTrusted === false) return false;
        if (e.target.value) saveRole(role, { model: e.target.value });
        return false;
      }
      const pick = e.target.dataset?.poolPick;
      if (pick) {
        if (e && e.isTrusted === false) return false;
        const { configured, invalid } = ctx.data('roles').value.roles.worker.models;
        const providers = ctx.data('providers').value ?? [];
        const S = st();
        const next = toggleModel(providers, S.workerDraft ?? configured ?? [], pick, e.target.checked, invalid);
        ctx.S.focus = `[data-pool-pick="${CSS.escape(pick)}"]`;
        if (next.some(ref => modelDisabled(providers, ref, invalid))) { S.workerDraft = next; return true; }
        S.workerDraft = null;
        saveRole('worker', { models: next.length ? next : null });
        return false;
      }
      if (e.target.dataset?.draft === 'role') Object.assign(st(), { draft: e.target.value, restore: false });
      return false;
    },
    // 行内编辑的 Esc：放弃这次编辑，焦点回到“编辑”。
    escape() {
      if (!st().edit) return false;
      endEdit();
      return true;
    },
  };
}
