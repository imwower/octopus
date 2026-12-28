// 设置 · 用户管理与统一预授权选择器（owner 专用）。
// 用到的 cmd：user.list、user.create、user.update、user.reset_password、user.disable、user.enable、rule.grant、rule.revoke、app.list。
import { userAccountError, isOwner, BUILTIN_APP_LABELS } from '../model.js';
import { esc, field, opt, ask } from '../ui.js';

export { BUILTIN_APP_LABELS };

export function appDisplayParts(appOrName) {
  const isObj = appOrName && typeof appOrName === 'object';
  const id = String(isObj ? (appOrName.name ?? appOrName.id ?? '') : (appOrName ?? ''));
  const builtin = BUILTIN_APP_LABELS[id.toLowerCase()];
  if (builtin) return { title: builtin, id, translated: true };
  const rawName = isObj ? String(appOrName.name || appOrName.id || '') : id;
  return { title: rawName, id: rawName === id ? '' : id, translated: false };
}
const isActiveProjectCreateRule = (r, userId, nowMs = Date.now()) => Boolean(
  r
  && r.grantee_type === 'user'
  && r.grantee_id === userId
  && r.cmd === 'project.create'
  && r.scope === 'all'
  && (!r.expires_at || Date.parse(r.expires_at) > nowMs),
);
const activeProjectCreateRulesFor = (rulesList, userId, nowMs = Date.now()) =>
  (rulesList ?? []).filter(r =>
    r
    && r.grantee_type === 'user'
    && r.grantee_id === userId
    && r.cmd === 'project.create'
    && (!r.expires_at || Date.parse(r.expires_at) > nowMs),
  );
const hasActiveProjectCreateRule = (rulesList, userId, nowMs = Date.now()) =>
  (rulesList ?? []).some(r => isActiveProjectCreateRule(r, userId, nowMs));
export const FORBIDDEN_PREGRANT_APPS = new Set([
  'daemon', 'credential', 'user', 'rule', 'approval',
  'account', 'app', 'connector', 'role',
  'system', 'node', 'token', 'provider', 'target', 'grant_token',
]);

export const BUILTIN_TOOL_APPS = [
  { name: 'artifact', builtin: true, enabled: true, profile: 'both' },
  { name: 'ui', builtin: true, enabled: true, profile: 'both' },
  { name: 'canvas', builtin: true, enabled: true, profile: 'both' },
  { name: 'fs', builtin: true, enabled: true, profile: 'both' },
  { name: 'shell', builtin: true, enabled: true, profile: 'write-only' },
  { name: 'browser', builtin: true, enabled: true, profile: 'both' },
  { name: 'fetch', builtin: true, enabled: true, profile: 'read-only' },
];

export const OPERATIONAL_GRANT_APPS = [
  { name: 'schedules', builtin: true, enabled: true, profile: 'both', scopes: ['all', 'project'] },
  { name: 'desktop', builtin: true, enabled: true, profile: 'write-only', scopes: ['all', 'project'] },
  { name: 'event', builtin: true, enabled: true, profile: 'write-only', scopes: ['all', 'project'] },
  { name: 'log', builtin: true, enabled: true, profile: 'read-only', scopes: ['all', 'project'] },
  { name: 'peer', builtin: true, enabled: true, profile: 'write-only', scopes: ['all', 'project'] },
  { name: 'browsers', builtin: true, enabled: true, profile: 'both', scopes: ['all'] },
];

export function withOperationalApps(apps = [], scope = 'all') {
  const effScope = scope === 'project' ? 'project' : 'all';
  const base = Array.isArray(apps) ? [...apps] : [];
  const seen = new Set(base.map(a => String(a?.name ?? '').toLowerCase()));
  for (const op of OPERATIONAL_GRANT_APPS) {
    if (!op.scopes.includes(effScope)) continue;
    if (seen.has(op.name)) continue;
    seen.add(op.name);
    base.push({ name: op.name, builtin: true, enabled: true, profile: op.profile });
  }
  return base;
}

const OWNER_ONLY_MIXED_CMDS = new Set([
  'event.ingest_key_create', 'event.ingest_key_list', 'event.ingest_key_revoke',
  'browsers.clear_profile', 'browsers.engine_update', 'browsers.engine_install',
  'ui.capability_revoke', 'ui.capabilities_list',
]);

export function inferAppFromCmd(cmd, app = null) {
  if (app && typeof app === 'string') {
    const trimmed = app.trim();
    if (trimmed) return trimmed.toLowerCase() === 'schedule' ? 'schedules' : trimmed;
  }
  const c = String(cmd ?? '').trim();
  if (!c || c === 'project.create' || c === 'channel.create') return null;
  if (c.startsWith('schedule.')) return 'schedules';
  if (c.startsWith('shell.') || c.startsWith('conn.')) return 'shell';
  const prefix = c.split('.')[0].toLowerCase();
  if (!prefix || prefix === 'project' || prefix === 'channel') return null;
  return prefix;
}

export function isGrantableCommandClient(cmd, app = null) {
  const c = String(cmd ?? '').trim();
  if (!c) return false;
  if (c === 'project.create' || c === 'channel.create') return true;
  if (OWNER_ONLY_MIXED_CMDS.has(c)) return false;
  const appLower = String(app ?? '').trim().toLowerCase();
  if (appLower && (FORBIDDEN_PREGRANT_APPS.has(appLower) || FORBIDDEN_PREGRANT_APPS.has(appLower.split('.')[0]))) {
    return false;
  }
  if (c === '*' || c === '*:read') return Boolean(appLower);
  const prefix = c.split('.')[0].toLowerCase();
  if (FORBIDDEN_PREGRANT_APPS.has(prefix)) return false;
  if (prefix === 'project' || prefix === 'channel') return false;
  if (prefix === 'peer' && c !== 'peer.delegate') return false;
  return true;
}

export function memberRequestableCapabilities(project, channel = null) {
  const projOff = new Set(project?.disabled_apps ?? []);
  const chOverrides = channel?.apps ?? {};
  const isEnabled = name => (Object.hasOwn(chOverrides, name) ? chOverrides[name] !== false : !projOff.has(name));
  const out = [];
  const seen = new Set();
  const pushApp = item => {
    const lower = String(item.name ?? '').toLowerCase();
    if (!lower || seen.has(lower) || !isGrantableApp(item)) return;
    seen.add(lower);
    out.push(item);
  };
  for (const b of BUILTIN_TOOL_APPS) {
    if (isEnabled(b.name)) pushApp(b);
  }
  for (const op of OPERATIONAL_GRANT_APPS) {
    pushApp({ name: op.name, builtin: true, enabled: true, profile: op.profile, globalOnly: !op.scopes.includes('project') });
  }
  for (const name of project?.apps ?? []) {
    if (isEnabled(name)) pushApp({ name, builtin: false, enabled: true });
  }
  return out;
}

