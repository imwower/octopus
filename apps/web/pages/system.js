// 设置 · 常规与项目列表（docs/ui.md 第 7.1、7.1.2 节）。
// 用到的 cmd：system.health、system.config_update、agent.list；项目和频道用外壳读到的 project.list、channel.list。
import { isOwner } from '../model.js';
import { esc, I } from '../ui.js';
import { renderGrantSummaryRow } from './users.js';

const REPO = 'https://github.com/imwower/octopus';
const DAY = 24 * 3600_000;
const MIN_UPLOAD_MB = 1;
const MAX_UPLOAD_MB = 1024;
// daemon 的版本是 bootloader 给的镜像引用，不经 bootloader 运行时没有；bootloader 自己没有版本号，不显示（design.md 第 5.4 节）。
const version = daemon => (daemon.version ? `<code>${esc(daemon.version)}</code>` : '<span class="muted">未经 bootloader 启动</span>');
const internal = p => (p.kind === 'internal' ? ' <span class="tag">内部</span>' : '');
const page = (title, body) => `<div class="head"><h1>${title}</h1></div><div class="scroll"><div class="pad">${body}</div></div>`;

export function systemPages(ctx, accounts) {
  const st = () => ctx.state('system', () => ({ uploadDraft: null, uploadSaving: false, uploadErr: '' }));
  const sortedProjects = () => ctx.sortProjects(ctx.P.projects);
  const agentsOf = (agents, p) => agents.filter(a => a.project === p.id);
  const currentUploadMb = () => {
    const bytes = ctx.data('health').value?.max_upload_bytes ?? ctx.maxUploadBytes?.() ?? 100 * 1024 * 1024;
    return Math.round(bytes / (1024 * 1024));
  };

  async function saveUploadLimit() {
    const S = st();
    if (S.uploadSaving) return;
    const input = typeof document !== 'undefined' ? document.querySelector('#sys-upload-limit') : null;
    const raw = String(input?.value ?? S.uploadDraft ?? currentUploadMb()).trim();
    if (!/^\d+$/.test(raw)) {
      S.uploadDraft = raw;
      S.uploadErr = '请输入 1 到 1024 之间的整数';
      ctx.S.focus = '#sys-upload-limit';
      ctx.render();
      return;
    }
    const mb = Number(raw);
    if (!Number.isInteger(mb) || mb < MIN_UPLOAD_MB || mb > MAX_UPLOAD_MB) {
      S.uploadDraft = raw;
      S.uploadErr = '请输入 1 到 1024 之间的整数';
      ctx.S.focus = '#sys-upload-limit';
      ctx.render();
      return;
    }
    const pageState = ctx.P;
    S.uploadDraft = raw;
    S.uploadSaving = true;
    S.uploadErr = '';
    ctx.render();
    try {
      const res = await ctx.write('sys-upload-limit', 'system.config_update', { max_upload_mb: mb });
      if (pageState !== ctx.P) return;
      ctx.syncHealthLimits?.(res);
      const d = ctx.data('health');
      if (d.value) d.value = { ...d.value, max_upload_bytes: res.max_upload_bytes, upload_limit: res.upload_limit };
      S.uploadDraft = null;
      S.uploadErr = '';
    } catch (error) {
      if (pageState !== ctx.P) return;
      console.error(error);
      S.uploadErr = '无法保存上传上限，请重试。';
      ctx.S.focus = '#sys-upload-limit';
    } finally {
      if (pageState === ctx.P) {
        S.uploadSaving = false;
        ctx.render();
      }
    }
  }

  function uploadLimitCard() {
    const S = st();
    const cur = currentUploadMb();
    const draft = S.uploadDraft ?? String(cur);
    const dirty = draft.trim() !== String(cur);
    return `<section class="card"><div class="card-head"><h2>文件上传</h2></div>
      <div class="prefs">
        <label class="pref" for="sys-upload-limit">单文件上限<span class="upload-limit-ctrl"><input id="sys-upload-limit" class="txt upload-limit-input" type="number" inputmode="numeric" min="${MIN_UPLOAD_MB}" max="${MAX_UPLOAD_MB}" step="1" value="${esc(draft)}" ${S.uploadSaving ? 'disabled' : ''}><span class="muted small" translate="no">MiB</span><button class="btn sm" id="sys-upload-save" data-act="sys-upload-save" ${S.uploadSaving || !dirty ? 'disabled' : ''}>${S.uploadSaving ? '保存中…' : '保存'}</button></span></label>
        <span class="field-err" id="sys-upload-err" role="alert"${S.uploadErr ? '' : ' hidden'}>${esc(S.uploadErr)}</span>
      </div></section>`;
  }

  function systemAboutCard() {
    const d = ctx.data('health');
    const daemon = d.value?.daemon;
    const days = daemon ? Math.max(0, Math.floor((Date.now() - Date.parse(daemon.started_at)) / DAY)) : null;
    const body = `<div class="sys-about">
      <div class="sys-about-brand"><img src="assets/logo.png" width="56" height="56" alt=""><strong translate="no">Octopus</strong></div>
      <dl class="kv">
        ${daemon ? `<dt>版本</dt><dd>${version(daemon)}</dd><dt>运行时间</dt><dd>已运行 ${days} 天</dd>` : ''}
        <dt>GitHub</dt><dd><a href="${REPO}" target="_blank" rel="noopener" translate="no">${REPO.replace('https://', '')}</a></dd>
      </dl>
    </div>`;
    return `<section class="card"><div class="card-head"><h2>关于</h2></div>${body}</section>${d.failed ? ctx.failBlock('data-retry') : ''}`;
  }

  function myGrantsCard() {
    const list = Array.isArray(ctx.P.rules) ? ctx.P.rules : (ctx.P.me?.grants ?? []);
    const projectName = id => ctx.projectOf(id)?.name ?? id ?? '';
    const body = list.length
      ? `<ul class="list grant-list">${list.map(r => renderGrantSummaryRow(r, { projectName, time: ctx.time, canRevoke: false })).join('')}</ul>`
      : '<div class="card-empty"><span>暂无生效授权</span></div>';
    return `<section class="card" id="my-grants-card"><div class="card-head"><h2>我的授权</h2></div>${body}</section>`;
  }

  function generalView() {
    const owner = isOwner(ctx.P);
    if (!owner) {
      return page('常规', `${ctx.prefsCard()}${accounts.accountCard()}${myGrantsCard()}`);
    }
    return page('常规', `${ctx.slotWidgets?.('system.top', { projectId: ctx.P.projectId }) ?? ''}${ctx.prefsCard()}${accounts.accountCard()}${uploadLimitCard()}${systemAboutCard()}${accounts.uiVersionsCard()}`);
  }

  // 项目列表：点名称切入它的频道，“设置”打开项目设置。
  function projectsView() {
    const agents = ctx.data('agents').value;
    const rows = sortedProjects().map(p => `<li class="project-row" id="project-row-${esc(p.id)}" tabindex="-1"><div class="item-row"><button class="link item-main" data-act="proj" data-id="${esc(p.id)}"><span class="item-name"><span translate="no">${esc(p.name)}</span>${internal(p)}</span></button><span class="muted small">${ctx.channelsOf(p.id).length} 个频道</span>${agents ? `<span class="muted small">${agentsOf(agents, p).length} 个 Agent</span>` : ''}<button class="btn sm" data-act="go" data-view="project-settings" data-pid="${esc(p.id)}">设置</button></div></li>`).join('');
    return `<div class="head"><h1>项目</h1><button class="btn sm" id="newproj-btn" data-act="newproj">${I.plus}新建</button></div><div class="scroll"><div class="pad">
      <section class="card">${rows ? `<ul class="list">${rows}</ul>` : '<div class="card-empty"><span>还没有项目</span></div>'}</section></div></div>`;
  }

  return {
    views: { general: generalView, projects: projectsView },
    keys: { general: () => (isOwner(ctx.P) ? ['health'] : []), projects: ['agents'] },
    acts: {
      'sys-upload-save': () => { saveUploadLimit(); return false; },
    },
    enter: { 'sys-upload-limit': 'sys-upload-save' },
    onInput(e) {
      if (e.target.id !== 'sys-upload-limit') return false;
      const S = st();
      S.uploadDraft = e.target.value;
      S.uploadErr = '';
      const errEl = typeof document !== 'undefined' ? document.querySelector('#sys-upload-err') : null;
      if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
      const saveBtn = typeof document !== 'undefined' ? document.querySelector('#sys-upload-save') : null;
      if (saveBtn) saveBtn.disabled = S.uploadSaving || e.target.value.trim() === String(currentUploadMb());
      return false;
    },
  };
}
