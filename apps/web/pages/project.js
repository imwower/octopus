// 新建项目（应用、角色）、项目管理（自动执行、频道、应用、资源、角色覆盖、动态）和频道设置（应用开关、角色覆盖），docs/ui.md 第 2.2、2.3、3.8 节。
// 用到的 cmd：project.create/update、channel.update/archive/unarchive、asset.list、app.list、role.get/update（带 project、channel）、account.list（模型候选）、history.search/get（记录）。
import { isOwner, canCreateProject, normName, projectNameError, channelNameError, userAccountError, RECORD_RESULT, recordResult, recordSource, peerSource } from '../model.js';
import { esc, I, opt, ask, field, RESOURCE_KINDS, renderResourceRow, modelDisabled, modelName, modelOptions, modelLabel, modelChecks, toggleModel, dutyHtml, appFieldLabel, recordResultPill, recordResultError } from '../ui.js';
import { ROLES, BAD_MODEL, roleModelSelect, inheritModelOption, roleEffortOverrideSelect, modelWarnTag, roleDutyDraft, roleDraftActions, rolePromptChange } from './role-editor.js';
import { recordWithPeerResult, recordCallLabel, recordRuleTag, runRecordRow } from './run-record.js';
import { createPregrantState, detectPregrantPreset, pregrantPresetLabel, stateFromRules, diffPregrantRules, renderPregrantPicker, renderGrantSummaryRow, collectPregrants, applyPregrantAction, isGrantableApp, withOperationalApps, memberRequestableCapabilities, appDisplayParts, classifyApp, BUILTIN_TOOL_APPS, OPERATIONAL_GRANT_APPS } from './users.js';
const KNOWN_MEMBER_APP_META = new Map([
  ...BUILTIN_TOOL_APPS.map(a => [a.name, { profile: a.profile, globalOnly: false }]),
  ...OPERATIONAL_GRANT_APPS.map(a => [a.name, { profile: a.profile, globalOnly: !a.scopes.includes('project') }]),
]);
const KIND = { all: '全部', call: '指令执行', report: '系统事件' };
const SRC = { channel: '频道覆盖', project: '项目覆盖', system: '系统默认', builtin: '内置职责' };
const internal = p => (p.kind === 'internal' ? ' <span class="tag">内部</span>' : '');
// 新建项目的角色：填了模型或职责的写成项目覆盖，没填的沿用系统设置。
const roleTag = (m, r) => (m.form[`${r}Model`] || m.form[`${r}Prompt`]?.trim() ? '自定义' : '沿用系统设置');
const userApps = list => list.filter(s => !s.builtin && s.kind !== 'node');
const appCred = s => (s?.credential ? `<span class="psvc-cred muted small" translate="no">${esc(s.credential.name)}</span>` : '');
const appTag = s => (!s ? '' : s.builtin ? '<span class="tag">内置</span>' : s.kind === 'node' ? '<span class="tag">旧节点</span>' : s.connector_label ? `<span class="tag">${appFieldLabel({ label: s.connector_label })}</span>` : `<span class="tag" translate="no">${esc(s.connector ?? '—')}</span>`);
const roleCount = m => { const own = ROLES.filter(r => roleTag(m, r) === '自定义').length; return own ? `${own}/${ROLES.length}` : '—'; };

export const canDeleteProject = p => p && p.kind !== 'internal' && !['octopus', 'conductor'].includes(p.id);

