import { esc, I } from '../ui.js';

const isRunning = x => x?.status === 'running';
const vncUrl = id => `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/browser/vnc/${encodeURIComponent(id)}`;

export function browsersPages(ctx) {
  const st = () => ctx.state('browsers', () => ({ channels: new Map(), attempted: new Set() }));
  const servicesOf = () => ctx.data('browsers').value?.apps ?? [];
  const svcOf = name => servicesOf().find(s => s.name === name);
  // ---------- 画面连接 ----------
  // 同一时间只有一个 RFB；停靠和悬浮各有自己的 scope。
  let conn = null;
  const pending = new Set();
  const pagePending = new Set();
  const pageKey = (target, id) => JSON.stringify([target, id]);
  function connect(id) {
    const holder = document.createElement('div');
    for (const [k, v] of Object.entries({ flex: '1 1 0', minHeight: '0', minWidth: '0', position: 'relative' })) holder.style[k] = v;
    const c = conn = { id, holder, rfb: null, state: 'connecting', poll: null, focused: false };
    // 渲染时整页重写，画面里有焦点时记下，渲染后还给它。
    const focusIn = () => { c.focused = true; };
    const focusOut = e => { if (e.relatedTarget) c.focused = false; };
    holder.addEventListener('focusin', focusIn);
    holder.addEventListener('focusout', focusOut);
    c.clearFocus = () => {
      holder.removeEventListener('focusin', focusIn);
      holder.removeEventListener('focusout', focusOut);
    };
    import('/vendor/novnc/core/rfb.js').then(({ default: RFB }) => {
      if (conn !== c) return;
      const rfb = new RFB(holder, vncUrl(id), { wsProtocols: ['binary'] });
      Object.assign(rfb, { scaleViewport: true, resizeSession: false, clipViewport: false, background: 'transparent' });
      const onConnect = () => { if (conn === c) { c.state = 'connected'; ctx.render(); } };
      // 实例可能已停止，刷新状态后显示对应的恢复动作。
      const onDisconnect = () => {
        c.clearRfb();
        if (conn !== c) return;
        clearInterval(c.poll);
        c.poll = null;
        c.rfb = null;
        c.state = 'lost';
        ctx.refresh('browsers');
        ctx.render();
      };
      c.clearRfb = () => {
        rfb.removeEventListener('connect', onConnect);
        rfb.removeEventListener('disconnect', onDisconnect);
        c.clearRfb = null;
      };
      rfb.addEventListener('connect', onConnect);
      rfb.addEventListener('disconnect', onDisconnect);
      c.rfb = rfb;
    }, error => {
      if (conn !== c) return;
      console.error(error);
      c.state = 'lost';
      ctx.render();
    });
  }
  function disconnect() {
    if (!conn) return;
    const c = conn;
    conn = null;
    clearInterval(c.poll);
    c.clearFocus();
    c.clearRfb?.();
    c.rfb?.disconnect();
    c.holder.remove();
  }
  function after() {
    const slot = document.querySelector('[data-vnc]');
    const id = slot?.dataset.vnc;
    if (conn && (conn.id !== id || conn.scope !== slot?.dataset.scope)) disconnect();
    const canvas = document.querySelector('[data-br-autostart]');
    if (!slot && canvas) {
      const S = st(), x = svcOf(canvas.dataset.brAutostart);
      if (x?.status === 'stopped' && !S.attempted.has(x.name) && !pending.has(x.name) && !ctx.P.busy[`br:${x.name}`]) {
        queueMicrotask(() => {
          if (!canvas.isConnected || S.attempted.has(x.name) || pending.has(x.name)) return;
          S.attempted.add(x.name);
          void act(x.name, 'browsers.start', { name: x.name });
        });
      }
    }
    if (!slot || pending.has(slot.dataset.brName)) return;
    if (!conn) { connect(id); conn.scope = slot.dataset.scope; }
    const c = conn;
    st().attempted.add(slot.dataset.brName);
    if (c.state === 'connected') {
      c.poll ??= setInterval(() => {
        if (conn === c && c.state === 'connected' && document.visibilityState !== 'hidden' && !ctx.data('browsers').loading) ctx.refresh('browsers');
      }, 3000);
    } else if (c.poll !== null) {
      clearInterval(c.poll);
      c.poll = null;
    }
    if (conn.holder.parentElement !== slot) slot.append(conn.holder);
    if (conn.focused && document.activeElement === document.body) conn.rfb?.focus();
  }
  const desktop = () => window.innerWidth > 760;
  const canDock = () => Boolean(st().channel && desktop() && ctx.channelOf(st().channel));
  const label = name => svcOf(name)?.label ?? ({ chrome: 'Chrome', firefox: 'Firefox' }[name]) ?? name ?? '浏览器';
  let drag;
  const storageKey = 'octopus-browser-window';
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  function fit(g) {
    const w = clamp(g.w, Math.min(480, window.innerWidth - 16), window.innerWidth - 16);
    const h = clamp(g.h, Math.min(320, window.innerHeight - 16), window.innerHeight - 16);
    return { w, h, x: clamp(g.x, 8, Math.max(8, window.innerWidth - w - 8)), y: clamp(g.y, 8, Math.max(8, window.innerHeight - Math.min(h, 160))) };
  }
  function geometry() {
    let saved;
    try { saved = JSON.parse(localStorage.getItem(storageKey)); } catch { /* 浏览器可能禁止存储 */ }
    const g = saved && ['x', 'y', 'w', 'h'].every(k => Number.isFinite(saved[k])) ? saved : { x: (window.innerWidth - 800) / 2, y: 64, w: 800, h: 560 };
    return desktop() ? fit(g) : g;
  }
  const css = g => `left:${g.x}px;top:${g.y}px;width:${g.w}px;height:${g.h}px`;
  function inDockZone(x, y) {
    if (x >= window.innerWidth - 72) return true;
    const tabs = document.querySelector('.panel .drawer-tabs')?.getBoundingClientRect();
    return Boolean(tabs && x >= tabs.left && x <= tabs.right && y >= tabs.top && y <= tabs.bottom);
  }
  function setDockZone(active) {
    document.querySelector('.br-dock-zone')?.classList.toggle('is-active', active);
  }
  function endPointer() {
    const active = drag;
    drag = null;
    if (active?.capture.hasPointerCapture?.(active.id)) active.capture.releasePointerCapture(active.id);
    document.querySelector('.br-window')?.classList.remove('is-dragging', 'is-resizing');
    setDockZone(false);
  }
  function pointer(e) {
    const S = st();
    if (e.type === 'pointerdown') {
      const handle = e.target.closest('[data-br-handle]');
      if (drag || !desktop() || e.button !== 0 || !handle || e.target.closest('.br-window button')) return;
      const kind = handle.dataset.brHandle;
      drag = { id: e.pointerId, kind, x: e.clientX, y: e.clientY, g: S.g, armed: kind === 'move' && !inDockZone(e.clientX, e.clientY), docking: false };
      if (kind !== 'tab') e.preventDefault();
      drag.capture = kind === 'tab' ? handle : e.currentTarget;
      drag.capture.setPointerCapture(e.pointerId);
    } else if (drag?.id === e.pointerId) {
      if (e.type === 'lostpointercapture' && e.target !== drag.capture) return;
      if (e.type !== 'pointermove') {
        const shouldDock = e.type === 'pointerup' && drag.docking && canDock() && inDockZone(e.clientX, e.clientY);
        if (shouldDock) {
          endPointer();
          acts['br-dock']();
          ctx.render();
          return;
        }
        if (S.overlay && drag.kind !== 'tab') {
          S.g = fit(S.g);
          try { localStorage.setItem(storageKey, JSON.stringify(S.g)); } catch { /* 浏览器可能禁止存储 */ }
        }
        endPointer();
        return;
      }
      let dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (drag.kind === 'move' && !drag.moved && Math.hypot(dx, dy) <= 6) return;
      if (drag.kind === 'tab') {
        if (Math.hypot(dx, dy) <= 36) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.capture = e.currentTarget;
        ctx.floatDrawerBrowser();
        Object.assign(drag, { kind: 'move', g: { ...S.g, x: e.clientX - 80, y: e.clientY - 18 }, x: e.clientX, y: e.clientY, moved: true, armed: !inDockZone(e.clientX, e.clientY), docking: false });
        dx = dy = 0;
      }
      const { kind, g } = drag;
      const width = kind.includes('e') ? g.w + dx : kind.includes('w') ? g.w - dx : g.w;
      const height = kind.includes('s') ? g.h + dy : kind.includes('n') ? g.h - dy : g.h;
      const size = kind === 'move' ? g : fit({ ...g, w: width, h: height });
      S.g = fit({ ...size, x: g.x + (kind === 'move' ? dx : kind.includes('w') ? g.w - size.w : 0), y: g.y + (kind === 'move' ? dy : kind.includes('n') ? g.h - size.h : 0) });
      const win = document.querySelector('.br-window');
      win?.classList.add(kind === 'move' ? 'is-dragging' : 'is-resizing');
      if (win) for (const [key, value] of css(S.g).split(';').map(part => part.split(':'))) win.style.setProperty(key, value);
      if (kind !== 'move') return;
      drag.moved = true;
      if (canDock()) {
        const inZone = inDockZone(e.clientX, e.clientY);
        if (!inZone) drag.armed = true;
        drag.docking = drag.armed && inZone;
        setDockZone(drag.docking);
      }
    }
  }

  function pageStrip(x) {
    if (!x.pages.length) return '';
    return `<div class="br-pages" role="group" aria-label="浏览器页面" data-target="${esc(x.name)}">${x.pages.map(p => {
      const url = URL.parse(p.url);
      const label = p.title.trim() || url?.host || (url?.protocol === 'about:' ? url.protocol + url.pathname : url?.protocol);
      const id = `br-page-${esc(x.name)}-${esc(p.page_id)}`;
      const attrs = `data-target="${esc(x.name)}" data-id="${esc(p.page_id)}"`;
      const busy = pagePending.has(pageKey(x.name, p.page_id)) ? ' aria-disabled="true"' : '';
      return `<div class="br-page"><button class="btn sm ghost" id="${id}-activate" data-act="br-page-activate" ${attrs} aria-pressed="${Boolean(p.active)}"${busy}><span class="ellip"${label ? ' translate="no"' : ''}>${esc(label || '页面')}</span></button><button class="icon" id="${id}-close" data-act="br-page-close" ${attrs} aria-label="关闭页面" aria-describedby="${id}-activate"${busy}>${I.x}</button></div>`;
    }).join('')}</div>`;
  }

  function browserView(channel) {
    const got = ctx.need('browsers');
    const S = st(), requested = channel ? S.channels.get(channel) : S.sel;
    const x = requested ? svcOf(requested) : servicesOf().find(isRunning) ?? servicesOf()[0];
    const center = body => `<div class="br-canvas br-center">${body}</div>`;
    if (got.block) return center(got.block);
    if (!x) return center(`<span>${requested ? '该浏览器实例当前不可用' : '还没有可用的浏览器'}</span>`);
    const busy = ctx.P.busy[`br:${x.name}`];
    const connected = conn?.id === x.vnc_id ? conn.state : 'connecting';
    const button = text => `<button class="btn sm" data-act="br-retry" data-v="${esc(x.name)}">${text}</button>`;
    if (pending.has(x.name)) return center('<span role="status">处理中</span>');
    if (busy) return center('<span role="status">正在启动</span>');
    if (!isRunning(x) && !S.attempted.has(x.name)) return `<div class="br-canvas br-center" data-br-autostart="${esc(x.name)}"><span role="status">正在启动</span></div>`;
    if (!isRunning(x)) return center(`<span>${S.err?.key === x.name ? '浏览器无法启动' : '浏览器未启动'}</span>${button(S.err?.key === x.name ? '重试' : '启动')}`);
    const error = S.pageError?.target === x.name ? `<span class="field-err br-page-error" role="alert">${S.pageError.message}</span>` : '';
    return `${pageStrip(x)}${error}<section class="vnc br-canvas" data-vnc="${esc(x.vnc_id)}" data-br-name="${esc(x.name)}" data-scope="${esc(channel ?? '')}" aria-label="浏览器">${connected === 'connecting' ? '<span class="br-connecting" role="status">正在连接</span>' : connected === 'lost' ? `<div class="br-connecting br-center br-retry"><span>连接已断开</span>${button('重试')}</div>` : ''}</section>`;
  }

  function select(key, channel) {
    const S = st();
    if (channel) S.channels.set(channel, key);
    else S.sel = key;
    S.attempted.clear();
    S.err = null;
    S.pageError = null;
  }
  function unmount() { disconnect(); st().attempted.clear(); }
  function open(key, legacy = false, channel = null) {
    unmount();
    select(key);
    Object.assign(st(), { overlay: true, legacy, channel, g: geometry() });
    ctx.S.focus = '#br-overlay-close';
    ctx.refresh('browsers');
  }
  function close() {
    const S = st();
    if (S.overlay && S.returnFocus) ctx.S.focus = S.returnFocus;
    Object.assign(S, { overlay: false, legacy: false, returnFocus: null });
    endPointer();
  }
  function overlay(entering = false) {
    const S = st();
    if (!S.overlay) return '';
    const dockable = canDock();
    const dockZone = dockable ? `<div class="br-dock-zone${drag?.docking ? ' is-active' : ''}" aria-hidden="true"><span>贴回右侧</span></div>` : '';
    const title = esc(label(S.sel ?? (servicesOf().find(isRunning) ?? servicesOf()[0])?.name));
    return `<section class="br-window card${entering ? ' is-entering' : ''}${drag && drag.kind !== 'tab' ? ` ${drag.kind === 'move' ? 'is-dragging' : 'is-resizing'}` : ''}" role="dialog" aria-label="${title}" data-css="${css(S.g)}"${ctx.P.modal ? ' inert' : ''}><header class="br-title" data-br-handle="move">${I.globe}<span class="ellip" translate="no">${title}</span>${dockable ? `<button class="icon" data-act="br-dock" aria-label="贴回右侧" title="贴回右侧">${I.dockRight}</button>` : ''}<button class="icon" id="br-overlay-close" data-act="br-overlay-close" aria-label="关闭浏览器">${I.x}</button></header>${browserView()}${['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].map(dir => `<div class="br-resize ${dir}" data-br-handle="${dir}" aria-hidden="true"></div>`).join('')}</section>${dockZone}`;
  }

  function instances() {
    const got = ctx.need('browsers');
    if (got.block) return got.block;
    return servicesOf().map(x => `<div class="item-row"><span class="item-main" translate="no">${esc(x.label)}</span><span class="pill ${isRunning(x) ? 's-ok' : 's-idle'}">${isRunning(x) ? '运行中' : '已停止'}</span><button class="btn sm" data-act="br-power" data-v="${esc(x.name)}"${ctx.P.busy[`br:${x.name}`] ? ' disabled' : ''}>${isRunning(x) ? '停止' : '启动'}</button><button class="btn sm" data-act="br-clear" data-v="${esc(x.name)}">清空登录态</button><button class="btn sm" data-act="br-open" data-v="${esc(x.name)}">打开画面</button></div>${st().err?.key === x.name ? `<span class="field-err" role="alert">${st().err.message}</span>` : ''}`).join('');
  }

  async function withoutVnc(name, task) {
    if (pending.has(name)) return;
    pending.add(name);
    if (conn && conn.id === svcOf(name)?.vnc_id) disconnect();
    try { await task(); }
    finally {
      pending.delete(name);
      ctx.render();
    }
  }

  // 服务的启动、停止：完成后重读列表，画面按新状态挂上或断开。
  async function act(key, name, args) {
    const S = st(), page = ctx.P;
    S.err = null;
    const task = ctx.write(`br:${key}`, name, args);
    ctx.render();
    try {
      await task;
      if (page !== ctx.P) return;
      await ctx.refresh('browsers', 'apps');
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      const message = name === 'browsers.start' ? '浏览器无法启动' : name === 'browsers.stop' ? '无法停止，请重试。' : '无法提交，请重试。';
      S.err = { key, message };
    }
    ctx.render();
  }

  async function pageAction({ target, id }, closing) {
    const key = pageKey(target, id);
    if (pagePending.has(key)) return;
    const S = st(), page = ctx.P;
    S.pageError = null;
    pagePending.add(key);
    ctx.render();
    try {
      await ctx.write(`br-page:${key}`, closing ? 'browsers.close_page' : 'browsers.activate_page', { target, page_id: id });
      if (page === ctx.P) await ctx.refresh('browsers');
    } catch (error) {
      if (ctx.gone(error, page)) return;
      console.error(error);
      S.pageError = { target, message: closing ? '无法关闭页面，请重试。' : '无法切换页面，请重试。' };
    } finally {
      pagePending.delete(key);
      if (page === ctx.P) ctx.render();
    }
  }

  // ---------- 弹窗 ----------
  const clearModal = m => ({
    title: `清空 ${m.label} 的登录态？`, body: '<p>已登录的网站需要重新登录。</p>',
    actions: `<button class="btn danger-solid" id="br-clear-ok" data-act="br-clear-ok" data-v="${esc(m.id)}" ${m.busy ? 'disabled' : ''}>清空</button>`,
  });

  const acts = {
    'br-open': el => {
      const { v, channel } = el.dataset;
      ctx.P.sheet = null;
      if (st().overlay && st().sel === v) { ctx.S.focus = '#br-overlay-close'; return; }
      if (channel && ctx.channelOf(channel)) {
        ctx.openTab(channel);
        ctx.openDrawerTool('browser', v);
      } else {
        open(v);
        if (el.id) st().returnFocus = `#${CSS.escape(el.id)}`;
      }
    },
    'br-overlay-close': close,
    'br-page-activate': el => { void pageAction(el.dataset, false); return false; },
    'br-page-close': (el, e) => { e.stopPropagation(); void pageAction(el.dataset, true); return false; },
    'br-dock': () => {
      const { channel, sel } = st();
      close();
      if (channel && ctx.channelOf(channel)) { ctx.openTab(channel); ctx.openDrawerTool('browser', sel); }
    },
    'br-retry': el => {
      const name = el.dataset.v;
      disconnect();
      if (isRunning(svcOf(name))) ctx.render();
      else void act(name, 'browsers.start', { name });
      return false;
    },
    'br-power': el => {
      const x = svcOf(el.dataset.v);
      if (isRunning(x)) void withoutVnc(x.name, () => act(x.name, 'browsers.stop', { name: x.name }));
      else void act(x.name, 'browsers.start', { name: x.name });
      return false;
    },
    'br-clear': el => { ctx.openModal({ kind: 'br-clear', id: el.dataset.v, label: label(el.dataset.v) }, el); ctx.S.focus = '#br-clear-ok'; },
    'br-clear-ok': el => {
      const name = el.dataset.v;
      void withoutVnc(name, async () => {
        let refreshed;
        await ctx.submit(ctx.P.modal, `br-clear:${name}`, 'browsers.clear_profile', { name }, {
          done: () => { refreshed = ctx.refresh('browsers'); },
          fail: () => ctx.failModal({ _: '无法提交，请重试。' }, '#br-clear-ok'),
        });
        await refreshed;
      });
      return false;
    },
  };
  return {
    modals: { 'br-clear': clearModal },
    acts,
    select, after, open, overlay, unmount, pointer, instances, label, desktop,
    options: () => servicesOf(),
    selected: ch => st().channels.get(ch),
    focusWindow(name) {
      if (!st().overlay || st().sel !== name) return false;
      ctx.S.focus = '#br-overlay-close';
      return true;
    },
    render: browserView,
    resizeWindow() {
      if (!desktop() && drag) endPointer();
      if (!st().overlay) return;
      if (!desktop() && st().channel) acts['br-dock']();
      else if (desktop()) st().g = fit(st().g);
      ctx.render();
    },
    overlayOpen: () => st().overlay,
    legacyHash: () => st().legacy ? `#browsers${st().sel ? `/${encodeURIComponent(st().sel)}` : ''}` : null,
    close,
  };
}
