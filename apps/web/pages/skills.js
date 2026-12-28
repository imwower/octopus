// 设置 · 技能（全局技能库、轻量修订切换、宿主机白名单安全扫描与导入，docs/ui.md 第 6.4 节）。
import { esc, field } from '../ui.js';

const HOST_ROOTS = ['claude', 'codex', 'agents', 'agy'];
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function skillPages(ctx) {
  const st = () => ctx.state('skills', () => ({
    sel: null,
    q: '',
    detailTab: 'body',
    busy: null,
    err: null,
    expandedRev: null,
  }));
  const listData = () => ctx.data('skills');
  const skills = () => listData().value ?? [];
  const byId = id => skills().find(s => s.id === id);

  function invalidateSkillCaches(skillId) {
    const keys = Object.keys(ctx.P.data).filter(k =>
      k === 'skills'
      || (skillId ? k === `skill:${skillId}` : k.startsWith('skill:'))
      || k.startsWith('projectSkills:'));
    if (keys.length) ctx.invalidateData(...keys);
  }

  function view() {
    const head = '<div class="head"><h1>技能</h1><button type="button" class="btn sm" id="skill-import" data-act="skill-import">从本机导入</button><button type="button" class="btn sm primary" id="skill-add" data-act="skill-add">新建技能</button></div>';
    const got = ctx.need('skills');
    if (got.block) return `${head}<div class="scroll"><div class="pad">${got.block}</div></div>`;
    const S = st();
    const all = skills();
    const q = S.q.trim().toLowerCase();
    const filtered = all.filter(s => !q
      || s.name.toLowerCase().includes(q)
      || s.slug.toLowerCase().includes(q)
      || (s.description ?? '').toLowerCase().includes(q));
    const selected = filtered.find(s => s.id === S.sel) ?? filtered[0] ?? null;
    const rows = filtered.map(s => `<li class="pg-row"><button type="button" class="grp-item conn-item skill-list-btn" data-act="skill-sel" data-v="${esc(s.id)}" aria-current="${selected?.id === s.id}"><span class="skill-row-main"><span class="ellip" translate="no">${esc(s.name)}</span><code class="skill-row-slug muted small" translate="no">${esc(s.slug)}</code></span><span class="tag" translate="no">v${s.active_revision}</span></button></li>`).join('');
    const empty = '<li class="card-empty"><span>还没有技能</span><div class="skill-empty-actions"><button type="button" class="btn sm" data-act="skill-import">从本机导入</button><button type="button" class="btn sm primary" data-act="skill-add">新建技能</button></div></li>';
    return `${head}<div class="scroll"><div class="pad"><div class="split prog-split"><div class="card prog-list conn-list"><div class="search"><input class="txt" id="skill-q" type="search" value="${esc(S.q)}" placeholder="搜索技能" aria-label="搜索技能"></div><ul>${rows || (all.length ? '<li class="pad-s muted small">没有匹配的技能</li>' : empty)}</ul></div>${selected ? detailPanel(selected) : ''}</div></div></div>`;
  }

  function detailPanel(summary) {
    const S = st();
    if (S.detailId !== summary.id) {
      S.detailId = summary.id;
      S.detailTab = 'body';
      S.expandedRev = null;
      S.err = null;
    }
    const d = ctx.data(`skill:${summary.id}`);
    const s = d.value ?? summary;
    const tab = S.detailTab === 'revs' ? 'revs' : 'body';
    const revisions = Array.isArray(d.value?.revisions) ? d.value.revisions : [];
    const revCount = revisions.length ? `<span class="pg-count muted small" translate="no">${revisions.length}</span>` : '';
    const sourceHtml = s.source_kind === 'host_import'
      ? `<span>本机导入</span>${s.source_ref ? ` <code translate="no">${esc(s.source_ref)}</code>` : ''}`
      : '<span>手动创建</span>';
    const projLinks = (s.enabled_projects ?? []).length
      ? s.enabled_projects.map(pid => `<button type="button" class="link" data-act="go" data-view="project-settings" data-pid="${esc(pid)}" data-tab="skill" translate="no">${esc(ctx.projectOf(pid)?.name ?? pid)}</button>`).join('')
      : '<span class="muted small">未启用</span>';
    const facts = `<dl class="svc-facts">
      <dt>来源</dt><dd class="svc-chips">${sourceHtml}</dd>
      <dt>生效版本</dt><dd translate="no">v${s.active_revision}</dd>
      <dt>更新人</dt><dd translate="no">${esc(s.updated_by || '—')}</dd>
      <dt>更新时间</dt><dd translate="no">${ctx.time(s.updated_at)}</dd>
      <dt>已启用项目</dt><dd class="svc-chips">${projLinks}</dd>
    </dl>`;
    const tabs = [['body', '正文', ''], ['revs', '修订历史', revCount]]
      .map(([k, l, b]) => `<button type="button" role="tab" id="skill-tab-${k}" aria-selected="${tab === k}"${tab === k ? '' : ' tabindex="-1"'} aria-controls="skill-panel-${k}" data-act="skill-detail-tab" data-v="${k}"><span>${l}</span>${b}</button>`).join('');

    let panelBody;
    if (d.value === undefined) {
      panelBody = d.failed ? ctx.failBlock('data-retry') : ctx.skeleton();
    } else if (tab === 'body') {
      panelBody = `<pre class="skill-body" translate="no">${esc(d.value.body ?? '')}</pre>`;
    } else {
      panelBody = revisionsList(d.value, S);
    }

    return `<div class="prog-detail-col"><div class="card prog-detail">
      <div class="item-row">
        <h2 class="item-main"><span translate="no">${esc(s.name)}</span></h2>
        <code translate="no">${esc(s.slug)}</code>
        <span class="tag" translate="no">v${s.active_revision}</span>
        <button type="button" class="btn sm" id="skill-edit" data-act="skill-edit" data-id="${esc(s.id)}"${d.value === undefined ? ' disabled' : ''}>编辑</button>
        <button type="button" class="btn sm danger" id="skill-del" data-act="skill-del" data-id="${esc(s.id)}">删除</button>
      </div>
      ${S.err === s.id ? '<span class="field-err" role="alert">无法切换修订，请重试。</span>' : ''}
      ${s.description ? `<p class="muted small" translate="no">${esc(s.description)}</p>` : ''}
      ${facts}
      <div class="pg-tabbar"><div class="seg-tabs" role="tablist">${tabs}</div></div>
      <section class="pg-panel" role="tabpanel" id="skill-panel-${tab}" aria-labelledby="skill-tab-${tab}">${panelBody}</section>
    </div></div>`;
  }

  function revisionsList(skill, S) {
    const revs = skill.revisions ?? [];
    if (!revs.length) return '<div class="card-empty"><span>暂无修订记录</span></div>';
    return `<ul class="list skill-rev-list">${revs.map(r => {
      const active = r.revision === skill.active_revision;
      const expanded = S.expandedRev === r.revision;
      const busy = S.busy === `${skill.id}:${r.revision}`;
      return `<li class="skill-rev-item">
        <div class="skill-rev-row">
          <div class="skill-rev-meta">
            <span class="tag" translate="no">v${r.revision}</span>
            ${active ? '<span class="pill s-ok">当前生效</span>' : ''}
            <span class="muted small" translate="no">${esc(r.updated_by || '—')}</span>
            <span class="muted small" translate="no">${ctx.time(r.updated_at)}</span>
            ${r.note ? `<span class="muted small skill-rev-note" translate="no">${esc(r.note)}</span>` : ''}
          </div>
          <div class="skill-rev-actions">
            <button type="button" class="btn sm" data-act="skill-rev-toggle" data-rev="${r.revision}" aria-label="${expanded ? `收起 v${r.revision} 正文` : `查看 v${r.revision} 正文`}">${expanded ? '收起' : '查看'}</button>
            ${active ? '' : `<button type="button" class="btn sm" data-act="skill-activate" data-id="${esc(skill.id)}" data-rev="${r.revision}" aria-label="设为生效 v${r.revision}"${busy || S.busy ? ' disabled' : ''}>设为生效</button>`}
          </div>
        </div>
        ${expanded ? `<pre class="skill-body skill-rev-body" translate="no">${esc(r.body ?? '')}</pre>` : ''}
      </li>`;
    }).join('')}</ul>`;
  }

  function editModal(m) {
    const editing = Boolean(m.id);
    const slugRow = editing
      ? `<dl class="kv"><dt>标识</dt><dd><code translate="no">${esc(m.slug)}</code></dd></dl>`
      : field('slug', '标识', { hint: '标识将自动生成' }, m);
    const body = `${field('name', '名称', { req: true }, m)}${slugRow}${field('description', '简介', {}, m)}<label class="field" for="f-body"><span>正文 <span class="req" aria-hidden="true">*</span></span><textarea class="txt area skill-body-input" id="f-body" data-field="body" rows="12" spellcheck="false"${m.errs.body ? ' aria-invalid="true" aria-describedby="f-body-err"' : ''}>${esc(m.form.body ?? '')}</textarea>${m.errs.body ? `<span class="field-err" id="f-body-err">${esc(m.errs.body)}</span>` : ''}</label>${field('note', '修订说明', {}, m)}`;
    return {
      title: editing ? '编辑技能' : '新建技能',
      modalClass: 'modal-md',
      body,
      actions: `<button type="button" class="btn primary" id="skill-save" data-act="skill-save"${m.busy ? ' disabled' : ''}>保存</button>`,
    };
  }

  async function saveSkill() {
    const m = ctx.P.modal;
    if (!m || m.busy) return;
    ctx.readModal();
    const name = String(m.form.name ?? '').trim();
    const slug = String(m.form.slug ?? '').trim();
    const description = String(m.form.description ?? '').trim();
    const body = String(m.form.body ?? '');
    const note = String(m.form.note ?? '').trim();
    const errs = {};
    if (!name) errs.name = '请填写名称';
    if (!m.id && slug && !SLUG_RE.test(slug.toLowerCase())) errs.slug = '技能标识格式不正确';
    if (!body.trim()) errs.body = '请填写技能正文';
    if (Object.keys(errs).length) {
      const first = errs.name ? '#f-name' : errs.slug ? '#f-slug' : '#f-body';
      ctx.failModal(errs, first);
      return;
    }
    const op = m.id ? 'skill.update' : 'skill.create';
    const args = m.id
      ? { id: m.id, name, description, body, note }
      : { name, ...(slug ? { slug } : {}), description, body, note };
    await ctx.submit(m, `skill:${m.id || 'create'}`, op, args, {
      done(res) {
        const saved = res?.skill;
        if (saved?.id) st().sel = saved.id;
        invalidateSkillCaches(saved?.id);
        ctx.refresh('skills', ...(saved?.id ? [`skill:${saved.id}`] : []));
      },
      fail(error) {
        const detail = String(error?.detail ?? '');
        if (error?.code === 'CONFLICT' || /已存在同标识/.test(detail)) {
          ctx.failModal({ slug: '已存在同标识技能' }, '#f-slug');
          return;
        }
        if (/标识/.test(detail)) {
          ctx.failModal({ slug: '技能标识格式不正确' }, '#f-slug');
          return;
        }
        ctx.failModal({ _: '无法保存，请重试。' }, '#skill-save');
      },
    });
  }

  function delModal(m) {
    const s = byId(m.id);
    const name = s?.name ?? m.name ?? m.id;
    return {
      title: '删除技能？',
      modalClass: 'modal-sm',
      body: `<p><strong translate="no">${esc(name)}</strong></p><p class="muted small">删除后将在所有已启用项目中停用，且不可恢复。</p>`,
      actions: `<button type="button" class="btn danger" id="skill-del-ok" data-act="skill-del-ok" data-id="${esc(m.id)}"${m.busy ? ' disabled' : ''}>删除</button>`,
    };
  }

  async function deleteSkill(id) {
    const m = ctx.P.modal;
    if (!m || m.busy) return;
    await ctx.submit(m, `skill-del:${id}`, 'skill.delete', { id }, {
      done() {
        if (st().sel === id) st().sel = null;
        invalidateSkillCaches();
        ctx.refresh('skills');
      },
      fail: () => ctx.failModal({ _: '无法删除，请重试。' }, '#skill-del-ok'),
    });
  }

  async function activateRevision(id, revision) {
    const S = st(), page = ctx.P;
    if (S.busy) return;
    S.busy = `${id}:${revision}`;
    S.err = null;
    ctx.render();
    try {
      await ctx.write(`skill-activate:${id}:${revision}`, 'skill.activate', { id, revision });
      if (ctx.P !== page) return;
      invalidateSkillCaches(id);
      await ctx.refresh('skills', `skill:${id}`);
    } catch (error) {
      if (!ctx.gone(error, page)) S.err = id;
    } finally {
      S.busy = null;
      if (ctx.P === page) ctx.render();
    }
  }

  async function runHostScan(m) {
    const page = ctx.P;
    if (!m || m.kind !== 'skill-import') return;
    m.scanning = true;
    m.scanErr = '';
    ctx.render();
    try {
      const roots = m.roots.length ? m.roots : HOST_ROOTS;
      const res = await ctx.cmd('skill.scan_host', { roots });
      if (ctx.P !== page || ctx.P.modal !== m) return;
      m.items = Array.isArray(res?.items) ? res.items : [];
      const valid = new Set(m.items.map(item => `${item.root}:${item.slug}`));
      m.picked = m.picked.filter(k => valid.has(k));
    } catch (error) {
      if (ctx.gone(error, page) || ctx.P.modal !== m) return;
      console.error('skill.scan_host failed', error);
      m.scanErr = '扫描失败，请重试。';
    } finally {
      if (ctx.P === page && ctx.P.modal === m) {
        m.scanning = false;
        ctx.render();
      }
    }
  }

  function importModal(m) {
    const rootsBar = `<div class="skill-import-bar">
      <div class="skill-root-chips" role="group" aria-label="扫描目录">${HOST_ROOTS.map(r => `<label class="skill-root-chip"><input type="checkbox" data-act="skill-import-root" data-v="${r}"${m.roots.includes(r) ? ' checked' : ''}${m.scanning || m.busy ? ' disabled' : ''}><code translate="no">${r}</code></label>`).join('')}</div>
      <button type="button" class="btn sm" data-act="skill-import-rescan"${m.scanning || m.busy ? ' disabled' : ''}>重新扫描</button>
    </div>`;
    const conflictBar = `<div class="skill-import-opts">
      <div class="pref"><span>同名处理</span><div class="seg" role="group" aria-label="同名处理">${[['skip', '跳过同名'], ['overwrite', '覆盖更新']].map(([v, l]) => `<button type="button" data-act="skill-import-conflict" data-v="${v}" aria-pressed="${m.conflict === v}"${m.busy ? ' disabled' : ''}>${l}</button>`).join('')}</div></div>
      ${m.items.length ? `<div class="skill-pick-actions"><button type="button" class="link small" data-act="skill-import-all" data-v="all"${m.busy ? ' disabled' : ''}>全选</button><button type="button" class="link small" data-act="skill-import-all" data-v="none"${m.busy ? ' disabled' : ''}>清空选择</button></div>` : ''}
    </div>`;
    let listHtml;
    if (m.scanning) {
      listHtml = '<div class="card-empty"><span>正在扫描…</span></div>';
    } else if (m.scanErr) {
      listHtml = `<div class="pad-s"><span class="field-err" role="alert">${esc(m.scanErr)}</span></div>`;
    } else if (!m.items.length) {
      listHtml = '<div class="card-empty"><span>未扫描到可导入技能</span></div>';
    } else {
      listHtml = `<ul class="list skill-import-list">${m.items.map(item => {
        const key = `${item.root}:${item.slug}`;
        const checked = m.picked.includes(key);
        return `<li><label class="skill-import-row"><input type="checkbox" data-act="skill-import-pick" data-v="${esc(key)}" aria-label="选择 ${esc(item.name)}"${checked ? ' checked' : ''}${m.busy ? ' disabled' : ''}><div class="skill-import-main"><div class="skill-import-head"><span class="skill-import-name" translate="no">${esc(item.name)}</span><code translate="no">${esc(item.source_ref)}</code>${item.exists ? `<span class="tag">已存在</span>` : ''}</div>${item.description ? `<span class="muted small ellip" translate="no">${esc(item.description)}</span>` : ''}</div></label></li>`;
      }).join('')}</ul>`;
    }
    const label = m.picked.length ? `导入 (${m.picked.length})` : '导入';
    return {
      title: '从本机导入',
      modalClass: 'modal-md',
      body: `${rootsBar}${conflictBar}${listHtml}`,
      actions: `<button type="button" class="btn primary" id="skill-import-ok" data-act="skill-import-ok"${m.busy || m.scanning || !m.picked.length ? ' disabled' : ''}>${label}</button>`,
    };
  }

  async function submitImport() {
    const m = ctx.P.modal;
    if (!m || m.busy || !m.picked.length) return;
    const items = m.picked.map(key => {
      const idx = key.indexOf(':');
      return { root: key.slice(0, idx), slug: key.slice(idx + 1) };
    });
    await ctx.submit(m, 'skill-import', 'skill.import_host', { items, on_conflict: m.conflict }, {
      done(res) {
        const first = res?.imported?.[0] ?? res?.updated?.[0];
        if (first?.id) st().sel = first.id;
        invalidateSkillCaches();
        ctx.refresh('skills', ...(first?.id ? [`skill:${first.id}`] : []));
      },
      fail: () => ctx.failModal({ _: '导入失败，请重试。' }, '#skill-import-ok'),
    });
  }

  return {
    views: { skills: view },
    keys: { skills: ['skills'] },
    modals: { 'skill-edit': editModal, 'skill-del': delModal, 'skill-import': importModal },
    enter: { 'f-name': 'skill-save', 'f-slug': 'skill-save', 'f-description': 'skill-save', 'f-note': 'skill-save' },
    acts: {
      'skill-sel': el => {
        st().sel = el.dataset.v;
        ctx.data(`skill:${el.dataset.v}`);
      },
      'skill-detail-tab': el => {
        st().detailTab = el.dataset.v;
        ctx.S.focus = `#skill-tab-${el.dataset.v}`;
      },
      'skill-add': el => {
        ctx.openModal({ kind: 'skill-edit', form: { name: '', slug: '', description: '', body: '', note: '' } }, el);
        ctx.S.focus = '#f-name';
      },
      'skill-edit': el => {
        const id = el.dataset.id;
        const d = ctx.data(`skill:${id}`).value;
        if (!d) return false;
        ctx.openModal({
          kind: 'skill-edit',
          id: d.id,
          slug: d.slug,
          form: { name: d.name ?? '', description: d.description ?? '', body: d.body ?? '', note: '' },
        }, el);
        ctx.S.focus = '#f-name';
      },
      'skill-save': () => { void saveSkill(); return false; },
      'skill-del': el => {
        const id = el.dataset.id;
        const s = byId(id);
        ctx.openModal({ kind: 'skill-del', id, name: s?.name ?? id }, el);
        ctx.S.focus = '#skill-del-ok';
      },
      'skill-del-ok': el => { void deleteSkill(el.dataset.id); return false; },
      'skill-rev-toggle': el => {
        const S = st();
        const rev = Number(el.dataset.rev);
        S.expandedRev = S.expandedRev === rev ? null : rev;
      },
      'skill-activate': el => {
        void activateRevision(el.dataset.id, Number(el.dataset.rev));
        return false;
      },
      'skill-import': el => {
        const modal = {
          kind: 'skill-import',
          roots: [...HOST_ROOTS],
          conflict: 'skip',
          items: [],
          picked: [],
          scanning: true,
          scanErr: '',
        };
        ctx.openModal(modal, el);
        void runHostScan(ctx.P.modal);
      },
      'skill-import-root': el => {
        const m = ctx.P.modal;
        if (!m || m.kind !== 'skill-import') return false;
        const r = el.dataset.v;
        const next = m.roots.includes(r) ? m.roots.filter(x => x !== r) : [...m.roots, r];
        if (!next.length) return false;
        m.roots = next;
        void runHostScan(m);
        return false;
      },
      'skill-import-rescan': () => {
        void runHostScan(ctx.P.modal);
        return false;
      },
      'skill-import-conflict': el => {
        const m = ctx.P.modal;
        if (!m || m.kind !== 'skill-import') return false;
        m.conflict = el.dataset.v === 'overwrite' ? 'overwrite' : 'skip';
      },
      'skill-import-pick': el => {
        const m = ctx.P.modal;
        if (!m || m.kind !== 'skill-import') return false;
        const key = el.dataset.v;
        m.picked = m.picked.includes(key) ? m.picked.filter(x => x !== key) : [...m.picked, key];
      },
      'skill-import-all': el => {
        const m = ctx.P.modal;
        if (!m || m.kind !== 'skill-import') return false;
        m.picked = el.dataset.v === 'all' ? m.items.map(item => `${item.root}:${item.slug}`) : [];
      },
      'skill-import-ok': () => { void submitImport(); return false; },
    },
    onInput(e) {
      if (e.target.id === 'skill-q') { st().q = e.target.value; return true; }
      return false;
    },
  };
}