export function projectPages(ctx) {
  const st = () => ctx.state('project', () => {
    const tab = ctx.P.psTab || (isOwner(ctx.P) ? 'ch' : 'skill');
    ctx.P.psTab = null;
    return {
      tab, busy: false, err: null, revokingCapId: null,
      promptEdit: null, promptErr: null, promptOpen: new Set(), modelsOpen: new Set(), workerDraft: {}, saving: {}, roleErr: {},
      rename: null, chErr: null,
      res: { kind: 'all', q: '', query: '', timer: null, copied: null, copyFailed: false, append: false, pages: 1, generation: 0, value: null },
      rec: { ch: 'all', kind: 'all', result: 'all' }, open: new Set(), help: false,
    };
  });
  const csModal = () => ctx.P.modal?.kind === 'channel-settings' ? ctx.P.modal : null;
  const cid = () => csModal()?.cid;
  const pid = () => cid() ? ctx.channelOf(cid()).project : ctx.P.psProject ?? ctx.P.projectId;
  // 角色配置的读取 key：项目是 roles:<项目>，频道是 roles:<项目>:<频道>；继承的上一层是项目或系统。
  const roleKey = () => (cid() ? `roles:${pid()}:${cid()}` : `roles:${pid()}`);
  const parentKey = () => (cid() ? `roles:${pid()}` : 'roles');

  // 新建项目的应用勾选列表，一行一个应用（勾选框、应用名、凭证、连接器标签）。
  function svcList(picked, act) {
    const d = ctx.data('apps');
    if (d.value === undefined) return d.failed ? ctx.failBlock('data-retry') : ctx.skeleton();
    const list = userApps(d.value);
    return `<fieldset class="field checks proj-svcs" aria-label="应用">${list.length ? `<ul class="list svc-list">${list.map(s => `<li><label class="psvc-row"><input type="checkbox" data-act="${act}" data-v="${esc(s.name)}" data-ai-id="modal.newproj.app.${esc(s.name)}"${picked.includes(s.name) ? ' checked' : ''}><code class="psvc-name">${esc(s.name)}</code>${appCred(s)}<span class="psvc-progs">${appTag(s)}</span></label></li>`).join('')}</ul>` : '<span class="muted small">还没有应用</span>'}</fieldset>`;
  }

  // ---------- 新建项目 ----------
  function newprojModal(m) {
    const owner = isOwner(ctx.P);
    let body = field('projname', '项目名称', { req: true, aiId: 'modal.newproj.name' }, m);
    if (owner) {
      const providers = ctx.data('providers').value ?? [];
      const total = userApps(ctx.data('apps').value ?? []).length;
      const tab = m.tab === 'role' ? 'role' : 'app';
      const cats = [['app', '应用', `${m.svcs.length}/${total}`], ['role', '角色', roleCount(m)]];
      const catsHtml = `<div class="tok-cats" role="group" aria-label="分类">${cats.map(([k, l, nb]) => `<button class="tok-cat" id="newproj-tab-${k}" data-act="newproj-tab" data-v="${k}" data-ai-id="modal.newproj.tab.${k}" data-ai-safe-click="switch_tab"${k === tab ? ' aria-current="true"' : ''}><span>${l}</span><span class="tok-cat-n" id="newproj-n-${k}" translate="no">${nb}</span></button>`).join('')}</div>`;
      // worker 的模型后端在项目设置里覆盖（ui.md 第 2.2 节），这里只有职责。
      const roles = `<ul class="role-list newproj-roles">${ROLES.map(r => `<li class="role-cfg"><div class="role-line"><h3>${r}</h3><span class="tag" id="newproj-tag-${r}">${roleTag(m, r)}</span></div>
      <div class="role-duty">${r === 'worker' ? '' : `<label class="field" for="f-${r}Model"><span>模型</span>${roleModelSelect(r, `f-${r}Model`, `data-field="${r}Model" data-ai-id="modal.newproj.role.${r}.model"`, '<option value="">沿用系统设置</option>', providers, m.form[`${r}Model`])}${m.errs[`${r}Model`] ? `<span class="field-err">${esc(m.errs[`${r}Model`])}</span>` : ''}</label>`}${field(`${r}Prompt`, '职责提示词', { multi: true, hint: '沿用系统设置', aiId: `modal.newproj.role.${r}.prompt` }, m)}</div></li>`).join('')}</ul>`;
      body += `<div class="field svc-scope svc-scope-2"><div class="tok-split">${catsHtml}<div class="tok-pane"><div class="svc-pane-list">${tab === 'app' ? svcList(m.svcs, 'newproj-svc') : roles}</div></div></div></div>`;
    }
    return { title: '新建项目', wide: owner, modalClass: owner ? undefined : 'modal-sm', body, actions: `<button class="btn primary" data-act="newproj-ok" data-ai-id="modal.newproj.submit" data-ai-human-only="true" ${m.busy ? 'disabled' : ''}>创建</button>` };
  }
  async function createProject() {
    if (ctx.P.modal.busy) return;
    ctx.readModal();
    const m = ctx.P.modal, name = normName(m.form.projname ?? '');
    m.form.projname = name;
    const errs = {};
    const ne = projectNameError(name, ctx.P.projects);
    if (ne) errs.projname = ne;
    if (Object.keys(errs).length) { ctx.failModal(errs, '#f-projname'); ctx.render(); return; }
    const owner = isOwner(ctx.P);
    const roles = owner ? ROLES.flatMap(r => {
      const model = m.form[`${r}Model`] || undefined, prompt = (m.form[`${r}Prompt`] ?? '').trim() || undefined;
      return model || prompt ? [{ role: r, ...(model ? { model } : {}), ...(prompt ? { prompt } : {}) }] : [];
    }) : [];
    await ctx.submit(m, 'create:newproj', 'project.create', { name, apps: owner ? m.svcs : [], ...(roles.length ? { roles } : {}) }, {
      done(project, current) {
        ctx.addProject(project);
        if (current) ctx.openTab(project.channels[0].id);
        ctx.refreshAgents({ project: project.id });
      },
      fail(error) {
        if (error?.code === 'PERMISSION_DENIED' || error?.canRequest) {
          ctx.openRequestGrantModal?.({ cmd: 'project.create' });
          return;
        }
        const d = error.code === 'INVALID_ARGUMENTS' ? error.detail : '';
        const e = /已存在|保留/.test(d) ? { projname: '已有同名项目' } : /模型/.test(d) ? { _: '这个模型已不可用，请重新选择' } : { _: '无法创建，请重试。' };
        ctx.failModal(e, e._ ? '.modal .btn.primary' : '#f-projname');
      },
    });
  }

  // ---------- 项目管理 ----------
  function settingsView() {
    const owner = isOwner(ctx.P);
    const p = ctx.projectOf(pid());
    if (!p) return `<div class="scroll"><div class="pad">${ctx.skeleton()}</div></div>`;
    if (!owner) {
      return `<div class="head"><h1><span translate="no">${esc(p.name)}</span>${internal(p)} · 技能</h1><button class="btn sm" data-act="ps-back" data-ai-id="project.back" data-ai-safe-click="close_panel">返回</button></div>
        <div class="scroll"><div class="pad">${skillsCard(p, false)}</div></div>`;
    }
    const S = st();
    const autoCard = `<section class="card"><div class="card-head"><div class="auto-title"><h2>自动执行</h2><button class="icon auto-info" id="auto-info" data-act="auto-info" data-ai-id="project.auto_run.info" data-ai-safe-click="view_detail" aria-label="什么是自动执行" aria-expanded="${S.help}" aria-controls="auto-help">${I.info}</button></div><input type="checkbox" class="toggle" role="switch" data-ai-id="project.auto_run" data-ai-human-only="true" id="auto-toggle" aria-label="自动执行" data-act="auto-toggle" ${p.auto_run ? 'checked' : ''}${S.busy ? ' disabled' : ''}></div>
      ${S.help ? `<div class="pad-s" id="auto-help"><p class="muted small">启用后，本项目 Agent 的普通操作直接执行，无需人工确认，每次执行仍会记在动态里。会中断 Agent 的操作（重启、回收工作台）没有规则时仍会询问。</p></div>` : ''}${S.err === 'auto' ? '<div class="pad-s"><span class="field-err" role="alert">无法保存，请重试。</span></div>' : ''}</section>`;
    const tabs = `<div class="seg-tabs pg-tabs ps-tabs" role="tablist">${[['ch', '频道'], ['app', '应用'], ['skill', '技能'], ['res', '资源'], ['role', '角色'], ['rec', '动态']].map(([v, l]) => `<button role="tab" aria-selected="${S.tab === v}" data-act="ps-tab" data-v="${v}" data-ai-id="project.tab.${v}" data-ai-safe-click="switch_tab">${l}</button>`).join('')}</div>`;
    const body = S.tab === 'ch' ? channelsCard(p) : S.tab === 'app' ? `${svcCard(p)}${uiCapsCard(p)}` : S.tab === 'skill' ? skillsCard(p, true) : S.tab === 'res' ? resourcesCard(p) : S.tab === 'role' ? rolesCard(p) : recordsCard(p);
    return `<div class="head"><h1><span translate="no">${esc(p.name)}</span>${internal(p)} · 管理</h1><button class="btn sm" data-act="ps-back" data-ai-id="project.back" data-ai-safe-click="close_panel">返回</button></div>
      <div class="scroll"><div class="pad">${ctx.slotWidgets?.('project.top', { projectId: p.id }) ?? ''}${autoCard}${tabs}${body}${canDeleteProject(p) ? `<div class="scope-delete"><button class="btn danger" id="project-delete" data-act="scope-delete" data-scope="project" data-id="${esc(p.id)}" data-ai-id="project.delete" data-ai-human-only="true">删除项目</button></div>` : ''}</div></div>`;
  }
  function skillsCard(p, owner) {
    const S = st();
    const d = ctx.data(`projectSkills:${p.id}`);
    const head = `<div class="card-head"><h2>项目技能</h2>${owner ? '<button type="button" class="btn sm" data-act="go" data-view="settings" data-set="skills">管理技能库</button>' : ''}</div>`;
    if (d.value === undefined) return `<section class="card">${head}<div class="pad-s">${d.failed ? ctx.failBlock('data-retry') : ctx.skeleton()}</div></section>`;
    const list = Array.isArray(d.value?.skills) ? d.value.skills : [];
    const err = S.err === 'skills' ? '<div class="pad-s"><span class="field-err" role="alert">无法保存，请重试。</span></div>' : '';
    if (!list.length) {
      const empty = owner
        ? '<div class="card-empty"><span>还没有全局技能</span><button type="button" class="btn sm primary" data-act="go" data-view="settings" data-set="skills">前往技能库</button></div>'
        : '<div class="card-empty"><span>当前项目暂未启用技能</span></div>';
      return `<section class="card">${head}${err}${empty}</section>`;
    }
    const rows = list.map(sk => {
      const busy = Boolean(ctx.P.busy[`ps-skill:${p.id}:${sk.id}`]);
      const control = owner
        ? `<input type="checkbox" class="toggle" role="switch" data-act="ps-skill-toggle" data-id="${esc(sk.id)}" data-ai-id="project.skills.toggle.${esc(sk.id)}" data-ai-human-only="true" aria-label="启用 ${esc(sk.name)}"${sk.enabled ? ' checked' : ''}${busy ? ' disabled' : ''}>`
        : '<span class="pill s-ok">已启用</span>';
      return `<li class="ps-skill-row">
        <div class="ps-skill-main">
          <div class="ps-skill-head">
            <span class="ps-skill-name" translate="no">${esc(sk.name)}</span>
            <code translate="no">${esc(sk.slug)}</code>
            <span class="tag" translate="no">v${sk.active_revision}</span>
          </div>
          ${sk.description ? `<span class="muted small ps-skill-desc" translate="no">${esc(sk.description)}</span>` : ''}
        </div>
        <div class="ps-skill-ctrl">${control}</div>
      </li>`;
    }).join('');
    return `<section class="card">${head}${err}<ul class="list ps-skill-list">${rows}</ul></section>`;
  }
  function uiCapsCard(p) {
    const S = st();
    const d = ctx.data(`uiCaps:${p.id}`, () => ctx.cmd('ui.capability_list', { project: p.id }));
    const head = '<div class="card-head"><h2>已批准的界面能力</h2></div>';
    if (d.value === undefined) return `<section class="card">${head}<div class="pad-s">${d.failed ? ctx.failBlock('data-retry') : ctx.skeleton()}</div></section>`;
    const list = Array.isArray(d.value?.capabilities) ? d.value.capabilities : [];
    const err = S.err === 'uicaps' ? '<div class="pad-s"><span class="field-err" role="alert">无法撤销，请重试。</span></div>' : '';
    const capLabel = cap => {
      if (cap === 'js') return '页面交互脚本';
      if (cap === 'runtime:wasm') return '高性能渲染与计算';
      if (cap.startsWith('asset:')) return '外部媒体资源';
      if (cap.startsWith('connect:')) return '外部网络请求';
      return '';
    };
    const rows = list.map(cap => {
      const label = capLabel(cap.capability);
      const scopeLabel = cap.scope === 'project' ? '本项目允许' : '仅本次允许';
      const timeStr = typeof ctx.time === 'function'
        ? ctx.time(new Date(cap.created_at).toISOString())
        : esc(new Date(cap.created_at).toISOString());
      const disabled = S.busy || S.revokingCapId === cap.id ? ' disabled' : '';
      return `<li class="psvc-item"><div class="psvc-main">${label ? `<span>${label}</span>` : ''}<code class="psvc-name" translate="no">${esc(cap.capability)}</code><span class="tag">${scopeLabel}</span><span class="muted small" translate="no">${timeStr}</span></div>
        <div class="psvc-actions"><button type="button" class="btn sm" data-act="ps-uicap-revoke" data-id="${esc(cap.id)}" data-ai-id="project.uicap.revoke.${esc(cap.id)}" data-ai-human-only="true"${disabled}>撤销</button></div></li>`;
    }).join('');
    return `<section class="card" data-uicap-card="true">${head}${err}${rows ? `<ul class="list psvc-list">${rows}</ul>` : '<div class="card-empty"><span>暂无已批准的界面能力</span></div>'}</section>`;
  }
  async function revokeUiCapability(id) {
    const S = st(), page = ctx.P, projId = pid();
    if (!id || !projId || S.revokingCapId) return;
    S.revokingCapId = id;
    S.err = null;
    ctx.render();
    try {
      await ctx.write(`uicap:${projId}:${id}`, 'ui.capability_revoke', { id, project: projId });
      if (page !== ctx.P) return;
      ctx.refresh(`uiCaps:${projId}`);
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      S.err = 'uicaps';
    } finally {
      if (page === ctx.P) {
        S.revokingCapId = null;
        ctx.render();
      }
    }
  }

  function channelsCard(p) {
    const S = st();
    const active = ctx.activeChannelsOf(p.id);
    const archived = ctx.channelsOf(p.id).filter(c => ctx.isArchivedChannel(c)).sort((a, b) => (b.archived_at ?? 0) - (a.archived_at ?? 0));
    const head = `<div class="card-head"><h2>频道</h2><button class="btn sm" id="pm-newch" data-act="newch" data-pid="${esc(p.id)}" data-ai-id="project.channels.new" data-ai-safe-click="open_form">新建频道</button></div>`;
    const activeRows = active.map(c => {
      const isDef = ctx.isDefaultChannel(c);
      const pinned = ctx.isPinnedChannel(c);
      const busy = Boolean(ctx.P.busy[`ch-pin:${c.id}`] || ctx.P.busy[`ch-arch:${c.id}`] || ctx.P.busy[`ch-rename:${c.id}`]);
      const renaming = S.rename?.id === c.id;
      const asking = ctx.P.confirm === `ch-archive:${c.id}`;
      const main = renaming
        ? `<div class="pm-ch-rename"><input class="txt pm-rename-input" id="pm-rename-input" data-pm-rename="${esc(c.id)}" data-ai-id="project.channel.rename_input" value="${esc(S.rename.draft)}" aria-label="频道名称" autocomplete="off" spellcheck="false"${busy ? ' disabled' : ''}><button type="button" class="btn primary sm" data-act="ch-rename-save" data-id="${esc(c.id)}" data-ai-id="project.channel.rename_save" data-ai-human-only="true"${busy ? ' disabled' : ''}>保存</button><button type="button" class="btn sm" data-act="ch-rename-cancel" data-ai-id="project.channel.rename_cancel" data-ai-safe-click="close_panel"${busy ? ' disabled' : ''}>取消</button>${S.rename.err ? `<span class="field-err" id="pm-rename-err" role="alert">${esc(S.rename.err)}</span>` : '<span class="field-err" id="pm-rename-err" role="alert" hidden></span>'}</div>`
        : `<div class="pm-ch-main"><button type="button" class="link pm-ch-name" data-act="open" data-id="${esc(c.id)}" translate="no">#${esc(c.name)}</button>${isDef ? '<span class="tag">默认</span>' : ''}${pinned ? '<span class="tag">已固定</span>' : ''}</div>
          <div class="pm-ch-actions"><button type="button" class="btn sm" data-act="ch-rename" data-id="${esc(c.id)}" data-ai-id="project.channel.rename.${esc(c.id)}" data-ai-safe-click="open_form"${busy ? ' disabled' : ''}>改名</button><button type="button" class="btn sm" data-act="ch-pin" data-id="${esc(c.id)}" data-ai-id="project.channel.pin.${esc(c.id)}" data-ai-human-only="true" aria-pressed="${pinned}"${busy ? ' disabled' : ''}>${pinned ? '取消固定' : '固定'}</button>${isDef ? '' : `<button type="button" class="btn sm" data-act="ch-archive-ask" data-id="${esc(c.id)}" data-ai-id="project.channel.archive.${esc(c.id)}" data-ai-human-only="true"${busy ? ' disabled' : ''}>归档</button>`}</div>`;
      return `<li class="pm-ch-item" data-ch-id="${esc(c.id)}"><div class="pm-ch-row">${main}</div>${asking ? ask('归档后将停止该频道运行中的 Agent 并暂停计划，历史记录保持只读。', 'ch-archive', c.id, '确认归档', true) : ''}</li>`;
    }).join('');
    const err = S.chErr ? `<div class="pad-s"><span class="field-err" role="alert">${esc(S.chErr)}</span></div>` : '';
    const activeSection = `<section class="card">${head}${err}${activeRows ? `<ul class="list pm-ch-list">${activeRows}</ul>` : '<div class="card-empty"><span>还没有频道</span><button class="btn primary sm" data-act="newch" data-pid="' + esc(p.id) + '" data-ai-id="project.channels.new" data-ai-safe-click="open_form">新建频道</button></div>'}</section>`;
    if (!archived.length) return activeSection;
    const archivedRows = archived.map(c => {
      const busy = Boolean(ctx.P.busy[`ch-arch:${c.id}`]);
      return `<li class="pm-ch-item is-archived" data-ch-id="${esc(c.id)}"><div class="pm-ch-row"><div class="pm-ch-main"><button type="button" class="link pm-ch-name" data-act="open" data-id="${esc(c.id)}" translate="no">#${esc(c.name)}</button><span class="tag">已归档</span></div><div class="pm-ch-actions"><button type="button" class="btn sm" data-act="ch-unarchive" data-id="${esc(c.id)}" data-ai-id="project.channel.unarchive.${esc(c.id)}" data-ai-human-only="true"${busy ? ' disabled' : ''}>恢复</button></div></div></li>`;
    }).join('');
    return `${activeSection}<section class="card"><div class="card-head"><h2>已归档频道</h2></div><ul class="list pm-ch-list">${archivedRows}</ul></section>`;
  }

  function projectAssetsData(projectId) {
    return ctx.data(`projectAssets:${projectId}`, async () => {
      const R = st().res;
      const { kind, query: q } = R;
      const generation = R.generation;
      const append = R.append && R.value?.next_offset != null;
      R.append = false;
      const pages = append ? 1 : (R.pages ?? 1);
      const items = append ? [...R.value.items] : [];
      let offset = append ? R.value.next_offset : 0;
      let total = 0;
      for (let page = 0; page < pages && offset != null; page++) {
        const next = await ctx.cmd('asset.list', { project: projectId, kind, q, limit: 30, offset });
        if (R.generation !== generation) return R.value;
        items.push(...next.items);
        total = next.total;
        offset = next.next_offset;
      }
      R.pages = append ? (R.pages ?? 1) + 1 : pages;
      R.value = { items, total, next_offset: offset };
      return R.value;
    });
  }

  function resourcesCard(p) {
    const R = st().res;
    const d = projectAssetsData(p.id);
    const controls = `<div class="filters pm-res-filters">
      <input id="pm-res-search" class="txt pm-res-search" type="text" inputmode="search" data-ai-id="project.resources.search" aria-label="搜索资源" placeholder="搜索资源" value="${esc(R.q)}">
      <div class="seg" role="group" aria-label="资源类型">${Object.entries(RESOURCE_KINDS).map(([kind, label]) => `<button type="button" data-act="pm-res-kind" data-kind="${kind}" data-ai-id="project.resources.kind.${kind}" data-ai-safe-click="filter" aria-pressed="${R.kind === kind}">${label}</button>`).join('')}</div>
    </div>`;
    let content;
    if (d.value === undefined) {
      content = d.failed ? ctx.failBlock('data-retry') : ctx.skeleton();
    } else if (!d.value.items.length) {
      content = '<div class="card-empty"><span>没有符合条件的资源</span></div>';
    } else {
      const rows = d.value.items.map(a => {
        const chName = a.channel_name || ctx.channelOf(a.channel)?.name || a.channel;
        const channelBadge = a.channel
          ? (a.kind === 'canvas'
            ? `<span class="tag" translate="no">#${esc(chName)}</span>`
            : `<button type="button" class="link small pm-res-ch" data-act="open" data-id="${esc(a.channel)}" translate="no">#${esc(chName)}</button>`)
          : '';
        return renderResourceRow(a, { timeHtml: ctx.time(a.created_at), copied: R.copied, copyAct: 'pm-res-copy', channelBadge });
      }).join('');
      const more = d.value.next_offset != null ? '<div class="pm-res-more"><button type="button" class="btn sm" data-act="pm-res-more" data-ai-id="project.resources.more" data-ai-safe-click="expand">加载更多</button></div>' : '';
      content = `<div class="pm-res-list">${rows}</div>${more}`;
    }
    const copyErr = R.copyFailed ? '<div class="pad-s"><span class="field-err" role="alert">无法复制，请手动选中复制</span></div>' : '';
    return `<section class="card"><div class="card-head"><h2>资源</h2></div>${controls}${content}${copyErr}</section>`;
  }
  // 本项目的应用：启用开关和移除立即生效；加应用只从已有的应用里选（ui.md 第 2.3 节）。
  function svcCard(p) {
    const d = ctx.data('apps'), S = st();
    const head = '<div class="card-head"><h2>应用</h2><button class="btn sm" id="psvc-add" data-act="psvc-add" data-ai-id="project.apps.add" data-ai-safe-click="open_form">添加应用</button></div>';
    if (d.value === undefined) return `<section class="card">${head}<div class="pad-s">${d.failed ? ctx.failBlock('data-retry') : ctx.skeleton()}</div></section>`;
    const known = new Map(d.value.map(s => [s.name, s])), off = p.disabled_apps ?? [];
    const rows = (p.apps ?? []).map(name => {
      const s = known.get(name), on = !off.includes(name);
      if (s?.kind === 'node') return `<li class="psvc-item"><code class="psvc-name" translate="no">${esc(name)}</code>${appTag(s)}</li>`;
      const options = (s?.project_options ?? s?.options_schema?.project_options)?.length ? `<button class="btn sm" data-act="psvc-options" data-v="${esc(name)}" data-ai-id="project.apps.options.${esc(name)}" data-ai-safe-click="open_form" aria-label="项目选项 ${esc(name)}">项目选项</button>` : '';
      const removeBtn = s?.builtin
        ? `<button type="button" class="btn sm" aria-label="移除 ${esc(name)}" disabled>移除</button>`
        : `<button type="button" class="btn sm" data-act="psvc-remove" data-v="${esc(name)}" data-ai-id="project.apps.remove.${esc(name)}" data-ai-human-only="true" aria-label="移除 ${esc(name)}"${S.busy ? ' disabled' : ''}>移除</button>`;
      return `<li class="psvc-item${on ? '' : ' is-off'}"><div class="psvc-main"><code class="psvc-name">${esc(name)}</code>${appCred(s)}<span class="psvc-progs">${appTag(s)}</span></div>
        <div class="psvc-actions"><input type="checkbox" class="toggle" role="switch" aria-label="启用 ${esc(name)}" data-act="psvc-toggle" data-v="${esc(name)}" data-ai-id="project.apps.toggle.${esc(name)}" data-ai-human-only="true"${on ? ' checked' : ''}${S.busy ? ' disabled' : ''}>${options}${removeBtn}</div></li>`;
    }).join('');
    const err = S.err === 'app' ? '<div class="pad-s"><span class="field-err" role="alert">无法保存，请重试。</span></div>' : '';
    return `<section class="card">${head}${err}${rows ? `<ul class="list psvc-list">${rows}</ul>` : '<div class="card-empty"><span>还没有应用</span><button class="btn primary sm" data-act="psvc-add" data-ai-id="project.apps.add" data-ai-safe-click="open_form">添加应用</button></div>'}</section>`;
  }
  const optionsKey = m => `projectOptions:${m.pid}:${m.id}`;
  function optionChoices(f) {
    return (f.options ?? []).map(item => typeof item === 'string' ? { value: item, label: item } : item);
  }
  function projectOptionsModal(m) {
    const data = ctx.need(optionsKey(m)), title = '项目选项';
    if (data.block) return { title, body: data.block, actions: '' };
    const { fields, values } = data.values[0];
    const app = (ctx.data('apps').value ?? []).find(a => a.name === m.id);
    const official = app ? Boolean(app.builtin) || ['peer', 'git', 'ssh'].includes(app.connector) : true;
    const body = fields.map((f, i) => {
      const options = optionChoices(f), recommended = options.find(o => o.recommended);
      const value = m.form[f.name] ?? values[f.name] ?? f.default ?? recommended?.value ?? '';
      const attr = `id="project-opt-${i}" data-field="${esc(f.name)}" data-ai-id="modal.project_options.${esc(f.name)}"`;
      const text = Array.isArray(value) ? value.join('\n') : String(value);
      const control = f.type === 'select' || f.type === 'boolean' ? `<select class="sel" ${attr}><option value="">—</option>${f.type === 'boolean' ? opt('true', '是', text) + opt('false', '否', text) : options.map(o => opt(o.value, esc(o.label), text, true)).join('')}${f.type === 'select' && text && !options.some(o => o.value === text) ? opt(text, esc(text), text, true) : ''}</select>`
        : f.type === 'list' ? `<textarea class="txt area" ${attr}>${esc(text)}</textarea>`
          : `<input class="txt" ${attr} type="${f.type === 'url' || f.type === 'number' ? f.type : 'text'}" value="${esc(text)}">`;
      return `<label class="field"><span>${appFieldLabel(f, official)}${f.required ? ' <span class="req" aria-hidden="true">*</span>' : ''}</span>${control}${options.some(o => o.recommended) ? `<span class="muted small"><span>推荐</span> · <span translate="no">${esc(recommended.label)}</span></span>` : ''}${m.errs[f.name] ? `<span class="field-err">${m.errs[f.name]}</span>` : ''}</label>`;
    }).join('');
    return { title, body, actions: `<button class="btn primary" data-act="psvc-options-save" data-ai-id="modal.project_options.save" data-ai-human-only="true"${m.busy ? ' disabled' : ''}>保存</button>` };
  }
  function saveProjectOptions(m) {
    ctx.readModal();
    const { fields } = ctx.data(optionsKey(m)).value, values = {}, errors = {};
    for (const f of fields) {
      const raw = (m.form[f.name] ?? '').trim();
      if (raw) values[f.name] = f.type === 'list' ? raw.split(/\r?\n/).map(x => x.trim()).filter(Boolean) : f.type === 'boolean' ? raw === 'true' : f.type === 'number' ? Number(raw) : raw;
      else if (f.required) errors[f.name] = '请填写此项';
    }
    if (Object.keys(errors).length) return ctx.failModal(errors);
    return ctx.submit(m, `project:${m.pid}`, 'project.update', { id: m.pid, project_options: { [m.id]: values } }, {
      done(project) {
        ctx.P.projects = ctx.P.projects.map(p => p.id === m.pid ? { ...p, project_options: undefined, ...project } : p);
        ctx.refresh(optionsKey(m));
      },
      fail: () => ctx.failModal({ _: '无法保存，请重试。' }),
    });
  }
  function psvcModal(m) {
    const p = ctx.projectOf(m.pid), left = (ctx.data('apps').value ?? []).filter(s => s.kind !== 'node' && !(p.apps ?? []).includes(s.name));
    const body = left.length ? `<fieldset class="field checks proj-svcs" aria-label="应用"><ul class="list svc-list">${left.map(s => `<li><label class="psvc-row"><input type="checkbox" data-act="psvc-pick" data-v="${esc(s.name)}" data-ai-id="modal.psvc.pick.${esc(s.name)}"${m.picks.includes(s.name) ? ' checked' : ''}><code class="psvc-name">${esc(s.name)}</code>${appCred(s)}<span class="psvc-progs">${appTag(s)}</span></label></li>`).join('')}</ul></fieldset>`
      : '<div class="card-empty"><span>没有可添加的应用</span></div>';
    return { title: '添加应用', body, actions: `<button class="link modal-left" data-act="psvc-new">新建应用</button>${left.length ? `<button class="btn primary" data-act="psvc-ok" data-ai-id="modal.psvc.submit" data-ai-human-only="true"${m.picks.length ? '' : ' disabled'}>添加</button>` : ''}` };
  }

  // ---------- 频道设置 ----------
  // 频道沿用项目的应用，在弹窗内按草稿切换启用、禁用或沿用项目，点保存时统一提交（ui.md 第 3.8 节）。
  function appsChanged(m) {
    const a = m.origApps ?? {}, b = m.appsDraft ?? {};
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length !== kb.length || ka.some(k => !Object.hasOwn(b, k) || a[k] !== b[k]);
  }
  const MEMBER_APP_SCOPE_LABEL = { user: '个人', channel: '本频道', global: '全局' };
  function memberAppStatusPill(item) {
    const scope = item.scope ? MEMBER_APP_SCOPE_LABEL[item.scope] : '';
    if (item.status === 'allowed_all') return `<span class="pill s-ok">${scope ? `已授权 · ${scope}` : '已授权'}</span>`;
    if (item.status === 'allowed_read') return `<span class="pill s-running">${scope ? `仅查看 · ${scope}` : '仅查看'}</span>`;
    if (item.status === 'partial') return `<span class="pill s-sleeping">${scope ? `部分权限 · ${scope}` : '部分权限'}</span>`;
    return '<span class="pill s-idle">需审批</span>';
  }
  function renderMemberAppRow(item, canRequest, busy) {
    const titleHtml = item.name !== item.id
      ? `<span class="item-name">${esc(item.name)}</span><code class="muted small" translate="no">${esc(item.id)}</code>`
      : `<code class="item-name" translate="no">${esc(item.name)}</code>`;
    const desc = String(item.description ?? '').trim();
    const descHtml = desc ? `<span class="cs-app-desc muted small" translate="no">${esc(desc)}</span>` : '';
    const offTag = item.enabled ? '' : '<span class="tag cs-app-off-tag">已停用</span>';
    const cmdsHtml = item.status === 'partial' && Array.isArray(item.granted_commands) && item.granted_commands.length
      ? `<span class="cs-app-cmds">${item.granted_commands.map(cmd => `<code translate="no">${esc(cmd)}</code>`).join('')}</span>`
      : '';
    const reqBtn = canRequest
      ? `<button type="button" class="btn ghost sm cs-app-req-btn" data-act="cs-app-request-grant" data-app="${esc(item.id)}" data-ai-id="channel.settings.request_grant.${esc(item.id)}" data-ai-safe-click="open_form"${busy ? ' disabled' : ''}>申请权限</button>`
      : '';
    return `<li class="cs-app-row${item.enabled ? '' : ' is-off'}">
      <div class="cs-app-main">
        <div class="cs-app-title">${titleHtml}${offTag}</div>
        ${descHtml}
        ${cmdsHtml}
      </div>
      <div class="cs-app-meta">${memberAppStatusPill(item)}${reqBtn}</div>
    </li>`;
  }
  function channelMemberAppsPane(c, p, m) {
    const isInternal = p?.kind === 'internal';
    if (!isInternal && m.membersSubView?.mode === 'request-grant') return channelMembersRequestGrantSubView(c, p, m);
    const statusData = ctx.data(`channelAppsStatus:${c.id}`);
    if (statusData.value === undefined) return statusData.failed ? ctx.failBlock('data-retry') : ctx.skeleton();
    const items = statusData.value.items ?? [];
    const channelApps = items.filter(it => it.kind === 'app');
    const opCaps = items.filter(it => it.kind === 'builtin');
    const appsCard = channelApps.length
      ? `<ul class="list cs-apps-list">${channelApps.map(it => renderMemberAppRow(it, !isInternal && it.can_request, m.busy)).join('')}</ul>`
      : '<div class="card-empty"><span>当前频道未接入应用</span></div>';
    const opsCard = opCaps.length
      ? `<ul class="list cs-apps-list">${opCaps.map(it => renderMemberAppRow(it, !isInternal && it.can_request, m.busy)).join('')}</ul>`
      : '<div class="card-empty"><span>暂无</span></div>';
    return `<div class="cs-apps-pane">
      <section class="cs-apps-sec"><h3 class="sub-h">频道应用</h3><div class="card">${appsCard}</div></section>
      <section class="cs-apps-sec"><h3 class="sub-h">运维能力</h3><div class="card">${opsCard}</div></section>
    </div>`;
  }

  function channelAppsPane(p, m) {
    const data = ctx.need('apps');
    if (data.block) return data.block;
    const known = new Map(data.values[0].map(app => [app.name, app]));
    const own = m.appsDraft ?? {}, off = p.disabled_apps ?? [];
    const rows = (p.apps ?? []).map(name => {
      const app = known.get(name);
      const desc = app && !app.builtin ? String(app.description ?? '').trim() : '';
      const descHtml = desc ? `<span class="cs-app-desc muted small" translate="no">${esc(desc)}</span>` : '';
      if (app?.kind === 'node') return `<li class="psvc-item"><div class="cs-svc-main"><code class="psvc-name" translate="no">${esc(name)}</code>${descHtml}</div>${appTag(app)}</li>`;
      const set = Object.hasOwn(own, name), on = set ? own[name] : !off.includes(name);
      return `<li class="psvc-item${on ? '' : ' is-off'}"><div class="cs-svc-main"><code class="psvc-name" translate="no">${esc(name)}</code>${descHtml}</div>${set ? `<span class="tag">频道设置</span><button type="button" class="btn sm" data-act="cs-inherit" data-v="${esc(name)}"${m.busy ? ' disabled' : ''}>沿用项目</button>` : ''}
        <input type="checkbox" class="toggle" role="switch" aria-label="启用 ${esc(name)}" data-act="cs-toggle" data-v="${esc(name)}"${on ? ' checked' : ''}${m.busy ? ' disabled' : ''}></li>`;
    }).join('');
    return rows ? `<ul class="list psvc-list cs-svc">${rows}</ul>`
      : `<div class="card-empty"><span>项目还没有应用</span><button type="button" class="btn primary sm" data-act="cs-project-settings" data-pid="${esc(p.id)}"${m.busy ? ' disabled' : ''}>管理</button></div>`;
  }

  function autoModal(m) {
    return {
      title: '启用自动执行？',
      body: `<p>${esc(ctx.projectOf(m.pid).name)} 的普通操作不再询问，仍会记录。</p>`,
      actions: '<button class="btn primary" id="auto-ok" data-act="auto-ok" data-ai-id="modal.auto.confirm" data-ai-human-only="true">启用</button>',
    };
  }
  async function update(change, errKey, id = pid()) {
    const S = st(), page = ctx.P;
    S.busy = true; S.err = null;
    ctx.render();
    try {
      const project = await ctx.write(`project:${id}`, 'project.update', { id, ...change });
      if (page !== ctx.P) return;
      const { expired_requests, ...view } = project;
      ctx.P.projects = ctx.P.projects.map(p => (p.id === id ? { ...p, project_options: undefined, ...view } : p));
      // 打开自动执行会放行等待中的普通请求，去掉应用会让用不了的失效：都重读待确认。
      ctx.refreshApprovals();
      ctx.refresh('apps');
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      S.err = errKey;
    } finally {
      if (page === ctx.P) S.busy = false;
    }
    ctx.render();
  }

  // 角色覆盖：main 模型与 main/worker 思考强度用直接下拉，职责提示词默认折叠；项目设置即时保存，频道设置统一随底部保存提交（ui.md 第 2.3、3.8 节）。
  function rolesCard(p, channel) {
    return `<section class="card"><div class="card-head"><h2>角色</h2></div>${roleRows(p, channel)}</section>`;
  }
  function roleRows(p, channel, modal) {
    const key = channel ? `roles:${p.id}:${channel}` : `roles:${p.id}`, mine = channel ? 'channel' : 'project', inherit = channel ? '继承项目' : '继承系统默认';
    const got = ctx.need(key, channel ? `roles:${p.id}` : 'roles', 'providers');
    if (got.block) return `<div class="pad-s">${got.block}</div>`;
    const [cfg, parent, providers] = got.values, S = st();
    if (modal) {
      if (!modal.original || !Object.keys(modal.draft).length) {
        modal.original = Object.fromEntries(ROLES.map(role => [role,
          Object.fromEntries(Object.entries(cfg.roles[role]).map(([field, value]) => [field, value.configured]))]));
      }
      modal.open ??= { prompt: new Set(), models: false };
    }
    const ownBadge = `<span class="tag">${SRC[mine]}</span>`;
    const rows = ROLES.map(r => {
      const saveKey = `${key}:${r}`;
      const roleBusy = modal ? modal.busy : Boolean(S.saving[saveKey]);
      const { model, models, prompt, effort } = effectiveRole(cfg, parent, r, modal?.draft[r]);
      const parentRole = parent.roles[r];
      const edits = modal?.edits[r];

      const effortOwn = effort.source === mine;
      const effortVal = effortOwn ? effort.configured : null;
      const effortAiAttr = modal ? `data-ai-id="channel.settings.role.effort.${r}"` : `data-ai-id="project.role.effort.${r}" data-ai-human-only="true"`;
      const effortHtml = `<div class="role-ctrl role-ctrl-effort">
        <label class="role-ctrl-head" for="ps-effort-${r}"><span class="cfg-k">思考强度</span>${effortOwn ? ownBadge : ''}</label>
        ${roleEffortOverrideSelect(`ps-effort-${r}`, r, effortVal, `data-ps-effort="${r}" ${effortAiAttr}${roleBusy ? ' disabled' : ''}`, channel, parentRole.effort)}
      </div>`;

      let modelCtrlHtml = '';
      let workerPoolHtml = '';
      if (r === 'worker') {
        const modelsOwn = models.source === mine;
        const modelsOpen = modal ? Boolean(modal.open.models) : S.modelsOpen.has(key);
        const workerDraft = !modal ? S.workerDraft[key] : null;
        const picked = modal ? (edits?.models ? edits.models.value : models.effective) : (workerDraft ?? models.effective);
        const activeInvalid = modal ? (edits?.models?.invalid ?? models.invalid) : models.invalid;
        const list = models.effective.length
          ? `<ul class="role-models" role="list">${models.effective.map(ref => {
            const refDisabled = modelDisabled(providers, ref, models.invalid);
            const refErr = models.invalid.find(i => i.ref === ref)?.error ?? null;
            const warn = modelWarnTag(refErr, refDisabled);
            return `<li><code translate="no">${esc(refDisabled ? modelName(ref) : modelLabel(ref, providers))}</code>${warn ? ` ${warn}` : ''}</li>`;
          }).join('')}</ul>`
          : '<span class="muted">—</span>';
        const badList = models.effective.some(ref => modelDisabled(providers, ref, models.invalid) || models.invalid.some(i => i.ref === ref && BAD_MODEL.includes(i.error)));
        const modalModelsHint = modal && edits?.models ? runModelHint(edits.models, providers) : '';
        const modelsErr = modalModelsHint || (modelsOpen && workerDraft ? '' : badList ? '<span class="field-err">这个模型已不可用，请重新选择</span>' : !models.effective.length ? '<span class="field-err">请选择模型</span>' : '');
        const draftHint = !modal && workerDraft
          ? `<div class="row"><span class="field-err">${workerDraft.length ? '取消勾选已禁用模型后保存' : '请选择模型'}</span><button type="button" class="btn sm" data-act="ps-pool-cancel">取消</button></div>`
          : '';
        modelCtrlHtml = `<div class="role-ctrl role-ctrl-models">
          <div class="role-ctrl-head"><span class="cfg-k" id="ps-models-label-worker">可用模型</span>${modelsOwn ? ownBadge : ''}</div>
          <div class="role-worker-bar">${list}<div class="role-worker-acts"><button type="button" class="btn sm" id="ps-models-toggle" data-act="ps-models-toggle" data-ai-id="project.role.models_toggle" data-ai-safe-click="expand" aria-expanded="${modelsOpen}" aria-controls="ps-models-pool-worker"${roleBusy ? ' disabled' : ''}>${modelsOpen ? '收起' : '选择模型'}</button>${modelsOwn ? `<button type="button" class="btn sm" data-act="ps-inherit" data-role="worker" data-f="models"${modal ? '' : ' data-ai-human-only="true"'}${roleBusy ? ' disabled' : ''}>${inherit}</button>` : ''}</div></div>
          ${modelsErr}
        </div>`;
        workerPoolHtml = modelsOpen
          ? `<div class="role-pool" id="ps-models-pool-worker" role="group" aria-labelledby="ps-models-label-worker">${modelChecks(providers, picked, 'data-ps-models', roleBusy, activeInvalid, true)}${draftHint}</div>`
          : '';
      } else {
        const modelOwn = model.source === mine;
        const modelVal = modelOwn ? model.configured : null;
        const modelIsDisabled = Boolean(model.effective && (model.error === 'MODEL_DISABLED' || modelDisabled(providers, model.effective)));
        const modelBad = Boolean(model.effective && (modelIsDisabled || BAD_MODEL.includes(model.error)));
        const warn = modelWarnTag(model.error, modelIsDisabled);
        const modelAiAttr = modal ? `data-ai-id="channel.settings.role.model.${r}"` : `data-ai-id="project.role.model.${r}" data-ai-human-only="true"`;
        const selectHtml = roleModelSelect(r, `ps-model-${r}`, `data-ps-model="${r}" ${modelAiAttr}${roleBusy ? ' disabled' : ''}`, inheritModelOption(channel, parentRole.model, providers, modelVal), providers, modelVal, modelOwn ? model.error : null);
        const modelErr = modelBad ? '<span class="field-err">这个模型已不可用，请重新选择</span>' : !model.effective ? '<span class="field-err">请选择模型</span>' : '';
        modelCtrlHtml = `<div class="role-ctrl role-ctrl-model">
          <label class="role-ctrl-head" for="ps-model-${r}"><span class="cfg-k">模型</span>${modelOwn ? ownBadge : ''}${warn}</label>
          ${selectHtml}${modelErr}
        </div>`;
      }

      const promptOwn = prompt.source === mine;
      const promptEd = modal ? Boolean(edits?.prompt) : (S.promptEdit?.key === key && S.promptEdit.role === r);
      const promptOpen = promptEd || (modal ? modal.open.prompt.has(r) : S.promptOpen.has(saveKey));
      const promptEmpty = modal && promptEd && !edits.prompt.inherit && !edits.prompt.value.trim();
      const promptBody = promptEd
        ? (modal
            ? `${roleDutyDraft(r, `ps-prompt-${r}`, `data-ps-prompt="${r}"${roleBusy ? ' disabled' : ''}`, edits.prompt.value, ' cs-prompt-area')}<span class="field-err" id="ps-prompt-err-${r}" role="alert"${promptEmpty ? '' : ' hidden'}>${promptEmpty ? '请填写职责提示词' : ''}</span><div class="row"><button type="button" class="btn sm" data-act="ps-unprompt" data-role="${r}"${roleBusy ? ' disabled' : ''}>${inherit}</button></div>`
            : `${roleDutyDraft(r, 'role-edit', 'data-draft="ps-role"', S.promptEdit.draft)}${S.promptErr === r ? '<span class="field-err" role="alert">请填写职责提示词</span>' : ''}${roleDraftActions('ps-prompt-save', 'ps-cancel', roleBusy)}`)
        : `${dutyHtml(prompt)}<div class="row"><button type="button" class="btn sm" id="ps-prompt-edit-${r}" data-act="ps-edit" data-role="${r}" data-f="prompt" data-ai-id="project.role.prompt_edit.${r}" data-ai-safe-click="open_form"${roleBusy ? ' disabled' : ''}>${promptOwn ? '修改' : '覆盖'}</button>${promptOwn ? `<button type="button" class="btn sm" data-act="ps-unprompt" data-role="${r}"${modal ? '' : ' data-ai-human-only="true"'}${roleBusy ? ' disabled' : ''}>${inherit}</button>` : ''}</div>`;
      const saveErr = !modal && S.roleErr[saveKey] ? `<span class="field-err" role="alert">${S.roleErr[saveKey]}</span>` : '';

      return `<li class="role-cfg role-override" data-role="${r}">
        <div class="role-override-head">
          <h3>${r}</h3>
          <div class="role-override-prompt-bar">
            ${promptOwn ? ownBadge : ''}
            <button type="button" class="link role-toggle" id="ps-prompt-toggle-${r}" data-act="ps-prompt-toggle" data-role="${r}" data-ai-id="project.role.prompt_toggle.${r}" data-ai-safe-click="expand" aria-expanded="${promptOpen}" aria-controls="ps-duty-${r}"${promptEd ? ' disabled' : ''}><span class="role-caret" aria-hidden="true"></span>职责提示词</button>
          </div>
        </div>
        <div class="role-override-controls">${modelCtrlHtml}${effortHtml}</div>
        ${workerPoolHtml}${saveErr}
        <div class="role-duty" id="ps-duty-${r}"${promptOpen ? '' : ' hidden'}>${promptBody}</div>
      </li>`;
    }).join('');
    return `<ul class="role-list${modal ? ' cs-roles' : ''}">${rows}</ul>`;
  }
  function effectiveRole(cfg, parent, role, draft) {
    const fields = cfg.roles[role];
    if (!draft) return fields;
    const rendered = { ...fields };
    for (const [key, value] of Object.entries(draft)) {
      if (value === null) {
        rendered[key] = parent.roles[role][key];
      } else if (key === 'models') {
        const knownInvalid = [...(fields.models?.invalid ?? []), ...(parent.roles[role]?.models?.invalid ?? [])];
        const invalid = knownInvalid.filter((item, idx, arr) => value.includes(item.ref) && arr.findIndex(x => x.ref === item.ref) === idx);
        rendered[key] = { ...fields[key], configured: value, effective: value, source: 'channel', error: value.length ? null : 'MODEL_NOT_CONFIGURED', invalid };
      } else {
        rendered[key] = { ...fields[key], configured: value, effective: value, source: 'channel', error: null, invalid: [] };
      }
    }
    return rendered;
  }
  function editableModel(providers, ref, invalid) {
    return !modelDisabled(providers, ref, invalid) && modelOptions(providers).some(option => option.ref === ref);
  }
  function runModelHint(edit, providers) {
    if (edit.value === null) return '';
    const refs = Array.isArray(edit.value) ? edit.value : [edit.value].filter(Boolean);
    if (!refs.length) return '<span class="field-err">请选择模型</span>';
    if (refs.some(ref => !editableModel(providers, ref, edit.invalid))) {
      return '<span class="field-err">这个模型已不可用，请重新选择</span>';
    }
    return '';
  }
  function canSaveChannelSettings(m) {
    if (!isOwner(ctx.P) || m.busy || m.memberBusy) return false;
    const hasRoleDraft = Object.keys(m.draft).length > 0;
    const hasAppDraft = appsChanged(m);
    if (!hasRoleDraft && !hasAppDraft) return false;
    const providers = ctx.data('providers').value ?? [];
    for (const [role, change] of Object.entries(m.draft)) {
      if ('model' in change && change.model !== null && !editableModel(providers, change.model)) return false;
      if ('models' in change && change.models !== null) {
        const invalid = m.edits[role]?.models?.invalid ?? [];
        if (!change.models.length || change.models.some(ref => !editableModel(providers, ref, invalid))) return false;
      }
    }
    return Object.values(m.edits).every(edits =>
      (!edits.models || !runModelHint(edits.models, providers))
      && (!edits.prompt || edits.prompt.inherit || edits.prompt.value.trim().length > 0));
  }
  function updateRunDraft(m, role, field, value) {
    const original = m.original[role][field];
    const same = Array.isArray(value) && Array.isArray(original)
      ? value.length === original.length && value.every(ref => original.includes(ref)) : value === original;
    const change = (m.draft[role] ??= {});
    if (same) delete change[field]; else change[field] = value;
    if (!Object.keys(change).length) delete m.draft[role];
  }
  function projectGrantableApps(p) {
    const allApps = withOperationalApps(ctx.data('apps').value ?? [], 'project');
    const projApps = new Set(p?.apps ?? []);
    const projOff = new Set(p?.disabled_apps ?? []);
    return allApps.filter(a => isGrantableApp(a) && (a.builtin || projApps.has(a.name)) && !projOff.has(a.name));
  }
  function canSubmitQuickCreate(m) {
    if (!m || m.quickCreateBusy || m.memberBusy || m.busy) return false;
    return Boolean((m.form?.qcAccount ?? '').trim()) && Boolean((m.form?.qcDisplayName ?? '').trim());
  }
  function memberDisplayName(c, userId) {
    const members = ctx.data(`channelMembers:${c.id}`).value?.members ?? [];
    const inCh = members.find(u => u.user_id === userId);
    if (inCh?.display_name) return inCh.display_name;
    const dir = ctx.data('userDirectory').value ?? [];
    const inDir = dir.find(u => u.id === userId);
    if (inDir?.display_name) return inDir.display_name;
    const allUsers = ctx.data('users').value ?? [];
    return allUsers.find(u => u.id === userId)?.display_name ?? userId;
  }
  function activeMemberProjectRules(userId, projId, nowMs = Date.now()) {
    return (ctx.P.rules ?? []).filter(r =>
      r
      && r.grantee_type === 'user'
      && r.grantee_id === userId
      && r.scope === 'project'
      && r.project === projId
      && (!r.expires_at || Date.parse(r.expires_at) > nowMs),
    );
  }
  function ensureMemberGrants(m, userId, p) {
    const apps = projectGrantableApps(p);
    const rules = activeMemberProjectRules(userId, p.id);
    const hydrated = stateFromRules(rules, apps, 'project', p.id);
    if (!m.memberGrants || m.memberGrants.userId !== userId || !m.memberGrants.touched) {
      const keepOpen = m.memberGrants?.userId === userId && m.memberGrants.openTouched;
      const open = keepOpen ? Boolean(m.memberGrants.state?.open) : detectPregrantPreset(hydrated.state, apps, 'project') === 'custom';
      m.memberGrants = {
        userId,
        state: { ...hydrated.state, open },
        touched: false,
        openTouched: keepOpen,
      };
    }
    return { apps, rules, extraRules: hydrated.extraRules };
  }
  function memberProjectPermTag(userId, p) {
    const apps = projectGrantableApps(p);
    const rules = activeMemberProjectRules(userId, p.id);
    if (!rules.length) return '';
    const hydrated = stateFromRules(rules, apps, 'project', p.id);
    const preset = detectPregrantPreset(hydrated.state, apps, 'project');
    const label = preset === 'approval' && hydrated.extraRules.length
      ? pregrantPresetLabel('custom')
      : preset !== 'approval'
        ? pregrantPresetLabel(preset)
        : '';
    return label ? ` <span class="tag pg-member-tag">${label}</span>` : '';
  }
  function channelMembersCreateSubView(p, m) {
    m.form ??= {};
    m.errs ??= {};
    m.quickCreatePg ??= createPregrantState(false);
    const qcBusy = Boolean(m.quickCreateBusy || m.memberBusy || m.busy);
    const pregrantHtml = renderPregrantPicker(m.quickCreatePg, {
      prefix: 'csqcpg',
      label: '本项目权限',
      apps: projectGrantableApps(p),
      scope: 'project',
      disabled: qcBusy,
    });
    return `<div class="cs-members-pane cs-subview">
      <div class="cs-subview-head">
        <button type="button" class="btn ghost sm cs-subview-back" id="cs-subview-back" data-act="cs-members-back" data-ai-id="channel.settings.back" data-ai-safe-click="close_panel"${qcBusy ? ' disabled' : ''}>← 返回成员列表</button>
        <h3 class="cs-subview-title">新建账号并添加到本频道</h3>
      </div>
      <div class="cs-field-pair">
        ${field('qcAccount', '账号', { req: true, hint: '例如 alice', disabled: qcBusy, aiId: 'channel.settings.qc.account' }, m)}
        ${field('qcDisplayName', '显示名', { req: true, disabled: qcBusy, aiId: 'channel.settings.qc.display_name' }, m)}
      </div>
      ${field('qcPassword', '初始密码', { type: 'password', secret: true, ac: 'new-password', hint: '留空则暂不设密码，稍后可重置', disabled: qcBusy, aiId: 'channel.settings.qc.password' }, m)}
      ${pregrantHtml}
      ${m.quickCreateErr ? `<p class="field-err" role="alert">${esc(m.quickCreateErr)}</p>` : ''}
    </div>`;
  }
  function channelMembersGrantsSubView(c, p, m) {
    const userId = m.membersSubView?.userId;
    const grantBusy = Boolean(m.grantBusy || m.busy);
    const { apps, extraRules } = ensureMemberGrants(m, userId, p);
    const projectName = id => ctx.projectOf(id)?.name ?? id ?? '';
    const pickerHtml = renderPregrantPicker(m.memberGrants.state, {
      prefix: 'csmgpg',
      apps,
      scope: 'project',
      disabled: grantBusy,
    });
    const extraHtml = extraRules.length
      ? `<section class="cs-grant-sec">
          <h3 class="sub-h">其他单独放行的命令</h3>
          <div class="card"><ul class="list grant-list">${extraRules.map(r => renderGrantSummaryRow(r, { projectName, time: ctx.time, canRevoke: true, busy: grantBusy, revokeAct: 'cs-grant-revoke', revokeAiPrefix: 'channel.settings.grants.revoke', showScope: false })).join('')}</ul></div>
        </section>`
      : '';
    return `<div class="cs-members-pane cs-subview">
      <div class="cs-subview-head">
        <button type="button" class="btn ghost sm cs-subview-back" id="cs-subview-back" data-act="cs-members-back" data-ai-id="channel.settings.back" data-ai-safe-click="close_panel"${grantBusy ? ' disabled' : ''}>← 返回成员列表</button>
        <h3 class="cs-subview-title"><span translate="no">${esc(memberDisplayName(c, userId))}</span><span>（本项目权限）</span></h3>
      </div>
      ${m.grantErr ? `<p class="field-err" role="alert">${esc(m.grantErr)}</p>` : ''}
      ${pickerHtml}
      ${extraHtml}
    </div>`;
  }
  function memberGrantOptions(p, c) {
    const rawStatusItems = ctx.data(`channelAppsStatus:${c.id}`).value?.items;
    const hasStatus = Array.isArray(rawStatusItems);
    const statusById = new Map((hasStatus ? rawStatusItems : []).map(item => [item.id, item]));
    const caps = hasStatus
      ? rawStatusItems
        .filter(item => item && item.enabled)
        .map(item => {
          const meta = KNOWN_MEMBER_APP_META.get(item.id);
          return {
            name: item.id,
            builtin: item.kind === 'builtin',
            enabled: true,
            ...(meta?.profile ? { profile: meta.profile } : {}),
            globalOnly: Boolean(item.global_only ?? meta?.globalOnly),
          };
        })
      : memberRequestableCapabilities(p, c);
    return [
      ...caps.map(cap => {
        const parts = appDisplayParts(cap);
        const { hasRead, hasWrite } = classifyApp(cap);
        const stItem = statusById.get(cap.name);
        const grantedAll = stItem?.status === 'allowed_all';
        const baseLabel = parts.translated ? `${parts.title} (${cap.name})` : cap.name;
        return {
          key: `app:${cap.name}`,
          app: cap.name,
          label: grantedAll ? `${baseLabel} · 已授权` : baseLabel,
          rawLabel: !parts.translated && !grantedAll,
          hasRead,
          hasWrite,
          globalOnly: Boolean(stItem?.global_only ?? cap.globalOnly),
          disabled: grantedAll,
        };
      }),
      {
        key: 'special:channel.create',
        app: null,
        cmd: 'channel.create',
        label: '允许在本项目创建频道',
        rawLabel: false,
        hasRead: false,
        hasWrite: false,
        globalOnly: false,
        disabled: false,
      },
    ];
  }
  function memberGrantOptionHtml(o, cur) {
    return `<option value="${esc(o.key)}"${cur === o.key ? ' selected' : ''}${o.rawLabel ? ' translate="no"' : ''}${o.disabled ? ' disabled' : ''}>${esc(o.label)}</option>`;
  }
  function defaultMemberGrantLevel(option) {
    if (!option || option.cmd) return '';
    return option.hasWrite ? '*' : '*:read';
  }
  function channelMembersRequestGrantSubView(c, p, m) {
    m.form ??= {};
    m.errs ??= {};
    const options = memberGrantOptions(p, c);
    const chosen = m.rgTarget ? options.find(o => o.key === m.rgTarget && !o.disabled) ?? null : null;
    if (m.rgTarget && !chosen) {
      m.rgTarget = '';
      m.rgErr = '该应用当前不可申请，请重新选择。';
    }
    if (chosen && !chosen.cmd) {
      const validLevels = [
        ...(chosen.hasRead ? ['*:read'] : []),
        ...(chosen.hasWrite ? ['*'] : []),
      ];
      if (!validLevels.includes(m.rgLevel)) m.rgLevel = defaultMemberGrantLevel(chosen);
    } else {
      m.rgLevel = '';
    }
    const rgBusy = Boolean(m.rgBusy || m.busy);
    const placeholderOpt = !chosen ? '<option value="" selected disabled>请选择能力</option>' : '';
    const capSelect = `<div class="field"><label for="cs-rg-target">申请能力</label><select class="sel" id="cs-rg-target" data-cs-rg-target="1" data-ai-id="channel.settings.rg.target"${rgBusy ? ' disabled' : ''}>${placeholderOpt}${options.map(o => memberGrantOptionHtml(o, m.rgTarget)).join('')}</select>${chosen?.globalOnly ? '<span class="muted small">所有项目生效</span>' : ''}</div>`;
    let levelHtml = '';
    if (chosen && !chosen.cmd) {
      const levelOpts = [
        ...(chosen.hasRead ? [opt('*:read', '仅查看', m.rgLevel)] : []),
        ...(chosen.hasWrite ? [opt('*', '全部', m.rgLevel)] : []),
      ].join('');
      levelHtml = `<div class="field"><label for="cs-rg-level">访问级别</label><select class="sel" id="cs-rg-level" data-cs-rg-level="1" data-ai-id="channel.settings.rg.level"${rgBusy ? ' disabled' : ''}>${levelOpts}</select></div>`;
    }
    const reasonHtml = field('rgReason', '申请理由（可选）', { multi: true, ph: '例如：需要在本频道创建定时汇总任务', disabled: rgBusy, aiId: 'channel.settings.rg.reason' }, m);
    const backLabel = m.membersSubView?.fromTab === 'app' ? '← 返回应用列表' : '← 返回成员列表';
    return `<div class="cs-members-pane cs-subview">
      <div class="cs-subview-head">
        <button type="button" class="btn ghost sm cs-subview-back" id="cs-subview-back" data-act="cs-members-back" data-ai-id="channel.settings.back" data-ai-safe-click="close_panel"${rgBusy ? ' disabled' : ''}>${backLabel}</button>
        <h3 class="cs-subview-title">向所有者申请权限</h3>
      </div>
      ${m.rgErr ? `<p class="field-err" role="alert">${esc(m.rgErr)}</p>` : ''}
      ${capSelect}
      ${levelHtml}
      ${reasonHtml}
    </div>`;
  }
  async function submitMemberGrantRequest() {
    const m = csModal(), page = ctx.P;
    if (!m || m.rgBusy || m.busy || m.membersSubView?.mode !== 'request-grant') return;
    const c = ctx.channelOf(m.cid), p = c && ctx.projectOf(c.project);
    if (!c || !p || isOwner(ctx.P) || p.kind === 'internal') return;
    const options = memberGrantOptions(p, c);
    const chosen = options.find(o => o.key === m.rgTarget && !o.disabled);
    if (!chosen) return;
    ctx.readModal();
    const reason = (m.form?.rgReason ?? '').trim();
    const reqCmd = chosen.cmd ?? (m.rgLevel === '*:read' && chosen.hasRead ? '*:read' : chosen.hasWrite ? '*' : '*:read');
    const args = {
      cmd: reqCmd,
      project: c.project,
      channel: c.id,
      ...(chosen.app ? { app: chosen.app } : {}),
      ...(reason ? { reason } : {}),
    };
    m.rgBusy = true;
    m.rgErr = '';
    ctx.render();
    try {
      await ctx.write(`cs-request-grant:${c.id}:${chosen.key}:${Date.now()}`, 'approval.request_grant', args);
      if (page !== ctx.P) return;
      ctx.P.toast = '已提交申请，等待所有者审批';
      m.form.rgReason = '';
      m.rgErr = '';
      m.membersSubView = null;
      ctx.refreshApprovals?.();
      ctx.refresh(`channelAppsStatus:${c.id}`);
      if (csModal() === m) ctx.closeModal();
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      const detail = (error?.code === 'FORBIDDEN' || error?.code === 'INVALID_ARGUMENTS') && error?.detail ? error.detail : '';
      m.rgErr = detail || '无法提交申请，请重试。';
    } finally {
      m.rgBusy = false;
      if (page === ctx.P) ctx.render();
    }
  }
  function channelMembersPane(c, p, m) {
    const owner = isOwner(ctx.P);
    const canManage = owner || p?.created_by === ctx.P.me?.id;
    const isInternal = p?.kind === 'internal';
    if (owner && !isInternal && m.membersSubView?.mode === 'create') return channelMembersCreateSubView(p, m);
    if (owner && !isInternal && m.membersSubView?.mode === 'grants') return channelMembersGrantsSubView(c, p, m);
    if (!owner && !isInternal && m.membersSubView?.mode === 'request-grant') return channelMembersRequestGrantSubView(c, p, m);
    const memData = ctx.data(`channelMembers:${c.id}`);
    const dirData = canManage ? ctx.data('userDirectory') : null;
    if (memData.value === undefined) return memData.failed ? ctx.failBlock('data-retry') : ctx.skeleton();
    const members = memData.value.members ?? [];
    const internalBanner = isInternal ? '<div class="banner">内部项目频道仅限所有者访问，不能添加普通成员。</div>' : '';
    const memberRows = members.length
      ? `<ul class="list cs-member-list">${members.map(u => {
          const uid = u.user_id ?? u.id;
          const isSelf = ctx.P.me?.id === uid;
          const canGrants = owner && !isInternal && u.role !== 'owner';
          const canRemove = canManage && !(isSelf && members.length <= 1);
          const actsHtml = (canGrants || canRemove)
            ? `<div class="item-actions cs-member-acts">${canGrants ? `<button type="button" class="btn ghost sm" id="cs-member-grants-${esc(uid)}" data-act="cs-member-grants" data-uid="${esc(uid)}" data-ai-id="channel.settings.member_grants.${esc(uid)}" data-ai-safe-click="view_detail"${m.memberBusy || m.busy ? ' disabled' : ''}>权限</button>` : ''}${canRemove ? `<button type="button" class="btn sm danger" data-act="cs-member-remove" data-uid="${esc(uid)}" data-ai-id="channel.settings.member_remove.${esc(uid)}" data-ai-human-only="true"${m.memberBusy || m.busy ? ' disabled' : ''}>移除</button>` : ''}</div>`
            : '';
          const permTagHtml = canGrants ? memberProjectPermTag(uid, p) : '';
          return `<li class="cs-member-row"><div class="item-row">
            <span class="item-main"><span class="user-title"><span class="item-name" translate="no">${esc(u.display_name)}</span> <code class="muted small" translate="no">@${esc(u.account)}</code> <span class="tag">${u.role === 'owner' ? '所有者' : '成员'}</span>${permTagHtml}</span></span>
            ${actsHtml}
          </div></li>`;
        }).join('')}</ul>`
      : '<div class="card-empty"><span>暂无频道成员</span></div>';
    let addHtml = '';
    if (canManage) {
      const existingIds = new Set(members.map(u => u.user_id ?? u.id));
      const candidates = (dirData?.value ?? []).filter(u => !existingIds.has(u.id) && (!isInternal || u.role === 'owner'));
      const selectedId = candidates.some(u => u.id === m.memberPick) ? m.memberPick : (candidates[0]?.id ?? '');
      m.memberPick = selectedId;
      const busy = Boolean(m.memberBusy || m.busy);
      const canCreateUser = owner && !isInternal;
      const addBody = candidates.length
        ? `<div class="cs-member-add-row"><select class="sel" id="cs-member-pick" data-cs-member-pick="1" data-ai-id="channel.settings.member_pick"${busy ? ' disabled' : ''}>${candidates.map(u => opt(u.id, `${esc(u.display_name)} (@${esc(u.account)})`, selectedId, true)).join('')}</select><button type="button" class="btn primary" data-act="cs-member-add" data-ai-id="channel.settings.member_add" data-ai-human-only="true"${busy || !selectedId ? ' disabled' : ''}>添加</button>${canCreateUser ? `<button type="button" class="btn ghost" id="cs-member-new" data-act="cs-member-new" data-ai-id="channel.settings.member_new" data-ai-safe-click="open_form"${busy ? ' disabled' : ''}>+ 新建账号</button>` : ''}</div>`
        : `<div class="cs-member-add-empty"><span class="muted small">暂无其他已有账号</span>${canCreateUser ? `<button type="button" class="btn ghost" id="cs-member-new" data-act="cs-member-new" data-ai-id="channel.settings.member_new" data-ai-safe-click="open_form"${busy ? ' disabled' : ''}>+ 新建账号并添加</button>` : ''}</div>`;
      addHtml = `<section class="cs-member-add">
        <h3 class="sub-h">添加成员</h3>
        ${addBody}
      </section>`;
    }
    const memberReqHtml = !owner && !isInternal
      ? `<section class="cs-member-add">
          <h3 class="sub-h">能力授权</h3>
          <div class="cs-member-add-empty"><span class="muted small">按需向所有者申请工具或定时任务权限</span><button type="button" class="btn primary" id="cs-member-request-grant" data-act="cs-member-request-grant" data-ai-id="channel.settings.request_grant" data-ai-safe-click="open_form"${m.busy ? ' disabled' : ''}>申请权限</button></div>
        </section>`
      : '';
    return `<div class="cs-members-pane">
      ${internalBanner}
      ${m.memberErr ? `<p class="field-err" role="alert">${esc(m.memberErr)}</p>` : ''}
      <section class="cs-member-sec"><h3 class="sub-h">当前成员</h3><div class="card">${memberRows}</div></section>
      ${addHtml}
      ${memberReqHtml}
    </div>`;
  }
  async function quickCreateAndAddMember() {
    const m = csModal(), page = ctx.P;
    if (!m || m.quickCreateBusy || m.memberBusy || m.busy) return;
    const c = ctx.channelOf(m.cid), p = c && ctx.projectOf(c.project);
    if (!c || !isOwner(ctx.P) || p?.kind === 'internal') return;
    m.form ??= {};
    m.errs ??= {};
    m.quickCreatePg ??= createPregrantState(false);
    ctx.readModal();
    const account = (m.form.qcAccount ?? '').trim().toLowerCase();
    const display_name = (m.form.qcDisplayName ?? '').trim();
    const password = m.form.qcPassword ?? '';
    delete m.errs.qcAccount;
    delete m.errs.qcDisplayName;
    delete m.errs.qcPassword;
    m.quickCreateErr = '';
    const errs = {};
    const accErr = userAccountError(account);
    if (accErr) errs.qcAccount = accErr;
    if (!display_name) errs.qcDisplayName = '请填写显示名';
    if (password && password === 'admin') errs.qcPassword = '不能用默认密码';
    if (Object.keys(errs).length) {
      Object.assign(m.errs, errs);
      ctx.S.focus = `#f-${Object.keys(errs)[0]}`;
      ctx.render();
      return;
    }
    const pregrants = collectPregrants(m.quickCreatePg, 'project', c.project, projectGrantableApps(p));
    m.quickCreateBusy = true;
    ctx.render();
    let createdId = null;
    try {
      const createRes = await ctx.write(`user:create:${account}`, 'user.create', {
        account,
        display_name,
        role: 'member',
        ...(password ? { password } : {}),
        ...(pregrants.length ? { pregrants } : {}),
      });
      if (page !== ctx.P) return;
      createdId = createRes?.user?.id ?? createRes?.id ?? account;
      const addRes = await ctx.write(`ch-member-add:${m.cid}:${createdId}`, 'channel.member_add', {
        channel: m.cid,
        user_id: createdId,
      });
      if (page !== ctx.P) return;
      if (c && typeof addRes?.member_count === 'number') c.member_count = addRes.member_count;
      m.form.qcAccount = '';
      m.form.qcDisplayName = '';
      m.form.qcPassword = '';
      delete m.errs.qcAccount;
      delete m.errs.qcDisplayName;
      delete m.errs.qcPassword;
      m.quickCreateErr = '';
      m.quickCreatePg = createPregrantState(false);
      m.membersSubView = null;
      ctx.S.focus = '#cs-member-new';
      await Promise.all([
        ctx.refresh('users', 'userDirectory', `channelMembers:${m.cid}`),
        ctx.refreshRules?.(),
      ]);
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      if (!createdId) {
        if (error?.code === 'CONFLICT') {
          m.errs.qcAccount = '该账号已存在';
          ctx.S.focus = '#f-qcAccount';
        } else {
          const detail = (error?.code === 'FORBIDDEN' || error?.code === 'INVALID_ARGUMENTS') && error?.detail ? error.detail : '';
          m.quickCreateErr = detail || '无法开通账号，请重试。';
        }
      } else {
        m.quickCreateErr = '账号已创建，但无法添加到频道，请返回成员列表添加。';
        await Promise.all([
          ctx.refresh('users', 'userDirectory'),
          ...(pregrants.length ? [ctx.refreshRules?.()] : []),
        ]);
      }
    } finally {
      m.quickCreateBusy = false;
      if (page === ctx.P) ctx.render();
    }
  }
  async function saveMemberProjectGrants() {
    const m = csModal(), page = ctx.P;
    if (!m || m.membersSubView?.mode !== 'grants' || m.grantBusy || m.busy) return;
    const userId = m.membersSubView.userId;
    const c = ctx.channelOf(m.cid), p = c && ctx.projectOf(c.project);
    if (!userId || !p || !isOwner(ctx.P) || p.kind === 'internal') return;
    const { apps, rules } = ensureMemberGrants(m, userId, p);
    const diff = diffPregrantRules(rules, m.memberGrants.state, apps, 'project', p.id);
    if (!diff.toGrant.length && !diff.toRevoke.length) return;
    m.grantBusy = true;
    m.grantErr = '';
    ctx.render();
    let written = 0;
    try {
      for (const ruleId of diff.toRevoke) {
        await ctx.write(`revoke:${ruleId}`, 'rule.revoke', { id: Number(ruleId) });
        if (page !== ctx.P) return;
        written++;
        if (Array.isArray(ctx.P.rules)) ctx.P.rules = ctx.P.rules.filter(r => r.id !== Number(ruleId));
      }
      for (let i = 0; i < diff.toGrant.length; i++) {
        const item = diff.toGrant[i];
        const res = await ctx.write(`grant:${userId}:${p.id}:${i}:${Date.now()}`, 'rule.grant', {
          grantee_type: 'user',
          grantee_id: userId,
          scope: 'project',
          project: p.id,
          ...(item.app ? { app: item.app } : {}),
          cmd: item.cmd,
        });
        if (page !== ctx.P) return;
        written++;
        if (res?.rule && Array.isArray(ctx.P.rules) && !ctx.P.rules.some(r => r.id === res.rule.id)) {
          ctx.P.rules = [...ctx.P.rules, res.rule];
        }
      }
      await Promise.all([ctx.refreshRules?.(), ctx.refresh('users')]);
      if (page !== ctx.P) return;
      m.memberGrants = null;
      m.membersSubView = null;
      ctx.S.focus = `#cs-member-grants-${userId}`;
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      const detail = (error?.code === 'FORBIDDEN' || error?.code === 'INVALID_ARGUMENTS') && error?.detail ? error.detail : '';
      m.grantErr = detail || '无法保存权限，请重试。';
      if (written > 0) await Promise.all([ctx.refreshRules?.(), ctx.refresh('users')]);
    } finally {
      m.grantBusy = false;
      if (page === ctx.P) ctx.render();
    }
  }
  async function revokeMemberProjectGrant(ruleId) {
    const m = csModal(), page = ctx.P;
    if (!m || m.membersSubView?.mode !== 'grants' || m.grantBusy || m.busy || !ruleId) return;
    m.grantBusy = true;
    m.grantErr = '';
    ctx.render();
    try {
      await ctx.write(`revoke:${ruleId}`, 'rule.revoke', { id: Number(ruleId) });
      if (page !== ctx.P) return;
      if (Array.isArray(ctx.P.rules)) ctx.P.rules = ctx.P.rules.filter(r => r.id !== Number(ruleId));
      await Promise.all([ctx.refreshRules?.(), ctx.refresh('users')]);
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      m.grantErr = '无法撤销授权，请重试。';
    } finally {
      m.grantBusy = false;
      if (page === ctx.P) ctx.render();
    }
  }
  async function addChannelMember() {
    const m = csModal(), page = ctx.P;
    if (!m || m.memberBusy || m.busy || !m.memberPick) return;
    const c = ctx.channelOf(m.cid);
    m.memberBusy = true;
    m.memberErr = '';
    ctx.render();
    try {
      const res = await ctx.write(`ch-member-add:${m.cid}:${m.memberPick}`, 'channel.member_add', {
        channel: m.cid,
        user_id: m.memberPick,
      });
      if (page !== ctx.P) return;
      if (c && typeof res?.member_count === 'number') c.member_count = res.member_count;
      m.memberPick = '';
      m.memberBusy = false;
      await ctx.refresh(`channelMembers:${m.cid}`);
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      m.memberErr = error?.code === 'FORBIDDEN' ? '没有权限添加该成员' : '无法添加成员，请重试。';
    } finally {
      m.memberBusy = false;
      if (page === ctx.P) ctx.render();
    }
  }
  async function removeChannelMember(userId) {
    const m = csModal(), page = ctx.P;
    if (!m || m.memberBusy || m.busy || !userId) return;
    const c = ctx.channelOf(m.cid);
    m.memberBusy = true;
    m.memberErr = '';
    ctx.render();
    try {
      const res = await ctx.write(`ch-member-rm:${m.cid}:${userId}`, 'channel.member_remove', { channel: m.cid, user_id: userId });
      if (page !== ctx.P) return;
      if (c && typeof res?.member_count === 'number') c.member_count = res.member_count;
      m.memberBusy = false;
      await ctx.refresh(`channelMembers:${m.cid}`);
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      m.memberErr = '无法移除成员，请重试。';
    } finally {
      m.memberBusy = false;
      if (page === ctx.P) ctx.render();
    }
  }
  function channelSettingsModal(m) {
    const c = ctx.channelOf(m.cid), p = ctx.projectOf(c.project);
    const owner = isOwner(ctx.P);
    const tabList = owner ? [['role', '角色'], ['members', '成员'], ['app', '应用']] : [['members', '成员'], ['app', '应用']];
    const activeTab = tabList.some(([v]) => v === m.tab) ? m.tab : tabList[0][0];
    m.tab = activeTab;
    const tabs = `<div class="seg-tabs pg-tabs ps-tabs cs-modal-tabs" role="tablist">${tabList.map(([v, l]) => `<button type="button" role="tab" aria-selected="${activeTab === v}" data-act="cs-tab" data-v="${v}" data-ai-id="channel.settings.tab.${v}" data-ai-safe-click="switch_tab"${v === 'members' ? ' data-pl' : ''}>${l}</button>`).join('')}</div>`;
    const content = activeTab === 'app' ? (owner ? channelAppsPane(p, m) : channelMemberAppsPane(c, p, m)) : activeTab === 'members' ? channelMembersPane(c, p, m) : roleRows(p, m.cid, m);
    const isMembersTab = activeTab === 'members';
    const subView = p?.kind !== 'internal' && (
      (isMembersTab && owner && (m.membersSubView?.mode === 'create' || m.membersSubView?.mode === 'grants'))
      || (!owner && (isMembersTab || activeTab === 'app') && m.membersSubView?.mode === 'request-grant')
    ) ? m.membersSubView : null;
    let actions = '';
    let cancel = false;
    let close = true;
    if (subView?.mode === 'request-grant') {
      const rgBusy = Boolean(m.rgBusy || m.busy);
      actions = `<button type="button" class="btn" data-act="cs-members-back" data-ai-id="channel.settings.back" data-ai-safe-click="close_panel"${rgBusy ? ' disabled' : ''}>返回</button><button type="button" class="btn primary" id="cs-rg-submit" data-act="cs-rg-submit" data-ai-id="channel.settings.rg.submit" data-ai-human-only="true"${rgBusy || !m.rgTarget ? ' disabled' : ''}>提交申请</button>`;
    } else if (!owner || (isMembersTab && !subView)) {
      actions = '<button class="btn" data-act="modal-close" data-ai-id="modal.close" data-ai-safe-click="close_panel">关闭</button>';
    } else if (subView?.mode === 'create') {
      const qcBusy = Boolean(m.quickCreateBusy || m.memberBusy || m.busy);
      actions = `<button type="button" class="btn" data-act="cs-members-back" data-ai-id="channel.settings.back" data-ai-safe-click="close_panel"${qcBusy ? ' disabled' : ''}>返回</button><button type="button" class="btn primary" id="cs-qc-submit" data-act="cs-qc-submit" data-ai-id="channel.settings.qc.submit" data-ai-human-only="true"${!canSubmitQuickCreate(m) ? ' disabled' : ''}>新建并添加</button>`;
    } else if (subView?.mode === 'grants') {
      const gBusy = Boolean(m.grantBusy || m.busy);
      const { apps, rules } = ensureMemberGrants(m, subView.userId, p);
      const diff = diffPregrantRules(rules, m.memberGrants?.state, apps, 'project', p.id);
      const hasChanges = diff.toGrant.length > 0 || diff.toRevoke.length > 0;
      actions = `<button type="button" class="btn" data-act="cs-members-back" data-ai-id="channel.settings.back" data-ai-safe-click="close_panel"${gBusy ? ' disabled' : ''}>返回</button><button type="button" class="btn primary" id="cs-grant-save" data-act="cs-grant-save" data-ai-id="channel.settings.grants.save" data-ai-human-only="true"${gBusy || !hasChanges ? ' disabled' : ''}>保存权限</button>`;
    } else {
      cancel = true;
      close = false;
      actions = `${ctx.hasProviderPause(m.cid) ? `<button class="btn" data-act="run-provider-settings"${m.busy ? ' disabled' : ''}>AI 提供商设置</button>` : ''}<button class="btn primary" data-ai-id="channel.settings.save" data-ai-human-only="true" data-act="cs-save" ${!canSaveChannelSettings(m) ? 'disabled' : ''}>保存</button>`;
    }
    return {
      title: '频道设置',
      modalClass: 'modal-md',
      fixed: true,
      cancel,
      close,
      body: `<div data-ai-id="channel.settings.modal">${tabs}${content}</div>`,
      actions,
    };
  }
  async function saveChannelSettings() {
    const m = csModal(), page = ctx.P, project = pid(), channel = m.cid, key = roleKey();
    if (!canSaveChannelSettings(m)) return;
    const owner = isOwner(ctx.P);
    m.busy = true;
    m.errs = {};
    ctx.render();
    let rolesSaved = false;
    try {
      if (owner) {
        for (const [role, change] of Object.entries(m.draft)) {
          const updated = await ctx.write(`role:${project}:${channel}:${role}`, 'role.update', { project, channel, role, ...change });
          if (page !== ctx.P) return;
          rolesSaved = true;
          const cached = ctx.data(key);
          if (updated?.roles) {
            cached.value = updated;
            cached.failed = false;
          } else if (cached.value?.roles?.[role]) {
            cached.value = {
              ...cached.value,
              roles: {
                ...cached.value.roles,
                [role]: effectiveRole(cached.value, ctx.data(parentKey()).value, role, change),
              },
            };
          }
          Object.assign(m.original[role], change);
          delete m.draft[role];
          delete m.edits[role];
          if (csModal() !== m) break;
        }
      }
      const patch = {};
      if (owner && csModal() === m && appsChanged(m)) patch.apps = { ...m.appsDraft };
      if (Object.keys(patch).length) {
        const { expired_requests, ...view } = await ctx.write(`channel:${channel}`, 'channel.update', { id: channel, ...patch });
        if (page !== ctx.P) return;
        Object.assign(ctx.channelOf(channel), view);
        m.origApps = { ...(ctx.channelOf(channel).apps ?? {}) };
        m.appsDraft = { ...m.origApps };
        if (patch.apps) ctx.refreshApprovals();
      }
      if (csModal() === m) ctx.closeModal();
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      m.errs = { _: '无法保存，请重试。' };
    } finally {
      m.busy = false;
      if (page === ctx.P) {
        if (rolesSaved) await ctx.refreshRoles(key);
        ctx.render();
      }
    }
  }
  async function saveRole(role, change, after) {
    const S = st(), page = ctx.P, id = pid(), channel = cid(), key = roleKey(), saveKey = `${key}:${role}`;
    delete S.roleErr[saveKey];
    S.saving[saveKey] = true;
    ctx.render();
    try {
      const updated = await ctx.write(`role:${id}:${channel ?? ''}:${role}`, 'role.update', { project: id, ...(channel ? { channel } : {}), role, ...change });
      if (page !== ctx.P) return;
      if (updated?.roles) {
        const cached = ctx.data(key);
        cached.value = updated;
        cached.failed = false;
      }
      after?.();
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      S.roleErr[saveKey] = error.code === 'INVALID_ARGUMENTS' && /模型/.test(error.detail) ? '这个模型已不可用，请重新选择' : '无法保存，请重试。';
    } finally {
      if (page === ctx.P) delete S.saving[saveKey];
    }
    await ctx.refreshRoles(key);
  }

  // 记录：本项目各频道的指令执行和系统事件，时间倒序（ui.md 第 2.3 节）。两类各读最新 100 条再合并。
  // 筛选在读的时候取：换项目后筛选恢复默认，重读也按当前的筛选；缓存带上查询维度，切筛选未完成或失败时不拿旧数据判空。
  const recordQueryKey = (id, F = st().rec) => `${id}:${F.ch}:${F.kind}`;
  function recordQuery(id) {
    return async () => {
      const F = st().rec;
      const queryKey = recordQueryKey(id, F);
      const base = { project: id, limit: 100, ...(F.ch === 'all' ? {} : { channel: F.ch }) };
      const kinds = F.kind === 'all' ? ['call', 'report'] : [F.kind];
      const lists = await Promise.all(kinds.map(kind => ctx.cmd('history.search', { ...base, kind })));
      return { queryKey, items: lists.flatMap(r => r.messages).sort((a, b) => b.id - a.id).slice(0, 100) };
    };
  }
  function recordsCard(p) {
    const S = st(), F = S.rec, showResult = F.kind !== 'report';
    const d = ctx.data(`records:${p.id}`, recordQuery(p.id));
    const pending = new Set(ctx.pendingList().map(a => a.id));
    const filters = `<div class="filters">
      <div class="seg" role="group" aria-label="类型">${Object.entries(KIND).map(([v, l]) => `<button type="button" data-act="rec-kind" data-v="${v}" data-ai-id="project.records.kind.${v}" data-ai-safe-click="filter" aria-pressed="${F.kind === v}">${l}</button>`).join('')}</div>
      <label class="pref">频道<select class="sel" id="rec-ch" data-rec="ch" data-ai-id="project.records.channel">${opt('all', '全部频道', F.ch)}${ctx.channelsOf(p.id).map(c => opt(c.id, `#${esc(c.name)}`, F.ch, true)).join('')}</select></label>
      ${showResult ? `<label class="pref">结果<select class="sel" id="rec-result" data-rec="result" data-ai-id="project.records.result">${opt('all', '全部结果', F.result)}${Object.entries(RECORD_RESULT).map(([v, l]) => opt(v, l, F.result)).join('')}</select></label>` : ''}
    </div>`;
    const ready = d.value !== undefined && d.value.queryKey === recordQueryKey(p.id, F);
    if (!ready) return `<section class="card"><div class="card-head"><h2>动态</h2></div>${filters}${d.failed && !d.loading ? ctx.failBlock('data-retry') : ctx.skeleton()}</section>`;
    const result = r => recordResult(recordWithPeerResult(r, ctx.needCall), pending);
    const list = d.value.items.filter(r => !showResult || F.result === 'all' || result(r) === F.result);
    const rows = list.map(r => {
      const res = result(r), c = r.channel && ctx.channelOf(r.channel), open = S.open.has(r.id), src = recordSource(r, ctx.channelOf(r.channel)?.source);
      const scope = c ? `<button class="link small" data-act="open" data-id="${esc(c.id)}"><span translate="no">#${esc(c.name)}</span></button>` : '<span class="tag" data-sg>项目</span>';
      const what = r.kind === 'call'
        ? `<span class="prec-cmd">${recordCallLabel(r)}</span>${recordRuleTag(r)}<button class="link small" id="rec-open-${r.id}" data-act="rec-open" data-id="${r.id}" data-ai-id="project.records.detail.${r.id}" data-ai-safe-click="view_detail" aria-expanded="${open}">详情</button>`
        : `<span class="prec-text" translate="no">${esc(r.preview)}</span>`;
      return runRecordRow({ tag: 'li', rowClass: ' prec-row', lineClass: ' prec-line', metaClass: 'prec-meta',
        line: `<span class="prec-src">${peerSource(r, ctx.channelOf(r.channel)?.source) ? `<span translate="no">${esc(src)}</span>` : src === '用户' || src === '系统' || src === '来访节点' ? src : `<strong translate="no">${esc(src)}</strong>`}</span><span class="prec-scope">${scope}</span><span class="prec-what">${what}</span>`,
        status: recordResultPill(res), time: ctx.time(r.created_at), body: recordResultError(res, r.error_summary) + (open ? recordDetail(r.id) : ''),
      });
    }).join('');
    return `<section class="card"><div class="card-head"><h2>动态</h2></div>${filters}
      ${rows ? `<ul class="prec-list">${rows}</ul>` : '<div class="card-empty"><span>没有符合条件的记录</span></div>'}</section>`;
  }
  // 详情：来源的完整地址、参数原样、所用应用（或旧记录的凭证记录 ID）和凭证版本、规则。
  function recordDetail(id) {
    const d = ctx.data(`msg:${id}`, () => ctx.cmd('history.get', { id }));
    if (d.value === undefined) return `<div class="prec-more">${d.failed ? ctx.failBlock('data-retry') : ctx.skeleton()}</div>`;
    const r = d.value;
    // credential_id 现在是目标 ID（app:<应用名> / browser:<浏览器应用名>），只显示应用名。
    const target = /^(?:app|browser):(.+)$/.exec(r.credential_id ?? '');
    const version = r.credential_version === null ? '' : ` · v${r.credential_version}`;
    const rule = r.rule && `<code>${esc(r.rule.cmd)}</code> · ${r.rule.scope === 'all' ? '所有项目' : `本项目 · <span translate="no">${esc(ctx.projectOf(r.rule.project)?.name ?? r.rule.project)}</span>`}`;
    return `<dl class="rec-kv prec-more"><dt>来源</dt><dd><code>${esc(r.from)}</code></dd>${r.arguments !== undefined ? `<dt>参数</dt><dd><pre>${esc(JSON.stringify(r.arguments, null, 2))}</pre></dd>` : ''}${r.credential_id ? `<dt data-sg>${target ? '应用' : '凭证记录'}</dt><dd><code>${esc(target ? target[1] : r.credential_id)}${version}</code></dd>` : ''}${rule ? `<dt>规则</dt><dd>${rule}</dd>` : ''}</dl>`;
  }
  function deleteModal(m) {
    return {
      title: `删除 ${m.name}？`,
      modalClass: 'modal-sm',
      body: `<p>${m.scope === 'project' ? '项目中的所有频道、画布、产物和绑定将永久删除。' : '频道中的消息、画布、产物和计划将永久删除。'}</p>`,
      actions: `<button class="btn danger-solid" data-act="scope-delete-ok" data-ai-id="modal.scope_delete.confirm" data-ai-human-only="true"${m.busy ? ' disabled' : ''}>删除</button>`,
    };
  }
  function openDelete(el) {
    const { scope, id } = el.dataset, back = ctx.P.modal;
    if (back?.busy || scope !== 'project') return;
    const project = ctx.projectOf(id);
    if (!canDeleteProject(project)) return;
    ctx.openModal({ kind: 'scope-delete', scope, id, name: project.name, back }, el);
  }
  async function confirmDelete() {
    const page = ctx.P, m = page.modal;
    if (m?.kind !== 'scope-delete' || m.busy) return;
    m.busy = true;
    m.errs = {};
    ctx.render();
    try {
      const { result } = await ctx.deleteScope(m.scope, m.id);
      if (ctx.P === page) ctx.applyDeletion(m.scope, m.id, result);
    } catch (error) {
      if (ctx.gone(error, page) || page.modal !== m) return;
      console.error('Scope deletion failed', error.status);
      m.errs._ = error.status === 409 ? '正在删除，请稍后重试。'
        : error.status === 403 ? '没有权限删除。'
        : '无法删除，请重试。';
    } finally {
      if (ctx.P === page && page.modal === m) { m.busy = false; ctx.render(); }
    }
  }
  const reloadRecords = () => ctx.refresh(`records:${pid()}`);

  return {
    views: { 'project-settings': settingsView },
    keys: { 'project-settings': () => (isOwner(ctx.P) ? ['apps', 'providers', 'roles', `roles:${pid()}`, `records:${pid()}`, `uiCaps:${pid()}`, `projectSkills:${pid()}`] : [`projectSkills:${pid()}`]) },
    modals: { newproj: newprojModal, auto: autoModal, psvc: psvcModal, 'project-options': projectOptionsModal, 'channel-settings': channelSettingsModal, 'scope-delete': deleteModal },
    enter: { 'f-projname': 'newproj-ok', 'pm-rename-input': 'ch-rename-save', 'f-qcAccount': 'cs-qc-submit', 'f-qcDisplayName': 'cs-qc-submit', 'f-qcPassword': 'cs-qc-submit' },
    acts: {
      'run-model': el => {
        const channelId = el?.dataset?.cid ?? ctx.P.active;
        const c = channelId && ctx.channelOf(channelId);
        if (!c) return;
        const p = ctx.projectOf(c.project);
        const owner = isOwner(ctx.P);
        const canManage = owner || p?.created_by === ctx.P.me?.id;
        const origApps = { ...(c.apps ?? {}) };
        const tab = owner
          ? (['app', 'members'].includes(el?.dataset?.tab) ? el.dataset.tab : 'role')
          : (el?.dataset?.tab === 'app' ? 'app' : 'members');
        ctx.openModal({
          kind: 'channel-settings',
          cid: channelId,
          tab,
          draft: {},
          edits: {},
          open: { prompt: new Set(), models: false },
          origApps,
          appsDraft: { ...origApps },
          membersSubView: null,
          memberPick: '',
          memberBusy: false,
          memberErr: '',
          quickCreatePg: createPregrantState(false),
          quickCreateBusy: false,
          quickCreateErr: '',
          memberGrants: null,
          grantBusy: false,
          grantErr: '',
        }, el);
        if (owner) {
          ctx.data('apps');
          ctx.refresh(`roles:${c.project}:${channelId}`, `roles:${c.project}`);
        } else {
          ctx.refresh(`channelAppsStatus:${channelId}`);
        }
        ctx.data(`channelMembers:${channelId}`);
        if (canManage) ctx.data('userDirectory');
      },
      'scope-delete': (el, e) => { if (e && e.isTrusted === false) return false; openDelete(el); },
      'scope-delete-ok': (_el, e) => { if (e && e.isTrusted === false) return false; void confirmDelete(); return false; },
      'ps-uicap-revoke': (el, e) => { if (e && e.isTrusted === false) return false; void revokeUiCapability(el?.dataset?.id); return false; },
      'cs-save': (_el, e) => { if (e && e.isTrusted === false) return false; saveChannelSettings(); return false; },
      // 从项目切换面板打开时面板先收起，关闭弹窗后焦点回到项目切换按钮。
      newproj: el => {
        const fromPanel = ctx.P.projPanel;
        ctx.P.projPanel = false;
        const trigger = fromPanel ? { id: 'proj-btn' } : el;
        if (!canCreateProject(ctx.P)) {
          ctx.openRequestGrantModal?.({ cmd: 'project.create' }, trigger);
          return;
        }
        if (isOwner(ctx.P)) {
          ctx.data('apps');
          ctx.data('providers');
        }
        ctx.openModal({ kind: 'newproj', tab: 'app', svcs: [] }, trigger);
        ctx.S.focus = '#f-projname';
      },
      'newproj-ok': (_el, e) => { if (e && e.isTrusted === false) return false; createProject(); return false; },
      'newproj-tab': el => { ctx.readModal(); ctx.P.modal.tab = el.dataset.v; ctx.S.focus = `#newproj-tab-${el.dataset.v}`; },
      'newproj-svc': el => {
        ctx.readModal();
        const m = ctx.P.modal, v = el.dataset.v;
        m.svcs = m.svcs.includes(v) ? m.svcs.filter(x => x !== v) : [...m.svcs, v];
        ctx.S.focus = `.modal [data-act="newproj-svc"][data-v="${v}"]`;
      },
      'ps-back': () => ctx.go({ view: ctx.P.back === 'project-settings' ? 'channel' : ctx.P.back }),
      'ps-tab': el => {
        const S = st();
        Object.assign(S, { tab: el.dataset.v, promptEdit: null, promptErr: null, err: null, roleErr: {}, workerDraft: {}, rename: null, chErr: null });
        if (el.dataset.v === 'skill') ctx.refresh(`projectSkills:${pid()}`);
        if (el.dataset.v === 'res') ctx.refresh(`projectAssets:${pid()}`);
        if (el.dataset.v === 'role') ctx.refresh(roleKey(), 'roles');
        if (el.dataset.v === 'rec') ctx.refresh(`records:${pid()}`);
        ctx.S.focus = `[data-act="ps-tab"][data-v="${el.dataset.v}"]`;
      },
      'ps-skill-toggle': (el, e) => {
        if (e && e.isTrusted === false) return false;
        const S = st(), project = pid(), skillId = el.dataset.id, page = ctx.P;
        if (!isOwner(ctx.P) || !project || !skillId) return false;
        const cur = (ctx.data(`projectSkills:${project}`).value?.skills ?? []).find(s => s.id === skillId);
        const enabled = cur ? !cur.enabled : Boolean(el.checked);
        S.err = null;
        ctx.S.focus = `[data-act="ps-skill-toggle"][data-id="${CSS.escape(skillId)}"]`;
        void (async () => {
          try {
            await ctx.write(`ps-skill:${project}:${skillId}`, 'project.skills_set', { project, skill_id: skillId, enabled });
            if (ctx.P !== page) return;
            ctx.invalidateData?.('skills', `skill:${skillId}`, `projectSkills:${project}`);
            await ctx.refresh(`projectSkills:${project}`);
          } catch (error) {
            if (!ctx.gone(error, page)) S.err = 'skills';
          } finally {
            if (ctx.P === page) ctx.render();
          }
        })();
        return false;
      },
      'ch-rename': el => {
        const id = el.dataset.id, c = ctx.channelOf(id);
        if (!c || ctx.isArchivedChannel(c)) return false;
        const S = st();
        S.rename = { id, draft: c.name, err: null };
        S.chErr = null;
        ctx.P.confirm = null;
        ctx.S.focus = '#pm-rename-input';
      },
      'ch-rename-cancel': () => {
        const S = st(), id = S.rename?.id;
        S.rename = null;
        if (id) ctx.S.focus = `[data-act="ch-rename"][data-id="${CSS.escape(id)}"]`;
      },
      'ch-rename-save': (el, e) => {
        if (e && e.isTrusted === false) return false;
        const S = st(), id = el?.dataset?.id || S.rename?.id, c = id && ctx.channelOf(id), page = ctx.P;
        if (!c || !S.rename || S.rename.id !== id || ctx.P.busy[`ch-rename:${id}`]) return false;
        const name = normName(S.rename.draft ?? '');
        S.rename.draft = name;
        const others = ctx.channelsOf(c.project).filter(x => x.id !== id);
        const err = channelNameError(name, others);
        if (err) {
          S.rename.err = err;
          ctx.S.focus = '#pm-rename-input';
          return;
        }
        if (name === c.name) {
          S.rename = null;
          ctx.S.focus = `[data-act="ch-rename"][data-id="${CSS.escape(id)}"]`;
          return;
        }
        S.rename.err = null;
        void ctx.write(`ch-rename:${id}`, 'channel.update', { id, name }).then(updated => {
          if (page !== ctx.P) return;
          ctx.applyChannelUpdate(updated);
          if (st().rename?.id === id) st().rename = null;
          ctx.S.focus = `[data-act="ch-rename"][data-id="${CSS.escape(id)}"]`;
          ctx.render();
        }, error => {
          if (ctx.gone(error, page)) return;
          console.error('channel.update', error.code);
          const dup = error.code === 'INVALID_ARGUMENTS' && /已存在/.test(error.detail ?? error.message ?? '');
          if (st().rename?.id === id) st().rename.err = dup ? '已有同名频道' : '无法保存，请重试。';
          ctx.S.focus = '#pm-rename-input';
          ctx.render();
        });
        ctx.render();
        return false;
      },
      'ch-archive-ask': (el, e) => {
        if (e && e.isTrusted === false) return false;
        const id = el.dataset.id, c = ctx.channelOf(id);
        if (!c || ctx.isDefaultChannel(c) || ctx.isArchivedChannel(c)) return false;
        st().rename = null;
        st().chErr = null;
        ctx.P.confirm = `ch-archive:${id}`;
      },
      'ch-archive': (el, e) => {
        if (e && e.isTrusted === false) return false;
        const id = el.dataset.id, c = ctx.channelOf(id), page = ctx.P;
        if (!c || ctx.isDefaultChannel(c) || ctx.isArchivedChannel(c) || ctx.P.busy[`ch-arch:${id}`]) return false;
        ctx.P.confirm = null;
        st().chErr = null;
        void ctx.write(`ch-arch:${id}`, 'channel.archive', { id }).then(updated => {
          if (page !== ctx.P) return;
          ctx.applyChannelUpdate(updated);
          ctx.render();
        }, error => {
          if (ctx.gone(error, page)) return;
          console.error('channel.archive', error.code);
          st().chErr = '无法归档，请重试。';
          ctx.render();
        });
        ctx.render();
        return false;
      },
      'pm-res-kind': el => {
        const R = st().res, kind = el.dataset.kind;
        if (R.kind === kind) return false;
        clearTimeout(R.timer);
        R.kind = kind;
        R.query = R.q.trim();
        R.pages = 1;
        R.append = false;
        R.generation += 1;
        ctx.S.focus = `[data-act="pm-res-kind"][data-kind="${kind}"]`;
        ctx.refresh(`projectAssets:${pid()}`);
      },
      'pm-res-more': () => {
        const R = st().res;
        if (R.value?.next_offset == null) return false;
        R.append = true;
        ctx.refresh(`projectAssets:${pid()}`);
        return false;
      },
      'pm-res-copy': el => {
        const R = st().res, url = el.dataset.url, page = ctx.P;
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
            if (ctx.P !== page) return;
            R.copied = url;
            R.copyFailed = false;
          } catch {
            if (ctx.P !== page) return;
            R.copyFailed = true;
          }
          ctx.render();
        })();
        return false;
      },
      'auto-info': () => { st().help = !st().help; ctx.S.focus = '#auto-info'; },
      // 启用前弹窗确认一次，禁用不用确认。
      'auto-toggle': (el, e) => {
        if (e && e.isTrusted === false) return false;
        const p = ctx.projectOf(pid());
        if (p.auto_run) { update({ auto_run: false }, 'auto'); return false; }
        ctx.openModal({ kind: 'auto', pid: p.id }, el);
        ctx.S.focus = '#auto-ok';
      },
      'auto-ok': (_el, e) => { if (e && e.isTrusted === false) return false; const { pid } = ctx.P.modal; ctx.closeModal(); update({ auto_run: true }, 'auto', pid); return false; },
      // 禁用、移除立即生效：本项目里因此用不了的等待中请求失效。
      'psvc-toggle': (el, e) => {
        if (e && e.isTrusted === false) return false;
        const p = ctx.projectOf(pid()), v = el.dataset.v, off = p.disabled_apps ?? [];
        update({ disabled_apps: off.includes(v) ? off.filter(x => x !== v) : [...off, v] }, 'app');
        ctx.S.focus = `[data-act="psvc-toggle"][data-v="${v}"]`;
        return false;
      },
      'psvc-remove': (el, e) => {
        if (e && e.isTrusted === false) return false;
        const p = ctx.projectOf(pid());
        update({ apps: (p.apps ?? []).filter(x => x !== el.dataset.v) }, 'app');
        ctx.S.focus = '#psvc-add';
        return false;
      },
      'psvc-options': el => ctx.openModal({ kind: 'project-options', pid: pid(), id: el.dataset.v }, el),
      'psvc-options-save': (_el, e) => { if (e && e.isTrusted === false) return false; if (!ctx.P.modal.busy) { saveProjectOptions(ctx.P.modal); ctx.render(); } return false; },
      'psvc-add': el => { ctx.openModal({ kind: 'psvc', pid: pid(), picks: [] }, el); },
      'psvc-pick': el => {
        const m = ctx.P.modal, v = el.dataset.v;
        m.picks = m.picks.includes(v) ? m.picks.filter(x => x !== v) : [...m.picks, v];
        ctx.S.focus = `.modal [data-act="psvc-pick"][data-v="${v}"]`;
      },
      'psvc-ok': (_el, e) => {
        if (e && e.isTrusted === false) return false;
        const m = ctx.P.modal, p = ctx.projectOf(m.pid);
        ctx.closeModal();
        update({ apps: [...(p.apps ?? []), ...m.picks] }, 'app', m.pid);
        return false;
      },
      // 新建应用只在设置 · 应用里：关掉这个弹窗，打开那里的添加应用。
      'psvc-new': () => {
        ctx.closeModal();
        ctx.go({ view: 'settings', set: 'apps' });
        ctx.act('svc-add', { id: 'svc-add', dataset: {} });
        return false;
      },
      'cs-tab': el => {
        const m = csModal();
        if (!m || m.busy || m.memberBusy || m.quickCreateBusy || m.grantBusy || m.rgBusy) return false;
        const owner = isOwner(ctx.P);
        m.tab = owner
          ? (['app', 'members'].includes(el.dataset.v) ? el.dataset.v : 'role')
          : (el.dataset.v === 'app' ? 'app' : 'members');
        m.membersSubView = null;
        m.quickCreateErr = '';
        m.grantErr = '';
        m.rgErr = '';
        if (m.tab === 'role' && owner) ctx.refresh(roleKey(), parentKey());
        if (m.tab === 'app' && !owner) ctx.refresh(`channelAppsStatus:${m.cid}`);
        if (m.tab === 'members') {
          ctx.refresh(`channelMembers:${m.cid}`);
          if (owner || ctx.projectOf(ctx.channelOf(m.cid)?.project)?.created_by === ctx.P.me?.id) ctx.refresh('userDirectory');
        }
        ctx.S.focus = `.modal [data-act="cs-tab"][data-v="${m.tab}"]`;
      },
      'cs-member-add': (_el, e) => { if (e && e.isTrusted === false) return false; void addChannelMember(); return false; },
      'cs-member-remove': (el, e) => { if (e && e.isTrusted === false) return false; void removeChannelMember(el.dataset.uid); return false; },
      'cs-member-new': () => {
        const m = csModal();
        if (!m || m.busy || m.memberBusy || m.quickCreateBusy) return false;
        const c = ctx.channelOf(m.cid), p = c && ctx.projectOf(c.project);
        if (!isOwner(ctx.P) || p?.kind === 'internal') return false;
        ctx.data('apps');
        m.form ??= {};
        m.errs ??= {};
        m.form.qcAccount = '';
        m.form.qcDisplayName = '';
        m.form.qcPassword = '';
        delete m.errs.qcAccount;
        delete m.errs.qcDisplayName;
        delete m.errs.qcPassword;
        m.quickCreateErr = '';
        m.quickCreatePg = createPregrantState(false);
        m.membersSubView = { mode: 'create' };
        ctx.S.focus = '#f-qcAccount';
      },
      'cs-member-grants': el => {
        const m = csModal();
        const userId = el?.dataset?.uid;
        if (!m || !userId || m.busy || m.memberBusy || m.grantBusy) return false;
        const c = ctx.channelOf(m.cid), p = c && ctx.projectOf(c.project);
        if (!isOwner(ctx.P) || p?.kind === 'internal') return false;
        ctx.data('apps');
        ctx.refreshRules?.();
        m.grantErr = '';
        m.memberGrants = null;
        ensureMemberGrants(m, userId, p);
        m.membersSubView = { mode: 'grants', userId };
        ctx.S.focus = '#cs-subview-back';
      },
      'cs-members-back': () => {
        const m = csModal();
        if (!m || m.busy || m.memberBusy || m.quickCreateBusy || m.grantBusy || m.rgBusy) return false;
        const prev = m.membersSubView;
        m.membersSubView = null;
        m.memberGrants = null;
        m.quickCreateErr = '';
        m.grantErr = '';
        m.rgErr = '';
        ctx.S.focus = prev?.mode === 'grants' && prev.userId
          ? `#cs-member-grants-${prev.userId}`
          : prev?.mode === 'request-grant' && prev.fromTab === 'app' && prev.appId
            ? `[data-act="cs-app-request-grant"][data-app="${typeof CSS === 'object' && CSS.escape ? CSS.escape(prev.appId) : String(prev.appId).replace(/["\\]/g, '\\$&')}"]`
            : prev?.mode === 'request-grant'
              ? '#cs-member-request-grant'
              : '#cs-member-new';
      },
      'cs-member-request-grant': () => {
        const m = csModal();
        if (!m || m.busy || m.rgBusy) return false;
        const c = ctx.channelOf(m.cid), p = c && ctx.projectOf(c.project);
        if (!c || !p || isOwner(ctx.P) || p.kind === 'internal') return false;
        const options = memberGrantOptions(p, c);
        const first = options.find(o => !o.disabled) ?? null;
        m.form ??= {};
        m.errs ??= {};
        m.form.rgReason = '';
        m.rgErr = '';
        m.rgTarget = first?.key ?? '';
        m.rgLevel = defaultMemberGrantLevel(first);
        m.membersSubView = { mode: 'request-grant', fromTab: 'members' };
        ctx.S.focus = '#cs-rg-target';
      },
      'cs-app-request-grant': el => {
        const m = csModal();
        const appId = el?.dataset?.app;
        if (!m || !appId || m.busy || m.rgBusy) return false;
        const c = ctx.channelOf(m.cid), p = c && ctx.projectOf(c.project);
        if (!c || !p || isOwner(ctx.P) || p.kind === 'internal') return false;
        const options = memberGrantOptions(p, c);
        const picked = options.find(o => o.key === `app:${appId}` && !o.disabled) ?? null;
        m.form ??= {};
        m.errs ??= {};
        m.form.rgReason = '';
        m.rgErr = picked ? '' : '该应用当前不可申请，请重新选择。';
        m.rgTarget = picked?.key ?? '';
        m.rgLevel = defaultMemberGrantLevel(picked);
        m.membersSubView = { mode: 'request-grant', fromTab: 'app', appId };
        ctx.S.focus = picked
          ? (!picked.cmd && (picked.hasRead || picked.hasWrite) ? '#cs-rg-level' : '#f-rgReason')
          : '#cs-rg-target';
      },
      'cs-rg-submit': (_el, e) => { if (e && e.isTrusted === false) return false; void submitMemberGrantRequest(); return false; },
      'cs-qc-submit': (_el, e) => { if (e && e.isTrusted === false) return false; void quickCreateAndAddMember(); return false; },
      'cs-grant-save': (_el, e) => { if (e && e.isTrusted === false) return false; void saveMemberProjectGrants(); return false; },
      'cs-grant-revoke': (el, e) => { if (e && e.isTrusted === false) return false; void revokeMemberProjectGrant(el?.dataset?.id); return false; },
      'csqcpg-toggle': () => {
        const m = csModal();
        if (!m || m.quickCreateBusy || m.memberBusy || m.busy) return false;
        ctx.readModal();
        applyPregrantAction(m.quickCreatePg, 'toggle', {});
        ctx.S.focus = '#csqcpg-toggle';
      },
      'csqcpg-preset': el => {
        const m = csModal();
        if (!m || m.quickCreateBusy || m.memberBusy || m.busy) return false;
        const c = ctx.channelOf(m.cid), p = c && ctx.projectOf(c.project);
        ctx.readModal();
        applyPregrantAction(m.quickCreatePg, 'preset', { preset: el.dataset.v, apps: projectGrantableApps(p) });
        ctx.S.focus = `#csqcpg-preset-${el.dataset.v}`;
      },
      'csmgpg-toggle': () => {
        const m = csModal();
        if (!m || m.membersSubView?.mode !== 'grants' || m.grantBusy || m.busy) return false;
        const c = ctx.channelOf(m.cid), p = c && ctx.projectOf(c.project);
        ensureMemberGrants(m, m.membersSubView.userId, p);
        applyPregrantAction(m.memberGrants.state, 'toggle', {});
        m.memberGrants.openTouched = true;
        ctx.S.focus = '#csmgpg-toggle';
      },
      'csmgpg-preset': el => {
        const m = csModal();
        if (!m || m.membersSubView?.mode !== 'grants' || m.grantBusy || m.busy) return false;
        const c = ctx.channelOf(m.cid), p = c && ctx.projectOf(c.project);
        const { apps } = ensureMemberGrants(m, m.membersSubView.userId, p);
        applyPregrantAction(m.memberGrants.state, 'preset', { preset: el.dataset.v, apps });
        m.memberGrants.touched = true;
        m.grantErr = '';
        ctx.S.focus = `#csmgpg-preset-${el.dataset.v}`;
      },
      'cs-project-settings': el => {
        if (ctx.P.modal?.busy) return false;
        ctx.closeModal();
        ctx.go({ view: 'project-settings', pid: el.dataset.pid });
      },
      'cs-toggle': el => {
        const m = csModal();
        if (!m || m.busy) return false;
        const c = ctx.channelOf(m.cid), p = ctx.projectOf(c.project), v = el.dataset.v;
        const on = Object.hasOwn(m.appsDraft, v) ? m.appsDraft[v] : !(p.disabled_apps ?? []).includes(v);
        m.appsDraft[v] = !on;
        ctx.S.focus = `.modal [data-act="cs-toggle"][data-v="${CSS.escape(v)}"]`;
      },
      'cs-inherit': el => {
        const m = csModal();
        if (!m || m.busy) return false;
        const v = el.dataset.v;
        delete m.appsDraft[v];
        ctx.S.focus = `.modal [data-act="cs-toggle"][data-v="${CSS.escape(v)}"]`;
      },
      'ps-prompt-toggle': el => {
        const r = el.dataset.role, modal = csModal();
        if (modal) {
          if (modal.edits[r]?.prompt) return false;
          modal.open ??= { prompt: new Set(), models: false };
          if (modal.open.prompt.has(r)) modal.open.prompt.delete(r); else modal.open.prompt.add(r);
          ctx.S.focus = `#ps-prompt-toggle-${r}`;
          return;
        }
        const S = st(), key = roleKey(), k = `${key}:${r}`;
        if (S.promptEdit?.key === key && S.promptEdit.role === r) return false;
        if (S.promptOpen.has(k)) S.promptOpen.delete(k); else S.promptOpen.add(k);
        ctx.S.focus = `#ps-prompt-toggle-${r}`;
      },
      'ps-models-toggle': () => {
        const modal = csModal();
        if (modal) {
          modal.open ??= { prompt: new Set(), models: false };
          modal.open.models = !modal.open.models;
          ctx.S.focus = '#ps-models-toggle';
          return;
        }
        const S = st(), key = roleKey();
        if (S.modelsOpen.has(key)) {
          S.modelsOpen.delete(key);
          delete S.workerDraft[key];
        } else {
          S.modelsOpen.add(key);
        }
        ctx.S.focus = '#ps-models-toggle';
      },
      'ps-pool-cancel': () => {
        delete st().workerDraft[roleKey()];
        ctx.S.focus = '#ps-models-toggle';
      },
      'ps-edit': el => {
        const S = st(), r = el.dataset.role, modal = csModal();
        const cfg = effectiveRole(ctx.data(roleKey()).value, ctx.data(parentKey()).value, r, modal?.draft[r]);
        if (modal) {
          if (modal.busy) return false;
          (modal.edits[r] ??= {}).prompt = { value: cfg.prompt.effective, inherit: false };
          (modal.open ??= { prompt: new Set(), models: false }).prompt.add(r);
          ctx.S.focus = `#ps-prompt-${r}`;
          return;
        }
        const key = roleKey();
        if (S.saving[`${key}:${r}`]) return false;
        Object.assign(S, { promptEdit: { key, role: r, draft: cfg.prompt.effective }, promptErr: null });
        S.promptOpen.add(`${key}:${r}`);
        ctx.S.focus = '#role-edit';
      },
      // 职责继承：项目设置直接清除覆盖，频道设置写入草稿由底部“保存”统一提交。
      'ps-unprompt': (el, e) => {
        const r = el.dataset.role, modal = csModal();
        if (modal) {
          if (modal.busy) return false;
          updateRunDraft(modal, r, 'prompt', null);
          if (modal.edits[r]) {
            delete modal.edits[r].prompt;
            if (!Object.keys(modal.edits[r]).length) delete modal.edits[r];
          }
          (modal.open ??= { prompt: new Set(), models: false }).prompt.add(r);
          ctx.S.focus = `#ps-prompt-edit-${r}`;
          return;
        }
        if (e && e.isTrusted === false) return false;
        const S = st(), key = roleKey();
        if (S.saving[`${key}:${r}`]) return false;
        ctx.S.focus = `#ps-prompt-edit-${r}`;
        saveRole(r, { prompt: null }, () => {
          if (S.promptEdit?.key === key && S.promptEdit.role === r) S.promptEdit = null;
          S.promptErr = null;
        });
        return false;
      },
      'ps-cancel': () => {
        const S = st(), r = S.promptEdit?.role;
        S.promptEdit = null;
        S.promptErr = null;
        if (r) ctx.S.focus = `#ps-prompt-edit-${r}`;
      },
      'ps-inherit': (el, e) => {
        const { role, f } = el.dataset, modal = csModal();
        if (modal) {
          if (modal.busy) return false;
          updateRunDraft(modal, role, f, null);
          if (modal.edits[role]) {
            delete modal.edits[role][f];
            if (!Object.keys(modal.edits[role]).length) delete modal.edits[role];
          }
          ctx.S.focus = '#ps-models-toggle';
          return;
        }
        if (e && e.isTrusted === false) return false;
        const S = st(), key = roleKey();
        if (S.saving[`${key}:${role}`]) return false;
        delete S.workerDraft[key];
        ctx.S.focus = '#ps-models-toggle';
        saveRole(role, { [f]: null });
        return false;
      },
      'ps-prompt-save': (_el, e) => {
        if (e && e.isTrusted === false) return false;
        const S = st();
        if (!S.promptEdit || S.saving[`${S.promptEdit.key}:${S.promptEdit.role}`]) return false;
        const r = S.promptEdit.role, change = rolePromptChange(S.promptEdit.draft, false);
        if (!change) { S.promptErr = r; ctx.S.focus = '#role-edit'; return; }
        S.promptErr = null;
        ctx.S.focus = `#ps-prompt-edit-${r}`;
        saveRole(r, change, () => {
          if (S.promptEdit?.role === r) S.promptEdit = null;
        });
        return false;
      },
      'rec-kind': el => {
        const v = el.dataset.v;
        st().rec.kind = v;
        ctx.S.focus = `[data-act="rec-kind"][data-v="${v}"]`;
        reloadRecords();
      },
      'rec-open': el => { const open = st().open, id = Number(el.dataset.id); if (open.has(id)) open.delete(id); else open.add(id); ctx.S.focus = `#rec-open-${id}`; },
    },
    onInput(e) {
      const ds = e.target.dataset ?? {};
      if (ds.pmRename) {
        const S = st();
        if (S.rename?.id === ds.pmRename) {
          S.rename.draft = e.target.value;
          if (S.rename.err) {
            S.rename.err = null;
            const errEl = document.getElementById('pm-rename-err');
            if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
          }
        }
        return false;
      }
      if (e.target.id === 'pm-res-search') {
        const R = st().res, projectId = pid(), page = ctx.P;
        R.q = e.target.value;
        clearTimeout(R.timer);
        R.timer = setTimeout(() => {
          if (ctx.P !== page) return;
          R.query = R.q.trim();
          R.pages = 1;
          R.append = false;
          R.generation += 1;
          ctx.refresh(`projectAssets:${projectId}`);
          ctx.render();
        }, 200);
        return false;
      }
      if (ds.rec) {
        st().rec[ds.rec] = e.target.value;
        if (ds.rec === 'ch') reloadRecords();
        return true;
      }
      const modal = csModal();
      if (modal && ds.pgSelect) {
        if (ds.pgSelect === 'csqcpg' && modal.membersSubView?.mode === 'create' && !modal.quickCreateBusy && !modal.memberBusy && !modal.busy) {
          ctx.readModal();
          const changed = ds.pgApp
            ? applyPregrantAction(modal.quickCreatePg, 'app', { app: ds.pgApp, v: e.target.value })
            : ds.pgSpecial
              ? applyPregrantAction(modal.quickCreatePg, 'special', { key: ds.pgSpecial, v: e.target.value })
              : false;
          if (!changed) return false;
          if (e.target.id) ctx.S.focus = `#${e.target.id}`;
          return true;
        }
        if (ds.pgSelect === 'csmgpg' && modal.membersSubView?.mode === 'grants' && !modal.grantBusy && !modal.busy) {
          const c = ctx.channelOf(modal.cid), p = c && ctx.projectOf(c.project);
          ensureMemberGrants(modal, modal.membersSubView.userId, p);
          const changed = ds.pgApp
            ? applyPregrantAction(modal.memberGrants.state, 'app', { app: ds.pgApp, v: e.target.value })
            : ds.pgSpecial
              ? applyPregrantAction(modal.memberGrants.state, 'special', { key: ds.pgSpecial, v: e.target.value })
              : false;
          if (!changed) return false;
          modal.memberGrants.touched = true;
          modal.grantErr = '';
          if (e.target.id) ctx.S.focus = `#${e.target.id}`;
          return true;
        }
        return false;
      }
      if (modal && modal.membersSubView?.mode === 'create' && (ds.field === 'qcAccount' || ds.field === 'qcDisplayName')) {
        modal.form ??= {};
        modal.form[ds.field] = e.target.value;
        const submitBtn = typeof document !== 'undefined' ? document.getElementById('cs-qc-submit') : null;
        if (submitBtn) submitBtn.disabled = !canSubmitQuickCreate(modal);
        return false;
      }
      if (modal && (ds.csMemberPick || e.target.id === 'cs-member-pick')) {
        modal.memberPick = e.target.value;
        ctx.S.focus = '#cs-member-pick';
        return true;
      }
      if (modal && modal.membersSubView?.mode === 'request-grant' && !modal.rgBusy && !modal.busy) {
        if (ds.csRgTarget || e.target.id === 'cs-rg-target') {
          ctx.readModal();
          const c = ctx.channelOf(modal.cid), p = c && ctx.projectOf(c.project);
          const options = memberGrantOptions(p, c);
          const chosen = options.find(o => o.key === e.target.value && !o.disabled);
          if (!chosen) return false;
          modal.rgTarget = chosen.key;
          modal.rgLevel = defaultMemberGrantLevel(chosen);
          modal.rgErr = '';
          ctx.S.focus = '#cs-rg-target';
          return true;
        }
        if (ds.csRgLevel || e.target.id === 'cs-rg-level') {
          ctx.readModal();
          modal.rgLevel = e.target.value;
          modal.rgErr = '';
          ctx.S.focus = '#cs-rg-level';
          return true;
        }
      }
      if (modal && ds.psPrompt) {
        if (modal.busy) return false;
        const r = ds.psPrompt, edit = modal.edits[r]?.prompt;
        if (!edit) return false;
        edit.value = e.target.value;
        edit.inherit = false;
        const trimmed = edit.value.trim();
        if (trimmed) updateRunDraft(modal, r, 'prompt', trimmed);
        else {
          delete modal.draft[r]?.prompt;
          if (modal.draft[r] && !Object.keys(modal.draft[r]).length) delete modal.draft[r];
        }
        const errEl = document.getElementById(`ps-prompt-err-${r}`);
        if (errEl) {
          errEl.textContent = trimmed ? '' : (window.OCTO_I18N.tr('请填写职责提示词', ctx.S.lang) ?? '请填写职责提示词');
          errEl.hidden = !!trimmed;
        }
        const saveBtn = document.querySelector('.modal [data-act="cs-save"]');
        if (saveBtn) saveBtn.disabled = !canSaveChannelSettings(modal);
        return false;
      }
      if (modal && (ds.psEffort || ds.psModel || ds.psModels)) {
        if (modal.busy) return false;
        const providers = ctx.data('providers').value ?? [];
        if (ds.psModels) {
          const pick = ds.psModels;
          const cfg = effectiveRole(ctx.data(roleKey()).value, ctx.data(parentKey()).value, 'worker', modal.draft.worker);
          const cur = modal.edits.worker?.models?.value ?? cfg.models.effective;
          const invalid = modal.edits.worker?.models?.invalid ?? cfg.models.invalid;
          const next = toggleModel(providers, cur, pick, e.target.checked, invalid);
          updateRunDraft(modal, 'worker', 'models', next);
          if (modal.draft.worker && 'models' in modal.draft.worker) {
            (modal.edits.worker ??= {}).models = { value: next, invalid };
          } else if (modal.edits.worker) {
            delete modal.edits.worker.models;
            if (!Object.keys(modal.edits.worker).length) delete modal.edits.worker;
          }
          ctx.S.focus = `[data-ps-models="${CSS.escape(pick)}"]`;
          return true;
        }
        const field = ds.psModel ? 'model' : 'effort';
        const role = ds.psModel || ds.psEffort;
        const value = e.target.value || null;
        if (field === 'model' && value !== null && value !== modal.original[role]?.model && !editableModel(providers, value)) return true;
        updateRunDraft(modal, role, field, value);
        ctx.S.focus = `#ps-${field}-${role}`;
        return true;
      }
      if (ds.psEffort) {
        if (e && e.isTrusted === false) return false;
        const r = ds.psEffort, key = roleKey();
        if (st().saving[`${key}:${r}`]) return false;
        ctx.S.focus = `#ps-effort-${r}`;
        saveRole(r, { effort: e.target.value || null });
        return false;
      }
      if (ds.psModel) {
        if (e && e.isTrusted === false) return false;
        const r = ds.psModel, key = roleKey(), value = e.target.value || null;
        if (st().saving[`${key}:${r}`]) return false;
        const providers = ctx.data('providers').value ?? [];
        if (value !== null && !editableModel(providers, value)) return true;
        ctx.S.focus = `#ps-model-${r}`;
        saveRole(r, { model: value });
        return false;
      }
      if (ds.psModels) {
        if (e && e.isTrusted === false) return false;
        const pick = ds.psModels, S = st(), key = roleKey();
        if (S.saving[`${key}:worker`]) return false;
        const { effective, invalid } = ctx.data(key).value.roles.worker.models;
        const providers = ctx.data('providers').value ?? [];
        const next = toggleModel(providers, S.workerDraft[key] ?? effective, pick, e.target.checked, invalid);
        ctx.S.focus = `[data-ps-models="${CSS.escape(pick)}"]`;
        if (!next.length || next.some(ref => !editableModel(providers, ref, invalid))) {
          S.workerDraft[key] = next;
          return true;
        }
        delete S.workerDraft[key];
        saveRole('worker', { models: next });
        return false;
      }
      if (ds.draft === 'ps-role') {
        const S = st();
        if (S.promptEdit) {
          S.promptEdit.draft = e.target.value;
          if (S.promptErr) S.promptErr = null;
        }
        return false;
      }
      // 新建项目的角色字段：只改这一行的标签，不重新渲染，保留焦点、光标和输入法组字。
      const rf = ctx.P.modal?.kind === 'newproj' && ds.field?.match(/^(main|worker)(Model|Prompt)$/);
      if (rf) {
        const tag = document.getElementById(`newproj-tag-${rf[1]}`), text = roleTag(ctx.P.modal, rf[1]);
        if (tag) tag.textContent = window.OCTO_I18N.tr(text, ctx.S.lang) ?? text;
        const n = document.getElementById('newproj-n-role');
        if (n) n.textContent = roleCount(ctx.P.modal);
      }
      return false;
    },
    onChange(e) {
      const ds = e.target.dataset ?? {};
      const modal = csModal();
      if (modal && (ds.csMemberPick || e.target.id === 'cs-member-pick' || ds.csRgTarget || e.target.id === 'cs-rg-target' || ds.csRgLevel || e.target.id === 'cs-rg-level' || ds.pgSelect)) return this.onInput(e);
      return false;
    },
    escape() {
      const S = st();
      if (S.promptEdit) {
        const r = S.promptEdit.role;
        S.promptEdit = null;
        S.promptErr = null;
        ctx.S.focus = `#ps-prompt-edit-${r}`;
        return true;
      }
      return false;
    },
  };
}
