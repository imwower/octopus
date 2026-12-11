// 设置 · 常规与项目列表（docs/ui.md 第 7.1、7.1.2 节）。
// 用到的 cmd：system.health、agent.list；项目和频道用外壳读到的 project.list、channel.list。
import { esc, I } from '../ui.js';

const REPO = 'https://github.com/imwower/octopus';
const DAY = 24 * 3600_000;
// daemon 的版本是 bootloader 给的镜像引用，不经 bootloader 运行时没有；bootloader 自己没有版本号，不显示（design.md 第 5.4 节）。
const version = daemon => (daemon.version ? `<code>${esc(daemon.version)}</code>` : '<span class="muted">未经 bootloader 启动</span>');
const internal = p => (p.kind === 'internal' ? ' <span class="tag">内部</span>' : '');
const page = (title, body) => `<div class="head"><h1>${title}</h1></div><div class="scroll"><div class="pad">${body}</div></div>`;

export function systemPages(ctx, accounts) {
  const sortedProjects = () => ctx.sortProjects(ctx.P.projects);
  const agentsOf = (agents, p) => agents.filter(a => a.project === p.id);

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

  function generalView() {
    return page('常规', `${ctx.slotWidgets?.('system.top', { projectId: ctx.P.projectId }) ?? ''}${ctx.prefsCard()}${accounts.accountCard()}${systemAboutCard()}${accounts.uiVersionsCard()}`);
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
    keys: { general: ['health'], projects: ['agents'] },
  };
}
