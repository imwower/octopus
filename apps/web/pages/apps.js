// 设置 · 应用
import { httpUrlError, appNameError } from '../model.js';
import { commandInfo, esc, field, opt, acceptsAppCredential, appFieldLabel, engineLabel, resourceList, isOfficialConnector, connectorDescription, isOfficialCommandText, isOfficialParamText, matchConnectorQuery, peerEventTag, peerEventTags } from '../ui.js';
import { paramsOf } from './connectors.js';

const isLegacy = app => app.kind === 'node';
const isPeer = app => app.connector === 'peer';
const legacyTag = app => isLegacy(app) ? '<span class="tag">旧节点</span>' : '';
const configSelector = key => `[id="f-${key}"]`;
const configured = v => Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== '';
const needTag = app => app.needs_config ? '<span class="tag warn">待补充配置</span>' : '';
const disabledTag = app => app.enabled === false ? '<span class="tag">已禁用</span>' : '';
const MAX_APP_DESC = 500;
const normDesc = raw => String(raw ?? '').replace(/\r\n?/g, '\n');
const descriptionError = raw => normDesc(raw).trim().length > MAX_APP_DESC ? '应用说明最多 500 字' : '';
const ENGINE_ERRORS = new Set(['Docker 未运行，无法安装容器引擎。', '安装失败，请检查 Docker 与网络后重试。']);
const engineError = message => ENGINE_ERRORS.has(message) ? message : '无法保存，请重试。';
const SYSTEM_EVENTS = new Set([
  'connector.updated', 'credential.refresh_failed', 'approval.resolved', 'worker.stopped', 'channel.stopped', 'agent.paused', 'agent.interrupted', 'schedule.fired',
  'ui.version.discarded', 'ui.version.published', 'ui.version.rolled_back', 'ui.version.reset', 'ui.version.deleted',
  'ui.capability.granted', 'ui.capability.denied', 'ui.capability.revoked',
]);
const matchesEvent = (pattern, type) => pattern.endsWith('.*') ? type.startsWith(pattern.slice(0, -1)) : type === pattern;