export function isGrantableApp(app) {
  if (!app || app.enabled === false || app.kind === 'node') return false;
  if (app.grantable === false) return false;
  const lower = String(app.name ?? '').toLowerCase();
  const prefix = lower.split('.')[0];
  if (FORBIDDEN_PREGRANT_APPS.has(lower) || FORBIDDEN_PREGRANT_APPS.has(prefix)) return false;
  if (app.connector && FORBIDDEN_PREGRANT_APPS.has(String(app.connector).toLowerCase())) return false;
  if (Array.isArray(app.cmds) && app.cmds.length > 0 && grantableAppCmds(app).length === 0) return false;
  return true;
}

export function grantableAppCmds(app) {
  const cmds = Array.isArray(app?.cmds) ? app.cmds : [];
  return cmds.filter(c => c
    && c.owner_only !== true
    && c.ownerOnly !== true
    && c.user_only !== true
    && c.userOnly !== true
    && c.grantable !== false
    && c.supported !== false
    && c.enabled !== false);
}

export function appGrantProfile(app) {
  const cmds = grantableAppCmds(app);
  const withFlag = cmds.filter(c =>
    typeof c.read_only === 'boolean'
    || typeof c.readOnly === 'boolean'
    || typeof c.side_effect === 'string'
    || typeof c.sideEffect === 'string');
  if (withFlag.length) {
    let hasRead = false;
    let hasWrite = false;
    for (const c of withFlag) {
      const isRead = typeof c.read_only === 'boolean'
        ? c.read_only
        : typeof c.readOnly === 'boolean'
          ? c.readOnly
          : (c.side_effect ?? c.sideEffect) === 'read';
      if (isRead) hasRead = true;
      else hasWrite = true;
    }
    if (hasRead && hasWrite) return 'both';
    if (hasRead) return 'read-only';
    return 'write-only';
  }
  if (app?.profile === 'read-only' || app?.profile === 'write-only' || app?.profile === 'both') return app.profile;
  const name = String(app?.name ?? '').toLowerCase();
  if (name === 'shell' || name === 'desktop' || name === 'event' || name === 'peer') return 'write-only';
  if (name === 'fetch' || name === 'log') return 'read-only';
  return 'both';
}

export function classifyApp(app) {
  const profile = appGrantProfile(app);
  return {
    profile,
    hasRead: profile === 'both' || profile === 'read-only',
    hasWrite: profile === 'both' || profile === 'write-only',
  };
}

export const PREGRANT_PRESETS = ['approval', 'readonly', 'collab', 'full'];

const PRESET_LABELS = {
  approval: '按需审批',
  readonly: '仅查看',
  collab: '协作编辑',
  full: '全部放行',
  custom: '自定义',
};

export function pregrantPresetLabel(preset) {
  return PRESET_LABELS[preset] ?? PRESET_LABELS.custom;
}

function normalizeAppMode(app, mode) {
  const { hasRead, hasWrite } = classifyApp(app);
  if (mode === 'all') return hasWrite ? 'all' : hasRead ? 'read' : 'off';
  if (mode === 'read') return hasRead ? 'read' : 'off';
  return 'off';
}

export function createPregrantState(open = false) {
  return { open: Boolean(open), apps: {}, special: { 'channel.create': false }, dynamicFull: false, dynamicRead: false };
}

export function presetStateFor(preset, apps = []) {
  const enabledApps = (apps ?? []).filter(isGrantableApp);
  const nextApps = {};
  for (const app of enabledApps) {
    const { hasRead, hasWrite } = classifyApp(app);
    const nameLower = String(app.name ?? '').toLowerCase();
    const isHighRisk = nameLower === 'shell' || nameLower === 'desktop' || nameLower === 'peer' || nameLower === 'browsers';
    if (preset === 'approval') nextApps[app.name] = 'off';
    else if (preset === 'readonly') nextApps[app.name] = hasRead ? 'read' : 'off';
    else if (preset === 'collab') nextApps[app.name] = isHighRisk ? 'off' : hasWrite ? 'all' : hasRead ? 'read' : 'off';
    else if (preset === 'full') nextApps[app.name] = hasWrite ? 'all' : hasRead ? 'read' : 'off';
    else nextApps[app.name] = 'off';
  }
  return {
    apps: nextApps,
    special: { 'channel.create': preset === 'full' },
    dynamicFull: preset === 'full',
    dynamicRead: false,
  };
}

export function detectPregrantPreset(state, apps = [], _scope = 'all') {
  const enabledApps = (apps ?? []).filter(isGrantableApp);
  const allowed = new Set(enabledApps.map(a => a.name));
  for (const [name, mode] of Object.entries(state?.apps ?? {})) {
    if ((mode === 'read' || mode === 'all') && !allowed.has(name)) return 'custom';
  }
  const chCreate = Boolean(state?.special?.['channel.create']);
  if (state?.dynamicFull) {
    if (!chCreate) return 'custom';
    const fullTarget = presetStateFor('full', enabledApps);
    const same = enabledApps.every(app => normalizeAppMode(app, state?.apps?.[app.name]) === fullTarget.apps[app.name]);
    return same ? 'full' : 'custom';
  }
  if (state?.dynamicRead) {
    if (chCreate) return 'custom';
    const readTarget = presetStateFor('readonly', enabledApps);
    const same = enabledApps.every(app => normalizeAppMode(app, state?.apps?.[app.name]) === readTarget.apps[app.name]);
    return same ? 'readonly' : 'custom';
  }
  for (const preset of PREGRANT_PRESETS) {
    const target = presetStateFor(preset, enabledApps);
    if (chCreate !== target.special['channel.create']) continue;
    let same = true;
    for (const app of enabledApps) {
      if (normalizeAppMode(app, state?.apps?.[app.name]) !== target.apps[app.name]) {
        same = false;
        break;
      }
    }
    if (same) return preset;
  }
  return 'custom';
}

export function pregrantCount(pg, apps) {
  if (!pg) return 0;
  let n = pg.special?.['channel.create'] ? 1 : 0;
  if (Array.isArray(apps)) {
    const grantable = apps.filter(isGrantableApp);
    for (const app of grantable) {
      const m = normalizeAppMode(app, pg.apps?.[app.name]);
      if (m === 'read' || m === 'all') n += 1;
    }
    if (!grantable.length && (pg.dynamicFull || pg.dynamicRead)) n += 1;
  } else if ((pg.dynamicFull || pg.dynamicRead) && !Object.keys(pg.apps ?? {}).length) {
    n += 1;
  } else {
    for (const v of Object.values(pg.apps ?? {})) {
      if (v === 'read' || v === 'all') n += 1;
    }
  }
  return n;
}

