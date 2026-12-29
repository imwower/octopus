// 设置各页共用的渲染小件：转义、图标、表单字段、属性行、状态标签和模型选项（docs/ui.md 第 5–7 节）。只拼 HTML，不碰页面状态和网络。
// 返回的界面文字是中文原文，由 i18n.js 按当前语言替换；用户、Agent 和 daemon 写的内容先转义，放在 translate="no" 或 code 里。

import { RECORD_RESULT } from './model.js';

export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const RES_PILL = { done: 's-ok', running: 's-running', pending: 's-sleeping', fail: 's-paused', uncertain: 's-uncertain', cancelled: 's-idle', rejected: 's-paused', expired: 's-idle' };
export const recordResultPill = result => result ? `<span class="pill ${RES_PILL[result]}">${RECORD_RESULT[result]}</span>` : '';
export function recordResultError(result, summary) {
  if (result === 'uncertain') return '<div class="rec-err is-uncertain">结果未知，不会自动重试</div>';
  if (summary) return `<div class="rec-err" translate="no">${esc(summary)}</div>`;
  return result === 'fail' ? '<div class="rec-err">执行失败</div>' : '';
}
const svg = d => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const strokeSvg = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const I = {
  menu: svg('<path d="M4 7h16M4 12h16M4 17h16"/>'),
  info: svg('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>'),
  x: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  chev: svg('<path d="M8 10l4 4 4-4"/>'),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7"/>'),
  gear: svg('<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1L7 17M17 7l2.1-2.1"/>'),
  sliders: svg('<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.5"/><circle cx="8" cy="17" r="2.5"/>'),
  pause: svg('<path d="M9 5v14M15 5v14"/>'),
  play: svg('<path d="M8 5l11 7-11 7z"/>'),
  stop: svg('<rect x="6" y="6" width="12" height="12" rx="1"/>'),
  scissors: svg('<circle cx="6.5" cy="17.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/><path d="M8.3 15.7L18 4M15.7 15.7L6 4"/>'),
  record: svg('<rect x="3.5" y="5.5" width="17" height="13" rx="2" stroke-dasharray="2.6 2.2"/><circle cx="12" cy="12" r="3"/>'),
  recStop: svg('<circle cx="12" cy="12" r="8.5"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/>'),
  compactChat: svg('<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><rect x="11.5" y="11" width="6.5" height="5.5" rx="1"/>'),
  panelLeft: svg('<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M9.5 4.5v15"/>'),
  panelRight: svg('<rect class="panel-ico-frame" x="3.5" y="4.5" width="17" height="15" rx="2.5"/><rect class="panel-ico-pane" x="14.5" y="5.5" width="5" height="13" rx="1.2"/><path class="panel-ico-divider" d="M14.5 4.5v15"/>'),
  listLeft: svg('<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M11.5 4.5v15M6.2 8.5h2.6M6.2 12h2.6M6.2 15.5h2.6"/>'),
  layers: svg('<path d="M12 4L3.5 9 12 14l8.5-5zM3.5 14l8.5 5 8.5-5"/>'),
  globe: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>'),
  refresh: svg('<path d="M20 11a8 8 0 1 0-2.3 6.3M20 5v6h-6"/>'),
  expand: svg('<path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/>'),
  dockRight: svg('<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M14.5 4.5v15M6.8 12h4.7M9.3 9.5L11.8 12l-2.5 2.5"/>'),
  more: strokeSvg('<circle cx="5" cy="12" r="1.8" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.8" fill="currentColor" stroke="none"/>'),
  reply: strokeSvg('<path d="M5.5 5.5h13A2.5 2.5 0 0 1 21 8v7.5a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 3v-3H5.5A2.5 2.5 0 0 1 3 15.5V8a2.5 2.5 0 0 1 2.5-2.5Z"/><circle cx="8.5" cy="11.75" r="1.15" fill="currentColor" stroke="none"/><circle cx="12" cy="11.75" r="1.15" fill="currentColor" stroke="none"/><circle cx="15.5" cy="11.75" r="1.15" fill="currentColor" stroke="none"/>'),
  copy: strokeSvg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5.5 15H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v.5"/>'),
  recall: strokeSvg('<path d="M9 5.5L4 10.5l5 5"/><path d="M4 10.5h9a5 5 0 0 1 0 10h-2"/>'),
  eye: svg('<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="3"/>'),
  eyeOff: svg('<path d="M3 3l18 18M10.6 10.6a3 3 0 0 0 4.2 4.2M9.9 5.2A10.7 10.7 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6C3.9 8.4 2 12 2 12s3.5 7 10 7a10.6 10.6 0 0 0 3.4-.6"/>'),
  pin: svg('<path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 1 1-1h.5a1 1 0 0 0 0-2h-9a1 1 0 0 0 0 2H8a1 1 0 0 1 1 1z"/>'),
  lock: svg('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
};

// 浏览器引擎 id 是“运行方式:浏览器”，如 container:chrome；设置里显示为“容器 · Chrome”（ui.md 第 6.2 节）。
const ENGINE_KIND = { container: '容器' };
const ENGINE_NAME = { chrome: 'Chrome', firefox: 'Firefox' };
const engineParts = id => { const [kind, name] = String(id).split(':'); return [ENGINE_KIND[kind] ?? esc(kind), ENGINE_NAME[name] ?? esc(name)]; };
export const engineLabel = (id, separator = ' · ') => engineParts(id).join(separator);
export const opt = (v, l, cur, no) => `<option value="${esc(v)}" ${cur === v ? 'selected' : ''}${no ? ' translate="no"' : ''}>${l}</option>`;
// 就地确认：说明文字、确认按钮和取消。
export const ask = (text, act, id, label, danger = true) => `<div class="inline-ask">${text}<button class="btn sm ${danger ? 'danger-solid' : 'primary'}" data-act="${act}" data-id="${esc(id)}" data-ai-human-only="true">${label}</button><button class="btn sm" data-act="confirm-cancel" data-ai-safe-click="close_panel">取消</button></div>`;

// 弹窗里的一个字段。密码和凭证内容（secret）不写进 HTML，渲染后由 app.js 从弹窗状态写回输入框。
export function field(key, label, { req = false, type = 'text', hint = '', multi = false, rows = 0, secret = false, ac = 'off', disabled = false, aiId = '', sensitive = false, autosave = false } = {}, m) {
  const err = m.errs[key];
  const aiAttrs = `${aiId ? ` data-ai-id="${esc(aiId)}"` : ''}${sensitive || secret ? ' data-ai-sensitive="true"' : ''}${autosave ? ' data-ai-autosave="true"' : ''}`;
  const a = `id="f-${key}" data-field="${key}"${secret ? ' data-secret="1"' : ''}${aiAttrs}${disabled ? ' disabled' : ''} ${err ? `aria-invalid="true" aria-describedby="e-${key}"` : ''}`;
  const v = secret ? '' : esc(m.form[key] ?? '');
  const input = multi
    ? `<textarea class="txt area${secret ? ' secret' : ''}" ${a}${rows ? ` rows="${rows}"` : ''} autocomplete="off" spellcheck="false" placeholder="${esc(hint)}">${v}</textarea>`
    : `<input class="txt" ${a} type="${type}" autocomplete="${ac}" spellcheck="false" value="${v}" placeholder="${esc(hint)}">`;
  return `<div class="field"><label for="f-${key}">${label}${req ? ' <span class="req" aria-hidden="true">*</span>' : ''}</label>
    ${input}${err ? `<span class="field-err" id="e-${key}">${esc(err)}</span>` : ''}</div>`;
}

// 凭证类型（design.md 第 6.2.4 节）和状态。
export const acceptsAppCredential = (auth, c) => !!c && auth.mode !== 'none' && auth.types?.includes(c.type) === true;
export const TYPE_LABEL = { password: '账号密码', token: '令牌', key: '密钥', headers: '请求头' };
export const isOfficialConnector = c => Boolean(c && (c.builtin || c.managed));
export function managedConnectorTag(c) {
  if (!c?.managed) return '';
  if (c.state === 'starting') return '<span class="pill s-running">启动中</span>';
  if (c.state === 'stopped') return '<span class="tag">未启动</span>';
  return '';
}
const OFFICIAL_CONNECTOR_DESCRIPTIONS = {
  git: {
    '在工作区操作 Git 仓库': '在工作区操作 Git 仓库',
    '在 worker 工作区操作 Git 仓库': '在工作区操作 Git 仓库',
  },
  ssh: {
    '直连 SSH，执行命令和通过 SFTP 交换文件': '直连 SSH，执行命令和通过 SFTP 交换文件',
  },
};
const BUILTIN_FIELD_LABELS = new Set([
  '应用地址', '节点', '节点地址', '本机令牌编号', '目标项目',
  '允许域名', '禁止域名', '代理地址', '超时秒数', '响应上限 (KB)',
  'SSH 主机', 'SSH 端口', 'SSH 用户名', '主机 SHA256 指纹', '允许仓库',
]);
const GIT_WORKSPACE_DIR = '仓库相对于 worker 工作区 /home/desktop/workspace 的目录。dir 为 myrepo 时，文件可用 workspace/myrepo/... 访问。';
const GIT_CMD_SUMMARIES = [
  '查看工作区状态', '查看文件改动', '查看提交历史', '列出分支', '查看指定版本',
  '克隆远端仓库', '获取远端更新', '拉取并更新当前分支', '切换或创建分支', '提交文件改动', '推送分支',
];
const OFFICIAL_CMD_TEXT = new Set([
  '执行远程命令（需审批）',
  '列出远程目录',
  '读取远程文件，或保存到当前工作区的新文件',
  '写入远程文件（需审批）',
  ...GIT_CMD_SUMMARIES,
  ...GIT_CMD_SUMMARIES.map(s => `${s}。${GIT_WORKSPACE_DIR}`),
  '委派一个任务给对端项目的 main。须提供 request_id。',
  '查看委派状态。',
  '取消正在运行的委派。',
]);
const OFFICIAL_PARAM_TEXT = new Set([
  '远程 SFTP 路径',
  '相对于当前 worker 工作区的文件路径',
  '远程命令工作目录',
  'UTF-8 内容，与 content_base64、workspace_path 三选一',
  'Base64 内容，与 content、workspace_path 三选一',
  GIT_WORKSPACE_DIR,
]);
export function connectorDescription(connector, text) {
  const normalized = isOfficialConnector(connector) ? OFFICIAL_CONNECTOR_DESCRIPTIONS[connector.name]?.[text] : undefined;
  return normalized ? { text: normalized, translatable: true } : { text, translatable: false };
}
export const isOfficialCommandText = (official, text) => Boolean(official && text && OFFICIAL_CMD_TEXT.has(String(text).trim()));
export const isOfficialParamText = (official, text) => Boolean(official && text && OFFICIAL_PARAM_TEXT.has(String(text).trim()));
export const peerEventTag = (value, isCustom = false) => `<code class="peer-tag peer-event-tag${isCustom ? ' is-custom' : ''}" translate="no">${esc(value)}</code>`;
export const peerEventTags = (values, systemEvents = null) => `<ul class="peer-tag-list is-events">${values.map(value => `<li>${peerEventTag(value, Boolean(systemEvents && !systemEvents.has(value)))}</li>`).join('')}</ul>`;
export function matchConnectorQuery(query, { connector, command, official = isOfficialConnector(connector), builtin = false, lang } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return true;
  const activeLang = lang ?? globalThis.document?.documentElement?.lang ?? 'zh';
  const terms = [];
  const add = (value, translatable = false) => {
    if (!value) return;
    const text = String(value);
    terms.push(text);
    if (translatable && activeLang && activeLang !== 'zh') {
      const translated = globalThis.window?.OCTO_I18N?.tr?.(text.trim(), activeLang);
      if (translated && translated !== text) terms.push(translated);
    }
  };
  if (connector) {
    add(connector.name);
    add(connector.label);
    if (connector.description) {
      const desc = connectorDescription(connector, connector.description);
      add(connector.description);
      add(desc.text, desc.translatable);
    }
    for (const cap of connector.capabilities ?? []) add(cap);
    for (const cmd of connector.cmds ?? []) {
      if (matchConnectorQuery(q, { command: cmd, official, lang: activeLang })) return true;
    }
  }
  if (command) {
    add(command.name);
    add(command.op);
    add(command.summary, builtin || isOfficialCommandText(official, command.summary));
    add(command.description, builtin || isOfficialCommandText(official, command.description));
  }
  return terms.some(t => t.toLowerCase().includes(q));
}
export function appFieldLabel(f, official = true) {
  const isBaseUrl = f.name === 'base_url' && f.label === '服务地址';
  const label = isBaseUrl ? '应用地址' : f.label;
  const builtin = official ? BUILTIN_FIELD_LABELS.has(label) : isBaseUrl;
  return builtin ? `<span>${label}</span>` : `<span translate="no">${esc(label)}</span>`;
}
const PST = { ok: ['s-ok', '可用'], down: ['s-paused', '不可用'], unchecked: ['s-idle', '未检查'] };
export const statusPill = s => `<span class="pill ${PST[s][0]}">${PST[s][1]}</span>`;

// HTTP 请求拆出方法单独标出；MCP 的参数照原样。
export function opHtml(op) {
  const m = /^(GET|POST|PUT|PATCH|DELETE|HEAD) (.*)$/.exec(op);
  return m ? `<span class="method">${m[1]}</span> <code>${esc(m[2])}</code>` : `<code>${esc(op)}</code>`;
}

// 职责正文：内置职责按当前语言显示（每行一条，i18n.js 有译文，ui.md 第 7.2 节）；自定义和覆盖的是用户写的，不翻译。
export const dutyHtml = prompt => (prompt.source === 'builtin'
  ? `<p class="prompt">${prompt.effective.split('\n').map(esc).join('<br>')}</p>`
  : `<p class="prompt" translate="no">${esc(prompt.effective)}</p>`);

// 能力声明为不能做 Agent 的模型不列为候选（ui.md 第 7.2 节）。
export const enabledModels = p => p.models.filter(m => !p.disabled_models?.includes(m));
export const modelDisabled = (providers, ref, invalid = []) => Boolean(ref) && (
  invalid.some(i => i.ref === ref && i.error === 'MODEL_DISABLED')
  || providers.some(p => (p.enabled === false && String(ref).startsWith(`${p.id}/`)) || p.disabled_models?.some(m => `${p.id}/${m}` === ref))
);
export const disabledModelTag = disabled => disabled ? ' <span class="tag warn">已禁用</span>' : '';
export const modelName = ref => ref.slice(ref.indexOf('/') + 1);
const agentModels = p => p.enabled === false ? [] : enabledModels(p).filter(m => p.model_capabilities?.[m]?.agent !== false);
export const modelOptions = providers => providers.flatMap(p => agentModels(p).map(m => ({ ref: `${p.id}/${m}`, label: `${m} · ${p.name}` })));
export const groupedModelOptions = (providers, selected, error) => {
  const disabled = error === 'MODEL_DISABLED' || modelDisabled(providers, selected);
  const current = selected && (disabled || !modelOptions(providers).some(o => o.ref === selected))
    ? opt(selected, disabled ? `${esc(modelName(selected))} · 已禁用` : esc(selected), selected, !disabled) : '';
  return current + providers.map(p => {
    const options = agentModels(p).map(model => opt(`${p.id}/${model}`, esc(model), selected, true)).join('');
    return options ? `<optgroup label="${esc(p.name)}" translate="no">${options}</optgroup>` : '';
  }).join('');
};
// worker 可用模型的勾选列表（ui.md 第 7.2 节）：每行“模型 · 提供商”和模型属性；只剩一个勾着时它不能取消。
// 已不可用的引用照样列出、勾着，好让用户取消它。
export function modelChecks(providers, cur, attr, disabled = false, invalid = [], keepOne = true) {
  const isDisabled = ref => modelDisabled(providers, ref, invalid);
  const isInvalid = ref => !isDisabled(ref) && invalid.some(i => i.ref === ref && (i.error === 'MODEL_REFERENCE_INVALID' || i.error === 'MODEL_CAPABILITY_INCOMPATIBLE'));
  const options = modelOptions(providers), known = new Set(options.map(o => o.ref));
  const rows = [...options, ...cur.filter(ref => !known.has(ref)).map(ref => ({ ref, label: ref }))];
  return `<ul class="pool-list model-pool">${rows.map(({ ref, label }) => {
    const on = cur.includes(ref);
    const refDisabled = isDisabled(ref);
    const refInvalid = isInvalid(ref);
    const warnTag = refDisabled ? disabledModelTag(true) : refInvalid ? ' <span class="tag warn">不可用</span>' : '';
    return `<li><label><input type="checkbox" ${attr}="${esc(ref)}"${on ? ' checked' : ''}${disabled || (keepOne && on && cur.length === 1 && !refDisabled && !refInvalid) ? ' disabled' : ''}><span class="pool-model"><code translate="no">${esc(refDisabled ? modelName(ref) : label)}</code>${warnTag}</span></label></li>`;
  }).join('')}</ul>`;
}
// 勾选列表点了一项后的新列表：按候选的顺序排。已不可用的引用 daemon 不收，有能用的就去掉它们，
// 所以只剩一个失效的时，勾上一个能用的就把它换掉。
export function toggleModel(providers, cur, ref, on, invalid = []) {
  const next = new Set(cur);
  if (on) next.add(ref); else next.delete(ref);
  const known = modelOptions(providers).map(o => o.ref);
  const list = [...new Set([...known, ...cur])].filter(r => next.has(r));
  const usable = list.filter(r => known.includes(r));
  return usable.length ? list.filter(r => known.includes(r) || modelDisabled(providers, r, invalid)) : list;
}
export function modelLabel(ref, providers) {
  const at = ref.indexOf('/'), p = providers.find(x => x.id === ref.slice(0, at));
  return p ? `${ref.slice(at + 1)} · ${p.name}` : ref;
}

export function commandInfo(ctx, command, showRoles = false) {
  const data = ctx.need(`commandInfo:${command}`);
  if (data.block) return data.block;
  const [info] = data.values;
  if (info.input_schema === null) return '';
  const roles = showRoles ? `<dl class="kv"><dt>可见角色</dt><dd>${info.roles.map(role => `<code translate="no">${esc(role)}</code>`).join(' ')}</dd></dl>` : '';
  return `${roles}<details><summary>输入 schema</summary><pre class="exec" translate="no">${esc(JSON.stringify(info.input_schema, null, 2))}</pre></details>`;
}



export const EFFORT = { '': '默认', low: '低', medium: '中', high: '高', max: '最高' };
export const effortSelect = (id, role, value, attributes) => `<select class="sel" id="${id}" ${attributes} aria-label="${role} 的思考强度">${Object.entries(EFFORT).map(([key, label]) => opt(key, label, value ?? '')).join('')}</select>`;

export function markdown(text) {
  return markdownBlocks(text);
}
// gen-ui.js 等非模块脚本共用同一套安全 Markdown 渲染。
if (typeof window !== 'undefined') window.OCTO_MARKDOWN = markdown;

function markdownBlocks(text, checkpoint) {
  const inline = (s, links = true) => {
    // 行内代码先换成起止区分的动态占位符并单次还原，避免内部符号打断外层粗体，也避免相邻占位符跨边界拼出伪标记。
    const codes = [];
    let open = '\u0001';
    let close = '\u0002';
    while (s.includes(open) || s.includes(close)) {
      open += '\u0001';
      close += '\u0002';
    }
    let body = '';
    for (let i = 0; i < s.length;) {
      if (s[i] !== '`') { body += s[i++]; continue; }
      let j = i + 1;
      while (j < s.length && s[j] === '`') j++;
      const ticks = j - i;
      let k = j, closeTick = -1;
      while (k < s.length && s[k] !== '\n') {
        if (s[k] !== '`') { k++; continue; }
        let m = k + 1;
        while (m < s.length && s[m] === '`') m++;
        if (m - k === ticks) { closeTick = k; break; }
        k = m;
      }
      if (closeTick < 0) { body += s.slice(i, j); i = j; continue; }
      body += `${open}${codes.push(s.slice(j, closeTick)) - 1}${close}`;
      i = closeTick + ticks;
    }
    const html = body.replace(/\[([^\]\n]+)\]\((https?:\/\/(?:[^\s<>()\u0001\u0002]|\([^\s<>()\u0001\u0002]*\))+)\)|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|(https?:\/\/[^\s<>\u0001\u0002]+)/gi,
      (match, label, href, bold, italic, bare) => {
        const a = (url, title) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${title}</a>`;
        if (href) return links ? a(href, inline(label, false)) : match;
        if (bold || italic) return bold ? `<strong>${inline(bold.trim(), links)}</strong>` : `<em>${inline(italic.trim(), links)}</em>`;
        if (!links) return match;
        let url = bare.split(/&(?:lt|gt|quot|#39);/)[0];
        let balance = 0;
        for (const char of url) {
          if (char === '(') balance++;
          else if (char === ')') balance--;
        }
        let end = url.length;
        while (end > 0) {
          const char = url[end - 1];
          if (char === ')' && balance < 0) balance++;
          else if (!'.,;:!?]}，。；：！？、）】》」』`*'.includes(char)) break;
          end--;
        }
        url = url.slice(0, end);
        return url.length > url.indexOf('//') + 2 ? a(url, url) + bare.slice(url.length) : match;
      });
    if (!codes.length) return html;
    const placeholderRe = new RegExp(`${open}(\\d+)${close}`, 'g');
    return html.replace(placeholderRe, (_m, idx) => `<code>${codes[Number(idx)]}</code>`);
  };
  const lines = esc(text).replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  const cells = row => row.trim().replace(/^\||\|$/g, '').split('|').map(s => s.trim());
  const list = /^(?:([-*])|\d+\.)\s+(.+)$/;
  for (let i = 0; i < lines.length;) {
    const line = lines[i++];
    if (!line.trim()) {
      if (line === '' && i > 1 && i < lines.length) checkpoint?.(i, blocks.length);
      continue;
    }
    let m;
    if (/^\s*```/.test(line)) {
      const code = [];
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i++]);
      i++;
      blocks.push(`<pre><code>${code.join('\n')}</code></pre>`);
    } else if ((m = /^(#{1,4})\s+(.+)$/.exec(line))) {
      blocks.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`);
    } else if ((m = list.exec(line))) {
      const tag = m[1] ? 'ul' : 'ol', items = [m[2]];
      while ((m = list.exec(lines[i] ?? '')) && Boolean(m[1]) === (tag === 'ul')) { items.push(m[2]); i++; }
      blocks.push(`<${tag}>${items.map(s => `<li>${inline(s)}</li>`).join('')}</${tag}>`);
    } else if (line.startsWith('&gt; ')) {
      const quotes = [line.slice(5)];
      while (lines[i]?.startsWith('&gt; ')) quotes.push(lines[i++].slice(5));
      blocks.push(`<blockquote>${quotes.map(s => inline(s)).join('<br>')}</blockquote>`);
    } else if (line.includes('|') && lines[i]?.includes('|') && cells(lines[i]).every(s => /^:?-{3,}:?$/.test(s))) {
      const row = (values, tag) => `<tr>${values.map(s => `<${tag}>${inline(s)}</${tag}>`).join('')}</tr>`;
      const rows = [];
      i++;
      while (lines[i]?.includes('|')) rows.push(row(cells(lines[i++]), 'td'));
      blocks.push(`<div class="md-table"><table><thead>${row(cells(line), 'th')}</thead><tbody>${rows.join('')}</tbody></table></div>`);
    } else {
      const paragraph = [line];
      while (lines[i]?.trim() && !/^(?:\s*```|#{1,4}\s|&gt; )/.test(lines[i]) && !list.test(lines[i]) && !(lines[i].includes('|') && lines[i + 1]?.includes('|') && cells(lines[i + 1]).every(s => /^:?-{3,}:?$/.test(s)))) paragraph.push(lines[i++]);
      blocks.push(`<p>${paragraph.map(s => inline(s)).join('<br>')}</p>`);
    }
  }
  return checkpoint ? blocks : blocks.join('');
}

// A complete blank line reached by the block parser cannot be part of an open fence.
export function streamMarkdown(text, previous) {
  if (previous?.body === text) return previous;
  let { offset = 0, prefix = '' } = text.startsWith(previous?.body ?? '') ? (previous ?? {}) : {};
  const tail = text.slice(offset);
  let lines = 0, stableBlocks = 0;
  const blocks = markdownBlocks(tail, (line, count) => { lines = line; stableBlocks = count; });
  if (lines) {
    const newline = /\r\n?|\n/g;
    for (let n = 0; n < lines; n++) newline.exec(tail);
    // A chunk ending in CR may still receive its LF. Keep that delimiter in the tail.
    if (newline.lastIndex !== tail.length || !tail.endsWith('\r')) {
      offset += newline.lastIndex;
      prefix += blocks.splice(0, stableBlocks).join('');
    }
  }
  return { body: text, offset, prefix, html: prefix + blocks.join('') };
}

export function fileSize(size) {
  if (size < 1024) return `${size} B`;
  return size < 1048576 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1048576).toFixed(1)} MiB`;
}

export const peerArtifactUrl = (peer, ref, run) => `/api/peers/${encodeURIComponent(peer)}/artifacts/${encodeURIComponent(ref)}?run=${encodeURIComponent(run)}`;
export async function fetchPeerArtifact(peer, ref, run) {
  const response = await fetch(peerArtifactUrl(peer, ref, run));
  if (response.status === 503) throw new Error('PEER_OFFLINE');
  if (!response.ok) {
    const type = response.headers.get('content-type');
    const code = type?.includes('application/json') ? (await response.json()).error?.code : undefined;
    throw new Error(code === 'PEER_OFFLINE' ? 'PEER_OFFLINE' : 'ARTIFACT_UNAVAILABLE');
  }
  const filename = response.headers.get('content-disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  return { file: await response.blob(), name: filename ? decodeURIComponent(filename) : ref };
}
export function assetUrl(ref) { return `/assets/${encodeURIComponent(ref)}`; }

export function assetThumbnail(kind, url, download, name) {
  const video = kind === 'video';
  const media = video ? `<video class="attachment-video" src="${esc(url)}" muted playsinline preload="metadata" aria-hidden="true"></video><span class="asset-play">${I.play}</span>` : `<img src="${esc(url)}" alt="${esc(name)}">`;
  return `<button type="button" class="icon attachment-image${video ? ' is-video' : ''}" data-act="asset-preview" data-kind="${kind}" data-url="${esc(url)}" data-download="${esc(download)}" data-name="${esc(name)}"${video ? ` aria-label="播放视频：${esc(name)}"` : ''}>${media}</button>`;
}

export const RESOURCE_KINDS = { all: '全部', canvas: '画布', image: '图片', file: '文件', link: '链接' };

export function renderResourceRow(a, { timeHtml, copied = null, copyAct = 'activity-copy', channelBadge = '' } = {}) {
  if (a.kind === 'canvas') return window.OCTO_CANVAS.renderCanvasResourceRow(a, timeHtml, channelBadge);
  const label = esc(a.name);
  const source = `<span class="tag">${a.source === 'user' ? '用户' : 'Agent'}</span>`;
  const url = a.kind === 'link' ? a.url : assetUrl(a.ref);
  const link = /^https?:\/\//i.test(url);
  const download = `${url}?download=1`;
  return `<div class="resource-row">
    ${a.kind === 'image' || a.kind === 'video' ? assetThumbnail(a.kind, url, download, a.name) : a.kind === 'file' ? '<span class="tag">文件</span>' : ''}
    <div class="resource-main"><div class="resource-title" translate="no">${a.kind === 'link' && link ? `<a class="link" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${label}</a>` : label}</div>
    <div class="resource-meta">${channelBadge}${source}${a.kind === 'link' ? '' : `<span translate="no">${fileSize(a.size)}</span>`}${timeHtml}</div>
    ${a.snippet || a.sender ? `<div class="resource-snippet muted" translate="no">${esc(a.snippet || a.sender)}</div>` : ''}</div>
    ${a.kind === 'link' ? `<button class="btn sm" data-act="${esc(copyAct)}" data-url="${esc(url)}">${copied === url ? '已复制' : '复制'}</button>` : `<a class="link small" href="${esc(download)}" download>下载</a>`}
  </div>`;
}

export function attachmentList(attachments = [], draft = false) {
  if (!attachments.length) return '';
  return `<div class="${draft ? 'attachment-draft' : 'attachments'}">${attachments.map((a, i) => {
    const url = a.ref ? assetUrl(a.ref) : '';
    const download = `${url}?download=1`;
    return `<div class="attachment">${url && (a.kind === 'image' || (draft && a.kind === 'video')) ? assetThumbnail(a.kind, url, download, a.name) : ''}${!draft && a.kind === 'video' && url ? `<video class="attachment-video" src="${esc(url)}" controls playsinline preload="metadata" aria-label="${esc(a.name)}"></video>` : ''}
      <span class="attachment-name" translate="no">${esc(a.name)} <small>${fileSize(a.size)}</small></span>
      ${a.pending ? '<span>上传中</span>' : ''}${draft ? `<button class="icon" data-act="attachment-remove" data-index="${i}" aria-label="移除附件">×</button>` : `<a class="link small" href="${esc(download)}" download>下载</a>`}</div>`;
  }).join('')}</div>`;
}

export function composerSize(el) {
  if (!el?.style) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(220, el.scrollHeight)}px`;
}

export function syncAttrs(dst, src) {
  for (const { name } of Array.from(dst.attributes)) if (!src.hasAttribute(name)) dst.removeAttribute(name);
  for (const { name, value } of src.attributes) if (dst.getAttribute(name) !== value) dst.setAttribute(name, value);
}

export function lightbox(a, entering = false) {
  if (!a) return '';
  const video = a.kind === 'video';
  const media = video ? `<video class="asset-player" src="${esc(a.url)}" controls autoplay playsinline aria-label="${esc(a.name)}"></video>` : `<button type="button" class="asset-full${a.zoom ? ' is-zoomed' : ''}" data-act="asset-zoom" aria-label="缩放图片" aria-pressed="${!!a.zoom}"><img src="${esc(a.url)}" alt="${esc(a.name)}"></button>`;
  return `<div class="scrim asset-scrim${entering ? ' is-entering' : ''}" data-act="asset-close"><section class="modal asset-lightbox" role="dialog" aria-modal="true" aria-label="${video ? '视频预览' : '图片预览'}"><div class="row"><span class="ellip" translate="no">${esc(a.name)}</span><a class="link" href="${esc(a.download)}" download>下载</a><button id="asset-close" type="button" class="icon" data-act="asset-close" aria-label="${video ? '关闭视频预览' : '关闭图片预览'}">×</button></div>${media}</section></div>`;
}

// 应用与连接器共用同一个搜索列表与详情布局，保留各组原有顺序。
export function resourceList({ head, items, state, searchId, searchLabel, searchAiId = '', rowAiPrefix = '', select, matches, rowTag, rowClass, empty, noMatch, detail }) {
  const q = state.q.trim().toLowerCase(), custom = [], builtin = [];
  for (const item of items) {
    if (!q || matches(item, q)) (item.builtin ? builtin : custom).push(item);
  }
  const list = custom.concat(builtin), selected = list.find(item => item.name === state.sel) ?? list[0];
  const rows = list.map(item => `<li class="pg-row"><button class="grp-item conn-item${rowClass?.(item) ?? ''}" data-act="${select}" data-v="${esc(item.name)}"${rowAiPrefix ? ` data-ai-id="${esc(rowAiPrefix)}.${esc(item.name)}" data-ai-safe-click="view_detail"` : ''} aria-current="${selected === item}"><code translate="no">${esc(item.name)}</code>${rowTag?.(item) || (item.builtin ? '<span class="tag">内置</span>' : '')}</button></li>`).join('');
  return `${head}<div class="scroll"><div class="pad"><div class="split prog-split"><div class="card prog-list conn-list"><div class="search"><input class="txt" id="${searchId}"${searchAiId ? ` data-ai-id="${esc(searchAiId)}"` : ''} value="${esc(state.q)}" placeholder="${searchLabel}" aria-label="${searchLabel}"></div><ul>${rows || (items.length ? `<li class="pad-s muted small">${noMatch}</li>` : empty)}</ul></div>${selected ? detail(selected) : ''}</div></div></div>`;
}