export function appPages(ctx) {
  const st = () => ctx.state('apps', () => ({ detailTab: 'opts', sel: null, q: '', cq: '', open: new Set(), busy: null, err: null, engErr: {} }));
  const apps = () => ctx.data('apps').value ?? [];
  const byName = n => apps().find(s => s.name === n);
  const connectors = () => ctx.data('connectors').value ?? [];
  const connectorOf = n => connectors().find(c => c.name === n);
  const peerSystemEvents = () => {
    const list = connectorOf('peer')?.options_schema?.events;
    return Array.isArray(list) && list.length ? new Set(list) : SYSTEM_EVENTS;
  };
  const creds = () => ctx.data('credentials').value ?? [];
  const credOf = id => creds().find(c => c.id === id);
  const schemaOf = m => m.id ? byName(m.id).options_schema : connectorOf(m.connector)?.options_schema;
  const acceptedCred = (schema, id) => schema && acceptsAppCredential(schema.auth, credOf(id)) ? id : null;

  function view() {
    const head = '<div class="head"><h1>应用</h1><button class="btn sm" data-ai-id="settings.apps.add" data-ai-safe-click="open_form" id="svc-add" data-act="svc-add">添加</button></div>';
    const got = ctx.need('apps', 'connectors', 'credentials');
    if (got.block) return `${head}<div class="scroll"><div class="pad">${got.block}</div></div>`;
    return resourceList({ head, items: apps(), state: st(), searchId: 'svc-q', searchLabel: '搜索应用、凭证或功能', searchAiId: 'settings.apps.search', rowAiPrefix: 'settings.apps.item', select: 'svc-sel', detail,
      matches: (a, q) => a.name.toLowerCase().includes(q) || String(a.description ?? '').toLowerCase().includes(q) || a.credential?.name.toLowerCase().includes(q) || a.cmds.some(c => c.name.toLowerCase().includes(q)),
      rowClass: a => a.enabled === false ? ' is-off' : '', rowTag: a => legacyTag(a) || needTag(a) || disabledTag(a),
      noMatch: '没有匹配的应用或功能', empty: '<li class="card-empty"><span>还没有应用</span><button class="btn sm primary" id="svc-add-empty" data-act="svc-add" data-ai-id="settings.apps.add_empty" data-ai-safe-click="open_form">添加应用</button></li>',
    });
  }

  function customEventsOf(schema) {
    const defs = new Map((schema?.event_defs ?? []).filter(d => d?.name).map(d => [d.name, d]));
    const names = schema?.events?.length ? schema.events : [...defs.keys()];
    const seen = new Set(), list = [];
    for (const name of names) {
      if (typeof name !== 'string' || !name || seen.has(name)) continue;
      seen.add(name);
      const description = typeof defs.get(name)?.description === 'string' ? defs.get(name).description.trim() : '';
      list.push({ name, description });
    }
    return list;
  }

  function customEventsBody(events) {
    if (!events.length) return '<span class="muted small">无自定义事件</span>';
    const rows = events.map(ev => `<li class="app-event"><code translate="no">${esc(ev.name)}</code>${ev.description ? `<span class="app-event-desc muted small" translate="no">${esc(ev.description)}</span>` : ''}</li>`).join('');
    return `<ul class="pg-items app-events">${rows}</ul>`;
  }

  function detail(a) {
    const S = st();
    if (S.cmdApp !== a.name) Object.assign(S, { cmdApp: a.name, cq: '', open: new Set(), detailTab: 'opts' });
    const tab = ['opts', 'cmds', 'events'].includes(S.detailTab) ? S.detailTab : 'opts';
    const id = esc(a.name), c = a.credential, schema = a.options_schema;
    if (isLegacy(a)) return `<div class="card prog-detail"><div class="item-row"><h2 class="item-main"><code translate="no">${id}</code></h2>${legacyTag(a)}<button class="btn sm danger" id="svc-del" data-act="svc-del" data-v="${id}">删除</button></div></div>`;
    const browser = a.name === 'browser', peer = isPeer(a);
    const conn = connectorOf(a.connector);
    const official = Boolean(a.builtin) || isOfficialConnector(conn);
    const customDesc = String(a.description ?? '').trim();
    const connDesc = String(conn?.description ?? '').trim();
    const descInfo = customDesc
      ? { text: customDesc, translatable: false }
      : (connDesc ? connectorDescription(conn, connDesc) : null);
    const ingest = a.event_ingest_key_set;
    const ingestFact = typeof ingest !== 'boolean' || (schema?.ws && !schema?.workspace) ? ''
      : `<dt>HTTP 入站令牌</dt><dd class="svc-chips"><span>${ingest ? '已签发' : '未签发'}</span><button class="btn sm" id="svc-ingest-issue" data-act="svc-ingest-issue" data-v="${id}" data-ai-human-only="true">${ingest ? '重置入站令牌' : '生成入站令牌'}</button>${ingest ? `<button class="btn sm danger" id="svc-ingest-revoke" data-act="svc-ingest-revoke" data-v="${id}" data-ai-human-only="true">吊销令牌</button>` : ''}</dd>`;
    const facts = `${a.connector ? `<dt>连接器</dt><dd><button class="link" data-act="pg-goto" data-v="${esc(a.connector)}">${peer ? '节点' : `<code translate="no">${esc(a.connector)}</code>`}</button></dd>` : ''}
      ${schema && schema.auth.mode !== 'none' ? `<dt>凭证</dt><dd>${c ? `<button class="link" data-act="svc-cred" data-id="${esc(c.id)}"><code translate="no">${esc(c.name)}</code></button>` : '—'}</dd>` : ''}
      ${(schema?.fields ?? []).map(f => [f, a.config[f.name] ?? f.default]).filter(([f, v]) => configured(v) || a.name === 'fetch').map(([f, v]) => `<dt>${appFieldLabel(f, official)}</dt><dd translate="no">${configured(v) ? esc(Array.isArray(v) ? v.join(', ') : String(v)) : '—'}</dd>`).join('')}
      ${ingestFact}
      ${a.projects.length ? `<dt>关联项目</dt><dd class="svc-chips">${a.projects.map(p => `<button class="link" data-act="go" data-view="project-settings" data-pid="${esc(p)}" translate="no">${esc(ctx.projectOf(p)?.name ?? p)}</button>`).join('')}</dd>` : ''}`;
    const q = S.cq.trim().toLowerCase(), long = a.cmds.length > 6;
    const connCmds = conn?.cmds ?? [];
    const matchedCmds = a.cmds.filter(cmd => {
      if (!q) return true;
      const src = connCmds.find(x => x.name === cmd.name);
      return matchConnectorQuery(q, {
        command: src ? { ...src, ...cmd, description: cmd.description ?? src.description, op: cmd.op ?? src.op } : cmd,
        official,
        builtin: Boolean(a.builtin),
        lang: ctx.S?.lang,
      });
    });
    const cmdCount = !a.cmds.length ? '' : `<span class="pg-count muted small">${matchedCmds.length === a.cmds.length ? a.cmds.length : `${matchedCmds.length} / ${a.cmds.length}`}</span>`;
    const events = customEventsOf(schema);
    const peerCaps = peer
      ? ((tab === 'events' ? ctx.data(`peerApp:${a.name}`)?.value : ctx.P?.data?.[`peerApp:${a.name}`]?.value)?.capabilities ?? a.capabilities)
      : null;
    const peerEventsSet = Array.isArray(peerCaps?.projects)
      ? new Set(peerCaps.projects.flatMap(p => Array.isArray(p?.events) ? p.events : []).filter(ev => typeof ev === 'string' && ev))
      : null;
    const eventTotal = peer
      ? (peerEventsSet ? peerEventsSet.size : (conn?.options_schema?.events?.length ?? 0))
      : events.length;
    const eventCount = eventTotal ? `<span class="pg-count muted small">${eventTotal}</span>` : '';
    const tabs = [['opts', '选项', ''], ['cmds', '功能', cmdCount], ['events', '事件', eventCount]]
      .map(([key, label, badge]) => `<button type="button" role="tab" id="svc-detail-tab-${key}" aria-selected="${tab === key}"${tab === key ? '' : ' tabindex="-1"'} aria-controls="svc-detail-panel-${key}" data-act="svc-detail-tab" data-v="${key}" data-ai-id="settings.apps.tab.${key}" data-ai-safe-click="switch_tab"><span>${label}</span>${badge}</button>`).join('');
    const search = tab === 'cmds' && long ? `<input class="txt pg-cq" type="search" id="app-cq" data-ai-id="settings.apps.cmd_search" aria-label="搜索功能" placeholder="搜索功能" value="${esc(S.cq)}">` : '';
    const optsBody = `${facts.trim() ? `<dl class="svc-facts">${facts}</dl>` : ''}${browser ? `${ctx.browserInstances()}${enginesCard()}` : ''}` || '<span class="muted small">该应用无需额外配置</span>';
    return `<div class="prog-detail-col"><div class="card prog-detail">
      <div class="item-row"><h2 class="item-main"><code translate="no">${id}</code></h2><span class="tag">${a.builtin ? '内置' : '自定义'}</span>${a.enabled === false ? '<span class="pill s-idle">已禁用</span>' : ''}${needTag(a)}${a.toggleable !== false ? `<input class="toggle" id="svc-enable" type="checkbox" role="switch" data-act="svc-enable" data-v="${id}" data-ai-id="settings.apps.toggle" data-ai-human-only="true" aria-label="启用 ${id}"${a.enabled !== false ? ' checked' : ''}${S.busy === a.name ? ' disabled' : ''}>` : ''}${!a.builtin || schema?.fields?.length ? `<button class="btn sm" id="svc-edit" data-act="svc-edit" data-v="${id}" data-ai-id="settings.apps.edit" data-ai-safe-click="open_form">编辑</button>` : ''}${a.builtin ? '' : `<button class="btn sm danger" id="svc-del" data-act="svc-del" data-v="${id}" data-ai-id="settings.apps.delete" data-ai-human-only="true">删除</button>`}</div>
      ${S.err === a.name && tab !== 'cmds' ? '<span class="field-err" role="alert">无法保存，请重试。</span>' : ''}
      ${descInfo ? `<p class="muted small"${descInfo.translatable ? '' : ' translate="no"'}>${esc(descInfo.text)}</p>` : ''}
      <div class="pg-tabbar"><div class="seg-tabs" role="tablist">${tabs}</div>${search}</div>
      <section class="pg-panel" role="tabpanel" tabindex="0" id="svc-detail-panel-opts" aria-labelledby="svc-detail-tab-opts"${tab === 'opts' ? '' : ' hidden'}>${tab === 'opts' ? optsBody : ''}</section>
      <section class="pg-panel pg-cmd-panel" role="tabpanel" id="svc-detail-panel-cmds" aria-labelledby="svc-detail-tab-cmds"${tab === 'cmds' ? '' : ' hidden'}>${tab !== 'cmds' ? '' : cmdRows(a, matchedCmds, q)}</section>
      <section class="pg-panel pg-cmd-panel" role="tabpanel" id="svc-detail-panel-events" aria-labelledby="svc-detail-tab-events"${tab === 'events' ? '' : ' hidden'}>${tab !== 'events' ? '' : peer ? peerEvents(a) : customEventsBody(events)}</section>
    </div></div>`;
  }

  function cmdRows(a, list, q) {
    const S = st();
    const conn = connectorOf(a.connector);
    const commands = conn?.cmds ?? [];
    const official = Boolean(a.builtin) || isOfficialConnector(conn);
    const builtin = Boolean(a.builtin);
    const rows = list.map(c => {
      const ref = `${a.name}|${c.name}`, src = commands.find(x => x.name === c.name);
      return commandRow(c, src, ref, S.open.has(ref), a.enabled === false || c.supported === false || a.needs_config || S.busy === a.name, false, official, builtin);
    }).join('');
    return `${S.err === a.name ? '<span class="field-err" role="alert">无法保存，请重试。</span>' : ''}${rows ? `<ul class="pg-items">${rows}</ul>` : `<span class="muted small">${q ? '没有匹配的功能' : '还没有功能'}</span>`}`;
  }

  function commandRow(c, src, ref, open, disabled, wizard = false, official = false, builtin = false) {
    const id = esc(ref);
    const params = paramsOf(src?.input_schema), description = src?.description ?? c.summary;
    const sumAttr = (builtin || isOfficialCommandText(official, c.summary)) ? '' : ' translate="no"';
    const descAttr = (builtin || isOfficialCommandText(official, description)) ? '' : ' translate="no"';
    return `<li><div class="app-command"><button class="pg-item-main" id="app-toggle-${id}" data-act="${wizard ? 'svc-wizard-open' : 'svc-cmd-open'}" data-v="${id}" aria-expanded="${open}"><span class="pg-item-head"><code translate="no">${esc(c.name)}</code>${c.new ? '<span class="tag">新增</span>' : ''}<span class="role-caret" aria-hidden="true"></span></span>${!open && c.summary ? `<span class="pg-item-sum muted small"${sumAttr}>${esc(c.summary)}</span>` : ''}</button>${typeof c.enabled === 'boolean' ? `<input class="toggle" id="app-switch-${id}" type="checkbox" role="switch" data-act="${wizard ? 'svc-wizard-toggle' : 'svc-cmd-toggle'}" data-v="${id}" aria-label="启用 ${esc(c.name)}"${c.enabled ? ' checked' : ''}${disabled ? ' disabled' : ''}>` : ''}</div>
    ${open ? `<div class="pg-item-detail">${description ? `<p class="pg-desc"${descAttr}>${esc(description)}</p>` : ''}${params.length ? `<ul class="pg-params">${params.map(p => `<li><code translate="no">${esc(p.name)}</code><span class="muted small" translate="no">${esc(p.type)}</span>${p.required ? '<span class="tag">必填</span>' : ''}<span class="muted small"${isOfficialParamText(official, p.description) ? '' : ' translate="no"'}>${esc(p.description)}</span></li>`).join('')}</ul>` : ''}${wizard || c.supported === false ? '' : commandInfo(ctx, c.name, true)}</div>` : ''}</li>`;
  }

  function wizardCommands(m) {
    const conn = connectorOf(m.connector);
    const commands = conn.cmds, q = m.q.trim().toLowerCase(), official = isOfficialConnector(conn);
    const supported = commands.filter(c => c.supported !== false);
    const enabled = supported.filter(c => !m.off.includes(c.name)).length;
    const rows = commands.filter(c => !q || matchConnectorQuery(q, { command: c, official, lang: ctx.S?.lang })).map(c => {
      const disabled = c.supported === false;
      return commandRow({ ...c, enabled: !disabled && !m.off.includes(c.name) }, c, c.name, m.open.includes(c.name), disabled || m.busy, true, official);
    }).join('');
    return `<div class="app-command-tools"><span class="muted small" role="status">已启用 ${enabled} / ${supported.length}</span>${commands.length > 6 ? `<input class="txt pg-cq" type="search" id="svc-wizard-q" aria-label="搜索功能" placeholder="搜索功能" value="${esc(m.q)}">` : ''}</div>${rows ? `<ul class="pg-items app-wizard-list">${rows}</ul>` : `<p class="muted small">${q ? '没有匹配的功能' : '还没有功能'}</p>`}`;
  }

  async function toggleApp(name) {
    const S = st(), page = ctx.P, a = byName(name);
    if (!a || S.busy || a.toggleable === false) return;
    S.busy = name;
    S.err = null;
    ctx.render();
    try {
      await ctx.write(`app:${name}`, 'app.update', { name, enabled: a.enabled === false });
      if (ctx.P !== page) return;
      ctx.refreshRules();
      ctx.refreshApprovals();
      await ctx.refresh('apps', ...(isPeer(a) ? [`peerApp:${name}`] : []));
    } catch (error) {
      if (!ctx.gone(error, page)) S.err = name;
    } finally {
      S.busy = null;
      if (ctx.P === page) ctx.render();
    }
  }

  async function toggle(name, cmd) {
    const S = st(), page = ctx.P, a = byName(name);
    if (S.busy || a.needs_config || a.enabled === false) return;
    const on = a.cmds.filter(c => c.enabled && c.supported !== false).map(c => c.name);
    const cmds = on.includes(cmd) ? on.filter(c => c !== cmd) : [...on, cmd];
    S.busy = name;
    S.err = null;
    ctx.render();
    try {
      await ctx.write(`app:${name}`, 'app.update', { name, cmds });
      if (ctx.P !== page) return;
      ctx.refreshRules();
      ctx.refreshApprovals();
      await ctx.refresh('apps');
    } catch (error) {
      if (!ctx.gone(error, page)) S.err = name;
    } finally {
      S.busy = null;
      if (ctx.P === page) ctx.render();
    }
  }
  function enginesCard() {
    const got = ctx.need('engines'), head = '<div class="card-head"><h2>浏览器引擎</h2></div>';
    if (got.block) return `<section class="card">${head}${got.block}</section>`;
    const S = st();
    const rows = got.values[0].map(e => {
      const name = engineLabel(e.id, ' '), installing = e.status === 'installing';
      const unavailable = e.status === 'unavailable', busy = ctx.P.busy[`eng:${e.id}`];
      const pct = e.install?.percent ?? 0, progress = pct ? `安装中 ${pct}%` : '安装中';
      const [cls, label] = unavailable ? ['s-paused', '不可用'] : installing ? ['s-running', progress]
        : e.installed ? ['s-ok', '已就绪'] : ['s-idle', '未安装'];
      const err = S.engErr[e.id] ?? (e.install?.state === 'failed' && !busy ? engineError(e.install.error ?? e.install.message) : '');
      return `<li><div class="item-row"><div class="item-main"><span class="item-name">${name}</span>${e.target != null ? `<code class="muted small ellip" translate="no">${esc(e.target)}</code>` : ''}</div>
        <span class="pill ${cls}">${label}</span><input type="checkbox" class="toggle" role="switch" id="eng-on-${esc(e.id.replace(':', '-'))}" data-act="eng-on" data-v="${esc(e.id)}" aria-label="${name}"${e.enabled || installing ? ' checked' : ''}${e.status === 'unavailable' || installing || busy ? ' disabled' : ''}></div>
        ${installing && e.install?.state === 'running' ? `<div class="eng-prog" role="progressbar" aria-label="${name}" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><span class="eng-prog-fill" data-css="width:${pct}%"></span></div><span class="eng-prog-meta muted small ellip">安装中 ${pct}% · ${esc(e.install.message)}</span>` : ''}
        ${err ? `<span class="field-err" role="alert">${esc(err)}</span>` : ''}</li>`;
    }).join('');
    return `<section class="card">${head}<ul class="list engine-list">${rows}</ul></section>`;
  }
  async function engineWrite(e) {
    const S = st(), page = ctx.P, { id } = e;
    delete S.engErr[id];
    const install = !e.enabled && !e.installed;
    const task = install ? ctx.write(`eng:${id}`, 'browsers.engine_install', { id })
      : ctx.write(`eng:${id}`, 'browsers.engine_update', { id, enabled: !e.enabled });
    ctx.render();
    try {
      const engine = await task;
      if (page !== ctx.P) return;
      if (install && engine.status === 'installing') {
        const engines = ctx.data('engines').value;
        // 已收到推送时保留较新的状态。
        const at = engines.indexOf(e);
        if (at >= 0) engines[at] = engine;
      } else {
        await ctx.refresh('engines', 'browsers', 'apps');
      }
    } catch (error) {
      if (ctx.gone(error, page)) return;
      S.engErr[id] = engineError(error.detail);
    }
    ctx.render();
  }
  function peerEvents(app) {
    const key = `peerApp:${app.name}`, got = ctx.need(key), caps = got.values?.[0]?.capabilities;
    const remote = caps?.projects ?? [];
    const projectIds = app.projects ?? [];
    const scheduleKeys = projectIds.map(pid => `schedules:${pid}`);
    const schedulesGot = scheduleKeys.length ? ctx.need(...scheduleKeys) : { block: null, values: [] };
    const subscriptions = ctx.need('eventSubscriptions');
    const legacyList = (subscriptions.values?.[0] ?? []).filter(sub => projectIds.includes(sub.project_id));
    const agentSchedules = schedulesGot.block ? [] : projectIds.flatMap((pid, i) => {
      const target = ctx.projectOf(pid)?.project_options?.[app.name]?.target_project || pid;
      const remoteEvents = (remote.find(p => p.id === target)?.events ?? []).filter(type => type !== 'schedule.fired');
      const items = schedulesGot.values?.[i]?.schedules ?? [];
      return items.filter(s => s.trigger_kind === 'event' && s.event_type && (
        s.source_app === app.name ||
        (s.source_app == null && remoteEvents.some(ev => matchesEvent(s.event_type, ev)))
      ));
    });
    const systemEvents = peerSystemEvents();
    const appTags = values => `<ul class="peer-tag-list">${values.map(value => `<li><code class="peer-tag" translate="no">${esc(value)}</code></li>`).join('')}</ul>`;
    const projectCard = p => {
      const counts = [
        p.apps.length ? `<span class="tag">${p.apps.length} 个应用</span>` : '',
        p.events.length ? `<span class="tag">${p.events.length} 个事件</span>` : '',
      ].filter(Boolean).join('');
      const groups = [
        p.apps.length ? `<div class="peer-proj-group"><span class="peer-group-label muted small">应用</span>${appTags(p.apps)}</div>` : '',
        p.events.length ? `<div class="peer-proj-group"><span class="peer-group-label muted small">事件</span>${peerEventTags(p.events, systemEvents)}</div>` : '',
      ].filter(Boolean).join('');
      return `<li class="peer-proj-card"><div class="peer-proj-head"><strong class="peer-proj-name" translate="no">${esc(p.name)}</strong>${counts ? `<div class="peer-proj-meta">${counts}</div>` : ''}</div>${groups ? `<div class="peer-proj-body">${groups}</div>` : ''}</li>`;
    };
    const schedulePill = item => item.last_status === 'paused_app_disabled'
      ? '<span class="pill s-paused">来源应用不可用</span>'
      : item.enabled ? '<span class="pill s-ok">已启用</span>' : '<span class="pill s-paused">已暂停</span>';
    const scheduleRow = item => {
      const projectName = ctx.projectOf(item.project_id)?.name ?? item.project_id;
      const channel = ctx.channelOf(item.channel_id);
      return `<li class="peer-subscription peer-schedule-sub"><div class="peer-subscription-main"><div class="peer-subscription-head"><strong class="peer-subscription-name" translate="no">${esc(item.name)}</strong>${schedulePill(item)}</div><div class="peer-subscription-meta"><span class="tag" translate="no">${esc(projectName)}</span>${peerEventTag(item.event_type, !systemEvents.has(item.event_type))}${channel ? `<span class="tag" translate="no">#${esc(channel.name)}</span>` : ''}</div></div><button type="button" class="btn sm" data-act="go" data-view="schedules" data-pid="${esc(item.project_id)}" data-sid="${esc(item.id)}">查看计划</button></li>`;
    };
    const legacyRow = item => {
      const projectName = ctx.projectOf(item.project_id)?.name ?? item.project_id;
      const channel = ctx.channelOf(item.channel_id);
      return `<li class="peer-subscription"><div class="peer-subscription-meta"><span class="tag" translate="no">${esc(projectName)}</span>${peerEventTag(item.event_type, !systemEvents.has(item.event_type))}${channel ? `<span class="tag" translate="no">#${esc(channel.name)}</span>` : ''}</div><button class="btn sm" data-act="peer-unsubscribe" data-id="${esc(item.id)}">取消订阅</button></li>`;
    };
    const hasAgent = agentSchedules.length > 0;
    const hasLegacy = legacyList.length > 0;
    const showAgentSection = Boolean(schedulesGot.block) || hasAgent || !hasLegacy;
    const agentBody = schedulesGot.block ?? (hasAgent
      ? `<ul class="pg-items peer-sub-list">${agentSchedules.map(scheduleRow).join('')}</ul>`
      : (subscriptions.block ?? '<p class="muted small">暂无事件订阅，可在频道对话中让 Agent 通过事件计划订阅或取消</p>'));
    return `<div class="peer-events">
      <section class="peer-section">
        <div class="item-row peer-section-head"><h3 class="card-title item-main">远端项目</h3><button class="btn sm" data-act="peer-discover" data-v="${esc(app.name)}">重新发现</button></div>
        ${got.block ?? (remote.length ? `<ul class="peer-proj-list">${remote.map(projectCard).join('')}</ul>` : '<p class="muted small">未发现远端项目</p>')}
      </section>
      ${showAgentSection ? `<section class="peer-section">
        <div class="item-row peer-section-head"><h3 class="card-title item-main">Agent 事件订阅</h3></div>
        ${agentBody}
      </section>` : ''}
      ${hasLegacy ? `<section class="peer-section">
        <div class="item-row peer-section-head"><h3 class="card-title item-main">历史手动订阅</h3></div>
        <ul class="pg-items peer-sub-list">${legacyList.map(legacyRow).join('')}</ul>
      </section>` : ''}
    </div>`;
  }

  function peerSubscriptionModal() {
    return { title: '取消订阅？', body: '', actions: '<button class="btn danger-solid" data-act="peer-subscription-save">取消订阅</button>' };
  }

  function savePeerSubscription(m) {
    return ctx.submit(m, 'peer-subscription', 'event.unsubscribe', { id: m.remove }, {
      done: () => ctx.refresh('eventSubscriptions'), fail: () => ctx.failModal({ _: '无法更新订阅，请重试。' }),
    });
  }

  function configField(f, m, official = false) {
    const key = `config:${f.name}`, value = m.form[key] ?? f.default ?? '';
    const error = m.errs[key];
    const attrs = `id="f-${esc(key)}" data-field="${esc(key)}" data-ai-id="modal.app.config.${esc(f.name)}"${error ? ' aria-invalid="true"' : ''}`;
    const text = Array.isArray(value) ? value.join('\n') : String(value);
    const options = f.type === 'boolean' ? [['true', '是'], ['false', '否']] : (f.options ?? []).map(x => [x, esc(x)]);
    const control = f.type === 'select' || f.type === 'boolean'
      ? `<select class="sel" ${attrs}><option value="">—</option>${options.map(([x, label]) => opt(x, label, text, f.type === 'select')).join('')}</select>`
      : f.type === 'list' ? `<textarea class="txt area" ${attrs} rows="3">${esc(text)}</textarea>`
        : `<input class="txt" ${attrs} type="${['number', 'url'].includes(f.type) ? f.type : 'text'}" value="${esc(text)}"${f.type === 'number' ? ' step="any"' : ''}>`;
    return `<label class="field"><span>${appFieldLabel(f, official)}${f.required ? ' <span class="req" aria-hidden="true">*</span>' : ''}</span>${control}${error ? `<span class="field-err">${esc(error)}</span>` : ''}</label>`;
  }

  const stepLabels = ['选择连接器', '认证与选项', '选择功能'];
  const stepMarks = ['①', '②', '③'];
  const stepButton = (step, label) => `<button class="btn" data-act="svc-step" data-v="${step}" data-ai-id="modal.app.step.${step}" data-ai-safe-click="switch_tab">${label}</button>`;
  const stepBar = m => `<ol class="app-steps">${stepLabels.map((label, i) => {
    const step = i + 1, text = `<span aria-hidden="true">${stepMarks[i]}</span> <span>${label}</span>`;
    return `<li>${step < m.step ? `<button class="btn ghost" data-act="svc-step" data-v="${step}"${m.busy ? ' disabled' : ''}>${text}</button>` : `<span class="app-step-label"${step === m.step ? ' id="svc-step-current" aria-current="step" tabindex="-1"' : ''}>${text}</span>`}</li>`;
  }).join('')}</ol>`;
  const configText = value => Array.isArray(value) ? value.join('\n') : String(value);

  function connectorDraft(connector) {
    const schema = connectorOf(connector)?.options_schema;
    const fields = schema?.fields ?? [];
    const form = Object.fromEntries(fields.filter(f => f.default != null).map(f => [`config:${f.name}`, configText(f.default)]));
    const more = schema?.auth.mode === 'none' && !fields.some(f => f.required)
      || fields.some(f => !f.required && configured(f.default));
    return { connector, form, more, cred: null, off: [], q: '', open: [], listTop: 0 };
  }

  function appOptions(m, schema, official = false) {
    const required = schema.fields.filter(f => f.required), optional = schema.fields.filter(f => !f.required);
    const credentials = schema.auth.mode === 'none' ? '' : `<label class="field"><span>认证</span><select class="sel" id="svc-credential" data-ai-id="modal.app.credential"${m.errs.cred ? ' aria-invalid="true" aria-describedby="svc-cred-error"' : ''}><option value="">${schema.auth.mode === 'required' ? '请选择凭证' : '不使用凭证'}</option>${creds().filter(c => acceptsAppCredential(schema.auth, c)).map(c => opt(c.id, esc(c.name), m.cred, true)).join('')}</select>${m.errs.cred ? `<span class="field-err" id="svc-cred-error">${esc(m.errs.cred)}</span>` : ''}</label>`;
    const extra = optional.length ? `<div class="app-options"><button class="btn ghost sm" id="svc-more" data-act="svc-more" data-ai-id="modal.app.more" data-ai-safe-click="expand" aria-expanded="${!!m.more}" aria-controls="svc-optional"><span>更多选项</span><span class="role-caret" aria-hidden="true"></span></button><div id="svc-optional"${m.more ? '' : ' hidden'}>${optional.map(f => configField(f, m, official)).join('')}</div></div>` : '';
    return credentials + (required.length ? `<fieldset class="field app-required"><legend>必填项</legend>${required.map(f => configField(f, m, official)).join('')}</fieldset>` : '') + extra;
  }

  function appModal(m) {
    const editing = byName(m.id), schema = schemaOf(m);
    const name = field('name', '名称', { req: true, aiId: 'modal.app.name' }, m);
    if (!editing) {
      const installed = connectors().filter(c => c.state !== 'stopped' && c.state !== 'starting');
      const official = isOfficialConnector(connectorOf(m.connector));
      const connector = `<label class="field"><span>连接器 <span class="req" aria-hidden="true">*</span></span><select class="sel" id="svc-connector" data-ai-id="modal.app.connector"${installed.length ? '' : ' disabled'}${m.errs.connector ? ' aria-invalid="true" aria-describedby="svc-connector-error"' : ''}><option value="">${installed.length ? '请选择连接器' : '暂无已安装连接器'}</option>${installed.map(c => opt(c.name, c.name === 'peer' ? '节点' : esc(c.name), m.connector, !c.builtin)).join('')}</select>${m.errs.connector ? `<span class="field-err" id="svc-connector-error">${esc(m.errs.connector)}</span>` : ''}</label>`;
      const desc = field('description', '说明', { multi: true, rows: 2, aiId: 'modal.app.description' }, m);
      const content = m.step === 1 ? `<div class="app-identity">${name}${connector}</div>${desc}`
        : m.step === 2 ? appOptions(m, schema, official) || '<p class="muted small">该连接器无需额外配置</p>' : wizardCommands(m);
      const next = m.step === 3 ? `<button class="btn primary" id="svc-save" data-act="svc-save" data-ai-id="modal.app.save" data-ai-human-only="true"${m.busy || (m.connector === 'peer' && m.off.length === connectorOf(m.connector).cmds.length) ? ' disabled' : ''}>完成</button>`
        : `<button class="btn primary" id="svc-next" data-act="svc-next" data-ai-id="modal.app.next" data-ai-safe-click="switch_tab"${installed.length ? '' : ' disabled'}>下一步</button>`;
      return { title: '添加应用', modalClass: 'modal-md modal-app app-wizard', fixed: true, close: true, cancel: m.step === 1, body: stepBar(m) + content,
        actions: (m.step === 1 ? '' : stepButton(m.step - 1, '上一步')) + next };
    }
    const official = Boolean(editing.builtin) || isOfficialConnector(connectorOf(editing.connector));
    const staticName = `<dl class="kv"><dt>名称</dt><dd><code translate="no">${esc(editing.name)}</code></dd></dl>`;
    const connector = editing.builtin ? '' : `<dl class="kv"><dt>连接器</dt><dd>${isPeer(editing) ? '节点' : `<code translate="no">${esc(editing.connector)}</code>`}</dd></dl>`;
    const desc = editing.builtin ? '' : field('description', '说明', { multi: true, rows: 2, aiId: 'modal.app.description' }, m);
    return { title: `编辑 ${editing.name}`, modalClass: 'modal-md modal-app', fixed: true, close: true, body: `<div class="app-identity">${staticName}${connector}</div>${desc}${appOptions(m, schema, official)}`, actions: `<button class="btn primary" id="svc-save" data-act="svc-save" data-ai-id="modal.app.save" data-ai-human-only="true"${m.busy ? ' disabled' : ''}>保存</button>` };
  }

  function goStep(m, step) {
    Object.assign(m, { step, errs: {} });
    ctx.S.focus = step === 1 ? '#f-name' : '#svc-step-current';
  }

  function validateIdentity(m) {
    const name = String(m.form.name ?? '').trim(), nameError = appNameError(name, apps(), m.connector === 'peer');
    const descError = descriptionError(m.form.description);
    const errs = {
      ...(nameError ? { name: nameError } : {}),
      ...(!schemaOf(m) ? { connector: '请选择连接器' } : {}),
      ...(descError ? { description: descError } : {}),
    };
    if (Object.keys(errs).length) {
      ctx.failModal(errs, nameError ? '#f-name' : !schemaOf(m) ? '#svc-connector' : '#f-description');
      return false;
    }
    return true;
  }

  function validateOptions(m, schema) {
    const nextCred = acceptedCred(schema, m.cred), errs = {};
    if (schema.auth.mode === 'required' && !nextCred) errs.cred = '请选择凭证';
    const entries = [];
    for (const f of schema.fields) {
      const key = `config:${f.name}`, raw = configText(m.form[key] ?? f.default ?? '').trim();
      const value = f.type === 'list' ? raw.split(f.name === 'repos' ? /\r?\n/ : /[\n,]/).map(x => x.trim()).filter(Boolean)
        : raw === '' ? '' : f.type === 'number' ? Number(raw) : f.type === 'boolean' ? raw === 'true' : raw;
      if (!configured(value)) { if (f.required) errs[key] = '请填写此项'; continue; }
      if (m.connector === 'peer' && f.name === 'endpoints' && value.length > 8) errs[key] = '最多填写 8 个节点地址';
      else if (m.connector === 'peer' && f.name === 'endpoints' && value.some(httpUrlError)) errs[key] = value.map(httpUrlError).find(Boolean);
      else if (f.type === 'url' && httpUrlError(raw)) errs[key] = httpUrlError(raw);
      else if (f.type === 'number' && (!Number.isFinite(value) || value < (f.min ?? -Infinity) || value > (f.max ?? Infinity))) errs[key] = '请检查输入值';
      else entries.push([f.name, value]);
    }
    if (Object.keys(errs).length) {
      if (schema.fields.some(f => !f.required && errs[`config:${f.name}`])) m.more = true;
      ctx.failModal(errs, errs.cred ? '#svc-credential' : configSelector(Object.keys(errs)[0]));
      return null;
    }
    return { config: Object.fromEntries(entries), nextCred };
  }

  async function save() {
    const m = ctx.P.modal;
    if (m.busy) return;
    ctx.readModal();
    const editing = byName(m.id), name = editing?.name ?? String(m.form.name ?? '').trim();
    if (!editing && !validateIdentity(m)) { m.step = 1; ctx.render(); return; }
    if (editing && !editing.builtin) {
      const descError = descriptionError(m.form.description);
      if (descError) { ctx.failModal({ description: descError }, '#f-description'); ctx.render(); return; }
    }
    const schema = schemaOf(m), options = validateOptions(m, schema);
    if (!options) { if (!editing) m.step = 2; ctx.render(); return; }
    const { config, nextCred } = options;
    const credential = nextCred ? { credential: nextCred } : editing?.credential ? { credential: null } : {};
    const desc = normDesc(m.form.description).trim();
    const origDescription = m.origDescription ?? normDesc(editing?.description);
    const description = editing
      ? (editing.builtin || desc === origDescription ? {} : { description: desc })
      : (desc ? { description: desc } : {});
    const source = editing ? {} : { ...(m.connector === 'peer' ? { kind: 'connector' } : {}), connector: m.connector, cmds: connectorOf(m.connector).cmds.filter(c => c.supported !== false && !m.off.includes(c.name)).map(c => c.name) };
    await ctx.submit(m, `app:${name}`, editing ? 'app.update' : 'app.add', { name, ...source, ...description, ...credential, config }, {
      done(_, current) {
        const S = st();
        if (current) Object.assign(S, { sel: name, q: '' });
        ctx.refresh('apps', 'connectors', 'credentials', ...(m.connector === 'peer' ? [`peerApp:${name}`] : []));
        ctx.refreshRules();
        ctx.refreshApprovals();
      },
      fail(error) {
        const key = error.code === 'INVALID_ARGUMENTS' && /^配置字段值无效：(.+)$/.exec(error.detail)?.[1];
        if (key && schema.fields.some(f => f.name === key)) { if (!editing) m.step = 2; m.more = true; ctx.failModal({ [`config:${key}`]: '请检查输入值' }, configSelector(`config:${key}`)); }
        else if (error.code === 'INVALID_ARGUMENTS' && error.detail === `应用说明最多 ${MAX_APP_DESC} 字`) { if (!editing) m.step = 1; ctx.failModal({ description: error.detail }, '#f-description'); }
        else if (!editing && error.code === 'INVALID_ARGUMENTS' && error.detail === `服务已存在：${name}`) { m.step = 1; ctx.failModal({ name: '已有同名应用' }); }
        else ctx.failModal({ _: '无法保存，请重试。' }, '#svc-save');
      },
    });
  }
  function ingestModal(m) {
    const title = m.revoke ? '吊销令牌？' : m.reset ? '重置入站令牌？' : '生成入站令牌';
    return {
      title, modalClass: 'modal-sm',
      body: m.reset || m.revoke ? '<p>当前令牌将立即失效。</p>' : '',
      actions: `<button class="btn ${m.revoke ? 'danger-solid' : 'primary'}" id="svc-ingest-ok" data-act="svc-ingest-ok" data-ai-human-only="true"${m.busy ? ' disabled' : ''}>${m.revoke ? '吊销令牌' : m.reset ? '重置入站令牌' : '生成入站令牌'}</button>`,
    };
  }
  async function changeIngestKey(m) {
    const app = m.id;
    await ctx.submit(m, `svc-ingest:${app}`, m.revoke ? 'event.ingest_key_revoke' : 'event.ingest_key_issue', { app }, {
      done(result, current) {
        ctx.refresh('apps');
        if (current && !m.revoke) {
          ctx.openModal({ kind: 'token-once', key: result.token, ingest: true }, { id: 'svc-ingest-issue' });
          ctx.P.modal.clean = '';
          ctx.S.focus = result.token ? '#tok-copy' : '.modal [data-act="modal-close"]';
        } else if (current) ctx.S.focus = '#svc-ingest-issue';
      },
      fail: () => ctx.failModal({ _: m.revoke ? '无法吊销令牌，请重试。' : '无法签发令牌，请重试。' }, '#svc-ingest-ok'),
    });
  }

  function delModal(m) {
    const svc = m.genApp ?? byName(m.id), projects = svc.projects.map(p => esc(ctx.projectOf(p)?.name ?? p));
    return {
      title: `删除 ${svc.name}？`,
      body: `<p>${'它的功能设置和规则会一并删除，凭证和连接器保留。'}</p>${projects.length ? `<p>会从 ${projects.join('、')} 中移除。</p>` : ''}`,
      actions: `<button class="btn danger-solid" id="svc-del-ok" data-act="svc-del-ok" data-id="${esc(m.id)}" ${m.busy ? 'disabled' : ''}>删除</button>`,
    };
  }
  // 删除服务时服务上的规则一并删除，用不了的等待中请求失效：规则和待确认都重读。
  async function remove(name) {
    await ctx.submit(ctx.P.modal, `svc-del:${name}`, 'app.remove', { name }, {
      done(_, current) {
        if (st().sel?.split('|')[0] === name) st().sel = null;
        if (current) ctx.S.focus = '#svc-add';
        ctx.P.projects = ctx.P.projects.map(p => ({ ...p, apps: (p.apps ?? []).filter(s => s !== name) }));
        ctx.refresh('apps', 'connectors', 'credentials', 'browsers');
        ctx.refreshRules();
        ctx.refreshApprovals();
      },
      fail: () => ctx.failModal({ _: '无法删除，请重试。' }, '#svc-del-ok'),
    });
  }


  return {
    views: { apps: view }, keys: { apps: ['apps', 'connectors', 'credentials', 'browsers', 'engines'] },
    modals: { svc: appModal, 'svc-del': delModal, 'svc-ingest': ingestModal, 'peer-subscription': peerSubscriptionModal },
    acts: {
      'svc-detail-tab': el => { st().detailTab = el.dataset.v; ctx.S.focus = `#svc-detail-tab-${el.dataset.v}`; },
      'svc-sel': el => { st().sel = el.dataset.v; },
      'svc-open': el => { ctx.go({ view: 'settings', set: 'apps' }); Object.assign(st(), { sel: el.dataset.v, q: '' }); },
      'svc-add': el => { for (const k of ['apps', 'connectors', 'credentials']) ctx.data(k); ctx.openModal({ kind: 'svc', step: 1, ...connectorDraft(el.dataset?.connector ?? '') }, el); ctx.S.focus = '#f-name'; },
      'svc-add-from-connector': el => { ctx.go({ view: 'settings', set: 'apps' }); ctx.act('svc-add', { dataset: { connector: el.dataset.v } }); },
      'svc-edit': el => {
        const a = byName(el.dataset.v);
        const schema = a.options_schema, fields = schema.fields ?? [];
        const form = Object.fromEntries(fields.filter(f => Object.hasOwn(a.config, f.name)).map(f => [`config:${f.name}`, a.config[f.name]]));
        const more = (schema.auth.mode === 'none' && !fields.some(f => f.required))
          || fields.some(f => !f.required && configured(a.config[f.name]));
        ctx.openModal({ kind: 'svc', id: a.name, connector: a.connector, cred: acceptedCred(schema, a.credential?.id), origDescription: a.builtin ? '' : normDesc(a.description), form: { ...form, name: a.name, ...(a.builtin ? {} : { description: a.description ?? '' }) }, more }, el);
        ctx.S.focus = '.modal select, .modal input:not([readonly]), .modal textarea, .modal button';
      },
      'svc-more': () => { ctx.readModal(); ctx.P.modal.more = !ctx.P.modal.more; ctx.S.focus = '#svc-more'; },
      'svc-step': el => {
        const m = ctx.P.modal;
        if (m.busy) return false;
        ctx.readModal();
        goStep(m, Number(el.dataset.v));
      },
      'svc-next': () => {
        const m = ctx.P.modal;
        ctx.readModal();
        if (m.step === 1 ? validateIdentity(m) : validateOptions(m, schemaOf(m))) goStep(m, m.step + 1);
      },
      'svc-wizard-open': el => {
        const m = ctx.P.modal, name = el.dataset.v;
        m.open = m.open.includes(name) ? m.open.filter(x => x !== name) : [...m.open, name];
      },
      'svc-wizard-toggle': el => {
        const m = ctx.P.modal, name = el.dataset.v;
        m.off = m.off.includes(name) ? m.off.filter(x => x !== name) : [...m.off, name];
      },
      'svc-enable': el => { ctx.S.focus = '#svc-enable'; toggleApp(el.dataset.v); return false; },
      'svc-cmd-open': el => { const open = st().open, v = el.dataset.v; if (open.has(v)) open.delete(v); else open.add(v); },
      'svc-cmd-toggle': el => { const [name, cmd] = el.dataset.v.split('|'); toggle(name, cmd); return false; },
      'peer-discover': el => {
        const a = byName(el.dataset.v);
        ctx.refresh(`peerApp:${el.dataset.v}`, 'eventSubscriptions', ...(a?.projects ?? []).map(pid => `schedules:${pid}`));
        return false;
      },
      'peer-unsubscribe': el => ctx.openModal({ kind: 'peer-subscription', remove: el.dataset.id }, el),
      'peer-subscription-save': () => { savePeerSubscription(ctx.P.modal); return false; },
      'eng-on': el => { const e = ctx.data('engines').value?.find(x => x.id === el.dataset.v); if (e) { ctx.S.focus = `#${el.id}`; engineWrite(e); } return false; },
      'svc-save': () => { save(); return false; },
      'svc-ingest-issue': el => {
        const id = el.dataset.v, reset = byName(id).event_ingest_key_set;
        ctx.openModal({ kind: 'svc-ingest', id, reset }, el);
        if (!reset) { changeIngestKey(ctx.P.modal); return false; }
        ctx.S.focus = '.modal [data-act="modal-close"]';
      },
      'svc-ingest-revoke': el => {
        ctx.openModal({ kind: 'svc-ingest', id: el.dataset.v, revoke: true }, el);
        ctx.S.focus = '.modal [data-act="modal-close"]';
      },
      'svc-ingest-ok': () => { changeIngestKey(ctx.P.modal); return false; },
      'svc-del': el => { ctx.openModal({ kind: 'svc-del', id: el.dataset.v }, el); ctx.S.focus = '#svc-del-ok'; },
      'svc-del-ok': el => { remove(el.dataset.id); return false; },
    },
    onInput(e) {
      if (e.target.id === 'svc-q') { st().q = e.target.value; return true; }
      if (e.target.id === 'app-cq') { st().cq = e.target.value; return true; }
      const m = ctx.P.modal;
      if (e.target.id === 'svc-wizard-q') { m.q = e.target.value; return true; }
      if (e.target.id === 'svc-connector') {
        ctx.readModal();
        const draft = connectorDraft(e.target.value);
        Object.assign(m, { ...draft, form: { ...draft.form, name: m.form.name, description: m.form.description ?? '' }, errs: {} });
        return true;
      }
      if (e.target.id === 'svc-credential') { m.cred = e.target.value || null; delete m.errs.cred; return true; }
      return false;
    },
  };
}