export function collectPregrants(pg, scopeOrOpts = 'all', project = null, apps = null) {
  if (!pg) return [];
  let scope = scopeOrOpts;
  let proj = project;
  let appList = apps;
  if (scopeOrOpts && typeof scopeOrOpts === 'object') {
    scope = scopeOrOpts.scope ?? (scopeOrOpts.mode === 'channel' ? 'project' : 'all');
    proj = scopeOrOpts.project ?? null;
    appList = scopeOrOpts.apps ?? null;
  }
  const effScope = scope === 'project' ? 'project' : 'all';
  const projectPart = effScope === 'project' && proj ? { project: proj } : {};
  const out = [];
  if (pg.special?.['channel.create']) {
    out.push({ scope: effScope, ...projectPart, cmd: 'channel.create' });
  }
  if (pg.dynamicFull) {
    out.push({ scope: effScope, ...projectPart, app: '*', cmd: '*' });
    return out;
  }
  if (pg.dynamicRead) {
    out.push({ scope: effScope, ...projectPart, app: '*', cmd: '*:read' });
  }
  const appMap = Array.isArray(appList)
    ? new Map(appList.filter(isGrantableApp).map(a => [a.name, a]))
    : null;
  const entries = appMap
    ? [...appMap.entries()].map(([name, app]) => [name, normalizeAppMode(app, pg.apps?.[name])])
    : Object.entries(pg.apps ?? {});
  for (const [appName, mode] of entries) {
    if (mode === 'all') out.push({ scope: effScope, ...projectPart, app: appName, cmd: '*' });
    else if (mode === 'read' && !pg.dynamicRead) out.push({ scope: effScope, ...projectPart, app: appName, cmd: '*:read' });
  }
  return out;
}

function normalizeRuleAppKey(app, appMap = null, targetId = null) {
  if (!app || typeof app !== 'string') return '';
  const trimmed = app.trim();
  if (trimmed.toLowerCase() === 'schedule') {
    // 无 target_id 的历史 app='schedule' 归属内置定时任务 schedules；带 app:schedule 的归属同名自定义应用。
    if (!targetId) return 'schedules';
    return appMap?.has(trimmed) ? trimmed : 'schedules';
  }
  return trimmed;
}

function isWholeAppRuleTarget(r, normApp) {
  if (!r.target_id) return true;
  return Boolean(normApp && r.target_id === `app:${normApp}`);
}

function activeScopedRules(rules, scope, project, nowMs = Date.now()) {
  const effScope = scope === 'project' ? 'project' : 'all';
  return (rules ?? []).filter(r =>
    r
    && (!r.expires_at || Date.parse(r.expires_at) > nowMs)
    && r.scope === effScope
    && (effScope === 'all' || !project || r.project === project)
    && !(r.cmd === 'project.create' && (!r.app || r.app === 'project')),
  );
}

export function stateFromRules(rules, apps = [], scope = 'all', project = null, nowMs = Date.now()) {
  const enabledApps = (apps ?? []).filter(isGrantableApp);
  const appMap = new Map(enabledApps.map(a => [a.name, a]));
  const state = createPregrantState(false);
  for (const app of enabledApps) state.apps[app.name] = 'off';
  const extraRules = [];
  for (const r of activeScopedRules(rules, scope, project, nowMs)) {
    if (!r.target_id && (!r.app || r.app === 'channel') && r.cmd === 'channel.create') {
      state.special['channel.create'] = true;
      continue;
    }
    if (!r.target_id && r.app === '*' && r.cmd === '*') {
      state.dynamicFull = true;
      state.dynamicRead = false;
      for (const app of enabledApps) {
        const { hasRead, hasWrite } = classifyApp(app);
        state.apps[app.name] = hasWrite ? 'all' : hasRead ? 'read' : 'off';
      }
      continue;
    }
    if (!r.target_id && r.app === '*' && r.cmd === '*:read') {
      if (!state.dynamicFull) {
        state.dynamicRead = true;
        for (const app of enabledApps) {
          const { hasRead } = classifyApp(app);
          if (state.apps[app.name] !== 'all' && hasRead) state.apps[app.name] = 'read';
        }
      }
      continue;
    }
    const normApp = normalizeRuleAppKey(r.app, appMap, r.target_id);
    if (isWholeAppRuleTarget(r, normApp) && normApp && appMap.has(normApp) && (r.cmd === '*' || r.cmd === '*:read')) {
      const app = appMap.get(normApp);
      const { hasRead, hasWrite } = classifyApp(app);
      if (r.cmd === '*') {
        state.apps[normApp] = hasWrite ? 'all' : hasRead ? 'read' : 'off';
      } else if (r.cmd === '*:read' && state.apps[normApp] !== 'all' && hasRead) {
        state.apps[normApp] = 'read';
      }
      continue;
    }
    extraRules.push(r);
  }
  return { state, extraRules };
}

export function diffPregrantRules(initialRules, nextState, apps = [], scope = 'all', project = null, nowMs = Date.now()) {
  const enabledApps = (apps ?? []).filter(isGrantableApp);
  const appMap = new Map(enabledApps.map(a => [a.name, a]));
  const effScope = scope === 'project' ? 'project' : 'all';
  const projectPart = effScope === 'project' && project ? { project } : {};
  const channelRules = [];
  const dynamicFullRules = [];
  const dynamicReadRules = [];
  const appRules = new Map();
  for (const r of activeScopedRules(initialRules, effScope, project, nowMs)) {
    if (!r.target_id && (!r.app || r.app === 'channel') && r.cmd === 'channel.create') {
      channelRules.push(r);
    } else if (!r.target_id && r.app === '*' && r.cmd === '*') {
      dynamicFullRules.push(r);
    } else if (!r.target_id && r.app === '*' && r.cmd === '*:read') {
      dynamicReadRules.push(r);
    } else {
      const normApp = normalizeRuleAppKey(r.app, appMap, r.target_id);
      if (isWholeAppRuleTarget(r, normApp) && normApp && appMap.has(normApp) && (r.cmd === '*' || r.cmd === '*:read')) {
        const list = appRules.get(normApp) ?? [];
        list.push(r);
        appRules.set(normApp, list);
      }
    }
  }
  const toGrant = [];
  const toRevoke = [];
  const wantChannel = Boolean(nextState?.special?.['channel.create']);
  if (wantChannel && !channelRules.length) {
    toGrant.push({ scope: effScope, ...projectPart, cmd: 'channel.create' });
  } else if (!wantChannel && channelRules.length) {
    toRevoke.push(...channelRules.map(r => r.id));
  }
  const wantDynamicFull = Boolean(nextState?.dynamicFull);
  if (wantDynamicFull) {
    if (!dynamicFullRules.length) {
      toGrant.push({ scope: effScope, ...projectPart, app: '*', cmd: '*' });
    }
    if (dynamicReadRules.length) {
      toRevoke.push(...dynamicReadRules.map(r => r.id));
    }
    for (const existing of appRules.values()) {
      toRevoke.push(...existing.map(r => r.id));
    }
    return { toGrant, toRevoke };
  }
  if (dynamicFullRules.length) {
    toRevoke.push(...dynamicFullRules.map(r => r.id));
  }
  const wantDynamicRead = Boolean(nextState?.dynamicRead);
  if (wantDynamicRead) {
    if (!dynamicReadRules.length) {
      toGrant.push({ scope: effScope, ...projectPart, app: '*', cmd: '*:read' });
    }
    for (const app of enabledApps) {
      const desiredMode = normalizeAppMode(app, nextState?.apps?.[app.name]);
      const existing = appRules.get(app.name) ?? [];
      if (desiredMode === 'all') {
        const hasAll = existing.some(r => r.cmd === '*');
        for (const r of existing) {
          if (r.cmd === '*:read') toRevoke.push(r.id);
        }
        if (!hasAll) toGrant.push({ scope: effScope, ...projectPart, app: app.name, cmd: '*' });
      } else {
        toRevoke.push(...existing.map(r => r.id));
      }
    }
    return { toGrant, toRevoke };
  }
  if (dynamicReadRules.length) {
    toRevoke.push(...dynamicReadRules.map(r => r.id));
  }
  for (const app of enabledApps) {
    const desiredMode = normalizeAppMode(app, nextState?.apps?.[app.name]);
    const desiredCmd = desiredMode === 'all' ? '*' : desiredMode === 'read' ? '*:read' : null;
    const existing = appRules.get(app.name) ?? [];
    if (!desiredCmd) {
      toRevoke.push(...existing.map(r => r.id));
      continue;
    }
    const { hasWrite } = classifyApp(app);
    const hasMatch = existing.some(r => r.cmd === desiredCmd || (!hasWrite && desiredCmd === '*:read' && r.cmd === '*'));
    if (desiredCmd === '*:read') {
      for (const r of existing) {
        if (r.cmd === '*' && hasWrite) toRevoke.push(r.id);
      }
    } else if (desiredCmd === '*') {
      for (const r of existing) {
        if (r.cmd === '*:read' && !hasMatch) toRevoke.push(r.id);
      }
    }
    if (!hasMatch) {
      toGrant.push({ scope: effScope, ...projectPart, app: app.name, cmd: desiredCmd });
    }
  }
  return { toGrant, toRevoke };
}

