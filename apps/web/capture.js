// 聊天控制栏的当前页截屏（带标注）与无音频录屏，见 docs/ui.md 第 3.7.1 节；只用浏览器 API，不碰页面状态。
// 选区外是半透明黑色遮罩，选区内透出画面，边框是半透明呼吸灯。界面文字是中文原文，覆层建好后交给调用方的 localize 按当前语言替换。
// 任何退出路径（完成、取消、拒绝授权、浏览器“停止共享”、出错）都会停掉全部媒体轨道和定时器。
window.OCTO_CAPTURE = (() => {
  const DISPLAY = { video: { displaySurface: 'browser' }, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include', surfaceSwitching: 'exclude' };
  const MIN = 8;
  const PAD = 8;
  const STROKE = 3;
  const BITRATE = 1_500_000;
  // 数据按秒分片；离上限还剩这么多时停止，留出最后一片和容器尾部的余量。
  const LIMIT_MARGIN = 1024 * 1024;
  const SNAPSHOT_FREEZE_CSS = '*, *::before, *::after { animation: none !important; transition: none !important; }';
  const limitMargin = maxBytes => Math.min(LIMIT_MARGIN, Math.floor(maxBytes * 0.1));
  const formatLimit = bytes => {
    const mb = bytes / (1024 * 1024);
    return Number.isInteger(mb) ? `${mb} MiB` : `${Number(mb.toFixed(1))} MiB`;
  };
  const escXmlAttr = value => String(value).replace(/[&"<>]/g, ch => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' }[ch]));
  function svgRootAttrs(root, theme) {
    const attrs = [`data-theme="${escXmlAttr(theme)}"`];
    for (const attr of Array.from(root?.attributes ?? [])) {
      const name = attr?.name;
      if (name && (name.startsWith('data-ui-') || name.startsWith('data-fx-'))) {
        attrs.push(`${name}="${escXmlAttr(attr.value)}"`);
      }
    }
    return attrs.join(' ');
  }
  function rootCustomPropsCss(root) {
    const rootCss = root?.style;
    if (!rootCss || typeof rootCss.length !== 'number') return '';
    const decls = [];
    for (let i = 0; i < rootCss.length; i += 1) {
      const prop = rootCss[i];
      if (typeof prop === 'string' && prop.startsWith('--')) {
        const val = typeof rootCss.getPropertyValue === 'function' ? rootCss.getPropertyValue(prop).trim() : '';
        if (val) decls.push(`${prop}:${val};`);
      }
    }
    return decls.length ? `:root{${decls.join('')}}` : '';
  }
  const MIMES = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
  const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
  const svg = d => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const ICON = {
    rect: svg('<rect x="4.5" y="6.5" width="15" height="11" rx="1.5"/>'),
    arrow: svg('<path d="M5 19L19 5M10 5h9v9"/>'),
    pen: svg('<path d="M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10z"/>'),
    undo: svg('<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>'),
    x: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
    check: svg('<path d="M5 12.5l4.5 4.5L19 7"/>'),
  };
  class CaptureError extends Error {}
  let session = null;

  function startSession(kind, opts) {
    const sess = { kind, opts, settled: false, startedAt: 0, recorder: null, cleanups: [] };
    session = sess;
    return sess;
  }
  function addCleanup(sess, fn) {
    if (sess.settled) { try { fn(); } catch {} return; }
    sess.cleanups.push(fn);
  }
  function settle(sess, fn) {
    if (sess.settled) return false;
    sess.settled = true;
    if (session === sess) session = null;
    const fns = sess.cleanups.splice(0);
    for (let i = fns.length - 1; i >= 0; i -= 1) {
      try { fns[i](); } catch {}
    }
    sess.opts.onChange?.();
    fn?.();
    return true;
  }
  function cancel() {
    if (session) settle(session);
  }

  // ---------- 纯计算（单元测试覆盖） ----------
  const normRect = (x1, y1, x2, y2) => ({ x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) });
  // 新建和缩放时裁到视口内；整体拖动时保持大小、平移回视口内。
  function fitRect(r, W, H) {
    const x = Math.max(0, r.x), y = Math.max(0, r.y);
    return { x, y, w: Math.max(0, Math.min(W, r.x + r.w) - x), h: Math.max(0, Math.min(H, r.y + r.h) - y) };
  }
  function moveRect(r, dx, dy, W, H) {
    return { ...r, x: Math.min(Math.max(0, r.x + dx), W - r.w), y: Math.min(Math.max(0, r.y + dy), H - r.h) };
  }
  function resizeRect(r, handle, dx, dy) {
    let x1 = r.x, y1 = r.y, x2 = r.x + r.w, y2 = r.y + r.h;
    if (handle.includes('w')) x1 += dx;
    if (handle.includes('e')) x2 += dx;
    if (handle.includes('n')) y1 += dy;
    if (handle.includes('s')) y2 += dy;
    return normRect(x1, y1, x2, y2);
  }
  const inRect = (r, x, y) => Boolean(r) && x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
  // 返回 'outside' | 'inside' | 边角方向（n、se 等）。
  function hitTest(r, x, y, pad = PAD) {
    if (!r) return 'outside';
    if (x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad) {
      const v = Math.abs(y - r.y) <= pad ? 'n' : Math.abs(y - r.y - r.h) <= pad ? 's' : '';
      const h = Math.abs(x - r.x) <= pad ? 'w' : Math.abs(x - r.x - r.w) <= pad ? 'e' : '';
      if (v || h) return v + h;
    }
    return x > r.x && x < r.x + r.w && y > r.y && y < r.y + r.h ? 'inside' : 'outside';
  }
  // 工具条放在选区下方右对齐；下方放不下放上方，都放不下贴着选区右下角内侧摆放。
  function barPos(r, W, H, bw, bh, gap = 8) {
    const below = r.y + r.h + gap, above = r.y - gap - bh;
    const inside = below + bh > H && above < 0;
    const x = Math.min(Math.max(0, r.x + r.w - bw - (inside ? gap : 0)), Math.max(0, W - bw));
    const y = below + bh <= H ? below : above >= 0 ? above : Math.max(0, r.y + r.h - bh - gap);
    return { x, y };
  }
  const isFullRect = (r, W, H) => Boolean(r) && r.x <= 0 && r.y <= 0 && r.w >= W && r.h >= H;
  // 选区（CSS 像素）换算到画面像素。
  function cropBox(r, W, H, fw, fh) {
    const sx = fw / W, sy = fh / H;
    return { sx, sy, x: r.x * sx, y: r.y * sy, w: Math.max(1, Math.round(r.w * sx)), h: Math.max(1, Math.round(r.h * sy)) };
  }
  const even = n => Math.max(2, Math.round(n / 2) * 2);
  const pickMime = isSupported => MIMES.find(type => isSupported(type)) ?? '';
  function clock(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }
  function fileName(kind, type, d = new Date()) {
    const p = n => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    return kind === 'shot' ? `screenshot-${stamp}.png` : `recording-${stamp}.${type === 'video/mp4' ? 'mp4' : 'webm'}`;
  }
  function arrowHead(a, b, size) {
    const angle = Math.atan2(b.y - a.y, b.x - a.x), spread = Math.PI / 7;
    return [-spread, spread].map(s => ({ x: b.x - size * Math.cos(angle + s), y: b.y - size * Math.sin(angle + s) }));
  }
  function drawShapes(ctx, shapes, color, width = STROKE) {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const s of shapes) {
      ctx.beginPath();
      if (s.type === 'rect') {
        const r = normRect(s.a.x, s.a.y, s.b.x, s.b.y);
        ctx.rect(r.x, r.y, r.w, r.h);
      } else if (s.type === 'pen') {
        s.pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      } else {
        const [left, right] = arrowHead(s.a, s.b, width * 4);
        ctx.moveTo(s.a.x, s.a.y); ctx.lineTo(s.b.x, s.b.y);
        ctx.moveTo(left.x, left.y); ctx.lineTo(s.b.x, s.b.y); ctx.lineTo(right.x, right.y);
      }
      ctx.stroke();
    }
  }
  function errorText(error, fallback) {
    if (error instanceof CaptureError) return error.message;
    if (error?.name === 'NotAllowedError') return '未获得屏幕共享权限，已取消';
    console.error(error);
    return fallback;
  }
  function recordingUnsupported() {
    if (!window.isSecureContext) return '录屏需要通过 localhost 或 HTTPS 访问';
    if (!navigator.mediaDevices?.getDisplayMedia || typeof MediaRecorder === 'undefined') return '当前浏览器不支持录屏';
    return '';
  }
  const stopStream = stream => stream?.getTracks().forEach(track => track.stop());
  const place = (el, r) => Object.assign(el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });

  // ---------- 选区覆层（截屏和录屏共用） ----------
  // hooks：initial 初始选区；hidden() 选区暂不显示（录屏“整个页面”）；down/move/up 接管拖动（截屏标注）；
  // canReselect() 能否在选区外重新框选；layout(r, layer, W, H) 选区变化后摆放工具条；action(name, button)；key(e)；cancel()。
  function openLayer(kind, opts, hooks) {
    const W = window.innerWidth, H = window.innerHeight;
    const layer = document.createElement('div');
    layer.className = `cap-layer is-${kind}`;
    layer.tabIndex = -1;
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');
    layer.setAttribute('aria-label', kind === 'shot' ? '截屏' : '录屏');
    layer.innerHTML = `${kind === 'shot' ? '<canvas class="cap-ink"></canvas>' : ''}<div class="cap-sel" hidden><span class="cap-size" translate="no"></span>${HANDLES.map(h => `<span class="cap-h" data-h="${h}"></span>`).join('')}</div>${kind === 'shot' ? shotBar() : recBar()}`;
    const sel = layer.querySelector('.cap-sel'), size = layer.querySelector('.cap-size');
    const st = { rect: hooks.initial ?? null, drag: null };
    const hitAt = p => (hooks.hidden?.() ? 'outside' : hitTest(st.rect, p.x, p.y));
    const point = e => ({ x: Math.min(Math.max(e.clientX, 0), W), y: Math.min(Math.max(e.clientY, 0), H) });
    const hitCancelTarget = (x, y) => {
      const el = opts.cancelTarget?.();
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
    };
    function layout() {
      const r = st.rect;
      sel.hidden = !r || Boolean(hooks.hidden?.());
      layer.classList.toggle('has-sel', !sel.hidden);
      if (r) {
        place(sel, r);
        size.textContent = `${Math.round(r.w)} × ${Math.round(r.h)}`;
        sel.classList.toggle('is-low', r.y < 24);
        sel.classList.toggle('is-full', isFullRect(r, W, H));
      }
      hooks.layout?.(sel.hidden ? null : r, layer, W, H);
    }
    layer.addEventListener('pointerdown', e => {
      if (e.button !== 0 || e.target.closest('.cap-bar')) return;
      e.preventDefault();
      if (hitCancelTarget(e.clientX, e.clientY)) {
        st.drag = { kind: 'cancel-btn' };
        layer.setPointerCapture?.(e.pointerId);
        return;
      }
      const p = point(e), hit = hitAt(p);
      if (hooks.down?.(p, st.rect)) st.drag = { kind: 'custom' };
      else if (hit === 'outside' || (hit === 'inside' && hooks.reselectInside?.(st.rect, W, H))) {
        st.drag = !hooks.canReselect || hooks.canReselect() ? { kind: 'new', start: p, prev: st.rect } : null;
      } else st.drag = { kind: hit === 'inside' ? 'move' : 'resize', handle: hit, start: p, orig: st.rect };
      if (!st.drag) return;
      layer.setPointerCapture?.(e.pointerId);
      layer.classList.add('is-dragging');
    });
    layer.addEventListener('pointermove', e => {
      const p = point(e), d = st.drag;
      if (!d) {
        layer.dataset.cursor = hitCancelTarget(e.clientX, e.clientY)
          ? 'pointer'
          : (hooks.cursor?.(p, st.rect, W, H) ?? hitAt(p));
        return;
      }
      if (d.kind === 'cancel-btn') return;
      if (d.kind === 'custom') { hooks.move(p); return; }
      if (d.kind === 'new') st.rect = fitRect(normRect(d.start.x, d.start.y, p.x, p.y), W, H);
      else if (d.kind === 'move') st.rect = moveRect(d.orig, p.x - d.start.x, p.y - d.start.y, W, H);
      else st.rect = fitRect(resizeRect(d.orig, d.handle, p.x - d.start.x, p.y - d.start.y), W, H);
      layout();
    });
    const up = e => {
      const d = st.drag;
      if (!d) return;
      st.drag = null;
      layer.classList.remove('is-dragging');
      if (d.kind === 'cancel-btn') {
        const releasedOnBtn = e?.type === 'pointercancel'
          ? false
          : (typeof e?.clientX === 'number' && typeof e?.clientY === 'number' ? hitCancelTarget(e.clientX, e.clientY) : true);
        if (releasedOnBtn) hooks.cancel();
        return;
      }
      if (d.kind === 'custom') hooks.up();
      else if (st.rect && (st.rect.w < MIN || st.rect.h < MIN)) st.rect = d.kind === 'new' ? d.prev : d.orig;
      layout();
    };
    layer.addEventListener('pointerup', up);
    layer.addEventListener('pointercancel', up);
    layer.addEventListener('click', e => {
      const button = e.target.closest('[data-cap]');
      if (button && !button.disabled) hooks.action(button.dataset.cap, button);
    });
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); hooks.cancel(); return; }
      hooks.key?.(e);
    };
    const prevFocus = document.activeElement;
    document.addEventListener('keydown', onKey, true);
    document.body.append(layer);
    opts.localize?.(layer);
    layout();
    layer.focus({ preventScroll: true });
    return {
      layer, st, layout, W, H,
      close() {
        const cur = document.activeElement;
        const focusInsideOrEmpty = !cur || cur === layer || cur === document.body || cur === document.documentElement || layer.contains?.(cur);
        document.removeEventListener('keydown', onKey, true);
        layer.remove();
        if (focusInsideOrEmpty && prevFocus && prevFocus !== document.body && prevFocus !== document.documentElement && prevFocus.isConnected !== false) {
          try { prevFocus.focus?.({ preventScroll: true }); } catch {}
        }
      },
    };
  }
  function shotBar() {
    const tool = (name, label) => `<button type="button" class="icon" data-cap="tool" data-tool="${name}" aria-label="${label}" aria-pressed="false">${ICON[name]}</button>`;
    return `<div class="cap-bar" role="toolbar" aria-label="截屏工具" hidden>${tool('rect', '矩形')}${tool('arrow', '箭头')}${tool('pen', '画笔')}<span class="cap-sep" aria-hidden="true"></span><button type="button" class="icon" data-cap="undo" aria-label="撤销上一步" disabled>${ICON.undo}</button><button type="button" class="icon" data-cap="cancel" aria-label="取消">${ICON.x}</button><button type="button" class="icon cap-ok" data-cap="done" aria-label="完成">${ICON.check}</button></div>`;
  }
  function recBar() {
    return `<div class="cap-bar cap-recbar" role="toolbar" aria-label="录屏区域"><div class="seg"><button type="button" data-cap="mode" data-mode="page" aria-pressed="false">整个页面</button><button type="button" data-cap="mode" data-mode="area" aria-pressed="true">所选区域</button></div><button type="button" class="btn primary sm" data-cap="start">开始录制</button><button type="button" class="btn ghost sm" data-cap="cancel">取消</button></div>`;
  }

  // ---------- 截屏 ----------
  function mediaPng(el, w, h) {
    if (!w || !h) return '';
    try {
      if (el.localName === 'canvas') return el.toDataURL('image/png');
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      canvas.getContext('2d').drawImage(el, 0, 0);
      return canvas.toDataURL('image/png');
    } catch (error) {
      if (error.name !== 'SecurityError' && error.name !== 'InvalidStateError') throw error;
      return '';
    }
  }

  function replaceCaptureMedia(el, copy, png) {
    const replacement = document.createElement(png ? 'img' : 'div');
    for (const { name, value } of copy.attributes) if (name !== 'src') replacement.setAttribute(name, value);
    const computed = getComputedStyle(el);
    Object.assign(replacement.style, { width: computed.width, height: computed.height, display: computed.display, objectFit: computed.objectFit });
    if (png) { replacement.src = png; replacement.alt = ''; }
    else replacement.style.background = 'var(--sunken)';
    copy.replaceWith(replacement);
    return replacement;
  }

  function visibleCaptureFrames(root, W, H) {
    return [...root.querySelectorAll('iframe')].filter(el => {
      if (!el.contentWindow) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect?.();
      if (!r || r.width <= 0 || r.height <= 0) return false;
      return r.right > 0 && r.bottom > 0 && r.left < W && r.top < H;
    });
  }

  async function captureFrames(frames, timeoutMs = 1500) {
    const results = new Map();
    if (!frames.length) return results;
    let seq = 0;
    const pending = new Map();
    let timer = null;
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const onMessage = ev => {
      const d = ev?.data;
      if (!d || typeof d !== 'object' || d.type !== 'octopus.canvas.capture.result' || typeof d.requestId !== 'string') return;
      const frame = pending.get(d.requestId);
      if (!frame || !ev.source || ev.source !== frame.contentWindow) return;
      pending.delete(d.requestId);
      if (typeof d.png === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(d.png)) results.set(frame, d.png);
      if (!pending.size) finish();
    };
    window.addEventListener('message', onMessage);
    try {
      for (const frame of frames) {
        const requestId = `cap_${Date.now().toString(36)}_${++seq}_${Math.random().toString(36).slice(2, 8)}`;
        pending.set(requestId, frame);
        try {
          frame.contentWindow.postMessage({ type: 'octopus.canvas.capture', requestId }, '*');
        } catch {
          pending.delete(requestId);
        }
      }
      if (pending.size) {
        timer = setTimeout(finish, timeoutMs);
        await done;
      }
    } finally {
      if (timer != null) clearTimeout(timer);
      window.removeEventListener('message', onMessage);
    }
    return results;
  }

  async function renderViewport(W, H) {
    const root = document.documentElement;
    const frames = visibleCaptureFrames(root, W, H);
    const framePngs = frames.length ? await captureFrames(frames) : new Map();
    const clone = root.cloneNode(true);
    const copies = clone.querySelectorAll('*');
    const scrollOffsets = new Map();
    root.querySelectorAll('*').forEach((el, i) => {
      let copy = copies[i];
      switch (el.localName) {
        case 'input':
          if (el.type !== 'file') copy.setAttribute('value', el.type === 'password' ? '•'.repeat(el.value.length) : el.value);
          if (el.type === 'checkbox' || el.type === 'radio') copy.toggleAttribute('checked', el.checked);
          break;
        case 'textarea': copy.textContent = el.value; break;
        case 'option': copy.toggleAttribute('selected', el.selected); break;
        case 'img': {
          copy.removeAttribute('srcset');
          const src = el.currentSrc;
          const png = src && el.complete && (src.startsWith('data:') || new URL(src).origin === window.location.origin)
            ? mediaPng(el, el.naturalWidth, el.naturalHeight) : '';
          if (png) copy.setAttribute('src', png);
          else copy = replaceCaptureMedia(el, copy, '');
          break;
        }
        case 'canvas': copy = replaceCaptureMedia(el, copy, mediaPng(el, el.width, el.height)); break;
        case 'video': copy = replaceCaptureMedia(el, copy, el.readyState >= 2 ? mediaPng(el, el.videoWidth, el.videoHeight) : ''); break;
        case 'iframe': copy = replaceCaptureMedia(el, copy, framePngs.get(el) || ''); break;
        case 'frame': case 'object': case 'embed': copy = replaceCaptureMedia(el, copy, ''); break;
        case 'script': case 'link': case 'style': case 'source': copy.remove(); return;
      }
      if (el.scrollLeft || el.scrollTop) scrollOffsets.set(copy, [el.scrollLeft, el.scrollTop]);
    });
    if (root.scrollLeft || root.scrollTop) scrollOffsets.set(clone.querySelector('body'), [root.scrollLeft, root.scrollTop]);
    // 平移滚动内容而不插入包装层，保留 flex/grid 布局和 CSS 子元素选择器。
    for (const [copy, [x, y]] of scrollOffsets) {
      for (const child of copy.children) child.style.translate = `${-x}px ${-y}px`;
    }
    for (const overlay of clone.querySelectorAll('.cap-layer, .is-leaving')) overlay.remove();
    const bodyStyle = getComputedStyle(document.body);
    const cloneBody = clone.querySelector('body');
    if (cloneBody?.style) {
      Object.assign(cloneBody.style, {
        fontFamily: bodyStyle.fontFamily,
        fontSize: bodyStyle.fontSize,
        fontWeight: bodyStyle.fontWeight,
        lineHeight: bodyStyle.lineHeight,
      });
    }
    Object.assign(clone.style, { width: `${W}px`, height: `${H}px`, overflow: 'hidden' });
    const snapshotStyle = document.createElement('style');
    const sheetCss = [...document.styleSheets].map(sheet => {
      if (sheet.disabled) return '';
      let rules;
      try { rules = [...sheet.cssRules]; }
      catch (error) { if (error.name === 'SecurityError') return ''; throw error; }
      const css = rules.map(rule => rule.cssText).join('\n');
      const media = sheet.media.mediaText;
      return media && media !== 'all' ? `@media ${media}{${css}}` : css;
    });
    const customVarsCss = rootCustomPropsCss(root);
    if (customVarsCss) sheetCss.push(customVarsCss);
    // 禁用 SVG foreignObject 光栅化时的首帧动画/过渡，避免 from { opacity: 0 } 导致 .main 空白。
    sheetCss.push(SNAPSHOT_FREEZE_CSS);
    snapshotStyle.textContent = sheetCss.join('\n');
    clone.querySelector('head').append(snapshotStyle);
    const xhtml = new XMLSerializer().serializeToString(clone);
    // 样式表中的 :root 指向外层 SVG，须同步当前生效的明暗主题与 data-ui-*/data-fx-* 属性。
    const theme = getComputedStyle(root).colorScheme === 'dark' ? 'dark' : 'light';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" ${svgRootAttrs(root, theme)} width="${W}" height="${H}"><foreignObject width="100%" height="100%">${xhtml}</foreignObject></svg>`;
    const image = new Image();
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await image.decode();
    const frame = document.createElement('canvas');
    const dpr = window.devicePixelRatio || 1;
    frame.width = Math.round(W * dpr);
    frame.height = Math.round(H * dpr);
    const ctx = frame.getContext('2d');
    ctx.fillStyle = getComputedStyle(document.body).backgroundColor;
    ctx.fillRect(0, 0, frame.width, frame.height);
    ctx.drawImage(image, 0, 0, frame.width, frame.height);
    return frame;
  }

  function screenshot(opts) {
    if (session) return;
    const W = window.innerWidth, H = window.innerHeight;
    const sess = startSession('shot', opts);
    document.body.classList?.add('is-capturing-shot');
    addCleanup(sess, () => document.body.classList?.remove('is-capturing-shot'));
    const onResize = () => settle(sess, () => opts.onError('窗口尺寸已变化，请重新截屏'));
    window.addEventListener('resize', onResize);
    addCleanup(sess, () => window.removeEventListener('resize', onResize));
    opts.onChange?.();
    if (sess.settled) return;
    const color = getComputedStyle(document.documentElement).getPropertyValue('--bad').trim();
    const shapes = [];
    let tool = null, draft = null, exporting = false, ui = null, ink = null;
    function paint() {
      if (!ink) return;
      const ctx = ink.getContext('2d'), dpr = ink.width / ui.W, r = ui.st.rect;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, ink.width, ink.height);
      if (!r) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.save();
      ctx.beginPath();
      ctx.rect(r.x, r.y, r.w, r.h);
      ctx.clip();
      drawShapes(ctx, shapes, color);
      ctx.restore();
    }
    function sync() {
      for (const b of ui.layer.querySelectorAll('[data-cap="tool"]')) b.setAttribute('aria-pressed', String(b.dataset.tool === tool));
      ui.layer.querySelector('[data-cap="undo"]').disabled = !shapes.length;
      ui.layer.classList.toggle('is-drawing', Boolean(tool));
    }
    async function done() {
      const r = ui.st.rect;
      if (!r || exporting || sess.settled) return;
      exporting = true;
      ui.layer.style.visibility = 'hidden';
      let frame, file;
      try {
        frame = await renderViewport(ui.W, ui.H);
        if (sess.settled) return;
        const box = cropBox(r, ui.W, ui.H, frame.width, frame.height);
        const out = document.createElement('canvas');
        out.width = box.w;
        out.height = box.h;
        const ctx = out.getContext('2d');
        ctx.drawImage(frame, box.x, box.y, box.w, box.h, 0, 0, box.w, box.h);
        ctx.setTransform(box.sx, 0, 0, box.sy, -box.x, -box.y);
        drawShapes(ctx, shapes, color);
        const blob = await new Promise(resolve => out.toBlob(resolve, 'image/png'));
        if (sess.settled) return;
        if (!blob) throw new Error('empty PNG blob');
        file = new File([blob], fileName('shot', 'image/png'), { type: 'image/png' });
      } catch {
        if (sess.settled) return;
        console.error('Screenshot PNG export failed');
        settle(sess, () => opts.onError('截屏失败，请重试。'));
        return;
      } finally {
        if (frame) frame.width = frame.height = 0;
      }
      settle(sess, () => opts.onFile(file));
    }
    const undo = () => { shapes.pop(); sync(); paint(); };
    ui = openLayer('shot', opts, {
      initial: { x: 0, y: 0, w: W, h: H },
      canReselect: () => !shapes.length,
      reselectInside: (r, w, h) => isFullRect(r, w, h),
      down(p, r) {
        if (!tool || !inRect(r, p.x, p.y)) return false;
        draft = tool === 'pen' ? { type: 'pen', pts: [p] } : { type: tool, a: p, b: p };
        shapes.push(draft);
        return true;
      },
      move(p) {
        if (draft.type === 'pen') draft.pts.push(p); else draft.b = p;
        paint();
      },
      up() {
        if (draft.type === 'pen' ? draft.pts.length < 2 : Math.hypot(draft.b.x - draft.a.x, draft.b.y - draft.a.y) < 3) shapes.pop();
        draft = null;
        sync();
      },
      cursor: (p, r, w, h) => {
        if (tool && inRect(r, p.x, p.y)) return 'draw';
        if (isFullRect(r, w, h) && hitTest(r, p.x, p.y) === 'inside') return shapes.length ? 'default' : 'outside';
        return null;
      },
      layout(r, layer, w, h) {
        const bar = layer.querySelector('.cap-bar');
        bar.hidden = !r;
        if (r) {
          const pos = barPos(r, w, h, bar.offsetWidth, bar.offsetHeight);
          Object.assign(bar.style, { left: `${pos.x}px`, top: `${pos.y}px` });
        }
        paint();
      },
      action(name, button) {
        if (name === 'tool') { tool = tool === button.dataset.tool ? null : button.dataset.tool; sync(); }
        else if (name === 'undo') undo();
        else if (name === 'cancel') settle(sess);
        else if (name === 'done') done();
      },
      key(e) {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.stopPropagation(); undo(); }
        else if (e.key === 'Enter' && ui.st.rect && !e.target.closest?.('button')) { e.preventDefault(); e.stopPropagation(); done(); }
      },
      cancel: () => settle(sess),
    });
    addCleanup(sess, () => ui.close());
    ink = ui.layer.querySelector('.cap-ink');
    const dpr = window.devicePixelRatio || 1;
    ink.width = Math.round(ui.W * dpr);
    ink.height = Math.round(ui.H * dpr);
    ui.layout();
  }

  // ---------- 录屏 ----------
  async function verifyCurrentTab(stream) {
    const track = stream.getVideoTracks?.()[0];
    if (!track) throw new CaptureError('请只选择当前 Octopus 标签页');
    const surface = track.getSettings?.()?.displaySurface;
    if (surface && surface !== 'browser') throw new CaptureError('请只选择当前 Octopus 标签页');
    const cropTarget = typeof CropTarget !== 'undefined' ? CropTarget : window.CropTarget;
    if (typeof cropTarget?.fromElement === 'function' && typeof track.cropTo === 'function') {
      try {
        const target = await cropTarget.fromElement(document.documentElement);
        await track.cropTo(target);
      } catch {
        throw new CaptureError('请只选择当前 Octopus 标签页');
      }
    }
  }

  function record(opts) {
    if (session) return;
    const why = recordingUnsupported();
    if (why) { opts.onError(why); return; }
    const sess = startSession('select', opts);
    let mode = 'area';
    const W = window.innerWidth, H = window.innerHeight;
    const syncMode = () => {
      for (const b of ui.layer.querySelectorAll('[data-cap="mode"]')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
      ui.layout();
    };
    const start = () => {
      if (sess.settled) return;
      const target = mode === 'page' ? null : ui.st.rect;
      sess.settled = true;
      if (session === sess) session = null;
      ui.close();
      begin(opts, target);
    };
    const ui = openLayer('rec', opts, {
      initial: { x: Math.round(W * 0.2), y: Math.round(H * 0.2), w: Math.round(W * 0.6), h: Math.round(H * 0.6) },
      hidden: () => mode === 'page',
      down() {
        if (mode === 'page') { mode = 'area'; syncMode(); }
        return false;
      },
      layout(r, layer) { layer.classList.toggle('is-page', mode === 'page'); },
      action(name, button) {
        if (name === 'mode') { mode = button.dataset.mode; syncMode(); }
        else if (name === 'start') start();
        else if (name === 'cancel') settle(sess);
      },
      key(e) {
        if (e.key === 'Enter' && !e.target.closest?.('button')) { e.preventDefault(); e.stopPropagation(); start(); }
      },
      cancel: () => settle(sess),
    });
    addCleanup(sess, () => ui.close());
    opts.onChange?.();
  }

  async function begin(opts, target) {
    const sess = startSession('rec', opts);
    const chunks = [];
    let bytes = 0, limited = false, mime = '';
    opts.onChange?.();
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia(DISPLAY);
    } catch (error) {
      settle(sess, () => opts.onError(errorText(error, '无法开始屏幕共享，请重试。')));
      return;
    }
    if (sess.settled) { stopStream(stream); return; }
    addCleanup(sess, () => stopStream(stream));
    const track = stream.getVideoTracks?.()[0];
    if (track?.readyState === 'ended') { settle(sess); return; }
    const onEnded = () => {
      if (sess.recorder?.state === 'recording') sess.recorder.stop();
      else settle(sess);
    };
    track?.addEventListener?.('ended', onEnded, { once: true });
    addCleanup(sess, () => track?.removeEventListener?.('ended', onEnded));
    try {
      await verifyCurrentTab(stream);
      if (sess.settled) return;
      let out = stream;
      if (target) {
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        addCleanup(sess, () => { video.srcObject = null; });
        await video.play();
        if (sess.settled) return;
        // 共享开始后浏览器可能插入提示条改变视口，按此刻的视口换算。
        const W = window.innerWidth, H = window.innerHeight;
        const box = cropBox(fitRect(target, W, H), W, H, video.videoWidth, video.videoHeight);
        const canvas = document.createElement('canvas');
        canvas.width = even(box.w);
        canvas.height = even(box.h);
        const ctx = canvas.getContext('2d');
        const draw = () => ctx.drawImage(video, box.x, box.y, box.w, box.h, 0, 0, canvas.width, canvas.height);
        draw();
        const drawTimer = setInterval(draw, 1000 / 30);
        addCleanup(sess, () => clearInterval(drawTimer));
        out = canvas.captureStream(30);
        addCleanup(sess, () => stopStream(out));
      }
      mime = pickMime(type => MediaRecorder.isTypeSupported(type));
      if (!mime) throw new CaptureError('当前浏览器不支持录屏');
      const recorder = sess.recorder = new MediaRecorder(out, { mimeType: mime, videoBitsPerSecond: BITRATE });
      addCleanup(sess, () => { if (recorder.state !== 'inactive') { try { recorder.stop(); } catch {} } });
      recorder.addEventListener('dataavailable', e => {
        if (sess.settled || !e.data.size) return;
        chunks.push(e.data);
        bytes += e.data.size;
        if (opts.maxBytes && bytes >= opts.maxBytes - limitMargin(opts.maxBytes) && recorder.state === 'recording') { limited = true; recorder.stop(); }
      });
      recorder.addEventListener('stop', () => {
        if (sess.settled) return;
        settle(sess, () => {
          if (!chunks.length) { opts.onError('录屏没有内容，请重试。'); return; }
          const type = mime.split(';')[0];
          const file = new File(chunks, fileName('rec', type), { type });
          if (opts.maxBytes && file.size > opts.maxBytes) {
            opts.onError(`录屏超过 ${formatLimit(opts.maxBytes)}，未添加，请缩短后重录`);
            return;
          }
          opts.onFile(file, { limited });
        });
      });
      recorder.addEventListener('error', e => { console.error(e.error ?? e); settle(sess, () => opts.onError('录屏失败，请重试。')); });
      recorder.start(1000);
      sess.startedAt = Date.now();
      const frame = recFrame(target);
      addCleanup(sess, () => frame.remove());
      const tickTimer = setInterval(() => opts.onTick?.(clock(Date.now() - sess.startedAt)), 1000);
      addCleanup(sess, () => clearInterval(tickTimer));
      opts.onChange?.();
    } catch (error) {
      settle(sess, () => opts.onError(errorText(error, '录屏失败，请重试。')));
    }
  }
  // 录制中只留一圈不挡操作的呼吸灯框；局部录制时画在选区外侧，不进画面。
  function recFrame(target) {
    const el = document.createElement('div');
    el.className = `cap-frame${target ? '' : ' is-page'}`;
    el.setAttribute('aria-hidden', 'true');
    if (target) place(el, target);
    document.body.append(el);
    return el;
  }
  function stop() {
    if (session?.kind === 'rec' && session.recorder?.state === 'recording') session.recorder.stop();
  }

  return {
    screenshot, record, stop, cancel, clock,
    busy: () => Boolean(session),
    screenshotting: () => session?.kind === 'shot',
    recording: () => (session?.kind === 'rec' && session.startedAt ? { startedAt: session.startedAt } : null),
    // 下面这些只给单元测试用。
    normRect, fitRect, moveRect, resizeRect, hitTest, barPos, isFullRect, cropBox, even, pickMime, fileName, arrowHead, drawShapes, errorText, limitMargin, formatLimit, svgRootAttrs, rootCustomPropsCss, SNAPSHOT_FREEZE_CSS,
  };
})();