export function applyPregrantAction(pg, kind, { preset, app, key, v, apps } = {}) {
  if (!pg) return false;
  if (kind === 'toggle') {
    pg.open = !pg.open;
    return true;
  }
  if (kind === 'preset') {
    const next = presetStateFor(preset ?? v, apps);
    pg.apps = next.apps;
    pg.special = next.special;
    pg.dynamicFull = Boolean(next.dynamicFull);
    pg.dynamicRead = Boolean(next.dynamicRead);
    return true;
  }
  if (kind === 'app' && app) {
    const nextMode = v === 'read' || v === 'all' ? v : 'off';
    const prevMode = pg.apps?.[app] ?? 'off';
    if (prevMode === nextMode && !pg.dynamicFull && !pg.dynamicRead) return false;
    pg.apps = { ...(pg.apps ?? {}), [app]: nextMode };
    pg.dynamicFull = false;
    pg.dynamicRead = false;
    return true;
  }
  if (kind === 'special') {
    const k = key ?? 'channel.create';
    const nextOn = v === 'on' || v === true;
    const prevOn = Boolean(pg.special?.[k]);
    if (prevOn === nextOn) return false;
    pg.special = { ...(pg.special ?? {}), [k]: nextOn };
    return true;
  }
  return false;
}

export function renderPregrantPicker(pg, { prefix, label = '', apps = [], scope = 'all', disabled = false } = {}) {
  const dis = disabled ? ' disabled' : '';
  const enabledApps = (apps ?? []).filter(isGrantableApp);
  const effScope = scope === 'project' ? 'project' : 'all';
  const activePreset = detectPregrantPreset(pg, enabledApps, effScope);
  const count = pregrantCount(pg, enabledApps);
  const isOpen = Boolean(pg?.open);
  const presetCards = [
    ['approval', '按需审批', '每次使用工具前发给你确认', true],
    ['readonly', '仅查看', '自动放行查看类工具，修改/执行仍需审批', false],
    ['collab', '协作编辑', '放行日常读写工具，命令行等高危操作仍需审批', false],
    ['full', '全部放行', effScope === 'project' ? '本项目所有工具与创建频道均直接放行' : '所有工具与创建频道均直接放行', false],
  ].map(([id, name, desc, isDefault]) => {
    const active = activePreset === id;
    return `<button type="button" class="pg-preset${active ? ' is-active' : ''}" id="${esc(prefix)}-preset-${id}" role="radio" aria-checked="${active}" data-act="${esc(prefix)}-preset" data-v="${id}" data-ai-id="${esc(prefix)}.preset.${id}" data-ai-safe-click="select_option"${dis}>
      <span class="pg-preset-top"><span class="pg-radio" aria-hidden="true"></span><span class="pg-preset-title">${name}</span>${isDefault ? '<span class="tag pg-default-tag">默认</span>' : ''}</span>
      <span class="pg-preset-desc">${desc}</span>
    </button>`;
  }).join('');
  const badgeHtml = activePreset === 'custom'
    ? `<span class="tag pg-custom-pill">自定义 · 已开 ${count} 项</span>`
    : count > 0
      ? `<span class="muted small pg-custom-count">已开 ${count} 项</span>`
      : '';
  const chOn = Boolean(pg?.special?.['channel.create']) ? 'on' : 'off';
  const appCells = enabledApps.map(app => {
    const { hasRead, hasWrite } = classifyApp(app);
    const mode = normalizeAppMode(app, pg?.apps?.[app.name]);
    const parts = appDisplayParts(app);
    const nameHtml = parts.translated
      ? `<span class="pg-cell-name">${parts.title}</span>`
      : `<span class="pg-cell-name" translate="no">${esc(parts.title)}</span>`;
    const opts = [
      opt('off', '需审批', mode),
      ...(hasRead ? [opt('read', '仅查看', mode)] : []),
      ...(hasWrite ? [opt('all', '全部', mode)] : []),
    ].join('');
    return `<label class="pg-cell" title="${esc(app.name)}">${nameHtml}<select class="sel pg-cell-sel is-${mode}" id="${esc(prefix)}-app-${esc(app.name)}" data-pg-select="${esc(prefix)}" data-pg-app="${esc(app.name)}" data-ai-id="${esc(prefix)}.app.${esc(app.name)}"${dis}>${opts}</select></label>`;
  });
  const channelCell = `<label class="pg-cell pg-cell-special"><span class="pg-cell-name">${effScope === 'project' ? '允许在本项目创建频道' : '允许创建频道'}</span><select class="sel pg-cell-sel ${chOn === 'on' ? 'is-all' : 'is-off'}" id="${esc(prefix)}-special-channel-create" data-pg-select="${esc(prefix)}" data-pg-special="channel.create" data-ai-id="${esc(prefix)}.special.channel_create"${dis}>${opt('off', '需审批', chOn)}${opt('on', '开启', chOn)}</select></label>`;
  const gridHtml = isOpen
    ? `<div class="pg-custom-grid" id="${esc(prefix)}-grid">${appCells.join('')}${channelCell}</div>`
    : '';
  const headHtml = label ? `<div class="pg-picker-head"><span class="pg-picker-title">${label}</span></div>` : '';
  return `<div class="pg-picker">
    ${headHtml}
    <div class="pg-presets" role="radiogroup"${label ? ` aria-label="${label}"` : ''}>${presetCards}</div>
    <div class="pg-custom-box${isOpen ? ' is-open' : ''}">
      <button type="button" class="pg-custom-toggle" id="${esc(prefix)}-toggle" data-act="${esc(prefix)}-toggle" data-ai-id="${esc(prefix)}.toggle" data-ai-safe-click="expand" aria-expanded="${isOpen}"${dis}><span class="pg-chevron" aria-hidden="true">${isOpen ? '▾' : '▸'}</span><span class="pg-custom-label">自定义单项权限</span>${badgeHtml}</button>
      ${gridHtml}
    </div>
  </div>`;
}

export function renderGrantSummaryRow(r, { projectName, time, canRevoke = false, busy = false, revokeAct = 'user-grant-revoke', revokeAiPrefix = 'modal.user_detail.revoke', showScope = true } = {}) {
  const scope = r.scope === 'all' ? '所有项目' : `<span translate="no">${esc(projectName(r.project))}</span>`;
  let target;
  if ((!r.app || r.app === 'channel') && r.cmd === 'channel.create') {
    target = r.scope === 'project' ? '允许在本项目创建频道' : '允许创建频道';
  } else if ((!r.app || r.app === 'project') && r.cmd === 'project.create') {
    target = '允许创建项目';
  } else if (r.app === '*') {
    const cmdHtml = r.cmd === '*:read'
      ? '<span class="tag">仅查看</span>'
      : r.cmd === '*'
        ? '<span class="tag">全部</span>'
        : `<code translate="no">${esc(r.cmd)}</code>`;
    target = `<span>${BUILTIN_APP_LABELS['*']}</span> · ${cmdHtml}`;
  } else if (r.app) {
    const parts = appDisplayParts(r.app);
    const appHtml = parts.translated
      ? `<span>${parts.title}</span> <code class="muted small" translate="no">${esc(parts.id)}</code>`
      : `<code translate="no">${esc(r.app)}</code>`;
    const cmdHtml = r.cmd === '*:read'
      ? '<span class="tag">仅查看</span>'
      : r.cmd === '*'
        ? '<span class="tag">全部</span>'
        : `<code translate="no">${esc(r.cmd)}</code>`;
    target = `${appHtml} · ${cmdHtml}`;
  } else {
    target = `<code translate="no">${esc(r.cmd)}</code>`;
  }
  const source = r.source === 'pregrant' ? '预授权' : '审批授权';
  const exp = r.expires_at ? `<span class="muted small">有效期至 ${time(r.expires_at)}</span>` : '';
  const meta = [showScope ? scope : '', source, exp].filter(Boolean).join(' · ');
  return `<li class="grant-row"><div class="item-row">
    <span class="item-main"><span class="grant-cmd">${target}</span><span class="muted small">${meta}</span></span>
    ${canRevoke ? `<button type="button" class="btn sm danger" data-act="${esc(revokeAct)}" data-id="${r.id}" data-ai-id="${esc(revokeAiPrefix)}.${r.id}" data-ai-human-only="true"${busy ? ' disabled' : ''}>撤销</button>` : ''}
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
            <span class="tag">${u.role === 'owner' ? '所有者' : '成员'}</span>
            ${disabled ? '<span class="tag warn">已禁用</span>' : ''}
            ${u.has_password === false ? '<span class="tag">无 Web 密码</span>' : ''}
            ${grantCount ? `<span class="muted small">${grantCount} 条授权</span>` : ''}
          </span>
        </span>
        <div class="item-actions">
          <button type="button" class="btn sm" id="user-detail-${esc(u.id)}" data-act="user-detail" data-id="${esc(u.id)}" data-ai-id="settings.users.detail.${esc(u.id)}" data-ai-safe-click="view_detail"${busy ? ' disabled' : ''}>详情 / 授权</button>
          <button type="button" class="btn sm" id="user-reset-${esc(u.id)}" data-act="user-reset-pw" data-id="${esc(u.id)}" data-ai-id="settings.users.reset_pw.${esc(u.id)}" data-ai-human-only="true"${busy ? ' disabled' : ''}>重置密码</button>
          ${disabled
            ? `<button type="button" class="btn sm" id="user-toggle-${esc(u.id)}" data-act="user-enable" data-id="${esc(u.id)}" data-ai-id="settings.users.enable.${esc(u.id)}" data-ai-human-only="true"${busy ? ' disabled' : ''}>启用</button>`
            : `<button type="button" class="btn sm danger" id="user-toggle-${esc(u.id)}" data-act="user-disable" data-id="${esc(u.id)}" data-ai-id="settings.users.disable.${esc(u.id)}" data-ai-human-only="true"${busy || isSelf || lastOwner ? ' disabled' : ''}>禁用</button>`}
        </div>
      </div>
      ${asking ? ask('禁用后将立即吊销该用户的登录会话与连接。', 'user-disable-ok', u.id, '禁用') : ''}
    </li>`;
  }

  function usersView() {
    if (!isOwner(ctx.P)) return '<div class="head"><h1 data-pl>用户</h1></div><div class="scroll"><div class="pad"><div class="card-empty"><span>仅所有者可管理用户</span></div></div></div>';
    const S = st();
    const got = ctx.need('users');
    const head = '<div class="head"><h1 data-pl>用户</h1><button class="btn primary sm" id="user-add-btn" data-act="user-add" data-ai-id="settings.users.add" data-ai-safe-click="open_form">开通账号</button></div>';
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

  function renderSystemPerms({ prefix, aiPrefix = 'modal.user', isOwnerChecked, allowCreateProject, busy = false, ownerDisabled = false, ownerLockReason = '' }) {
    const createProjRow = isOwnerChecked
      ? ''
      : `<label class="user-perm-row${busy ? ' is-disabled' : ''}">
          <input type="checkbox" id="f-${prefix}AllowCreateProject" data-act="${prefix}-toggle-create-project" data-ai-id="${esc(aiPrefix)}.allow_create_project"${allowCreateProject ? ' checked' : ''}${busy ? ' disabled' : ''}>
          <span class="user-perm-copy">
            <span class="user-perm-title">允许自己创建项目</span>
            <span class="muted small user-perm-desc">可自行新建项目并管理其中的频道与成员，无法访问系统设置或他人项目</span>
          </span>
        </label>`;
    const ownerDis = busy || ownerDisabled;
    const ownerRow = `<label class="user-perm-row${ownerDis ? ' is-disabled' : ''}">
      <input type="checkbox" id="f-${prefix}IsOwner" data-act="${prefix}-toggle-owner" data-ai-id="${esc(aiPrefix)}.is_owner" data-ai-human-only="true"${isOwnerChecked ? ' checked' : ''}${ownerDis ? ' disabled' : ''}>
      <span class="user-perm-copy">
        <span class="user-perm-title">设为系统所有者</span>
        <span class="muted small user-perm-desc">拥有整台 Octopus 全部管理权（用户、凭证、模型、应用与所有项目）</span>
        ${ownerLockReason ? `<span class="muted small user-perm-lock">${ownerLockReason}</span>` : ''}
      </span>
    </label>`;
    return `<fieldset class="field user-perms">
      <legend>系统权限</legend>
      <p class="muted small user-perms-hint">默认不勾选：仅访问被拉入的频道</p>
      <div class="user-perm-list">${createProjRow}${ownerRow}</div>
    </fieldset>`;
  }

  // ---------- 开通账号弹窗 ----------
  function createModal(m) {
    const isOwnerChecked = Boolean(m.isOwner);
    const allowCreateProject = !isOwnerChecked && Boolean(m.allowCreateProject);
    const apps = withOperationalApps(ctx.data('apps').value ?? [], 'all');
    const pregrantHtml = isOwnerChecked
      ? '<p class="muted small user-owner-note">所有者默认拥有全部系统权限，无需单独预授权</p>'
      : renderPregrantPicker(m.pg, { prefix: 'ucpg', label: '默认工具权限', apps, scope: 'all', disabled: m.busy });
    const body = field('uAccount', '账号', { req: true, hint: '例如 alice', disabled: m.busy, aiId: 'modal.user.account' }, m)
      + field('uDisplayName', '显示名', { req: true, disabled: m.busy, aiId: 'modal.user.display_name' }, m)
      + field('uPassword', '初始密码', { type: 'password', secret: true, ac: 'new-password', hint: '留空则暂不设密码，稍后可重置', disabled: m.busy, aiId: 'modal.user.password' }, m)
      + renderSystemPerms({ prefix: 'uc', aiPrefix: 'modal.user', isOwnerChecked, allowCreateProject, busy: m.busy })
      + pregrantHtml;
    return {
      title: '开通账号',
      modalClass: 'modal-md',
      fixed: true,
      body,
      actions: `<button class="btn primary" data-act="user-create-ok" data-ai-id="modal.user.create_submit" data-ai-human-only="true"${m.busy ? ' disabled' : ''}>开通</button>`,
    };
  }

  async function submitCreate() {
    const m = ctx.P.modal;
    if (!m || m.kind !== 'user-create' || m.busy) return;
    ctx.readModal();
    const account = (m.form.uAccount ?? '').trim().toLowerCase();
    const display_name = (m.form.uDisplayName ?? '').trim();
    const isOwnerChecked = Boolean(m.isOwner);
    const role = isOwnerChecked ? 'owner' : 'member';
    const password = m.form.uPassword ?? '';
    const errs = {};
    const accErr = userAccountError(account);
    if (accErr) errs.uAccount = accErr;
    if (!display_name) errs.uDisplayName = '请填写显示名';
    if (password && password === 'admin') errs.uPassword = '不能用默认密码';
    if (Object.keys(errs).length) { ctx.failModal(errs); ctx.render(); return; }
    const apps = withOperationalApps(ctx.data('apps').value ?? [], 'all');
    const pregrants = role === 'member' ? collectPregrants(m.pg, 'all', null, apps) : [];
    if (role === 'member' && m.allowCreateProject && !pregrants.some(g => g.cmd === 'project.create' && g.scope === 'all')) {
      pregrants.unshift({ app: 'project', cmd: 'project.create', scope: 'all' });
    }
    const args = {
      account,
      display_name,
      role,
      ...(password ? { password } : {}),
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
        + field('uResetPw', '新密码', { req: true, type: 'password', secret: true, ac: 'new-password', aiId: 'modal.user_reset.password' }, m)
        + field('uResetPwConfirm', '确认新密码', { req: true, type: 'password', secret: true, ac: 'new-password', aiId: 'modal.user_reset.password_confirm' }, m),
      actions: `<button class="btn primary" data-act="user-reset-pw-ok" data-ai-id="modal.user_reset.submit" data-ai-human-only="true"${m.busy ? ' disabled' : ''}>重置</button>`,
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
  function userActiveRules(u, nowMs = Date.now()) {
    const raw = Array.isArray(ctx.P.rules)
      ? ctx.P.rules.filter(r => r.grantee_type === 'user' && r.grantee_id === u.id)
      : (u.grants ?? []);
    return raw.filter(r => r && (!r.expires_at || Date.parse(r.expires_at) > nowMs));
  }

  function detailModal(m) {
    const u = users().find(x => x.id === m.uid);
    if (!u) return { title: '用户详情', modalClass: 'modal-md', body: '<p class="muted">用户不存在</p>', actions: '' };
    const isSelf = ctx.P.me?.id === u.id;
    const lastOwner = u.role === 'owner' && u.status === 'active' && activeOwnerCount() <= 1;
    const ownerLocked = u.role === 'owner' && (isSelf || lastOwner);
    const ownerLockReason = !ownerLocked
      ? ''
      : lastOwner
        ? '不能取消系统最后一个活跃所有者的管理权'
        : '不能取消当前登录账号的所有者权限';
    const isOwnerChecked = m.isOwner === undefined ? u.role === 'owner' : Boolean(m.isOwner);
    const apps = withOperationalApps(ctx.data('apps').value ?? [], 'all');
    const nowMs = Date.now();
    const rulesSource = userActiveRules(u, nowMs);
    if (!m.allowCreateProjectTouched) m.allowCreateProject = hasActiveProjectCreateRule(rulesSource, u.id, nowMs);
    const allowCreateProject = !isOwnerChecked && Boolean(m.allowCreateProject);
    const hydrated = stateFromRules(rulesSource, apps, 'all', null, nowMs);
    if (!m.pgTouched) {
      const open = m.pgOpenTouched ? Boolean(m.pg?.open) : detectPregrantPreset(hydrated.state, apps, 'all') === 'custom';
      m.pg = { ...hydrated.state, open };
    }
    const otherRules = [
      ...hydrated.extraRules,
      ...rulesSource.filter(r => r.scope !== 'all' && !(r.cmd === 'project.create' && (!r.app || r.app === 'project'))),
    ];
    const busy = Boolean(m.busy || m.grantBusy);
    const globalPermsHtml = !isOwnerChecked
      ? `<section class="user-detail-sec">
          ${renderPregrantPicker(m.pg, { prefix: 'udpg', label: '全局工具权限', apps, scope: 'all', disabled: busy })}
        </section>`
      : '<section class="user-detail-sec"><p class="muted small user-owner-note">所有者默认拥有全部系统权限，无需单独预授权</p></section>';
    const otherGrantsHtml = otherRules.length
      ? `<section class="user-detail-sec">
          <h3 class="sub-h">项目与其他授权</h3>
          ${m.grantErr ? `<p class="field-err" role="alert">${esc(m.grantErr)}</p>` : ''}
          <div class="card"><ul class="list grant-list">${otherRules.map(r => renderGrantSummaryRow(r, { projectName, time: ctx.time, canRevoke: true, busy })).join('')}</ul></div>
        </section>`
      : m.grantErr
        ? `<section class="user-detail-sec"><p class="field-err" role="alert">${esc(m.grantErr)}</p></section>`
        : '';
    const body = `<section class="user-detail-sec">
        <div class="user-detail-meta"><strong translate="no">${esc(u.display_name)}</strong> <code translate="no">@${esc(u.account)}</code> <span class="tag">${u.status === 'disabled' ? '已禁用' : '已启用'}</span>${m.infoSaved ? '<span class="muted small user-saved-note" role="status">已保存</span>' : ''}</div>
        ${field('udDisplayName', '显示名', { req: true, disabled: busy, aiId: 'modal.user_detail.display_name' }, m)}
        ${renderSystemPerms({ prefix: 'ud', aiPrefix: 'modal.user_detail', isOwnerChecked, allowCreateProject, busy, ownerDisabled: ownerLocked, ownerLockReason })}
      </section>
      ${globalPermsHtml}
      ${otherGrantsHtml}`;
    return {
      title: '用户详情与授权',
      modalClass: 'modal-md',
      fixed: true,
      close: true,
      cancel: false,
      body,
      actions: `<button type="button" class="btn" data-act="modal-close" data-ai-id="modal.close" data-ai-safe-click="close_panel"${busy ? ' disabled' : ''}>关闭</button><button type="button" class="btn primary" data-act="user-update-ok" data-ai-id="modal.user_detail.save" data-ai-human-only="true"${busy ? ' disabled' : ''}>保存</button>`,
    };
  }

  async function saveUserInfo() {
    const m = ctx.P.modal, page = ctx.P;
    if (!m || m.kind !== 'user-detail' || m.busy || m.grantBusy) return;
    ctx.readModal();
    const u = users().find(x => x.id === m.uid);
    if (!u) return;
    const display_name = (m.form.udDisplayName ?? '').trim();
    const isOwnerChecked = m.isOwner === undefined ? u.role === 'owner' : Boolean(m.isOwner);
    const role = isOwnerChecked ? 'owner' : 'member';
    if (!display_name) { ctx.failModal({ udDisplayName: '请填写显示名' }); ctx.render(); return; }
    const isSelf = ctx.P.me?.id === u.id;
    const lastOwner = u.role === 'owner' && u.status === 'active' && activeOwnerCount() <= 1;
    if (u.role === 'owner' && role === 'member' && (isSelf || lastOwner)) {
      ctx.failModal({ _: lastOwner ? '不能降级系统最后一个活跃所有者' : '不能取消当前登录账号的所有者权限' });
      ctx.render();
      return;
    }
    const apps = withOperationalApps(ctx.data('apps').value ?? [], 'all');
    const rulesSource = userActiveRules(u);
    const activeProjRules = activeProjectCreateRulesFor(rulesSource, u.id);
    const hadCreateProject = hasActiveProjectCreateRule(rulesSource, u.id);
    const wantCreateProject = role === 'member' && Boolean(m.allowCreateProject);
    const infoChanged = display_name !== u.display_name || role !== u.role;
    const grantChanged = role === 'member' && wantCreateProject !== hadCreateProject;
    const globalDiff = role === 'member'
      ? diffPregrantRules(rulesSource, m.pg, apps, 'all')
      : { toGrant: [], toRevoke: [] };
    const hasGlobalDiff = globalDiff.toGrant.length > 0 || globalDiff.toRevoke.length > 0;
    m.busy = true;
    m.errs = {};
    m.grantErr = '';
    m.infoSaved = false;
    ctx.render();
    let wrote = false;
    try {
      if (infoChanged || (!grantChanged && !hasGlobalDiff)) {
        await ctx.write(`user:update:${u.id}`, 'user.update', { id: u.id, display_name, role });
        if (page !== ctx.P) return;
        wrote = true;
      }
      if (role === 'member' && wantCreateProject && !hadCreateProject) {
        const res = await ctx.write(`grant:proj-create:${u.id}:${Date.now()}`, 'rule.grant', {
          grantee_type: 'user',
          grantee_id: u.id,
          app: 'project',
          cmd: 'project.create',
          scope: 'all',
        });
        if (page !== ctx.P) return;
        wrote = true;
        if (res?.rule && Array.isArray(ctx.P.rules) && !ctx.P.rules.some(x => x.id === res.rule.id)) {
          ctx.P.rules = [...ctx.P.rules, res.rule];
        }
      } else if (role === 'member' && !wantCreateProject && activeProjRules.length) {
        for (const r of activeProjRules) {
          await ctx.write(`revoke:${r.id}`, 'rule.revoke', { id: Number(r.id) });
          if (page !== ctx.P) return;
          wrote = true;
          if (Array.isArray(ctx.P.rules)) ctx.P.rules = ctx.P.rules.filter(x => x.id !== Number(r.id));
        }
      }
      if (role === 'member' && hasGlobalDiff) {
        for (const ruleId of globalDiff.toRevoke) {
          await ctx.write(`revoke:${ruleId}`, 'rule.revoke', { id: Number(ruleId) });
          if (page !== ctx.P) return;
          wrote = true;
          if (Array.isArray(ctx.P.rules)) ctx.P.rules = ctx.P.rules.filter(x => x.id !== Number(ruleId));
        }
        for (let i = 0; i < globalDiff.toGrant.length; i++) {
          const item = globalDiff.toGrant[i];
          const res = await ctx.write(`grant:${u.id}:all:${i}:${Date.now()}`, 'rule.grant', {
            grantee_type: 'user',
            grantee_id: u.id,
            scope: 'all',
            ...(item.app ? { app: item.app } : {}),
            cmd: item.cmd,
          });
          if (page !== ctx.P) return;
          wrote = true;
          if (res?.rule && Array.isArray(ctx.P.rules) && !ctx.P.rules.some(x => x.id === res.rule.id)) {
            ctx.P.rules = [...ctx.P.rules, res.rule];
          }
        }
      }
      m.infoSaved = true;
      m.allowCreateProjectTouched = false;
      m.pgTouched = false;
      await Promise.all([ctx.refresh('users', 'userDirectory'), ctx.refreshRules()]);
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      const detail = (error?.code === 'FORBIDDEN' || error?.code === 'INVALID_ARGUMENTS') && error?.detail ? error.detail : '';
      m.errs = { _: error?.code === 'CONFLICT' ? '不能降级系统最后一个活跃所有者' : (detail || '无法保存，请重试。') };
      if (wrote) await Promise.all([ctx.refresh('users', 'userDirectory'), ctx.refreshRules()]);
    } finally {
      m.busy = false;
      if (page === ctx.P) ctx.render();
    }
  }

  async function revokeUserGrant(ruleId) {
    const m = ctx.P.modal, page = ctx.P;
    if (!m || m.kind !== 'user-detail' || m.grantBusy || m.busy) return;
    m.grantBusy = true;
    m.grantErr = '';
    ctx.render();
    try {
      await ctx.write(`revoke:${ruleId}`, 'rule.revoke', { id: Number(ruleId) });
      if (page !== ctx.P) return;
      ctx.P.rules = (ctx.P.rules ?? []).filter(r => r.id !== Number(ruleId));
      m.allowCreateProjectTouched = false;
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
        if (m?.kind !== modalKind || m.busy || m.grantBusy) return false;
        ctx.readModal();
        applyPregrantAction(m.pg, 'toggle', {});
        if (modalKind === 'user-detail') m.pgOpenTouched = true;
        ctx.S.focus = `#${prefix}-toggle`;
      },
      [`${prefix}-preset`]: el => {
        const m = ctx.P.modal;
        if (m?.kind !== modalKind || m.busy || m.grantBusy) return false;
        ctx.readModal();
        const apps = withOperationalApps(ctx.data('apps').value ?? [], 'all');
        applyPregrantAction(m.pg, 'preset', { preset: el.dataset.v, apps });
        if (modalKind === 'user-detail') {
          m.pgTouched = true;
          m.infoSaved = false;
        }
        ctx.S.focus = `#${prefix}-preset-${el.dataset.v}`;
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
        ctx.openModal({ kind: 'user-create', isOwner: false, allowCreateProject: false, form: {}, pg: createPregrantState(false) }, el);
        ctx.S.focus = '#f-uAccount';
      },
      'uc-toggle-owner': (_el, e) => {
        if (e && e.isTrusted === false) return false;
        const m = ctx.P.modal;
        if (m?.kind !== 'user-create' || m.busy) return false;
        ctx.readModal();
        m.isOwner = !m.isOwner;
        ctx.S.focus = '#f-ucIsOwner';
      },
      'uc-toggle-create-project': () => {
        const m = ctx.P.modal;
        if (m?.kind !== 'user-create' || m.busy) return false;
        ctx.readModal();
        m.allowCreateProject = !m.allowCreateProject;
        ctx.S.focus = '#f-ucAllowCreateProject';
      },
      'user-create-ok': (_el, e) => { if (e && e.isTrusted === false) return false; submitCreate(); return false; },
      'user-reset-pw': (el, e) => {
        if (e && e.isTrusted === false) return false;
        st().notice = '';
        ctx.openModal({ kind: 'user-reset-pw', uid: el.dataset.id }, el);
        ctx.S.focus = '#f-uResetPw';
      },
      'user-reset-pw-ok': (_el, e) => { if (e && e.isTrusted === false) return false; submitResetPw(); return false; },
      'user-detail': el => {
        const u = users().find(x => x.id === el.dataset.id);
        if (!u) return false;
        ctx.data('apps');
        ctx.refreshRules();
        const apps = withOperationalApps(ctx.data('apps').value ?? [], 'all');
        const initialRules = userActiveRules(u);
        const hydrated = stateFromRules(initialRules, apps, 'all');
        const pg = { ...hydrated.state, open: detectPregrantPreset(hydrated.state, apps, 'all') === 'custom' };
        ctx.openModal({
          kind: 'user-detail',
          uid: u.id,
          isOwner: u.role === 'owner',
          allowCreateProject: hasActiveProjectCreateRule(initialRules, u.id),
          allowCreateProjectTouched: false,
          form: { udDisplayName: u.display_name },
          pg,
          pgTouched: false,
          pgOpenTouched: false,
          grantBusy: false,
          grantErr: '',
          infoSaved: false,
        }, el);
      },
      'ud-toggle-owner': (_el, e) => {
        if (e && e.isTrusted === false) return false;
        const m = ctx.P.modal;
        if (m?.kind !== 'user-detail' || m.busy) return false;
        const u = users().find(x => x.id === m.uid);
        if (!u) return false;
        const isSelf = ctx.P.me?.id === u.id;
        const lastOwner = u.role === 'owner' && u.status === 'active' && activeOwnerCount() <= 1;
        if (u.role === 'owner' && (isSelf || lastOwner)) return false;
        ctx.readModal();
        m.isOwner = !m.isOwner;
        m.infoSaved = false;
        ctx.S.focus = '#f-udIsOwner';
      },
      'ud-toggle-create-project': () => {
        const m = ctx.P.modal;
        if (m?.kind !== 'user-detail' || m.busy) return false;
        ctx.readModal();
        m.allowCreateProject = !m.allowCreateProject;
        m.allowCreateProjectTouched = true;
        m.infoSaved = false;
        ctx.S.focus = '#f-udAllowCreateProject';
      },
      'user-update-ok': (_el, e) => { if (e && e.isTrusted === false) return false; saveUserInfo(); return false; },
      'user-grant-revoke': (el, e) => { if (e && e.isTrusted === false) return false; revokeUserGrant(el.dataset.id); return false; },
      'user-disable': (el, e) => {
        if (e && e.isTrusted === false) return false;
        ctx.P.confirm = { kind: 'user-disable', id: el.dataset.id, ret: `#user-toggle-${el.dataset.id}` };
        st().err = '';
        ctx.S.focus = '.inline-ask .danger-solid';
      },
      'user-disable-ok': (el, e) => { if (e && e.isTrusted === false) return false; toggleUserStatus(el.dataset.id, false); return false; },
      'user-enable': (el, e) => { if (e && e.isTrusted === false) return false; toggleUserStatus(el.dataset.id, true); return false; },
      ...pregrantActs('ucpg', 'user-create'),
      ...pregrantActs('udpg', 'user-detail'),
    },
    onInput(e) {
      const m = ctx.P.modal;
      if (!m || m.busy || m.grantBusy) return false;
      const ds = e.target?.dataset ?? {};
      const prefix = ds.pgSelect;
      if ((prefix === 'ucpg' && m.kind === 'user-create') || (prefix === 'udpg' && m.kind === 'user-detail')) {
        ctx.readModal();
        const changed = ds.pgApp
          ? applyPregrantAction(m.pg, 'app', { app: ds.pgApp, v: e.target.value })
          : ds.pgSpecial
            ? applyPregrantAction(m.pg, 'special', { key: ds.pgSpecial, v: e.target.value })
            : false;
        if (!changed) return false;
        if (m.kind === 'user-detail') {
          m.pgTouched = true;
          m.infoSaved = false;
        }
        if (e.target.id) ctx.S.focus = `#${e.target.id}`;
        return true;
      }
      return false;
    },
    onChange(e) {
      return this.onInput(e);
    },
  };
}
