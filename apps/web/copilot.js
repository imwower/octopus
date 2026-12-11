// 系统 UI 自动化与千人千面运行时（Gen UI 场景 1）。
// 严禁内联行内样式属性与裸色值。
window.OCTO_COPILOT = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const setT = (fn, ms) => (typeof setTimeout === 'function' ? setTimeout(fn, ms) : null);
  const clrT = id => { if (id != null && typeof clearTimeout === 'function') clearTimeout(id); };
  const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const TOKEN_KEY_RE = /^--[a-z][a-z0-9-]{0,47}$/;
  const TOKEN_VAL_BAD = /(@import\b|url\s*\(|(?:-webkit-)?image-set\s*\(|expression\s*\(|behavior\s*:|-moz-binding\s*:|<\/style|javascript\s*:|[;{}]|\/\*|\*\/|[\u0000-\u001f\u007f])/i;
  const CSS_BAD = /(@import\b|(?:-webkit-)?image-set\s*\(|expression\s*\(|behavior\s*:|-moz-binding\s*:|<\/style|javascript\s*:|\u0000)/i;
  const SAFE_STATIC_MEDIA_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'bmp', 'woff', 'woff2', 'ttf', 'otf']);
  const FORBIDDEN_MEDIA_EXT_RE = /\.(?:svgz?|html?|xhtml|xml|m?js|cjs|css|php|jsp)(?:$|[/?#])/i;
  const SAFE_ARTIFACT_BLOB_MIMES = new Set([
    'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/bmp',
    'font/woff', 'font/woff2', 'font/ttf', 'font/otf', 'application/font-woff', 'application/font-woff2', 'application/x-font-ttf', 'application/x-font-otf',
  ]);
  const MAX_ARTIFACT_BUFFER_BYTES = 10 * 1024 * 1024;
  const SANDBOX_MIN_HEIGHT = 120;
  const SANDBOX_MAX_HEIGHT = 900;
  const PROTECTED_RE = /(#copilot-dock\b|#copilot-layer\b|data-ui-escape|data-ui-host-safe)/i;

  function decodeCssEscapes(css) {
    return String(css ?? '')
      .replace(/\\([0-9a-fA-F]{1,6})[\t \r\n\f]?/g, (_, hex) => {
        const code = Number.parseInt(hex, 16);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '�';
        return String.fromCodePoint(code);
      })
      .replace(/\\([^\r\n\f0-9a-fA-F])/g, '$1');
  }

  function isSafeArtifactRef(rawSegment, decodedRef, { requireStaticMediaExt = true } = {}) {
    if (!decodedRef.startsWith('artifact:')) return false;
    if (/[\s"'`\\?#\u0000-\u001f\u007f]/.test(decodedRef) || decodedRef.includes('..') || decodedRef.includes('://')) return false;
    if (FORBIDDEN_MEDIA_EXT_RE.test(rawSegment) || FORBIDDEN_MEDIA_EXT_RE.test(decodedRef)) return false;
    const rest = decodedRef.slice('artifact:'.length);
    if (!rest) return false;
    const segments = rest.split('/');
    if (segments.some(seg => !seg || seg === '.' || seg === '..')) return false;
    if (requireStaticMediaExt) {
      for (const seg of segments) {
        const dot = seg.lastIndexOf('.');
        if (dot > 0) {
          const ext = seg.slice(dot + 1).toLowerCase();
          if (!SAFE_STATIC_MEDIA_EXTS.has(ext)) return false;
        }
      }
    }
    return true;
  }

  function parseSameOriginArtifactUrl(raw, { requireStaticMediaExt = true, allowQuotes = true } = {}) {
    if (typeof raw !== 'string') return false;
    let s = raw.trim();
    if (allowQuotes && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
      s = s.slice(1, -1).trim();
    }
    if (!s || s.length > 512) return false;
    if (/[\s"'`\\?#\u0000-\u001f\u007f]/.test(s)) return false;
    if (!s.startsWith('/assets/') || s.startsWith('//') || s.includes('..')) return false;
    let decoded;
    try {
      decoded = decodeURIComponent(s.slice('/assets/'.length));
    } catch {
      return false;
    }
    return isSafeArtifactRef(s, decoded, { requireStaticMediaExt });
  }

  function parseSameOriginPeerArtifactUrl(raw, { requireStaticMediaExt = true } = {}) {
    if (typeof raw !== 'string') return false;
    const s = raw.trim();
    if (!s || s.length > 512) return false;
    if (/[\s"'`\\#\u0000-\u001f\u007f]/.test(s)) return false;
    if (!s.startsWith('/api/peers/') || s.startsWith('//') || s.includes('..')) return false;
    const qIdx = s.indexOf('?');
    if (qIdx === -1 || s.indexOf('?', qIdx + 1) !== -1) return false;
    const pathname = s.slice(0, qIdx);
    const query = s.slice(qIdx + 1);
    const pathMatch = /^\/api\/peers\/([a-z][a-z0-9-]{0,63})\/artifacts\/([^/]+)$/.exec(pathname);
    if (!pathMatch || pathMatch[1] === 'local') return false;
    const queryMatch = /^run=([^&]+)$/.exec(query);
    if (!queryMatch) return false;
    let decodedRef;
    let decodedRun;
    try {
      decodedRef = decodeURIComponent(pathMatch[2]);
      decodedRun = decodeURIComponent(queryMatch[1]);
    } catch {
      return false;
    }
    if (!decodedRun || !/^[a-z0-9_-]{1,128}$/i.test(decodedRun)) return false;
    return isSafeArtifactRef(pathname, decodedRef, { requireStaticMediaExt });
  }

  function isAllowedSameOriginArtifactUrl(raw) {
    return parseSameOriginArtifactUrl(raw, { requireStaticMediaExt: true, allowQuotes: true });
  }

  function isAllowedBridgeAssetUrl(raw, { requireStaticMediaExt = true } = {}) {
    return parseSameOriginArtifactUrl(raw, { requireStaticMediaExt, allowQuotes: false })
      || parseSameOriginPeerArtifactUrl(raw, { requireStaticMediaExt });
  }

  function isAllowedArtifactBlobMime(contentType) {
    const mime = String(contentType ?? '').split(';')[0].trim().toLowerCase();
    if (!mime || mime.includes('svg') || mime.includes('html') || mime.includes('xml') || mime.includes('javascript')) return false;
    return SAFE_ARTIFACT_BLOB_MIMES.has(mime);
  }

  function isAllowedArtifactBufferMime(contentType) {
    const mime = String(contentType ?? '').split(';')[0].trim().toLowerCase();
    if (
      !mime
      || mime.includes('html')
      || mime.includes('svg')
      || mime.includes('xml')
      || mime.includes('javascript')
      || mime.includes('ecmascript')
      || mime.includes('css')
    ) return false;
    return mime === 'application/wasm'
      || mime === 'application/octet-stream'
      || mime === 'model/gltf-binary'
      || mime.startsWith('image/')
      || mime.startsWith('font/')
      || mime.startsWith('audio/')
      || mime.startsWith('video/')
      || SAFE_ARTIFACT_BLOB_MIMES.has(mime);
  }

  function hasSafeCssUrls(withoutComments, decoded) {
    const extract = css => {
      const urls = [];
      const re = /\burl\s*\(/gi;
      let match;
      while ((match = re.exec(css)) !== null) {
        const start = match.index + match[0].length;
        const close = css.indexOf(')', start);
        if (close === -1) return null;
        const inner = css.slice(start, close);
        if (inner.includes('(') || inner.includes('\\')) return null;
        urls.push(inner);
        re.lastIndex = close + 1;
      }
      return urls;
    };
    const rawUrls = extract(withoutComments);
    const decodedUrls = extract(decoded);
    if (!rawUrls || !decodedUrls || rawUrls.length !== decodedUrls.length) return false;
    return rawUrls.every((u, i) => isAllowedSameOriginArtifactUrl(u) && isAllowedSameOriginArtifactUrl(decodedUrls[i]));
  }
  const HUMAN_ONLY_RE = /(submit|delete|remove|publish|rollback|reset|approve|reject|confirm|password|credential|token|revoke|uninstall|logout|emergency|stop-all|human-only|schedules\.toggle|schedule[-_.]?(?:toggle|run|delete))/i;
  const SNAPSHOT_MAX_BYTES = 40 * 1024;
  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str).length;
    if (typeof Buffer !== 'undefined') return Buffer.byteLength(str, 'utf8');
    return unescape(encodeURIComponent(str)).length;
  }
  const CHART_TONES = new Set(['accent', 'good', 'warn', 'danger', 'muted']);
  const CHART_PALETTE = ['accent', 'good', 'warn', 'danger', 'muted'];
  const METRIC_TONES = new Set(['default', 'good', 'warn', 'danger']);
  const TEXT_TONES = new Set(['default', 'muted', 'accent', 'danger']);
  const HERO_TONES = new Set(['default', 'accent', 'muted']);
  const STEP_STATUSES = new Set(['done', 'active', 'pending', 'error']);
  const ACTION_STYLES = { primary: ' primary', default: '', danger: ' danger' };
  const SPLIT_RATIOS = new Set(['1:1', '1:2', '2:1', '1:3', '3:1']);
  const GAP_SIZES = new Set(['sm', 'md', 'lg']);

  const VIEW_ICONS = {
    spark: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5l1.6 4.4L14 7.5l-4.4 1.6L8 13.5l-1.6-4.4L2 7.5l4.4-1.6z"/></svg>',
    grid: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/></svg>',
    chart: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 13.5h11M4.5 13.5V8.5M8 13.5V4.5M11.5 13.5V6.5"/></svg>',
    bolt: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M9 1.5L3.5 9H8l-1 5.5L12.5 7H8z"/></svg>',
    layers: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5L2 6l6 3.5L14 6zM2 9.5L8 13l6-3.5"/></svg>',
    compass: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M10.5 5.5l-1.5 4-4 1.5 1.5-4z"/></svg>',
    inbox: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 9.5l1.5-6h8l1.5 6v4h-11zM2.5 9.5h3.2l1 1.5h2.6l1-1.5h3.2"/></svg>',
    calendar: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="11" rx="1.5"/><path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3"/></svg>',
    terminal: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M4.5 6.5L7 8.5l-2.5 2M8.5 10.5h3"/></svg>',
    star: '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.8l-3.8 2 .7-4.3-3.1-3 4.3-.6z"/></svg>',
  };

  function viewIcon(name) {
    return VIEW_ICONS[name] || VIEW_ICONS.spark;
  }

  function isEscapeMode(search) {
    try {
      const raw = search && typeof search === 'object' ? search.search : search;
      const q = raw != null ? String(raw) : (typeof location !== 'undefined' ? location.search : '');
      return new URLSearchParams(q).get('ui') === 'default';
    } catch {
      return false;
    }
  }

  function channelSourceKind(channel) {
    return channel?.source?.kind === 'peer' ? 'peer' : 'normal';
  }

  function matchesViewScope(view, { projectId = null } = {}) {
    const projects = view?.scope?.projects;
    if (Array.isArray(projects) && projects.length > 0) {
      return Boolean(projectId && projects.includes(projectId));
    }
    return true;
  }

  function matchesWidgetScope(widget, slotName, { projectId = null, channel = null } = {}) {
    const scope = widget?.scope;
    const effectiveProjectId = projectId ?? channel?.project ?? null;
    if (Array.isArray(scope?.projects) && scope.projects.length > 0) {
      if (!effectiveProjectId || !scope.projects.includes(effectiveProjectId)) return false;
    }
    if (Array.isArray(scope?.channels) && scope.channels.length > 0) {
      if (!channel?.id || !scope.channels.includes(channel.id)) return false;
    }
    if (slotName === 'channel.top') {
      const kinds = Array.isArray(scope?.channel_kinds) && scope.channel_kinds.length > 0
        ? scope.channel_kinds
        : ['normal'];
      if (!kinds.includes(channelSourceKind(channel))) return false;
    } else if (Array.isArray(scope?.channel_kinds) && scope.channel_kinds.length > 0 && channel) {
      if (!scope.channel_kinds.includes(channelSourceKind(channel))) return false;
    }
    return true;
  }

  function resolveEffectiveSpec(spec, activePresetId = null) {
    if (!spec || typeof spec !== 'object') return spec ?? null;
    if (!activePresetId || !Array.isArray(spec.presets)) return spec;
    const preset = spec.presets.find(p => p && typeof p === 'object' && p.id === activePresetId);
    if (!preset) return spec;
    let nextTheme = spec.theme;
    if (preset.theme && typeof preset.theme === 'object') {
      const baseTheme = spec.theme && typeof spec.theme === 'object' ? spec.theme : {};
      const merged = { ...baseTheme, ...preset.theme };
      if (baseTheme.tokens || preset.theme.tokens) {
        merged.tokens = { ...(baseTheme.tokens || {}), ...(preset.theme.tokens || {}) };
      }
      const cssParts = [baseTheme.custom_css, preset.theme.custom_css].filter(s => typeof s === 'string' && s.trim());
      if (cssParts.length) merged.custom_css = cssParts.join('\n');
      nextTheme = merged;
    }
    const nextLayout = preset.layout && typeof preset.layout === 'object'
      ? { ...(spec.layout && typeof spec.layout === 'object' ? spec.layout : {}), ...preset.layout }
      : spec.layout;
    return {
      ...spec,
      ...(nextTheme !== undefined ? { theme: nextTheme } : {}),
      ...(nextLayout !== undefined ? { layout: nextLayout } : {}),
    };
  }

  function resolveActionTarget(target, {
    dockChannelId = null,
    projectId = null,
    activeChannelId = null,
    channels = [],
    isArchivedChannel = c => c?.archived_at != null,
    isDefaultChannel = null,
  } = {}) {
    const list = Array.isArray(channels) ? channels : [];
    const findChannel = id => (id ? list.find(c => c && c.id === id) ?? null : null);
    const isPeer = c => channelSourceKind(c) === 'peer';
    const isEligibleCopilot = c => Boolean(c && !isArchivedChannel(c) && !isPeer(c));
    const checkDefault = typeof isDefaultChannel === 'function'
      ? isDefaultChannel
      : (c => Boolean(c && (c.is_default || (!list.some(x => x && x.project === c.project && x.is_default) && c.name === 'default'))));

    const effective = (target === undefined || target === null || target === '') ? 'ui_copilot' : target;
    if (effective === 'ui_copilot') {
      const dockCh = findChannel(dockChannelId);
      if (isEligibleCopilot(dockCh)) return { ok: true, channelId: dockCh.id, channel: dockCh, mode: 'ui_copilot' };
      const projectDefault = projectId
        ? list.find(c => c && c.project === projectId && isEligibleCopilot(c) && checkDefault(c)) ?? null
        : null;
      if (projectDefault) return { ok: true, channelId: projectDefault.id, channel: projectDefault, mode: 'ui_copilot' };
      const activeCh = findChannel(activeChannelId);
      if (isEligibleCopilot(activeCh)) return { ok: true, channelId: activeCh.id, channel: activeCh, mode: 'ui_copilot' };
      return {
        ok: false,
        error_code: 'NO_COPILOT_CHANNEL',
        error: '没有可用的普通对话频道，请先在对话小窗中选择或创建一个普通频道。',
      };
    }
    if (effective === 'current_channel') {
      const activeCh = findChannel(activeChannelId);
      if (!activeCh) return { ok: false, error_code: 'NO_ACTIVE_CHANNEL', error: '当前没有打开的频道。' };
      if (isArchivedChannel(activeCh)) return { ok: false, error_code: 'CHANNEL_ARCHIVED', error: '当前频道已归档，无法发送操作。' };
      return { ok: true, channelId: activeCh.id, channel: activeCh, mode: 'current_channel' };
    }
    if (effective && typeof effective === 'object' && !Array.isArray(effective)) {
      const keys = Object.keys(effective);
      if (keys.length === 1 && keys[0] === 'channel' && typeof effective.channel === 'string' && effective.channel.trim()) {
        const ch = findChannel(effective.channel.trim());
        if (!ch) return { ok: false, error_code: 'CHANNEL_NOT_VISIBLE', error: '指定的目标频道不存在或不可见。' };
        if (isArchivedChannel(ch)) return { ok: false, error_code: 'CHANNEL_ARCHIVED', error: '指定的目标频道已归档，无法发送操作。' };
        return { ok: true, channelId: ch.id, channel: ch, mode: 'explicit_channel' };
      }
    }
    return { ok: false, error_code: 'INVALID_TARGET', error: '无效的操作目标频道配置。' };
  }

  function effectiveSpec(uiState, escapeMode = false) {
    if (escapeMode || !uiState || typeof uiState !== 'object') return null;
    const base = (uiState.draft && uiState.draft.spec)
      ? uiState.draft.spec
      : (uiState.active && uiState.active.spec)
        ? uiState.active.spec
        : null;
    return base ? resolveEffectiveSpec(base, uiState.active_preset_id ?? null) : null;
  }

  function isSectionHidden(spec, sectionId, escapeMode = false) {
    if (escapeMode || !spec?.layout?.hidden_sections) return false;
    return spec.layout.hidden_sections.includes(sectionId);
  }

  function orderedNavItems(spec, defaultOrder, escapeMode = false) {
    const base = Array.isArray(defaultOrder) ? [...defaultOrder] : [];
    if (escapeMode || !spec?.layout?.nav_order?.length) return base;
    const valid = new Set(base);
    const out = [];
    for (const id of spec.layout.nav_order) {
      if (valid.has(id) && !out.includes(id)) out.push(id);
    }
    for (const id of base) {
      if (!out.includes(id)) out.push(id);
    }
    return out;
  }

  // ---------- 主题与自定义 CSS 应用 ----------
  const LOGIN_THEME_KEY = 'octopus.loginTheme';
  const appliedTokensByDoc = new WeakMap();

  // 仅缓存安全的视觉主题字段（mode / accent / 已校验 tokens），绝不存 HTML、脚本、custom_css 或业务数据。
  function extractLoginTheme(spec) {
    const t = spec?.theme;
    if (!t || typeof t !== 'object') return null;
    const out = {};
    if (t.mode === 'light' || t.mode === 'dark') out.mode = t.mode;
    if (typeof t.accent === 'string' && t.accent.trim() && t.accent.length <= 120 && !TOKEN_VAL_BAD.test(t.accent)) {
      out.accent = t.accent.trim();
    }
    if (t.tokens && typeof t.tokens === 'object') {
      const tokens = {};
      let count = 0;
      for (const [rawKey, rawVal] of Object.entries(t.tokens)) {
        if (count >= 64) break;
        if (RESERVED_KEYS.has(rawKey)) continue;
        const key = rawKey.startsWith('--') ? rawKey : `--${rawKey}`;
        if (!TOKEN_KEY_RE.test(key)) continue;
        if (typeof rawVal !== 'string' && typeof rawVal !== 'number') continue;
        const val = String(rawVal).trim();
        if (!val || val.length > 120 || TOKEN_VAL_BAD.test(val)) continue;
        tokens[key] = val;
        count += 1;
      }
      if (count > 0) out.tokens = tokens;
    }
    return Object.keys(out).length ? out : null;
  }

  function safeLocalStorage() {
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      return null;
    }
  }

  function writeLoginTheme(spec, storage) {
    const safe = extractLoginTheme(spec);
    try {
      const target = storage === undefined ? safeLocalStorage() : storage;
      if (!safe) target?.removeItem?.(LOGIN_THEME_KEY);
      else target?.setItem?.(LOGIN_THEME_KEY, JSON.stringify(safe));
    } catch { /* 无痕模式或存储受限时静默跳过 */ }
    return safe;
  }

  function clearLoginTheme(storage) {
    try {
      const target = storage === undefined ? safeLocalStorage() : storage;
      target?.removeItem?.(LOGIN_THEME_KEY);
    } catch { /* ignore */ }
  }

  function readLoginTheme(storage) {
    try {
      const target = storage === undefined ? safeLocalStorage() : storage;
      const raw = target?.getItem?.(LOGIN_THEME_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const safe = extractLoginTheme({ theme: parsed });
      return safe ? { theme: safe } : null;
    } catch {
      return null;
    }
  }

  function clearSystemTheme(doc = document, userTheme = 'auto') {
    const root = doc?.documentElement;
    if (!root) return;
    const prev = appliedTokensByDoc.get(doc);
    if (prev) {
      for (const k of prev) root.style?.removeProperty?.(k);
      prev.clear();
    }
    if (root.dataset) {
      delete root.dataset.uiDensity;
      delete root.dataset.uiRadius;
      delete root.dataset.uiFont;
      delete root.dataset.uiSurface;
      if (userTheme === 'auto') delete root.dataset.theme;
      else root.dataset.theme = userTheme;
    }
    const themeEl = doc.getElementById?.('octo-user-theme');
    if (themeEl) {
      if (typeof themeEl.remove === 'function') themeEl.remove();
      else themeEl.textContent = '';
    }
  }

  function applySystemTheme(spec, { escapeMode = false, userTheme = 'auto', doc = document, customCssUrl = null, skipCustomCss = false, activePresetId = null } = {}) {
    clearSystemTheme(doc, userTheme);
    const root = doc?.documentElement;
    const effective = activePresetId ? resolveEffectiveSpec(spec, activePresetId) : spec;
    if (!root || escapeMode || !effective?.theme) return;
    const t = effective.theme;
    const applied = new Set();
    const setVar = (k, v) => {
      if (!TOKEN_KEY_RE.test(k) || TOKEN_VAL_BAD.test(String(v))) return;
      root.style?.setProperty?.(k, String(v));
      applied.add(k);
    };
    if (root.dataset) {
      if (userTheme === 'auto' && (t.mode === 'light' || t.mode === 'dark')) root.dataset.theme = t.mode;
      if (t.density) root.dataset.uiDensity = t.density;
      if (t.radius) root.dataset.uiRadius = t.radius;
      if (t.font_scale) root.dataset.uiFont = t.font_scale;
      if (t.surface) root.dataset.uiSurface = t.surface;
    }
    if (typeof t.sidebar_width === 'number' && t.sidebar_width >= 180 && t.sidebar_width <= 360) {
      setVar('--side-w', `${Math.round(t.sidebar_width)}px`);
    }
    if (t.accent && typeof t.accent === 'string') {
      setVar('--accent', t.accent);
      if (!t.tokens || !t.tokens['--accent-text']) setVar('--accent-text', t.accent);
    }
    if (t.tokens && typeof t.tokens === 'object') {
      for (const [rawKey, val] of Object.entries(t.tokens)) {
        if (RESERVED_KEYS.has(rawKey)) continue;
        const key = rawKey.startsWith('--') ? rawKey : `--${rawKey}`;
        setVar(key, val);
      }
    }
    appliedTokensByDoc.set(doc, applied);

    if (!skipCustomCss && t.custom_css && typeof t.custom_css === 'string') {
      if (customCssUrl) {
        if (doc.createElement && doc.head?.appendChild) {
          const linkEl = doc.createElement('link');
          linkEl.id = 'octo-user-theme';
          linkEl.rel = 'stylesheet';
          linkEl.href = String(customCssUrl);
          doc.head.appendChild(linkEl);
        }
      } else {
        const cleaned = t.custom_css.replace(/\/\*[\s\S]*?\*\//g, '');
        const decoded = decodeCssEscapes(cleaned);
        if (!CSS_BAD.test(cleaned) && !CSS_BAD.test(decoded) && hasSafeCssUrls(cleaned, decoded) && !PROTECTED_RE.test(cleaned) && !PROTECTED_RE.test(decoded)) {
          let styleEl = doc.getElementById?.('octo-user-theme');
          if (!styleEl && doc.createElement && doc.head?.appendChild) {
            styleEl = doc.createElement('style');
            styleEl.id = 'octo-user-theme';
            doc.head.appendChild(styleEl);
          }
          if (styleEl) styleEl.textContent = t.custom_css;
        }
      }
    }
  }

  function safeRender(fn, fallbackMsg = '自定义界面渲染失败，已自动回退到安全视图') {
    try {
      return { ok: true, html: fn() };
    } catch (error) {
      console.error(error);
      return {
        ok: false,
        error,
        html: `<section class="card copilot-fallback" data-ui-host-safe="true" role="alert">
          <div class="card-head"><h2>界面渲染异常</h2></div>
          <div class="pad-s"><p class="muted">${esc(fallbackMsg)}</p>
          <div class="row"><button type="button" class="btn sm" data-act="go" data-view="settings" data-set="general">前往设置回滚</button>
          <button type="button" class="btn sm danger" data-act="ui-version-reset" data-ai-human-only="true">恢复系统默认</button></div></div>
        </section>`,
      };
    }
  }

  // ---------- 个人专属视图与扩展块渲染 ----------
  function fmtNum(value, unit) {
    const n = Number(value);
    const num = Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
    return unit ? `${num}${unit}` : num;
  }

  function renderLineChart(block) {
    const items = Array.isArray(block.items) ? block.items : [];
    const title = block.title ? `<div class="genui-chart-title" translate="no">${esc(block.title)}</div>` : '';
    if (!items.length) return `<div class="genui-chart genui-chart-line">${title}<div class="muted small">暂无数据</div></div>`;
    const vals = items.map(i => Number(i.value) || 0);
    const minV = Math.min(...vals, 0);
    const maxV = Math.max(...vals, 1);
    const span = maxV - minV || 1;
    const W = 320, H = 120, padX = 18, padY = 16;
    const stepX = items.length > 1 ? (W - padX * 2) / (items.length - 1) : 0;
    const pts = items.map((item, idx) => {
      const x = items.length > 1 ? padX + idx * stepX : W / 2;
      const y = H - padY - ((vals[idx] - minV) / span) * (H - padY * 2);
      return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), item };
    });
    const polyline = pts.map(p => `${p.x},${p.y}`).join(' ');
    const area = `${pts[0].x},${H - padY} ${polyline} ${pts[pts.length - 1].x},${H - padY}`;
    const tone = CHART_TONES.has(items[0]?.tone) ? items[0].tone : 'accent';
    const dots = pts.map(p => `<circle class="cview-line-dot genui-tone-${tone}" cx="${p.x}" cy="${p.y}" r="3.5"><title>${esc(p.item.label)}: ${esc(fmtNum(p.item.value, p.item.unit))}</title></circle>`).join('');
    const labels = items.map(i => `<span class="cview-line-x" translate="no">${esc(i.label)}<strong>${esc(fmtNum(i.value, i.unit))}</strong></span>`).join('');
    return `<div class="genui-chart genui-chart-line">${title}
      <svg class="cview-line-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(block.title || 'Line chart')}">
        <line class="cview-line-axis" x1="${padX}" y1="${H - padY}" x2="${W - padX}" y2="${H - padY}"></line>
        <polygon class="cview-line-area genui-tone-${tone}" points="${area}"></polygon>
        <polyline class="cview-line-path genui-tone-${tone}" points="${polyline}"></polyline>
        ${dots}
      </svg>
      <div class="cview-line-labels">${labels}</div>
    </div>`;
  }

  function renderChartBlock(block) {
    if (block.kind === 'line') return renderLineChart(block);
    if (window.OCTO_GENUI?.renderUiBlock) {
      return window.OCTO_GENUI.renderUiBlock({ version: 1, blocks: [block] }, { messageId: 'view' });
    }
    return '';
  }

  function resolveRows(block, ctx) {
    if (block.source && ctx.sources && Array.isArray(ctx.sources[block.source])) {
      return ctx.sources[block.source];
    }
    return Array.isArray(block.rows) ? block.rows : [];
  }

  function resolveListItems(block, ctx) {
    if (block.source && ctx.sources && Array.isArray(ctx.sources[block.source])) {
      return ctx.sources[block.source].map(row => ({
        title: String(row.name ?? row.title ?? row.cmd ?? row.body ?? row.id ?? '—'),
        subtitle: String(row.target ?? row.project ?? row.from ?? row.kind ?? ''),
        badge: row.status != null ? String(row.status) : (row.enabled != null ? (row.enabled ? '已启用' : '已暂停') : ''),
        meta: String(row.next_run_at ?? row.created_at ?? ''),
      }));
    }
    return Array.isArray(block.items) ? block.items : [];
  }

  function renderSystemActionButton(item, ctx) {
    const isPreset = item.action_type === 'apply_preset';
    const currentPreset = ctx?.activePresetId ?? null;
    const itemPreset = item.preset_id ?? null;
    const isActivePreset = isPreset && itemPreset === currentPreset;
    const activeCls = isActivePreset ? ' is-active' : '';
    const extraAttrs = [];
    if (isPreset) {
      extraAttrs.push('data-action-type="apply_preset"');
      if (item.preset_id === null || item.preset_id === undefined) {
        extraAttrs.push('data-preset-reset="true"');
      } else {
        extraAttrs.push(`data-preset-id="${esc(item.preset_id)}"`);
      }
      extraAttrs.push(`aria-pressed="${isActivePreset}"`);
    }
    if (item.target === 'ui_copilot' || item.target === 'current_channel') {
      extraAttrs.push(`data-action-target="${esc(item.target)}"`);
    } else if (item.target && typeof item.target === 'object' && typeof item.target.channel === 'string') {
      extraAttrs.push(`data-action-target-channel="${esc(item.target.channel)}"`);
    }
    const attrStr = extraAttrs.length ? ` ${extraAttrs.join(' ')}` : '';
    return `<button type="button" class="btn sm${ACTION_STYLES[item.style] ?? ''}${activeCls}" data-act="cview-action" data-action-id="${esc(item.id)}" data-action-label="${esc(item.label)}" data-action-value="${esc(item.value ?? item.id)}"${attrStr}><span translate="no">${esc(item.label)}</span></button>`;
  }

  function renderViewBlock(block, ctx, path = '0') {
    if (!block || typeof block !== 'object') return '';
    switch (block.type) {
      case 'card': {
        const head = block.title || block.badge
          ? `<div class="card-head">${block.title ? `<h2 translate="no">${esc(block.title)}</h2>` : '<span></span>'}${block.badge ? `<span class="tag" translate="no">${esc(block.badge)}</span>` : ''}</div>`
          : '';
        const inner = (block.blocks ?? []).map((b, i) => renderViewBlock(b, ctx, `${path}.${i}`)).join('');
        return `<section class="card cview-card">${head}<div class="cview-card-body">${inner}</div></section>`;
      }
      case 'stack': {
        const dir = block.direction === 'horizontal' ? ' is-row' : '';
        const inner = (block.blocks ?? []).map((b, i) => renderViewBlock(b, ctx, `${path}.${i}`)).join('');
        return `<div class="genui-stack${dir}">${inner}</div>`;
      }
      case 'grid': {
        const cols = [1, 2, 3, 4].includes(block.columns) ? block.columns : 2;
        const gap = GAP_SIZES.has(block.gap) ? block.gap : 'md';
        const inner = (block.blocks ?? []).map((b, i) => renderViewBlock(b, ctx, `${path}.${i}`)).join('');
        return `<div class="cview-grid cview-cols-${cols} cview-gap-${gap}">${inner}</div>`;
      }
      case 'split': {
        const ratio = SPLIT_RATIOS.has(block.ratio) ? block.ratio.replace(':', '-') : '1-1';
        const left = (block.left ?? []).map((b, i) => renderViewBlock(b, ctx, `${path}.l${i}`)).join('');
        const right = (block.right ?? []).map((b, i) => renderViewBlock(b, ctx, `${path}.r${i}`)).join('');
        return `<div class="cview-split cview-ratio-${ratio}"><div class="cview-split-col">${left}</div><div class="cview-split-col">${right}</div></div>`;
      }
      case 'tabs': {
        const items = Array.isArray(block.items) ? block.items : [];
        if (!items.length) return '';
        const tabKey = `${ctx.viewId || 'v'}:${path}`;
        const activeId = ctx.state?.tabs?.[tabKey] && items.some(it => it.id === ctx.state.tabs[tabKey])
          ? ctx.state.tabs[tabKey]
          : items[0].id;
        const activeTab = items.find(it => it.id === activeId) || items[0];
        const nav = items.map(it => `<button type="button" role="tab" aria-selected="${it.id === activeTab.id}" data-act="cview-tab" data-tab-key="${esc(tabKey)}" data-tab-id="${esc(it.id)}"><span translate="no">${esc(it.label)}</span></button>`).join('');
        const body = (activeTab.blocks ?? []).map((b, i) => renderViewBlock(b, ctx, `${path}.${activeTab.id}.${i}`)).join('');
        return `<div class="cview-tabs"><div class="seg seg-tabs" role="tablist">${nav}</div><div class="cview-tab-pane">${body}</div></div>`;
      }
      case 'hero': {
        const tone = HERO_TONES.has(block.tone) ? block.tone : 'default';
        const badge = block.badge ? `<span class="tag" translate="no">${esc(block.badge)}</span>` : '';
        const sub = block.subtitle ? `<p class="cview-hero-sub" translate="no">${esc(block.subtitle)}</p>` : '';
        const acts = block.actions?.length
          ? `<div class="genui-actions">${block.actions.map(item => renderSystemActionButton(item, ctx)).join('')}</div>`
          : '';
        return `<section class="cview-hero cview-hero-${tone}"><div class="cview-hero-head"><h2 translate="no">${esc(block.title)}</h2>${badge}</div>${sub}${acts}</section>`;
      }
      case 'text': {
        const tone = TEXT_TONES.has(block.tone) ? block.tone : 'default';
        return `<p class="genui-text genui-tone-${tone}" translate="no">${esc(block.content)}</p>`;
      }
      case 'kv': {
        const rows = (block.items ?? []).map(i => `<div class="genui-kv-row"><dt translate="no">${esc(i.label)}</dt><dd translate="no">${esc(i.value)}</dd></div>`).join('');
        return `<dl class="genui-kv">${rows}</dl>`;
      }
      case 'metrics': {
        const items = (block.items ?? []).map(item => {
          const tone = METRIC_TONES.has(item.tone) ? item.tone : 'default';
          const delta = item.delta ? `<span class="genui-metric-delta genui-tone-${tone}" translate="no">${esc(item.delta)}</span>` : '';
          return `<div class="genui-metric"><span class="genui-metric-label" translate="no">${esc(item.label)}</span><span class="genui-metric-val genui-tone-${tone}" translate="no">${esc(item.value)}</span>${delta}</div>`;
        }).join('');
        return `<div class="genui-metrics">${items}</div>`;
      }
      case 'chart':
        return renderChartBlock(block);
      case 'table': {
        const cols = Array.isArray(block.columns) ? block.columns : [];
        const allRows = resolveRows(block, ctx);
        const searchKey = `${ctx.viewId || 'v'}:${path}`;
        const q = (ctx.state?.search?.[searchKey] ?? '').trim().toLowerCase();
        const filtered = q
          ? allRows.filter(row => cols.some(c => String(row?.[c.key] ?? '').toLowerCase().includes(q)))
          : allRows;
        const head = `<thead><tr>${cols.map(c => `<th class="${c.align === 'right' ? 'is-right' : ''}" translate="no">${esc(c.label)}</th>`).join('')}</tr></thead>`;
        const body = filtered.length
          ? `<tbody>${filtered.map(row => `<tr>${cols.map(c => `<td class="${c.align === 'right' ? 'is-right' : ''}" data-col="${esc(c.label)}" translate="no">${esc(row?.[c.key] ?? '—')}</td>`).join('')}</tr>`).join('')}</tbody>`
          : '';
        const toolbar = `<div class="cview-table-head">${block.title ? `<h3 class="cview-block-title" translate="no">${esc(block.title)}</h3>` : '<span></span>'}<input type="search" class="txt cview-search" data-cview-search="${esc(searchKey)}" value="${esc(ctx.state?.search?.[searchKey] ?? '')}" placeholder="筛选表格…" aria-label="筛选表格"></div>`;
        const emptyHtml = block.empty_text ? `<div class="card-empty" translate="no">${esc(block.empty_text)}</div>` : '<div class="card-empty">暂无数据</div>';
        return `<div class="cview-table-wrap">${toolbar}${filtered.length ? `<div class="cview-table-scroll"><table class="cview-table">${head}${body}</table></div>` : emptyHtml}</div>`;
      }
      case 'list': {
        const items = resolveListItems(block, ctx);
        const title = block.title ? `<h3 class="cview-block-title" translate="no">${esc(block.title)}</h3>` : '';
        if (!items.length) return `<div class="cview-list-wrap">${title}${block.empty_text ? `<div class="card-empty" translate="no">${esc(block.empty_text)}</div>` : '<div class="card-empty">暂无数据</div>'}</div>`;
        const rows = items.map(it => {
          const tone = METRIC_TONES.has(it.tone) ? it.tone : 'default';
          return `<li class="cview-list-item"><div class="cview-list-main"><span class="cview-list-title" translate="no">${esc(it.title)}</span>${it.subtitle ? `<span class="muted small" translate="no">${esc(it.subtitle)}</span>` : ''}</div><div class="cview-list-aside">${it.badge ? `<span class="tag genui-tone-${tone}" translate="no">${esc(it.badge)}</span>` : ''}${it.meta ? `<span class="muted small mono" translate="no">${esc(it.meta)}</span>` : ''}</div></li>`;
        }).join('');
        return `<div class="cview-list-wrap">${title}<ul class="list cview-list">${rows}</ul></div>`;
      }
      case 'steps': {
        const title = block.title ? `<h3 class="cview-block-title" translate="no">${esc(block.title)}</h3>` : '';
        const items = (block.items ?? []).map((it, idx) => {
          const st = STEP_STATUSES.has(it.status) ? it.status : 'pending';
          return `<li class="cview-step is-${st}"><span class="cview-step-dot" aria-hidden="true">${idx + 1}</span><div class="cview-step-body"><span class="cview-step-title" translate="no">${esc(it.title)}</span>${it.description ? `<span class="muted small" translate="no">${esc(it.description)}</span>` : ''}</div></li>`;
        }).join('');
        return `<div class="cview-steps-wrap">${title}<ol class="cview-steps">${items}</ol></div>`;
      }
      case 'actions': {
        const buttons = (block.items ?? []).map(item => renderSystemActionButton(item, ctx)).join('');
        return `<div class="genui-actions">${buttons}</div>`;
      }
      case 'form': {
        if (window.OCTO_GENUI?.renderUiBlock) {
          const formKey = `view-${ctx.viewId || 'v'}-${path}`;
          return window.OCTO_GENUI.renderUiBlock({ version: 1, blocks: [block] }, {
            messageId: formKey,
            error: ctx.state?.formErr?.[formKey] || '',
          });
        }
        return '';
      }
      case 'sandbox_html': {
        const h = typeof block.height === 'number' && block.height >= 120 && block.height <= 900 ? Math.round(block.height) : 320;
        const srcList = Array.isArray(block.sources) ? block.sources.join(',') : '';
        const head = block.title ? `<div class="card-head"><h3 class="card-title" translate="no">${esc(block.title)}</h3><span class="tag">沙盒视图</span></div>` : '';
        const url = typeof ctx.sandboxUrl === 'function' ? ctx.sandboxUrl(block.id, block.html) : null;
        const contentAttr = url ? `data-sandbox-url="${esc(url)}"` : '';
        const viewport = ctx.shell && block.height === 'viewport';
        const ownerAttr = ctx.ownerKey ? ` data-sandbox-owner="${esc(ctx.ownerKey)}"` : '';
        return `<section class="card cview-sandbox${viewport ? ' is-viewport' : ''}" data-sandbox-id="${esc(block.id)}">${head}<iframe class="cview-sandbox-frame" sandbox="allow-scripts" referrerpolicy="no-referrer" title="${esc(block.title || block.id)}" data-sandbox-id="${esc(block.id)}" data-sandbox-sources="${esc(srcList)}"${ownerAttr}${viewport ? '' : ` data-css="height:${h}px"`} ${contentAttr}></iframe></section>`;
      }
      default:
        return '';
    }
  }

  function renderViewPage(viewSpec, { sources = {}, state = {}, loading = false, error = false, sandboxUrl = null, onError = null, shell = false, activePresetId = null } = {}) {
    if (!viewSpec) {
      return '<div class="empty"><h2>视图不存在</h2><p>该个人视图已移除或尚未配置。</p></div>';
    }
    const header = `<div class="head"><h1 translate="no">${esc(viewSpec.title)}</h1>${viewSpec.description ? `<span class="muted small" translate="no">${esc(viewSpec.description)}</span>` : ''}</div>`;
    if (!shell && error) {
      return `${header}<div class="scroll"><div class="pad"><div class="empty" role="alert"><h2>暂时无法读取</h2><p>检查网络后重试。</p><button type="button" class="btn" data-act="cview-retry">重试</button></div></div></div>`;
    }
    if (!shell && loading) {
      return `${header}<div class="scroll"><div class="pad"><div class="skeleton" role="status" aria-label="正在加载"><span></span><span></span><span></span><span></span><span></span></div></div></div>`;
    }
    const res = safeRender(() => {
      const ctx = {
        viewId: viewSpec.id,
        shell,
        ownerKey: `view:${viewSpec.id}`,
        sources,
        state,
        activePresetId,
        sandboxUrl: typeof sandboxUrl === 'function' ? (blockId, html) => sandboxUrl({ viewId: viewSpec.id, blockId, html }) : null,
      };
      return (viewSpec.blocks ?? []).map((b, i) => renderViewBlock(b, ctx, String(i))).join('');
    });
    if (!res.ok) onError?.(res.error);
    if (shell) return `<div class="gen-shell-view" data-cview-id="${esc(viewSpec.id)}">${res.html}</div>`;
    return `${header}<div class="scroll"><div class="pad cview-pad" data-cview-id="${esc(viewSpec.id)}">${res.html}</div></div>`;
  }

  function renderSlotWidgets(spec, slotName, { sources = {}, sourcesByOwner = null, state = {}, sandboxUrl = null, onError = null, projectId = null, channel = null, activePresetId = null } = {}) {
    if (!spec?.widgets?.length) return '';
    const list = spec.widgets.filter(w => w.slot === slotName && matchesWidgetScope(w, slotName, { projectId, channel }));
    if (!list.length) return '';
    const res = safeRender(() => list.map((w, idx) => {
      const head = w.title ? `<div class="card-head"><h2 translate="no">${esc(w.title)}</h2></div>` : '';
      let inner = '';
      if (w.ui && window.OCTO_GENUI?.renderUiBlock) {
        inner = window.OCTO_GENUI.renderUiBlock(w.ui, { messageId: `widget-${w.id}`, error: state?.formErr?.[`widget-${w.id}`] || '' });
      } else if (Array.isArray(w.blocks)) {
        const ownerKey = `widget:${w.id}`;
        const ctx = {
          viewId: ownerKey,
          ownerKey,
          sources: sourcesByOwner?.[ownerKey] ?? sources,
          state,
          activePresetId,
          sandboxUrl: typeof sandboxUrl === 'function' ? (blockId, html) => sandboxUrl({ widgetId: w.id, blockId, html }) : null,
        };
        inner = w.blocks.map((b, i) => renderViewBlock(b, ctx, `${idx}.${i}`)).join('');
      }
      return `<section class="card cview-widget" data-widget-id="${esc(w.id)}" data-widget-slot="${esc(slotName)}">${head}<div class="cview-card-body">${inner}</div></section>`;
    }).join(''));
    if (!res.ok) onError?.(res.error);
    return `<div class="cview-slot" data-slot="${esc(slotName)}">${res.html}</div>`;
  }

  // ---------- Sandbox HTML postMessage 桥 ----------
  let sandboxListenerWin = null;
  let sandboxMessageHandler = null;
  let sandboxOptions;
  let sandboxRevision = 0;
  let replayVersion;
  const sandboxRequests = new Set();
  const activeSandboxes = new Map();
  const pendingSandboxSwaps = new Map();
  const SANDBOX_SWAP_FALLBACK_MS = 2500;

  function dropSandboxFrame(frame, { blankFrames = false } = {}) {
    if (!frame) return;
    const entry = activeSandboxes.get(frame);
    if (entry) {
      frame.removeEventListener?.('load', entry.load);
      activeSandboxes.delete(frame);
    }
    if (blankFrames) {
      try { frame.src = 'about:blank'; } catch { /* ignore */ }
      if (frame.dataset) delete frame.dataset.sandboxUrl;
    }
    frame.remove?.();
  }

  function isRetiringSwapFrame(frame) {
    for (const pending of pendingSandboxSwaps.values()) {
      if (pending.oldFrame === frame) return true;
    }
    return false;
  }

  function cancelPendingSwap(container, { blankFrames = false } = {}) {
    if (!container) return false;
    const pending = pendingSandboxSwaps.get(container);
    if (!pending) return false;
    clrT(pending.timer);
    pending.stagedFrame.removeEventListener?.('error', pending.onError);
    pendingSandboxSwaps.delete(container);
    dropSandboxFrame(pending.stagedFrame, { blankFrames });
    pending.oldFrame.classList?.remove?.('is-retiring');
    if (pending.oldFrame.dataset) delete pending.oldFrame.dataset.sandboxRetiring;
    pending.oldFrame.removeAttribute?.('data-sandbox-retiring');
    return true;
  }

  function commitPendingSwap(frame) {
    if (!frame) return false;
    for (const [container, pending] of pendingSandboxSwaps.entries()) {
      if (pending.stagedFrame !== frame) continue;
      clrT(pending.timer);
      frame.removeEventListener?.('error', pending.onError);
      pendingSandboxSwaps.delete(container);
      frame.classList?.remove?.('is-staging');
      if (frame.dataset) delete frame.dataset.sandboxStaging;
      frame.removeAttribute?.('data-sandbox-staging');
      dropSandboxFrame(pending.oldFrame);
      return true;
    }
    return false;
  }

  function cancelPendingSandboxSwaps(rootContainer = null, { blankFrames = false } = {}) {
    for (const container of [...pendingSandboxSwaps.keys()]) {
      if (rootContainer && rootContainer !== container && !rootContainer.contains?.(container)) continue;
      cancelPendingSwap(container, { blankFrames });
    }
  }

  function swapSandboxFrame(oldFrame, nextFrame, { fallbackMs = SANDBOX_SWAP_FALLBACK_MS } = {}) {
    if (!oldFrame || !nextFrame) return nextFrame ?? null;
    nextFrame.setAttribute?.('sandbox', 'allow-scripts');
    const container = oldFrame.parentNode;
    if (!container || (!container.appendChild && !container.insertBefore)) {
      oldFrame.replaceWith?.(nextFrame);
      return nextFrame;
    }
    cancelPendingSwap(container);
    oldFrame.classList?.add?.('is-retiring');
    if (oldFrame.dataset) oldFrame.dataset.sandboxRetiring = 'true';
    oldFrame.setAttribute?.('data-sandbox-retiring', 'true');
    nextFrame.classList?.add?.('is-staging');
    if (nextFrame.dataset) nextFrame.dataset.sandboxStaging = 'true';
    nextFrame.setAttribute?.('data-sandbox-staging', 'true');
    if (typeof container.insertBefore === 'function' && oldFrame.nextSibling) {
      container.insertBefore(nextFrame, oldFrame.nextSibling);
    } else {
      container.appendChild(nextFrame);
    }
    const onError = () => cancelPendingSwap(container);
    const timer = fallbackMs > 0 ? setT(() => cancelPendingSwap(container), fallbackMs) : null;
    pendingSandboxSwaps.set(container, { oldFrame, stagedFrame: nextFrame, timer, onError });
    nextFrame.addEventListener?.('error', onError, { once: true });
    return nextFrame;
  }

  function unmountSandboxes({ blankFrames = false } = {}) {
    cancelPendingSandboxSwaps(null, { blankFrames });
    for (const [frame, entry] of activeSandboxes) {
      frame.removeEventListener?.('load', entry.load);
      if (blankFrames) {
        try { frame.src = 'about:blank'; } catch { /* ignore */ }
      }
    }
    activeSandboxes.clear();
    sandboxRequests.clear();
    replayVersion = null;
    sandboxListenerWin?.removeEventListener?.('message', sandboxMessageHandler);
    sandboxListenerWin = null;
    sandboxOptions = null;
  }

  function readHostThemeVars(doc = document) {
    const out = {};
    const cs = doc.defaultView?.getComputedStyle?.(doc.documentElement);
    for (const k of ['--bg', '--surface', '--sunken', '--line', '--ink', '--muted', '--accent', '--ok', '--warn', '--bad', '--r-md']) {
      const v = cs?.getPropertyValue(k).trim();
      if (v) out[k] = v;
    }
    return out;
  }

  function pushSandboxState(frame, entry, snapshot) {
    if (!entry.ready || !snapshot || snapshot.spec_version !== entry.version) return;
    const sources = Object.fromEntries(entry.sources.filter(id => Object.hasOwn(snapshot.sources, id)).map(id => [id, snapshot.sources[id]]));
    const prev = entry.snapshot;
    const changes = {};
    for (const id of entry.sources) {
      if (JSON.stringify(sources[id]) !== JSON.stringify(prev?.sources[id])) changes[id] = sources[id] ?? null;
    }
    for (const id of Object.keys(prev?.sources ?? {})) {
      if (!entry.sources.includes(id)) changes[id] = null;
    }
    if (prev && snapshot.route === prev.route && snapshot.context === prev.context && JSON.stringify(snapshot.theme) === JSON.stringify(prev.theme) && !Object.keys(changes).length) return;
    const full = !prev || snapshot.context !== prev.context;
    entry.snapshot = { ...snapshot, sources };
    const { owner, spec_version, route, theme } = snapshot;
    const data_revision = ++sandboxRevision;
    frame.contentWindow.postMessage({ type: full ? 'ui.snapshot' : 'ui.patch', owner, spec_version, data_revision, route, sources: full ? sources : changes, theme }, '*');
    if (!prev && !entry.shell) frame.contentWindow.postMessage({ type: 'octopus:init', sources, data: sources, theme }, '*');
  }

  async function readResponseWithSizeLimit(res, maxBytes, mode) {
    if (typeof res.body?.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const bytes = value instanceof Uint8Array
            ? value
            : ArrayBuffer.isView(value)
              ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
              : value instanceof ArrayBuffer
                ? new Uint8Array(value)
                : null;
          if (!bytes) throw new Error('INVALID_CHUNK');
          total += bytes.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch { /* ignore */ }
            return { ok: false, error_code: 'ASSET_TOO_LARGE', error: '资源体积超过上限' };
          }
          chunks.push(bytes);
        }
      } finally {
        try { reader.releaseLock?.(); } catch { /* ignore */ }
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { ok: true, buffer: merged.buffer };
    }
    if (mode === 'blob' && typeof res.blob === 'function') {
      const blob = await res.blob();
      if (typeof blob?.size === 'number' && blob.size > maxBytes) {
        return { ok: false, error_code: 'ASSET_TOO_LARGE', error: '资源体积超过上限' };
      }
      return { ok: true, blob };
    }
    if (typeof res.arrayBuffer === 'function') {
      const buf = await res.arrayBuffer();
      const isBuf = buf && (buf instanceof ArrayBuffer || Object.prototype.toString.call(buf) === '[object ArrayBuffer]');
      if (!isBuf) return { ok: false, error_code: 'FETCH_FAILED', error: '资源读取失败' };
      if (buf.byteLength > maxBytes) {
        return { ok: false, error_code: 'ASSET_TOO_LARGE', error: '资源体积超过上限' };
      }
      return { ok: true, buffer: buf };
    }
    return { ok: false, error_code: 'FETCH_FAILED', error: '资源读取失败' };
  }

  function handleSandboxAssetRequest(frame, entry, msg, opts, mode) {
    if (typeof msg.request_id !== 'string' || !/^[a-z0-9_.:-]{1,96}$/i.test(msg.request_id)) return;
    const isBuffer = mode === 'buffer';
    const responseType = isBuffer ? 'ui.asset_buffer_response' : 'ui.asset_response';
    const reply = (payload, transfer) => {
      if (Array.isArray(transfer) && transfer.length) {
        frame.contentWindow?.postMessage({ type: responseType, request_id: msg.request_id, ...payload }, '*', transfer);
      } else {
        frame.contentWindow?.postMessage({ type: responseType, request_id: msg.request_id, ...payload }, '*');
      }
    };
    if (isBuffer && !opts.allowAssetBridge) {
      return reply({ ok: false, error_code: 'CAPABILITY_REQUIRED', error: '未获授权读取项目产物' });
    }
    const targetUrl = typeof msg.url === 'string' ? msg.url.trim() : '';
    if (!isAllowedBridgeAssetUrl(targetUrl, { requireStaticMediaExt: !isBuffer })) {
      return reply({
        ok: false,
        error_code: 'INVALID_ASSET_URL',
        error: isBuffer ? '仅允许读取同源安全产物 /assets/artifact:... 或 /api/peers/...' : '仅允许读取同源静态媒体 /assets/artifact:... 或 /api/peers/...',
      });
    }
    const fetchFn = opts.fetchFn;
    if (!fetchFn) {
      return reply({ ok: false, error_code: 'UNAVAILABLE', error: isBuffer ? '当前环境不支持产物桥接' : '当前环境不支持静态媒体桥接' });
    }
    const maxBytes = opts.maxAssetBytes;
    const reqInit = { credentials: 'same-origin', redirect: 'error' };
    Promise.resolve()
      .then(() => (fetchFn === globalThis.fetch ? globalThis.fetch(targetUrl, reqInit) : fetchFn(targetUrl, reqInit)))
      .then(async res => {
        if (!res || !res.ok) return reply({ ok: false, error_code: 'FETCH_FAILED', error: '资源读取失败' });
        const ct = res.headers?.get?.('content-type') || '';
        const mimeAllowed = isBuffer ? isAllowedArtifactBufferMime(ct) : isAllowedArtifactBlobMime(ct);
        if (!mimeAllowed) {
          try { await res.body?.cancel?.(); } catch { /* ignore */ }
          return reply({ ok: false, error_code: 'BLOCKED_CONTENT_TYPE', error: isBuffer ? '不允许的产物类型' : '不允许的静态媒体类型' });
        }
        const lenHeader = res.headers?.get?.('content-length');
        if (lenHeader !== null && lenHeader !== undefined && lenHeader !== '') {
          const declared = Number(lenHeader);
          if (Number.isFinite(declared) && declared > maxBytes) {
            try { await res.body?.cancel?.(); } catch { /* ignore */ }
            return reply({ ok: false, error_code: 'ASSET_TOO_LARGE', error: '资源体积超过上限' });
          }
        }
        const readRes = await readResponseWithSizeLimit(res, maxBytes, mode);
        if (!readRes.ok) return reply({ ok: false, error_code: readRes.error_code, error: readRes.error });
        if (!frame.isConnected || activeSandboxes.get(frame) !== entry || entry.version !== sandboxOptions?.currentVersion?.()) return;
        const mimeType = ct.split(';')[0].trim().toLowerCase();
        if (isBuffer) {
          reply({ ok: true, url: targetUrl, buffer: readRes.buffer, mimeType }, [readRes.buffer]);
        } else {
          const blob = readRes.blob ?? new Blob([readRes.buffer], { type: mimeType });
          reply({ ok: true, url: targetUrl, blob, content_type: mimeType });
        }
      })
      .catch(() => reply({ ok: false, error_code: 'FETCH_FAILED', error: '资源读取失败' }));
  }

  function mountSandboxes(rootEl, {
    shell = null,
    version,
    snapshot,
    currentVersion,
    onNavigate,
    onRuntimeError,
    onIntent,
    createToken,
    allowResize = false,
    allowAssetBridge = allowResize,
    maxAssetBytes = MAX_ARTIFACT_BUFFER_BYTES,
    fetchFn = typeof globalThis.fetch === 'function' ? globalThis.fetch : null,
    win = window,
    doc = document,
  } = {}) {
    const frames = Array.from((shell ?? rootEl).querySelectorAll('iframe.cview-sandbox-frame'))
      .filter(f => f.dataset?.sandboxRetiring !== 'true' && !f.classList?.contains?.('is-retiring'));
    const wanted = new Set(frames);
    sandboxOptions = {
      snapshot,
      currentVersion,
      onNavigate,
      onRuntimeError,
      onIntent,
      allowResize: Boolean(allowResize),
      allowAssetBridge: Boolean(allowAssetBridge),
      maxAssetBytes: typeof maxAssetBytes === 'number' && Number.isFinite(maxAssetBytes) && maxAssetBytes > 0
        ? Math.min(maxAssetBytes, MAX_ARTIFACT_BUFFER_BYTES)
        : MAX_ARTIFACT_BUFFER_BYTES,
      fetchFn,
      theme: readHostThemeVars(doc),
    };
    if (replayVersion !== version) {
      replayVersion = version;
      sandboxRequests.clear();
    }
    for (const [frame, entry] of activeSandboxes) {
      if (isRetiringSwapFrame(frame)) continue;
      if (!wanted.has(frame) || entry.version !== version || entry.sandboxUrl !== frame.dataset?.sandboxUrl) {
        frame.removeEventListener?.('load', entry.load);
        activeSandboxes.delete(frame);
      }
    }
    if (!frames.length) {
      sandboxListenerWin?.removeEventListener?.('message', sandboxMessageHandler);
      sandboxListenerWin = null;
      sandboxOptions = null;
      return;
    }
    if (!sandboxListenerWin) {
      sandboxListenerWin = win;
      sandboxMessageHandler = event => {
        const msg = event.data;
        if (!msg || typeof msg !== 'object' || event.origin !== 'null') return;
        const match = [...activeSandboxes].find(([frame]) => frame.isConnected && event.source === frame.contentWindow);
        if (!match) return;
        const [frame, entry] = match;
        const opts = sandboxOptions;
        const active = entry.version === opts.currentVersion();
        if (msg.type === 'ui.ready' || msg.type === 'ui.runtime_error' || msg.type === 'ui.webgl_context_lost') {
          if (!active || (msg.token !== entry.token && (msg.type === 'ui.ready' || !entry.ready || msg.token !== undefined))) return;
          if (msg.type === 'ui.ready') {
            entry.ready = true;
            pushSandboxState(frame, entry, opts.snapshot(entry.owner, opts.theme));
            commitPendingSwap(frame);
          } else if (frame.dataset?.sandboxStaging === 'true' || frame.classList?.contains?.('is-staging')) {
            cancelPendingSwap(frame.parentNode);
          } else if (entry.shell) opts.onRuntimeError();
          return;
        }
        if (!entry.ready) return;
        if (msg.type === 'ui.resize' && active && !entry.shell && opts.allowResize) {
          if (typeof msg.height !== 'number' || !Number.isFinite(msg.height)) return;
          const clamped = Math.max(SANDBOX_MIN_HEIGHT, Math.min(SANDBOX_MAX_HEIGHT, Math.round(msg.height)));
          if (frame.style) frame.style.height = `${clamped}px`;
          frame.contentWindow?.postMessage({ type: 'ui.resize_result', ok: true, height: clamped }, '*');
          return;
        }
        if (msg.type === 'ui.asset_request' && active) {
          handleSandboxAssetRequest(frame, entry, msg, opts, 'blob');
          return;
        }
        if (msg.type === 'ui.asset_buffer_request' && active) {
          handleSandboxAssetRequest(frame, entry, msg, opts, 'buffer');
          return;
        }
        if (msg.type === 'ui.intent') {
          if (typeof msg.request_id !== 'string' || !/^[a-z0-9_.:-]{1,96}$/i.test(msg.request_id)) return;
          const reply = result => frame.contentWindow.postMessage({ type: 'ui.intent_result', request_id: msg.request_id, ...result }, '*');
          if (!active || msg.spec_version !== entry.version) return reply({ ok: false, error_code: 'STALE_VERSION' });
          if (msg.owner !== entry.owner) return reply({ ok: false, error_code: 'INVALID_OWNER' });
          const key = `${entry.owner}:${msg.request_id}`;
          if (sandboxRequests.has(key)) return reply({ ok: false, error_code: 'DUPLICATE_REQUEST' });
          if (sandboxRequests.size >= 256) sandboxRequests.delete(sandboxRequests.values().next().value);
          sandboxRequests.add(key);
          const res = opts.onNavigate(msg);
          if (res && typeof res.then === 'function') {
            res.then(reply, err => reply({ ok: false, error_code: 'EXECUTION_FAILED', error: err?.message || '操作失败' }));
          } else {
            reply(res);
          }
        } else if (msg.type === 'apply_preset' && active) {
          const presetId = msg.preset_id;
          if (presetId !== null && typeof presetId !== 'string') return;
          const res = opts.onIntent({ type: 'apply_preset', kind: 'apply_preset', preset_id: presetId });
          if (typeof msg.request_id === 'string' && /^[a-z0-9_.:-]{1,96}$/i.test(msg.request_id)) {
            const reply = result => frame.contentWindow.postMessage({ type: 'ui.intent_result', request_id: msg.request_id, ...result }, '*');
            if (res && typeof res.then === 'function') {
              res.then(reply, err => reply({ ok: false, error_code: 'EXECUTION_FAILED', error: err?.message || '操作失败' }));
            } else if (res) {
              reply(res);
            }
          }
        } else if (msg.type === 'octopus:intent' && active) {
          const isApplyPreset = msg.kind === 'apply_preset'
            || msg.action === 'apply_preset'
            || msg.intent === 'apply_preset'
            || msg.action?.type === 'apply_preset'
            || msg.payload?.type === 'apply_preset';
          if (isApplyPreset) {
            const rawPreset = msg.preset_id !== undefined
              ? msg.preset_id
              : (msg.action?.preset_id !== undefined ? msg.action.preset_id : msg.payload?.preset_id);
            if (rawPreset === null || typeof rawPreset === 'string') {
              opts.onIntent({ type: 'apply_preset', kind: 'apply_preset', preset_id: rawPreset });
            }
            return;
          }
          if (entry.shell) return;
          opts.onIntent({
            kind: msg.kind === 'confirm' ? 'confirm' : 'message',
            text: typeof msg.text === 'string' ? msg.text.slice(0, 1000) : '',
            label: typeof msg.label === 'string' ? msg.label.slice(0, 80) : '',
            value: typeof msg.value === 'string' ? msg.value.slice(0, 400) : '',
            ...(msg.target !== undefined ? { target: msg.target } : {}),
          });
        }
      };
      win.addEventListener('message', sandboxMessageHandler);
    }
    for (const frame of frames) {
      const { sandboxUrl, sandboxOwner, sandboxSources = '' } = frame.dataset;
      if (!sandboxUrl || !sandboxOwner) continue;
      const nextSources = sandboxSources.split(',').filter(Boolean);
      let entry = activeSandboxes.get(frame);
      if (!entry) {
        entry = { version, owner: sandboxOwner, sandboxUrl, sources: nextSources, token: createToken(), shell: Boolean(shell), ready: false };
        entry.load = () => {
          entry.ready = false;
          entry.snapshot = null;
          frame.contentWindow?.postMessage({ type: 'ui.probe' }, '*');
        };
        activeSandboxes.set(frame, entry);
        frame.addEventListener('load', entry.load);
        frame.src = `${sandboxUrl}#${entry.token}`;
      } else {
        entry.sources = nextSources;
      }
      if (version === currentVersion()) pushSandboxState(frame, entry, snapshot(entry.owner, sandboxOptions.theme));
    }
  }

  // ---------- 账号/系统设置页「界面版本」卡片 ----------
  function renderUiVersionsCard(uiState, { escapeMode = false, preview = null, busy = false, error = '', confirmDeleteId = null, fmtTime = s => String(s ?? '') } = {}) {
    const active = uiState?.active ?? null;
    const draft = uiState?.draft ?? null;
    const versions = Array.isArray(uiState?.versions) ? uiState.versions : [];
    const dis = busy ? ' disabled' : '';

    let statusPill = '<span class="pill s-idle">系统默认</span>';
    if (preview) statusPill = preview.kind === 'default' ? '<span class="pill s-running">预览中</span>' : `<span class="pill s-running" translate="no">v${esc(preview.version)}</span>`;
    else if (escapeMode) statusPill = '<span class="pill s-sleeping">安全模式</span>';
    else if (draft) statusPill = '<span class="pill s-running">草稿预览中</span>';
    else if (active) statusPill = `<span class="pill s-ok" translate="no">v${esc(active.version)}</span>`;

    const draftHtml = draft
      ? `<div class="uiver-draft" data-ui-host-safe="true">
          <div class="uiver-draft-meta">
            <span class="tag">草稿预览</span>
            ${draft.title ? `<strong translate="no">${esc(draft.title)}</strong>` : '<strong>未命名草稿</strong>'}
            ${draft.summary ? `<span class="muted small" translate="no">${esc(draft.summary)}</span>` : ''}
          </div>
          <div class="row">
            <button type="button" class="btn sm primary" data-act="ui-version-publish" data-draft-id="${esc(draft.id || '')}" data-draft-rev="${esc(draft.rev ?? 1)}" data-ai-id="accounts.ui_publish" data-ai-human-only="true"${dis}>确认保存新版 UI</button>
            <button type="button" class="btn sm" data-act="ui-version-discard" data-draft-id="${esc(draft.id || '')}" data-draft-rev="${esc(draft.rev ?? 1)}" data-ai-id="accounts.ui_discard" data-ai-human-only="true"${dis}>撤回草稿</button>
          </div>
        </div>`
      : '';

    const isDefaultCurrent = !draft && !active && !preview;
    const isDefaultPreviewing = preview?.kind === 'default';
    const defaultRowHtml = `<li class="uiver-row uiver-default"><div class="item-row">
      <div class="item-main">
        <div class="uiver-row-head">
          <span class="item-name">系统默认</span>
          ${isDefaultCurrent ? '<span class="pill s-ok">当前生效</span>' : ''}
          ${isDefaultPreviewing ? '<span class="pill s-running">预览中</span>' : ''}
        </div>
      </div>
      ${isDefaultCurrent ? '' : `<div class="row uiver-row-actions">
        ${isDefaultPreviewing
          ? `<button type="button" class="btn sm" data-act="ui-version-preview-exit"${dis}>退出预览</button>`
          : `<button type="button" class="btn sm" data-act="ui-version-preview" data-version-id="default"${dis}>预览</button>`}
        <button type="button" class="btn sm" data-act="ui-version-reset" data-ai-id="accounts.ui_reset" data-ai-human-only="true"${dis}>启用</button>
      </div>`}
    </div></li>`;

    const customRowsHtml = versions.map(v => {
      const isPersistedActive = Boolean(active && active.id === v.id);
      const isCurrent = !draft && !preview && isPersistedActive;
      const isPreviewing = preview?.kind === 'version' && preview.id === v.id;
      const canDelete = !isPersistedActive;
      const askingDelete = canDelete && confirmDeleteId != null && String(confirmDeleteId) === String(v.id);
      return `<li class="uiver-row"><div class="item-row">
        <div class="item-main">
          <div class="uiver-row-head">
            <code translate="no">v${esc(v.version)}</code>
            <span class="item-name" translate="no">${esc(v.title)}</span>
            ${isCurrent ? '<span class="pill s-ok">当前生效</span>' : ''}
            ${isPreviewing ? '<span class="pill s-running">预览中</span>' : ''}
          </div>
          <div class="muted small uiver-row-meta">
            ${v.summary ? `<span translate="no">${esc(v.summary)}</span>` : ''}
            ${v.published_at || v.created_at ? `<span translate="no">${esc(fmtTime(v.published_at || v.created_at))}</span>` : ''}
          </div>
        </div>
        ${isCurrent ? '' : `<div class="row uiver-row-actions">
          ${isPreviewing
            ? `<button type="button" class="btn sm" data-act="ui-version-preview-exit"${dis}>退出预览</button>`
            : `<button type="button" class="btn sm" data-act="ui-version-preview" data-version-id="${esc(v.id)}"${dis}>预览</button>`}
          <button type="button" class="btn sm" data-act="ui-version-rollback" data-version-id="${esc(v.id)}" data-ai-human-only="true"${dis}>启用</button>
          ${canDelete ? `<button type="button" class="btn sm danger" id="uiver-del-${esc(v.id)}" data-act="ui-version-delete" data-version-id="${esc(v.id)}" data-ai-human-only="true"${dis}>删除</button>` : ''}
        </div>`}
      </div>${askingDelete ? `<div class="inline-ask">删除这个历史版本？删除后无法恢复。<button type="button" class="btn sm danger-solid" data-act="ui-version-delete-ok" data-version-id="${esc(v.id)}" data-ai-human-only="true"${dis}>删除</button><button type="button" class="btn sm" data-act="confirm-cancel"${dis}>取消</button></div>` : ''}</li>`;
    }).join('');

    const listHtml = `<ul class="list uiver-list">${defaultRowHtml}${customRowsHtml}</ul>`;

    return `<section class="card uiver-card" data-ui-host-safe="true" data-ui-escape="true" data-ai-id="accounts.ui_versions">
      <div class="card-head">
        <div class="row"><h2>界面版本</h2>${statusPill}</div>
      </div>
      ${error ? `<div class="pad-s"><span class="field-err" role="alert">${esc(error)}</span></div>` : ''}
      ${draftHtml}
      ${listHtml}
    </section>`;
  }

  // ---------- 语义快照与安全动作执行器 ----------
  function isVisibleElement(el, win = typeof window !== 'undefined' ? window : null) {
    if (!el) return false;
    if (el.hidden || el.getAttribute?.('aria-hidden') === 'true') return false;
    if (el.closest?.('[hidden]')) return false;
    try {
      const cs = win?.getComputedStyle?.(el);
      if (cs) {
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
      }
      if (typeof el.getBoundingClientRect === 'function') {
        const r = el.getBoundingClientRect();
        if (r && r.width === 0 && r.height === 0 && !el.dataset?.aiForceVisible) return false;
      }
    } catch { /* ignore */ }
    return true;
  }

  function controlLabel(el, doc) {
    const aria = el.getAttribute?.('aria-label');
    if (aria) return aria.trim();
    if (el.id && doc?.querySelector) {
      const lbl = doc.querySelector(`label[for="${el.id}"]`);
      if (lbl?.textContent) return lbl.textContent.trim();
    }
    const text = el.textContent?.trim();
    if (text && text.length <= 80) return text;
    return el.getAttribute?.('placeholder') || el.dataset?.aiId || '';
  }

  function collectUiSnapshot({ doc = document, win = typeof window !== 'undefined' ? window : null, route = '#channel', rev = 0, copilotActive = false, focused = true, imeComposing = false, includeElements = true } = {}) {
    const controls = [];
    if (includeElements && doc?.querySelectorAll) {
      for (const el of doc.querySelectorAll('[data-ai-id]')) {
        if (!isVisibleElement(el, win)) continue;
        const id = el.dataset?.aiId || el.getAttribute?.('data-ai-id');
        if (!id) continue;
        const tag = String(el.tagName || '').toLowerCase();
        const type = el.getAttribute?.('type') || '';
        const isSecret = type === 'password' || el.hasAttribute?.('data-secret');
        const humanOnly = el.dataset?.aiHumanOnly === 'true' || el.getAttribute?.('data-ai-human-only') === 'true' || HUMAN_ONLY_RE.test(id);
        const item = {
          id,
          tag,
          ...(type ? { type } : {}),
          label: controlLabel(el, doc).slice(0, 120),
          disabled: Boolean(el.disabled),
          human_only: humanOnly,
        };
        if (!isSecret && (tag === 'input' || tag === 'textarea' || tag === 'select')) {
          if (type === 'checkbox' || type === 'radio') item.checked = Boolean(el.checked);
          else item.value = String(el.value ?? '').slice(0, 400);
        }
        if (tag === 'select' && el.options) {
          item.options = Array.from(el.options).slice(0, 40).map(o => ({ value: o.value, label: (o.textContent?.trim() || o.value).slice(0, 80) }));
        }
        controls.push(item);
      }
    }
    const toasts = [];
    const validationErrors = [];
    if (doc?.querySelectorAll) {
      for (const el of doc.querySelectorAll('[role="alert"], .field-err')) {
        if (!isVisibleElement(el, win)) continue;
        const text = el.textContent?.trim();
        if (text && validationErrors.length < 20) validationErrors.push(text.slice(0, 200));
      }
      for (const el of doc.querySelectorAll('[role="status"]')) {
        if (!isVisibleElement(el, win)) continue;
        const text = el.textContent?.trim();
        if (text && toasts.length < 20) toasts.push(text.slice(0, 200));
      }
    }
    const modalEl = doc?.querySelector?.('.modal');
    const activeModal = modalEl && isVisibleElement(modalEl, win)
      ? (modalEl.querySelector?.('h2')?.textContent?.trim() || 'modal')
      : null;
    const totalControls = controls.length;
    const snap = {
      route,
      rev,
      title: doc?.title || 'Octopus',
      copilot_active: Boolean(copilotActive),
      focused: Boolean(focused),
      ime_composing: Boolean(imeComposing),
      controls: [],
      toasts,
      validation_errors: validationErrors,
      active_modal: activeModal,
    };
    let truncated = false;
    for (const item of controls) {
      snap.controls.push(item);
      if (utf8Bytes(JSON.stringify(snap)) > SNAPSHOT_MAX_BYTES) {
        snap.controls.pop();
        truncated = true;
        break;
      }
    }
    if (truncated) {
      snap.truncated = true;
      snap.total_controls = totalControls;
    }
    return snap;
  }

  function executeUiAct(params, { doc = document, win = typeof window !== 'undefined' ? window : null, currentRev = 0, activeComposingEl = null, onMutate = null, cursorLayer = null } = {}) {
    const { target, action, value, base_rev, agent = 'chat', role = 'chat', label } = params || {};
    if (typeof base_rev !== 'number' || !Number.isInteger(base_rev) || base_rev !== currentRev) {
      return { ok: false, error: { code: 'CONFLICT', message: `页面状态已更新（期望 rev=${base_rev ?? '缺失'}，当前 rev=${currentRev}），请重新获取快照` } };
    }
    if (activeComposingEl) {
      return { ok: false, error: { code: 'CONFLICT', message: '正在使用输入法组字，已阻止抢占焦点' } };
    }
    const escId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(String(target ?? '')) : String(target ?? '').replace(/["\\]/g, '\\$&');
    const el = doc?.querySelector?.(`[data-ai-id="${escId}"]`);
    if (!el || !isVisibleElement(el, win)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENTS', message: `未找到可见目标控件：${target}` } };
    }
    const isHumanOnly = el.dataset?.aiHumanOnly === 'true' || el.getAttribute?.('data-ai-human-only') === 'true' || ((action === 'click' || action === 'toggle') && HUMAN_ONLY_RE.test(String(target)));
    if (isHumanOnly) {
      return { ok: false, error: { code: 'FORBIDDEN', message: `目标 ${target} 仅允许真人点击确认，请改用 ui.confirm` } };
    }
    if ((action === 'fill' || action === 'select') && doc.activeElement === el) {
      return { ok: false, error: { code: 'CONFLICT', message: '目标输入框正由用户聚焦编辑，已跳过覆盖' } };
    }
    el.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    cursorLayer?.updatePresence?.({ agent, role, state: 'acting', action, ripple: action === 'click', target, label: label || `${action} ${target}` });

    const fire = type => {
      try {
        const Ev = win?.Event || (typeof Event !== 'undefined' ? Event : null);
        if (Ev && el.dispatchEvent) el.dispatchEvent(new Ev(type, { bubbles: true }));
      } catch { /* ignore */ }
    };

    if (action === 'focus') {
      el.focus?.();
    } else if (action === 'fill') {
      el.value = String(value ?? '');
      fire('input');
      fire('change');
    } else if (action === 'select') {
      el.value = String(value ?? '');
      fire('change');
    } else if (action === 'toggle') {
      if (typeof value === 'boolean') el.checked = value;
      else el.checked = !el.checked;
      fire('change');
    } else if (action === 'click') {
      el.click?.();
    } else {
      return { ok: false, error: { code: 'INVALID_ARGUMENTS', message: `不支持的操作类型：${action}` } };
    }
    const nextRev = typeof onMutate === 'function' ? onMutate() : currentRev + 1;
    return { ok: true, result: { target, action, rev: nextRev } };
  }

  // ---------- Figma 风格多 Agent 光标层（#copilot-layer） ----------
  const CURSOR_SVG_PATH = 'M3.9 2.3 L18.4 8.2 C19.7 8.7 19.6 10.6 18.2 11.0 L12.9 12.4 Q12.1 12.6 11.9 13.4 L10.5 18.7 C10.1 20.1 8.2 20.2 7.7 18.9 L1.8 4.4 C1.3 3.1 2.6 1.8 3.9 2.3 Z';
  const CURSOR_TONES = ['chat', 'main', 'worker', 'w1', 'w2'];
  const CURSOR_IDLE_MS = 5500;
  const CURSOR_LEAVE_MS = 220;
  const CURSOR_CLICK_MS = 150;
  const TYPING_ACTIONS = new Set(['fill', 'focus', 'select']);

  function roleToneOf(agent, role) {
    const short = String(agent || '').split('.')[0].toLowerCase();
    if (short === 'w1' || short === 'w2' || short === 'chat' || short === 'main' || short === 'worker') return short;
    if (role === 'main' || role === 'worker' || role === 'chat') return role;
    return 'chat';
  }

  function shortAgentLabel(agent, role) {
    const short = String(agent || '').split('.')[0];
    return short || role || 'chat';
  }

  const SAFE_ATTR_TARGET_RE = /^\[data-(slot|view)="([a-zA-Z0-9_.:-]+)"\]$/;
  const SAFE_IDENT_RE = /^[a-zA-Z0-9_.:-]+$/;

  function createCursorLayer({ doc = document, win = typeof window !== 'undefined' ? window : null, idleMs = CURSOR_IDLE_MS, leaveMs = CURSOR_LEAVE_MS } = {}) {
    const presences = new Map();
    const cursorNodes = new Map();
    const genFrameNodes = new Map();
    const lastPositions = new Map();
    const idleTimers = new Map();
    const leaveTimers = new Map();
    const enterTimers = new Map();
    const clickTimers = new Map();
    const rippleTimers = new Set();
    const highlightedTargets = new Map();
    let layerEl = null;

    function resolveTargetElement(target) {
      if (!target || !doc.querySelector) return null;
      const raw = String(target).trim();
      if (!raw) return null;
      if (raw === 'sidebar') return doc.querySelector('#side') || doc.querySelector('.sidebar');
      if (raw === 'main') return doc.querySelector('#main') || doc.querySelector('.main');
      if (raw === 'shell') return doc.querySelector('#gen-shell-host');
      if (raw === 'theme') return doc.querySelector('#root');
      const attrMatch = SAFE_ATTR_TARGET_RE.exec(raw);
      if (attrMatch) {
        const val = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(attrMatch[2]) : attrMatch[2].replace(/["\\]/g, '\\$&');
        return doc.querySelector(`[data-${attrMatch[1]}="${val}"]`);
      }
      const escId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(raw) : raw.replace(/["\\]/g, '\\$&');
      const byAi = doc.querySelector(`[data-ai-id="${escId}"]`);
      if (byAi) return byAi;
      if (SAFE_IDENT_RE.test(raw)) {
        return doc.querySelector(`[data-slot="${escId}"]`) || doc.querySelector(`[data-view="${escId}"]`);
      }
      return null;
    }

    function syncGenFrame(layer, agentKey, tone, rect, vw, vh) {
      let frame = genFrameNodes.get(agentKey);
      if (!frame || frame.isConnected === false) {
        if (!doc.createElement || !layer.appendChild) return;
        frame = doc.createElement('div');
        frame.className = `copilot-gen-frame is-${tone}`;
        frame.setAttribute?.('data-agent', agentKey);
        frame.setAttribute?.('data-copilot-target', tone);
        if (frame.dataset) {
          frame.dataset.agent = agentKey;
          frame.dataset.copilotTarget = tone;
        }
        genFrameNodes.set(agentKey, frame);
        layer.appendChild(frame);
      } else {
        if (frame.classList?.toggle) {
          for (const t of CURSOR_TONES) frame.classList.toggle(`is-${t}`, t === tone);
        } else {
          frame.className = `copilot-gen-frame is-${tone}`;
        }
        frame.setAttribute?.('data-copilot-target', tone);
        if (frame.dataset) frame.dataset.copilotTarget = tone;
      }
      const fullW = rect.width >= vw - 4;
      const fullH = rect.height >= vh - 4;
      const gx = Math.round(clampNum(fullW ? 4 : rect.left, 0, Math.max(0, vw - 16)));
      const gy = Math.round(clampNum(fullH ? 4 : rect.top, 0, Math.max(0, vh - 16)));
      const gw = Math.round(clampNum(fullW ? vw - 8 : rect.width, 16, vw - gx));
      const gh = Math.round(clampNum(fullH ? vh - 8 : rect.height, 16, vh - gy));
      frame.style?.setProperty?.('--gx', `${gx}px`);
      frame.style?.setProperty?.('--gy', `${gy}px`);
      frame.style?.setProperty?.('--gw', `${gw}px`);
      frame.style?.setProperty?.('--gh', `${gh}px`);
      frame.setAttribute?.('data-gx', String(gx));
      frame.setAttribute?.('data-gy', String(gy));
      frame.setAttribute?.('data-gw', String(gw));
      frame.setAttribute?.('data-gh', String(gh));
    }

    function ensureLayer() {
      if (layerEl && layerEl.isConnected !== false) return layerEl;
      layerEl = doc.getElementById?.('copilot-layer') || null;
      if (!layerEl && doc.createElement && doc.body?.appendChild) {
        layerEl = doc.createElement('div');
        layerEl.id = 'copilot-layer';
        layerEl.className = 'copilot-layer';
        layerEl.setAttribute('data-ui-host-safe', 'true');
        layerEl.setAttribute('aria-hidden', 'true');
        doc.body.appendChild(layerEl);
      }
      return layerEl;
    }

    function syncTargetHighlights(desiredTargets) {
      for (const [el] of highlightedTargets.entries()) {
        if (!desiredTargets.has(el)) {
          el.classList?.remove?.('copilot-target', 'ai-target-pulse');
          el.removeAttribute?.('data-copilot-target');
          el.removeAttribute?.('data-ai-pulse-role');
          highlightedTargets.delete(el);
        }
      }
      for (const [el, tone] of desiredTargets.entries()) {
        if (highlightedTargets.get(el) !== tone) {
          el.classList?.add?.('copilot-target', 'ai-target-pulse');
          el.setAttribute?.('data-copilot-target', tone);
          el.setAttribute?.('data-ai-pulse-role', tone);
          highlightedTargets.set(el, tone);
        }
      }
    }

    function createCursorNode(agentKey, tone, name) {
      const node = doc.createElement('div');
      node.className = `copilot-cursor is-${tone} is-entering`;
      node.setAttribute?.('data-agent', agentKey);
      if (node.dataset) node.dataset.agent = agentKey;
      node.innerHTML = `<svg class="copilot-cursor-arrow" viewBox="0 0 22 22" aria-hidden="true"><path d="${CURSOR_SVG_PATH}"/></svg><div class="copilot-cursor-meta"><span class="copilot-cursor-tag" translate="no">${esc(name)}</span><span class="copilot-cursor-act copilot-cursor-label is-hidden" translate="no"></span></div>`;
      const et = setT(() => {
        enterTimers.delete(agentKey);
        node.classList?.remove?.('is-entering');
      }, 260);
      if (et != null) enterTimers.set(agentKey, et);
      return node;
    }

    function triggerRipple(node, key = '') {
      if (!node) return;
      if (node.classList?.add) {
        if (key && clickTimers.has(key)) { clrT(clickTimers.get(key)); clickTimers.delete(key); }
        node.classList.add('is-clicking');
        const ct = setT(() => {
          if (key) clickTimers.delete(key);
          node.classList?.remove?.('is-clicking');
        }, CURSOR_CLICK_MS);
        if (key && ct != null) clickTimers.set(key, ct);
      }
      if (!doc.createElement || !node.appendChild) return;
      const ripple = doc.createElement('span');
      ripple.className = 'copilot-cursor-ripple';
      ripple.setAttribute?.('aria-hidden', 'true');
      node.appendChild(ripple);
      const cleanup = () => {
        if (rt != null) rippleTimers.delete(rt);
        ripple.remove?.();
      };
      const rt = setT(cleanup, 360);
      if (rt != null) rippleTimers.add(rt);
      ripple.addEventListener?.('animationend', () => {
        clrT(rt);
        cleanup();
      }, { once: true });
    }

    function applyCursorClasses(node, tone, { idle, flipX, flipY, leaving, typing, generating }) {
      if (node.classList?.toggle) {
        for (const t of CURSOR_TONES) node.classList.toggle(`is-${t}`, t === tone);
        node.classList.toggle('is-idle', Boolean(idle));
        node.classList.toggle('is-flip-x', Boolean(flipX));
        node.classList.toggle('is-flip-y', Boolean(flipY));
        node.classList.toggle('is-typing', Boolean(typing) && !idle);
        node.classList.toggle('is-generating', Boolean(generating) && !idle);
        if (!leaving) node.classList.remove('is-leaving');
        return;
      }
      const cls = ['copilot-cursor', `is-${tone}`];
      if (idle) cls.push('is-idle');
      if (flipX) cls.push('is-flip-x');
      if (flipY) cls.push('is-flip-y');
      if (typing && !idle) cls.push('is-typing');
      if (generating && !idle) cls.push('is-generating');
      if (leaving) cls.push('is-leaving');
      node.className = cls.join(' ');
    }

    function renderCursors() {
      const layer = ensureLayer();
      const desiredTargets = new Map();
      const activeGenAgents = new Set();
      if (!layer) {
        syncTargetHighlights(desiredTargets);
        for (const frame of genFrameNodes.values()) frame.remove?.();
        genFrameNodes.clear();
        return;
      }
      const vw = win?.innerWidth || 1280;
      const vh = win?.innerHeight || 800;
      const lang = normLang(doc.documentElement?.lang);
      let idx = 0;
      for (const [agentKey, info] of presences.entries()) {
        const tone = roleToneOf(agentKey, info.role);
        const name = shortAgentLabel(agentKey, info.role);
        let x = Number.isFinite(info.x) ? Math.round(info.x) : Math.round(vw * (info.generating ? 0.5 : 0.55) + idx * 36);
        let y = Number.isFinite(info.y) ? Math.round(info.y) : Math.round(vh * (info.generating ? 0.45 : 0.36) + idx * 28);
        const targetEl = info.target ? resolveTargetElement(info.target) : null;
        if (info.generating && !info.idle) {
          let frameEl = targetEl && isVisibleElement(targetEl, win) ? targetEl : null;
          if (!frameEl && doc.querySelector) {
            const shellEl = doc.querySelector('#gen-shell-host');
            if (shellEl && isVisibleElement(shellEl, win)) frameEl = shellEl;
          }
          if (frameEl) {
            const rect = frameEl.getBoundingClientRect?.();
            if (rect && (rect.width || rect.height)) {
              syncGenFrame(layer, agentKey, tone, rect, vw, vh);
              activeGenAgents.add(agentKey);
              if (!Number.isFinite(info.x) || !Number.isFinite(info.y)) {
                x = Math.round(clampNum(rect.left + Math.min(rect.width * 0.6, 220), 16, vw - 24));
                y = Math.round(clampNum(rect.top + Math.min(rect.height * 0.35, 96), 16, vh - 24));
              }
            }
          }
        } else if (targetEl && isVisibleElement(targetEl, win)) {
          desiredTargets.set(targetEl, tone);
          if (!Number.isFinite(info.x) || !Number.isFinite(info.y)) {
            const rect = targetEl.getBoundingClientRect?.();
            if (rect && (rect.width || rect.height)) {
              x = Math.round(Math.min(vw - 24, Math.max(8, rect.left + Math.min(rect.width * 0.65, 120))));
              y = Math.round(Math.min(vh - 24, Math.max(8, rect.top + Math.min(rect.height * 0.5, 28))));
            }
          }
        }
        let node = cursorNodes.get(agentKey);
        if (!node || node.isConnected === false) {
          node = createCursorNode(agentKey, tone, name);
          cursorNodes.set(agentKey, node);
          layer.appendChild?.(node);
        }
        if (node.dataset) {
          node.dataset.cx = String(x);
          node.dataset.cy = String(y);
        }
        node.setAttribute?.('data-cx', String(x));
        node.setAttribute?.('data-cy', String(y));
        const prevPos = lastPositions.get(agentKey);
        const dur = prevPos ? Math.round(clampNum(150 + Math.hypot(x - prevPos.x, y - prevPos.y) * 0.45, 150, 420)) : 220;
        lastPositions.set(agentKey, { x, y });
        node.style?.setProperty?.('--cursor-dur', `${dur}ms`);
        node.style?.setProperty?.('--cx', `${x}px`);
        node.style?.setProperty?.('--cy', `${y}px`);
        const flipX = x > vw - 180;
        const flipY = y > vh - 72;
        applyCursorClasses(node, tone, { idle: info.idle, flipX, flipY, leaving: false, typing: Boolean(info.typing), generating: Boolean(info.generating) });
        const tagEl = node.querySelector?.('.copilot-cursor-tag');
        if (tagEl && tagEl.textContent !== name) tagEl.textContent = name;
        const labelEl = node.querySelector?.('.copilot-cursor-label');
        if (labelEl) {
          const showLabel = Boolean(info.label) && !info.idle;
          const localized = showLabel && lang !== 'zh' ? (window.OCTO_I18N?.tr?.(info.label, lang) || info.label) : info.label;
          const nextText = showLabel ? localized : '';
          if (showLabel && labelEl.textContent !== nextText) labelEl.textContent = nextText;
          if (labelEl.classList?.toggle) labelEl.classList.toggle('is-hidden', !showLabel);
          else labelEl.className = showLabel ? 'copilot-cursor-act copilot-cursor-label' : 'copilot-cursor-act copilot-cursor-label is-hidden';
        }
        idx++;
      }
      for (const [key, frame] of [...genFrameNodes.entries()]) {
        if (!activeGenAgents.has(key)) {
          frame.remove?.();
          genFrameNodes.delete(key);
        }
      }
      syncTargetHighlights(desiredTargets);
    }

    function scheduleIdle(key) {
      if (idleTimers.has(key)) { clrT(idleTimers.get(key)); idleTimers.delete(key); }
      if (!(idleMs > 0)) return;
      const t = setT(() => {
        idleTimers.delete(key);
        if (!presences.has(key)) return;
        removeCursor(key, false);
      }, idleMs);
      if (t != null) idleTimers.set(key, t);
    }

    function removeCursor(key, immediate = false) {
      if (idleTimers.has(key)) { clrT(idleTimers.get(key)); idleTimers.delete(key); }
      if (leaveTimers.has(key)) { clrT(leaveTimers.get(key)); leaveTimers.delete(key); }
      if (enterTimers.has(key)) { clrT(enterTimers.get(key)); enterTimers.delete(key); }
      if (clickTimers.has(key)) { clrT(clickTimers.get(key)); clickTimers.delete(key); }
      lastPositions.delete(key);
      presences.delete(key);
      const node = cursorNodes.get(key);
      if (node) {
        if (immediate || !(leaveMs > 0)) {
          cursorNodes.delete(key);
          node.remove?.();
        } else {
          node.classList?.add?.('is-leaving');
          const lt = setT(() => {
            leaveTimers.delete(key);
            if (!presences.has(key) && cursorNodes.get(key) === node) {
              cursorNodes.delete(key);
              node.remove?.();
            }
          }, leaveMs);
          if (lt != null) leaveTimers.set(key, lt);
        }
      }
      renderCursors();
    }

    function updatePresence(ev) {
      if (!ev || !ev.agent) return;
      const key = String(ev.agent);
      if (leaveTimers.has(key)) { clrT(leaveTimers.get(key)); leaveTimers.delete(key); }
      if (ev.state === 'hidden' || ev.state === 'removed' || ev.state === 'done' || ev.state === 'idle' || ev.phase === 'idle') {
        removeCursor(key, false);
        return;
      }
      const isGenerating = ev.phase === 'generating' || ev.state === 'generating';
      const isTyping = ev.state === 'editing' || TYPING_ACTIONS.has(ev.action);
      presences.set(key, {
        agent: key,
        role: ev.role || 'chat',
        state: ev.state || (isGenerating ? 'generating' : 'acting'),
        phase: ev.phase || (isGenerating ? 'generating' : null),
        target: ev.target || null,
        route: ev.route || null,
        label: ev.label || '',
        x: Number.isFinite(ev.x) ? ev.x : null,
        y: Number.isFinite(ev.y) ? ev.y : null,
        idle: false,
        typing: isTyping,
        generating: isGenerating,
      });
      renderCursors();
      if (ev.ripple === true || ev.action === 'click') {
        const node = cursorNodes.get(key);
        if (node) triggerRipple(node, key);
      }
      scheduleIdle(key);
    }

    function clearGenerating() {
      for (const [key, info] of [...presences.entries()]) {
        if (info.generating) removeCursor(key, true);
      }
    }

    function clearAll() {
      for (const t of idleTimers.values()) clrT(t);
      idleTimers.clear();
      for (const t of leaveTimers.values()) clrT(t);
      leaveTimers.clear();
      for (const t of enterTimers.values()) clrT(t);
      enterTimers.clear();
      for (const t of clickTimers.values()) clrT(t);
      clickTimers.clear();
      for (const t of rippleTimers) clrT(t);
      rippleTimers.clear();
      lastPositions.clear();
      presences.clear();
      for (const node of cursorNodes.values()) node.remove?.();
      cursorNodes.clear();
      for (const frame of genFrameNodes.values()) frame.remove?.();
      genFrameNodes.clear();
      syncTargetHighlights(new Map());
    }

    function listActive() {
      return [...presences.values()];
    }

    return { updatePresence, clearAll, clearGenerating, listActive, reposition: renderCursors };
  }

  // ---------- 右下角小窗与最小化章鱼图标（#copilot-dock） ----------
  const DOCK_MIN_W = 300;
  const DOCK_MIN_H = 220;
  const DOCK_DEFAULT_W = 360;
  const DOCK_DEFAULT_H = 460;
  const DOCK_FAB_SIZE = 52;
  const FAB_DRAG_THRESHOLD = 4;
  const DOCK_MARGIN = 8;
  const DOCK_NARROW_BP = 640;
  const DOCK_LOAD_OLDER_THRESHOLD = 80;
  const DOCK_RESIZE_DIRS = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'];
  const DOCK_ICONS = {
    resetTheme: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
    back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>',
    expand: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/></svg>',
    collapse: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12"/></svg>',
    plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  };

  function clampNum(v, lo, hi) {
    if (hi < lo) return lo;
    return Math.min(Math.max(v, lo), hi);
  }

  function normLang(lang) {
    const raw = String(lang || '').trim().toLowerCase();
    if (!raw || raw.startsWith('zh')) return 'zh';
    if (raw.startsWith('ja')) return 'ja';
    return 'en';
  }

  function fmtDockTime(m) {
    if (m?.timeText) return String(m.timeText);
    const raw = m?.created_at ?? m?.at ?? m?.t;
    if (raw == null || raw === '') return '';
    if (typeof raw === 'string' && /^\d{1,2}:\d{2}/.test(raw.trim())) return raw.trim();
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return '';
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function createCopilotDock({ doc = document, win = typeof window !== 'undefined' ? window : null, onAction = null, onSend = null, onUiRespond = null, onAttachFiles = null, onLoadOlder = null, onModeChange = null, onRead = null, renderMarkdown = null } = {}) {
    let dockEl = null;
    let resizeBound = false;
    let dragSession = null;
    let suppressFabClick = false;
    let lastLang = null;
    let entering = false;
    let enterTimer = null;
    let settling = false;
    let settleTimer = null;
    let morphing = false;
    let morphTimer = null;
    let leaving = false;
    let leavingFromMinimized = false;
    let leaveTimer = null;
    let pendingFocus = null;
    let dockBodyHydrated = false;
    let dockAutoScrollInit = true;
    let dockLastChannel = '';
    const seenDockMsgKeys = new Set();
    const draftByChannel = new Map();
    const geom = { x: null, y: null, w: null, h: null };
    let state = { mode: 'hidden', resettingTheme: false, unreadCount: 0, draftText: '', channelId: '', channelName: '', projects: [], channels: [], selectedProjectId: '', hasMore: false, loadingOlder: false, olderFailed: false, runState: 'idle', runDetailHtml: '', runbarHtml: '', pendingAttachmentsHtml: '', uploadError: '', uploading: false, canSendAttachments: false, activeAgents: [], messages: [], uiDraft: null, uiPreview: null, confirmMsg: null, busy: false, error: '' };

    function prefersReducedMotion() {
      try { return Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches); } catch { return false; }
    }

    function clearLeaveTimer() {
      if (leaveTimer != null) { clrT(leaveTimer); leaveTimer = null; }
      leaving = false;
      leavingFromMinimized = false;
    }

    function clearMorphTimer() {
      if (morphTimer != null) { clrT(morphTimer); morphTimer = null; }
      morphing = false;
    }

    function triggerEnter() {
      clearLeaveTimer();
      clearMorphTimer();
      if (enterTimer != null) { clrT(enterTimer); enterTimer = null; }
      entering = true;
      enterTimer = setT(() => {
        enterTimer = null;
        entering = false;
        applyClassesAndGeometry(dockEl);
      }, 380);
    }

    function triggerMorph() {
      const { narrow } = viewportSize();
      if (narrow || prefersReducedMotion()) return;
      clearLeaveTimer();
      if (enterTimer != null) { clrT(enterTimer); enterTimer = null; entering = false; }
      if (morphTimer != null) { clrT(morphTimer); morphTimer = null; }
      morphing = true;
      morphTimer = setT(() => {
        morphTimer = null;
        morphing = false;
        applyClassesAndGeometry(dockEl);
      }, 320);
    }

    function triggerLeave(prevMode) {
      if (enterTimer != null) { clrT(enterTimer); enterTimer = null; entering = false; }
      if (settleTimer != null) { clrT(settleTimer); settleTimer = null; settling = false; }
      clearMorphTimer();
      clearLeaveTimer();
      if (!dockEl || prevMode === 'hidden' || prefersReducedMotion()) return;
      leaving = true;
      leavingFromMinimized = prevMode === 'minimized';
      leaveTimer = setT(() => {
        leaveTimer = null;
        leaving = false;
        leavingFromMinimized = false;
        applyClassesAndGeometry(dockEl);
      }, 160);
    }

    function clearMotionTimers() {
      if (enterTimer != null) { clrT(enterTimer); enterTimer = null; }
      if (settleTimer != null) { clrT(settleTimer); settleTimer = null; }
      clearMorphTimer();
      clearLeaveTimer();
      entering = false;
      settling = false;
    }

    function viewportSize() {
      const vw = Number(win?.innerWidth) || 1280;
      const vh = Number(win?.innerHeight) || 800;
      return { vw, vh, narrow: vw <= DOCK_NARROW_BP };
    }

    function readDockRect(el) {
      const { vw, vh } = viewportSize();
      const raw = el?.getBoundingClientRect?.();
      if (raw && raw.width > 0 && raw.height > 0) {
        return { left: raw.left, top: raw.top, width: raw.width, height: raw.height };
      }
      const w = state.mode === 'minimized'
        ? DOCK_FAB_SIZE
        : (geom.w ?? Math.min(DOCK_DEFAULT_W, Math.max(DOCK_MIN_W, vw - 32)));
      const h = state.mode === 'minimized'
        ? DOCK_FAB_SIZE
        : (geom.h ?? Math.min(DOCK_DEFAULT_H, Math.max(DOCK_MIN_H, vh - 32)));
      const left = geom.x ?? Math.max(DOCK_MARGIN, vw - 16 - w);
      const top = geom.y ?? Math.max(DOCK_MARGIN, vh - 16 - h);
      return { left, top, width: w, height: h };
    }

    function expandedSize() {
      const { vw, vh } = viewportSize();
      const maxW = Math.max(1, vw - DOCK_MARGIN * 2);
      const maxH = Math.max(1, vh - DOCK_MARGIN * 2);
      const minW = Math.min(DOCK_MIN_W, maxW);
      const minH = Math.min(DOCK_MIN_H, maxH);
      const w = geom.w != null
        ? Math.round(clampNum(geom.w, minW, maxW))
        : Math.round(clampNum(Math.min(DOCK_DEFAULT_W, vw - 32), minW, maxW));
      const h = geom.h != null
        ? Math.round(clampNum(geom.h, minH, maxH))
        : Math.round(clampNum(Math.min(DOCK_DEFAULT_H, vh - 32), minH, maxH));
      return { w, h, minW, minH, maxW, maxH };
    }

    function anchorModeTransition(prev, next) {
      if (prev === next) return;
      const { vw, vh, narrow } = viewportSize();
      if (narrow) return;
      if (prev === 'dock' && next === 'minimized') {
        const rect = readDockRect(dockEl);
        const dockRight = rect.left + rect.width;
        const dockTop = rect.top;
        geom.x = Math.round(clampNum(dockRight - DOCK_FAB_SIZE, DOCK_MARGIN, Math.max(DOCK_MARGIN, vw - DOCK_MARGIN - DOCK_FAB_SIZE)));
        geom.y = Math.round(clampNum(dockTop, DOCK_MARGIN, Math.max(DOCK_MARGIN, vh - DOCK_MARGIN - DOCK_FAB_SIZE)));
      } else if (prev === 'minimized' && next === 'dock') {
        const rect = readDockRect(dockEl);
        const fabRight = rect.left + DOCK_FAB_SIZE;
        const fabTop = rect.top;
        const { w: dockW, h: dockH } = expandedSize();
        geom.x = Math.round(clampNum(fabRight - dockW, DOCK_MARGIN, Math.max(DOCK_MARGIN, vw - DOCK_MARGIN - dockW)));
        geom.y = Math.round(clampNum(fabTop, DOCK_MARGIN, Math.max(DOCK_MARGIN, vh - DOCK_MARGIN - dockH)));
      }
    }

    function clampGeometry(el) {
      const { vw, vh, narrow } = viewportSize();
      if (narrow) return;
      const { w: expW, h: expH, minW, minH, maxW, maxH } = expandedSize();
      if (geom.w != null) geom.w = Math.round(clampNum(geom.w, minW, maxW));
      if (geom.h != null) geom.h = Math.round(clampNum(geom.h, minH, maxH));
      if (geom.x != null || geom.y != null) {
        const curW = state.mode === 'minimized' ? DOCK_FAB_SIZE : expW;
        const curH = state.mode === 'minimized' ? DOCK_FAB_SIZE : expH;
        if (geom.x != null) geom.x = Math.round(clampNum(geom.x, DOCK_MARGIN, Math.max(DOCK_MARGIN, vw - DOCK_MARGIN - curW)));
        if (geom.y != null) geom.y = Math.round(clampNum(geom.y, DOCK_MARGIN, Math.max(DOCK_MARGIN, vh - DOCK_MARGIN - curH)));
      }
    }

    function applyClassesAndGeometry(el) {
      if (!el) return;
      const { narrow } = viewportSize();
      const cls = ['copilot-dock'];
      if (state.mode === 'hidden' && !leaving) cls.push('is-hidden');
      if (leaving) cls.push('is-leaving');
      if (state.mode === 'minimized' || (leaving && leavingFromMinimized)) cls.push('is-minimized');
      if (narrow) cls.push('is-narrow');
      if (state.mode === 'dock' && !(state.channelId || state.channelName)) cls.push('is-picker');
      if (!narrow && geom.x != null && geom.y != null) cls.push('is-custom-pos');
      if (!narrow && state.mode !== 'minimized' && !(leaving && leavingFromMinimized) && (geom.w != null || geom.h != null)) cls.push('is-custom-size');
      if (dragSession && (dragSession.kind !== 'fab-move' || dragSession.moved)) cls.push('is-dragging');
      if (morphing && !dragSession && state.mode !== 'hidden') cls.push('is-morphing');
      if (entering && state.mode !== 'hidden') cls.push('is-entering');
      if (settling && !dragSession && state.mode !== 'hidden') cls.push('is-settling');
      el.className = cls.join(' ');
      if (!el.style?.setProperty) return;
      if (narrow) {
        el.style.removeProperty?.('--dock-x');
        el.style.removeProperty?.('--dock-y');
        el.style.removeProperty?.('--dock-w');
        el.style.removeProperty?.('--dock-h');
        return;
      }
      if (geom.x != null && geom.y != null) {
        el.style.setProperty('--dock-x', `${geom.x}px`);
        el.style.setProperty('--dock-y', `${geom.y}px`);
      } else {
        el.style.removeProperty?.('--dock-x');
        el.style.removeProperty?.('--dock-y');
      }
      if (geom.w != null && state.mode !== 'minimized') el.style.setProperty('--dock-w', `${geom.w}px`);
      else el.style.removeProperty?.('--dock-w');
      if (geom.h != null && state.mode !== 'minimized') el.style.setProperty('--dock-h', `${geom.h}px`);
      else el.style.removeProperty?.('--dock-h');
    }

    function onPointerMove(e) {
      if (!dragSession) return;
      if (e.pointerId != null && dragSession.pointerId != null && e.pointerId !== dragSession.pointerId) return;
      const { vw, vh, narrow } = viewportSize();
      if (narrow) { finishDrag(e); return; }
      const dx = (Number(e.clientX) || 0) - dragSession.startX;
      const dy = (Number(e.clientY) || 0) - dragSession.startY;
      const maxW = Math.max(1, vw - DOCK_MARGIN * 2);
      const maxH = Math.max(1, vh - DOCK_MARGIN * 2);
      const minW = Math.min(DOCK_MIN_W, maxW);
      const minH = Math.min(DOCK_MIN_H, maxH);

      if (dragSession.kind === 'fab-move') {
        if (!dragSession.moved && Math.hypot(dx, dy) <= FAB_DRAG_THRESHOLD) return;
        dragSession.moved = true;
        if (!dragSession.captured && dragSession.pointerId != null) {
          try { dragSession.captureEl?.setPointerCapture?.(dragSession.pointerId); } catch { /* ignore */ }
          dragSession.captured = true;
        }
        geom.x = Math.round(clampNum(dragSession.origLeft + dx, DOCK_MARGIN, Math.max(DOCK_MARGIN, vw - DOCK_MARGIN - DOCK_FAB_SIZE)));
        geom.y = Math.round(clampNum(dragSession.origTop + dy, DOCK_MARGIN, Math.max(DOCK_MARGIN, vh - DOCK_MARGIN - DOCK_FAB_SIZE)));
      } else if (dragSession.kind === 'move') {
        geom.x = Math.round(clampNum(dragSession.origLeft + dx, DOCK_MARGIN, Math.max(DOCK_MARGIN, vw - DOCK_MARGIN - dragSession.origW)));
        geom.y = Math.round(clampNum(dragSession.origTop + dy, DOCK_MARGIN, Math.max(DOCK_MARGIN, vh - DOCK_MARGIN - dragSession.origH)));
      } else {
        const dir = dragSession.dir;
        let newX = dragSession.origLeft;
        let newY = dragSession.origTop;
        let newW = dragSession.origW;
        let newH = dragSession.origH;
        if (dir.includes('e')) {
          const right = clampNum(dragSession.origRight + dx, dragSession.origLeft + minW, vw - DOCK_MARGIN);
          newW = right - newX;
        } else if (dir.includes('w')) {
          const left = clampNum(dragSession.origLeft + dx, DOCK_MARGIN, dragSession.origRight - minW);
          newX = left;
          newW = dragSession.origRight - left;
        }
        if (state.mode !== 'minimized') {
          if (dir.includes('s')) {
            const bottom = clampNum(dragSession.origBottom + dy, dragSession.origTop + minH, vh - DOCK_MARGIN);
            newH = bottom - newY;
          } else if (dir.includes('n')) {
            const top = clampNum(dragSession.origTop + dy, DOCK_MARGIN, dragSession.origBottom - minH);
            newY = top;
            newH = dragSession.origBottom - top;
          }
          geom.h = Math.round(clampNum(newH, minH, maxH));
        }
        geom.x = Math.round(clampNum(newX, DOCK_MARGIN, Math.max(DOCK_MARGIN, vw - DOCK_MARGIN - newW)));
        geom.y = Math.round(clampNum(newY, DOCK_MARGIN, Math.max(DOCK_MARGIN, vh - DOCK_MARGIN - (state.mode === 'minimized' ? DOCK_FAB_SIZE : geom.h))));
        geom.w = Math.round(clampNum(newW, minW, maxW));
      }
      applyClassesAndGeometry(dockEl);
    }

    function finishDrag(e) {
      if (!dragSession) return;
      if (e && e.pointerId != null && dragSession.pointerId != null && e.pointerId !== dragSession.pointerId) return;
      const wasResize = dragSession.kind === 'resize';
      const wasFabMoved = dragSession.kind === 'fab-move' && dragSession.moved;
      const wasFabUnmoved = dragSession.kind === 'fab-move' && !dragSession.moved;
      if (dragSession.captured) {
        try { dragSession.captureEl?.releasePointerCapture?.(dragSession.pointerId); } catch { /* ignore */ }
      }
      win?.removeEventListener?.('pointermove', onPointerMove);
      win?.removeEventListener?.('pointerup', finishDrag);
      win?.removeEventListener?.('pointercancel', finishDrag);
      dragSession = null;
      if (wasFabMoved) {
        suppressFabClick = true;
        setT(() => { suppressFabClick = false; }, 0);
      }
      if (wasFabUnmoved) {
        applyClassesAndGeometry(dockEl);
        return;
      }
      if (settleTimer != null) clrT(settleTimer);
      settling = true;
      settleTimer = setT(() => {
        settleTimer = null;
        settling = false;
        applyClassesAndGeometry(dockEl);
      }, 380);
      if (wasResize) render();
      else applyClassesAndGeometry(dockEl);
    }

    function startDrag(e, kind, dir = '') {
      const { narrow } = viewportSize();
      if (narrow) return;
      if (e.button != null && e.button !== 0) return;
      if (kind === 'resize' && state.mode === 'minimized') return;
      if (settleTimer != null) { clrT(settleTimer); settleTimer = null; }
      settling = false;
      clearMorphTimer();
      const rect = readDockRect(dockEl);
      const captureEl = e.currentTarget || e.target || dockEl;
      let captured = false;
      if (kind !== 'fab-move') {
        e.preventDefault?.();
        try { captureEl?.setPointerCapture?.(e.pointerId); captured = true; } catch { /* ignore */ }
      }
      dragSession = {
        kind,
        dir,
        moved: false,
        captured,
        pointerId: e.pointerId ?? null,
        startX: Number(e.clientX) || 0,
        startY: Number(e.clientY) || 0,
        origLeft: rect.left,
        origTop: rect.top,
        origRight: rect.left + rect.width,
        origBottom: rect.top + rect.height,
        origW: rect.width,
        origH: rect.height,
        captureEl,
      };
      win?.addEventListener?.('pointermove', onPointerMove);
      win?.addEventListener?.('pointerup', finishDrag);
      win?.addEventListener?.('pointercancel', finishDrag);
      applyClassesAndGeometry(dockEl);
    }

    function onWinResize() {
      if (!dockEl || state.mode === 'hidden') return;
      render();
    }

    function ensureDock() {
      if (dockEl && dockEl.isConnected !== false) return dockEl;
      dockEl = doc.getElementById?.('copilot-dock') || null;
      if (!dockEl && doc.createElement && doc.body?.appendChild) {
        dockEl = doc.createElement('aside');
        dockEl.id = 'copilot-dock';
        dockEl.className = 'copilot-dock is-hidden';
        dockEl.setAttribute('data-ui-host-safe', 'true');
        dockEl.setAttribute('aria-label', '对话');
        const handles = DOCK_RESIZE_DIRS.map(d => `<div class="copilot-resize is-${d}" data-dock-resize="${d}" aria-hidden="true"></div>`).join('');
        dockEl.innerHTML = `<button type="button" class="copilot-fab" data-dock-act="restore" aria-label="展开对话" title="展开对话"><img class="copilot-fab-logo" src="assets/logo-small.png" width="32" height="32" alt=""><span class="copilot-fab-badge is-hidden" translate="no"></span></button>
          <div class="copilot-dock-head"></div>
          <div class="copilot-dock-collapsible"><div class="copilot-dock-content">
            <div class="copilot-dock-draft"></div>
            <div class="copilot-dock-body"></div>
            <div class="copilot-dock-attachments"></div>
            <div class="copilot-dock-runbar"></div>
            <div class="copilot-dock-foot">
              <button type="button" class="icon composer-attach" data-dock-act="attach-pick" aria-label="添加附件">${DOCK_ICONS.plus}</button>
              <input class="copilot-attach-picker" type="file" multiple hidden>
              <textarea id="copilot-composer" rows="1" aria-label="发消息"></textarea>
              <button type="button" class="btn primary sm" data-dock-act="send">发送</button>
            </div>
          </div></div>${handles}`;
        dockEl.addEventListener?.('pointerdown', e => {
          const fabEl = e.target?.closest?.('.copilot-fab');
          if (fabEl && state.mode === 'minimized') {
            startDrag(e, 'fab-move');
            return;
          }
          const resizeHandle = e.target?.closest?.('[data-dock-resize]');
          if (resizeHandle) {
            startDrag(e, 'resize', resizeHandle.dataset?.dockResize || '');
            return;
          }
          const headEl = e.target?.closest?.('.copilot-dock-head');
          if (!headEl) return;
          if (e.target?.closest?.('button, a, input, textarea, [data-dock-act], [data-act]')) return;
          startDrag(e, 'move');
        });
        dockEl.addEventListener?.('pointermove', onPointerMove);
        dockEl.addEventListener?.('pointerup', finishDrag);
        dockEl.addEventListener?.('pointercancel', finishDrag);
        dockEl.addEventListener?.('click', e => {
          const btn = e.target?.closest?.('[data-dock-act], [data-act]');
          if (!btn) return;
          const dockAct = btn.dataset?.dockAct;
          if (dockAct === 'restore') {
            if (suppressFabClick) { suppressFabClick = false; return; }
            setMode('dock');
            return;
          }
          if (dockAct === 'minimize') { setMode(state.mode === 'minimized' ? 'dock' : 'minimized'); return; }
          if (dockAct === 'expand') {
            onAction?.('copilot-full', e);
            return;
          }
          if (dockAct === 'older-retry') {
            onLoadOlder?.({ retry: true });
            return;
          }
          if (dockAct === 'reset-theme') {
            if (e.isTrusted === false) return;
            onAction?.('copilot-reset-theme', e);
            return;
          }
          if (dockAct === 'channels') {
            onAction?.('copilot-channels', e);
            return;
          }
          if (dockAct === 'pick-project') {
            onAction?.('copilot-project', e, { project: btn.dataset?.project || '' });
            return;
          }
          if (dockAct === 'pick-channel') {
            onAction?.('copilot-channel', e, { channel: btn.dataset?.channel || '' });
            return;
          }
          if (dockAct === 'attach-pick') {
            const picker = dockEl.querySelector?.('.copilot-attach-picker');
            if (picker?.click) picker.click();
            else onAction?.('attachment-pick', e);
            return;
          }
          if (dockAct === 'send') {
            if (state.mode !== 'dock' || state.uploading) return;
            const ta = dockEl.querySelector?.('#copilot-composer');
            const targetCh = String(state.channelId || '');
            const text = (ta?.value ?? state.draftText).trim();
            if (!text && !state.canSendAttachments) return;
            Promise.resolve(onSend?.(text, targetCh)).then(ok => {
              if (ok === false) return;
              if (targetCh && (draftByChannel.get(targetCh) ?? '').trim() === text) draftByChannel.set(targetCh, '');
              if (String(state.channelId || '') === targetCh) {
                if (state.draftText.trim() === text) state.draftText = '';
                if (ta && ta.value.trim() === text) ta.value = '';
              }
            }, () => { /* 发送失败保留输入内容 */ });
            return;
          }
          const act = btn.dataset?.act;
          if (act === 'run-status' || act === 'run-retry' || act === 'run-shot' || act === 'run-record' || act === 'run-record-stop' || act === 'run-pause' || act === 'run-resume' || act === 'run-emergency' || act === 'attachment-remove' || act === 'asset-preview') {
            onAction?.(act, e, btn.dataset);
            return;
          }
          if (act === 'ui-version-publish' || act === 'ui-version-discard' || act === 'ui-version-rollback' || act === 'ui-version-reset') {
            if (e.isTrusted === false) return;
            onAction?.(act, e, btn.dataset);
            return;
          }
          if (act === 'ui-version-preview-exit') {
            onAction?.(act, e, btn.dataset);
            return;
          }
          if (act === 'genui-action') {
            if (e.isTrusted === false) return;
            onUiRespond?.(btn.dataset.msg, { action_id: btn.dataset.action }, e);
            return;
          }
          if (act === 'genui-submit') {
            if (e.isTrusted === false) return;
            onUiRespond?.(btn.dataset.msg, { formEl: btn.closest?.('[data-genui-form]') }, e);
          }
        });
        dockEl.addEventListener?.('input', e => {
          if (e.target?.id === 'copilot-composer') {
            state.draftText = e.target.value;
            if (state.channelId) draftByChannel.set(String(state.channelId), e.target.value);
          }
        });
        dockEl.addEventListener?.('change', e => {
          if (e.target?.classList?.contains?.('copilot-attach-picker')) {
            const files = Array.from(e.target.files || []);
            e.target.value = '';
            if (files.length) onAttachFiles?.(files);
          }
        });
        dockEl.addEventListener?.('keydown', e => {
          if (state.mode !== 'dock' || state.uploading) return;
          if (e.target?.id === 'copilot-composer' && e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
            e.preventDefault?.();
            const ta = e.target;
            const targetCh = String(state.channelId || '');
            const text = (ta.value || '').trim();
            if (!text && !state.canSendAttachments) return;
            Promise.resolve(onSend?.(text, targetCh)).then(ok => {
              if (ok === false) return;
              if (targetCh && (draftByChannel.get(targetCh) ?? '').trim() === text) draftByChannel.set(targetCh, '');
              if (String(state.channelId || '') === targetCh) {
                if (state.draftText.trim() === text) state.draftText = '';
                if (ta && ta.value.trim() === text) ta.value = '';
              }
            }, () => { /* 发送失败保留输入内容 */ });
          }
        });
        const bodyEl = dockEl.querySelector?.('.copilot-dock-body');
        bodyEl?.addEventListener?.('scroll', () => {
          if (state.mode !== 'dock') return;
          const scrollTop = Number(bodyEl.scrollTop) || 0;
          const scrollHeight = Number(bodyEl.scrollHeight) || 0;
          const clientHeight = Number(bodyEl.clientHeight) || 0;
          if (scrollTop <= DOCK_LOAD_OLDER_THRESHOLD && state.hasMore && !state.loadingOlder && !state.olderFailed) {
            onLoadOlder?.();
          }
          if (scrollHeight - scrollTop - clientHeight < 12) {
            onRead?.();
          }
        });
        doc.body.appendChild(dockEl);
        if (!resizeBound) {
          resizeBound = true;
          win?.addEventListener?.('resize', onWinResize);
        }
      }
      return dockEl;
    }

    function setMode(mode) {
      const prev = state.mode;
      anchorModeTransition(prev, mode);
      state.mode = mode;
      if (mode === 'dock' && prev !== 'dock') dockAutoScrollInit = true;
      if (mode === 'hidden') {
        seenDockMsgKeys.clear();
        dockBodyHydrated = false;
        dockAutoScrollInit = true;
        triggerLeave(prev);
      } else if (prev === 'hidden') {
        triggerEnter();
      } else if ((prev === 'dock' && mode === 'minimized') || (prev === 'minimized' && mode === 'dock')) {
        triggerMorph();
      }
      if (prev === 'dock' && mode === 'minimized') pendingFocus = 'restore';
      else if (prev === 'minimized' && mode === 'dock') pendingFocus = 'minimize';
      render();
      if (mode !== prev) onModeChange?.(mode, prev);
      if (mode === 'dock') onRead?.();
    }

    function update(patch = {}) {
      const prev = state.mode;
      if (patch.mode && patch.mode !== prev) anchorModeTransition(prev, patch.mode);
      if (patch.channelId != null && String(patch.channelId) !== dockLastChannel) {
        const ta = dockEl?.querySelector?.('#copilot-composer');
        if (dockLastChannel) draftByChannel.set(dockLastChannel, ta?.value ?? state.draftText);
        dockLastChannel = String(patch.channelId);
        seenDockMsgKeys.clear();
        dockBodyHydrated = false;
        dockAutoScrollInit = true;
        const nextDraft = dockLastChannel ? (draftByChannel.get(dockLastChannel) ?? '') : '';
        state.draftText = nextDraft;
        if (ta) ta.value = nextDraft;
      }
      Object.assign(state, patch);
      if (patch.unreadCount != null) state.unreadCount = Math.max(0, Math.floor(Number(patch.unreadCount) || 0));
      if (state.mode === 'dock' && prev !== 'dock') dockAutoScrollInit = true;
      if (state.mode === 'hidden') {
        seenDockMsgKeys.clear();
        dockBodyHydrated = false;
        dockAutoScrollInit = true;
        if (prev !== 'hidden') triggerLeave(prev);
        else clearMotionTimers();
      } else if (prev === 'hidden' && patch.mode && patch.mode !== 'hidden') {
        triggerEnter();
      } else if ((prev === 'dock' && state.mode === 'minimized') || (prev === 'minimized' && state.mode === 'dock')) {
        triggerMorph();
      }
      render();
      if (patch.mode && state.mode !== prev) onModeChange?.(state.mode, prev);
      if (patch.mode === 'dock' && prev !== 'dock') onRead?.();
    }

    function isInside(parent, child) {
      if (!parent || !child) return false;
      if (child === parent) return true;
      if (typeof parent.contains === 'function') return parent.contains(child);
      let cur = child.parentNode;
      while (cur) {
        if (cur === parent) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    function render() {
      const el = ensureDock();
      if (!el) return;
      if (state.mode !== 'hidden') {
        applyClassesAndGeometry(el);
        clampGeometry(el);
      }
      applyClassesAndGeometry(el);
      const collapsible = el.querySelector?.('.copilot-dock-collapsible');
      const head = el.querySelector?.('.copilot-dock-head');
      const fab = el.querySelector?.('.copilot-fab');
      const minimized = state.mode === 'minimized';
      const collapsed = minimized || state.mode === 'hidden';
      const focusInCollapsible = Boolean(minimized && collapsible && isInside(collapsible, doc.activeElement));
      const focusedHeadAct = head && isInside(head, doc.activeElement) ? doc.activeElement.dataset?.dockAct : '';
      const focusedFab = Boolean(!minimized && fab && isInside(fab, doc.activeElement));
      if (collapsible) {
        collapsible.inert = collapsed;
        if (collapsed) collapsible.setAttribute?.('aria-hidden', 'true');
        else collapsible.removeAttribute?.('aria-hidden');
      }
      if (head) {
        head.inert = collapsed;
        if (collapsed) head.setAttribute?.('aria-hidden', 'true');
        else head.removeAttribute?.('aria-hidden');
      }
      if (fab) {
        fab.hidden = false;
        fab.tabIndex = minimized ? 0 : -1;
        if (!minimized) fab.setAttribute?.('aria-hidden', 'true');
        else fab.removeAttribute?.('aria-hidden');
      }
      if (state.mode === 'hidden') {
        pendingFocus = null;
        return;
      }

      const lang = normLang(doc.documentElement?.lang);
      const draftBox = el.querySelector?.('.copilot-dock-draft');
      const body = el.querySelector?.('.copilot-dock-body');
      const attBox = el.querySelector?.('.copilot-dock-attachments');
      const runbarBox = el.querySelector?.('.copilot-dock-runbar');
      const foot = el.querySelector?.('.copilot-dock-foot');

      if (fab) {
        const restoreLabel = lang === 'zh' ? '展开对话' : (window.OCTO_I18N?.tr?.('展开对话', lang) || '展开对话');
        fab.setAttribute?.('aria-label', restoreLabel);
        fab.setAttribute?.('title', restoreLabel);
        const badge = fab.querySelector?.('.copilot-fab-badge');
        if (badge) {
          const count = Math.max(0, Math.floor(Number(state.unreadCount) || 0));
          if (count > 0) {
            badge.textContent = count > 99 ? '99+' : String(count);
            badge.classList?.remove?.('is-hidden');
          } else {
            badge.textContent = '';
            badge.classList?.add?.('is-hidden');
          }
        }
      }

      const hasChannel = Boolean(state.channelId || state.channelName);

      if (head && !minimized) {
        const backHtml = hasChannel
          ? `<button type="button" class="icon copilot-dock-back" data-dock-act="channels" aria-label="频道列表" title="频道列表">${DOCK_ICONS.back}</button>`
          : '';
        const titleHtml = hasChannel
          ? `<span class="copilot-dock-title" translate="no"># ${esc(state.channelName)}</span>`
          : '<span class="copilot-dock-title">对话</span>';
        head.innerHTML = `${backHtml}${titleHtml}
          <div class="copilot-dock-actions">
            <button type="button" class="icon" data-dock-act="reset-theme" data-ai-human-only="true" aria-label="重置主题" title="重置主题"${state.resettingTheme ? ' disabled' : ''}>${DOCK_ICONS.resetTheme}</button>
            <button type="button" class="icon" data-dock-act="expand" aria-label="全屏" title="全屏">${DOCK_ICONS.expand}</button>
            <button type="button" class="icon" data-dock-act="minimize" aria-label="最小化" title="最小化">${DOCK_ICONS.collapse}</button>
          </div>`;
        window.OCTO_I18N?.apply?.(head, lang);
      }

      // 焦点保持：收起时交给章鱼图标按钮，展开或重绘顶栏时交给顶栏对应按钮，避免焦点掉到 body
      const nextFocusTarget = pendingFocus;
      pendingFocus = null;
      if (minimized && (focusInCollapsible || focusedHeadAct || nextFocusTarget === 'restore')) {
        fab?.focus?.({ preventScroll: true });
      } else if (!minimized) {
        const refocusAct = (focusedFab || nextFocusTarget === 'minimize') ? 'minimize' : focusedHeadAct;
        if (refocusAct) {
          const nextBtn = head?.querySelector?.(`[data-dock-act="${refocusAct}"]`);
          nextBtn?.focus?.({ preventScroll: true });
        }
      }

      if (draftBox) {
        const parts = [];
        if (state.uiPreview) {
          const previewLabel = state.uiPreview.kind === 'default'
            ? '正在预览系统默认'
            : `正在预览 v${esc(state.uiPreview.version)}`;
          const applyAct = state.uiPreview.kind === 'default' ? 'ui-version-reset' : 'ui-version-rollback';
          const applyAttrs = state.uiPreview.kind === 'default'
            ? ''
            : ` data-version-id="${esc(state.uiPreview.id || '')}"`;
          parts.push(`<div class="copilot-draft-banner copilot-preview-banner">
            <div class="copilot-draft-info"><span class="tag">预览</span><strong class="copilot-draft-title">${previewLabel}</strong></div>
            <div class="copilot-draft-actions">
              <button type="button" class="btn sm primary" data-act="${applyAct}"${applyAttrs} data-from-preview="1" data-ai-human-only="true"${state.busy ? ' disabled' : ''}>启用此版本</button>
              <button type="button" class="btn sm" data-act="ui-version-preview-exit"${state.busy ? ' disabled' : ''}>退出预览</button>
            </div>
          </div>`);
        } else if (state.uiDraft) {
          parts.push(`<div class="copilot-draft-banner">
            <div class="copilot-draft-info"><span class="tag">草稿</span>${state.uiDraft.title ? `<strong class="copilot-draft-title" translate="no">${esc(state.uiDraft.title)}</strong>` : '<strong class="copilot-draft-title">新版 UI 草稿</strong>'}</div>
            <div class="copilot-draft-actions">
              <button type="button" class="btn sm primary" data-act="ui-version-publish" data-draft-id="${esc(state.uiDraft.id || '')}" data-draft-rev="${esc(state.uiDraft.rev ?? 1)}" data-ai-human-only="true"${state.busy ? ' disabled' : ''}>发布</button>
              <button type="button" class="btn sm" data-act="ui-version-discard" data-draft-id="${esc(state.uiDraft.id || '')}" data-draft-rev="${esc(state.uiDraft.rev ?? 1)}" data-ai-human-only="true"${state.busy ? ' disabled' : ''}>撤回</button>
            </div>
          </div>`);
        }
        if (state.error) {
          parts.push(`<div class="copilot-dock-err field-err" role="alert">${esc(state.error)}</div>`);
        }
        draftBox.innerHTML = parts.join('');
        if (draftBox.innerHTML) window.OCTO_I18N?.apply?.(draftBox, lang);
      }

      if (body && !hasChannel) {
        seenDockMsgKeys.clear();
        dockBodyHydrated = false;
        dockAutoScrollInit = true;
        const projects = Array.isArray(state.projects) ? state.projects : [];
        const channels = (Array.isArray(state.channels) ? state.channels : []).filter(c => c.archived_at == null);
        const projectMap = new Map(projects.map(p => [p.id, p]));
        const activeProj = state.selectedProjectId && projectMap.has(state.selectedProjectId) ? state.selectedProjectId : '';
        const visibleChannels = activeProj ? channels.filter(c => c.project === activeProj) : channels;
        const showProjContext = !activeProj && projects.length > 1;
        const projHtml = projects.length
          ? `<div class="copilot-picker-projects" role="group" aria-label="项目">
              <button type="button" class="copilot-picker-proj${activeProj ? '' : ' is-active'}" data-dock-act="pick-project" data-project="" aria-pressed="${activeProj ? 'false' : 'true'}">全部</button>
              ${projects.map(p => `<button type="button" class="copilot-picker-proj${activeProj === p.id ? ' is-active' : ''}" data-dock-act="pick-project" data-project="${esc(p.id)}" aria-pressed="${activeProj === p.id ? 'true' : 'false'}"><span translate="no">${esc(p.name)}</span></button>`).join('')}
            </div>`
          : '';
        const chHtml = visibleChannels.length
          ? `<div class="copilot-picker-channels">${visibleChannels.map(c => {
            const pName = showProjContext ? (projectMap.get(c.project)?.name ?? '') : '';
            const unread = Math.max(0, Math.floor(Number(c.unread) || 0));
            return `<button type="button" class="copilot-picker-item" data-dock-act="pick-channel" data-channel="${esc(c.id)}">
              <span class="copilot-picker-main"><span class="copilot-picker-name" translate="no"># ${esc(c.name)}</span>${pName ? `<span class="copilot-picker-meta" translate="no">${esc(pName)}</span>` : ''}</span>
              ${unread > 0 ? `<span class="copilot-picker-unread" translate="no">${unread > 99 ? '99+' : String(unread)}</span>` : ''}
            </button>`;
          }).join('')}</div>`
          : '<div class="muted small copilot-empty">还没有频道</div>';
        body.innerHTML = `<div class="copilot-dock-picker">${projHtml}${chHtml}</div>`;
        window.OCTO_I18N?.apply?.(body, lang);
      } else if (body) {
        const recent = state.messages || [];
        const useMd = typeof renderMarkdown === 'function';
        const olderHtml = state.loadingOlder
          ? '<div class="copilot-older" data-dock-older="true" role="status">加载中…</div>'
          : state.olderFailed
            ? '<div class="copilot-older is-err" data-dock-older="true" role="alert"><span>加载历史失败</span><button type="button" class="btn sm" data-dock-act="older-retry">重试</button></div>'
            : '';
        const nextKeys = [];
        const rows = recent.map((m, idx) => {
          const isNotice = m.kind === 'notice' || m.from === 'notice';
          const isMe = !isNotice && (m.origin === 'user' || m.from === 'me');
          const msgKey = m.id != null ? String(m.id) : `${isNotice ? 'n' : isMe ? 'u' : 'a'}:${m.at ?? idx}:${m.body ?? ''}`;
          nextKeys.push(msgKey);
          if (isNotice) {
            return `<div class="copilot-msg-row is-notice notice" data-msg-key="${esc(msgKey)}"><span translate="no">${esc(m.body ?? '')}</span></div>`;
          }
          const uiHtml = m.ui && window.OCTO_GENUI
            ? window.OCTO_GENUI.renderUiBlock(m.ui, { messageId: m.id, answer: m.ui_answer, busy: Boolean(m.busy), error: m.error })
            : '';
          const sysI18n = m.ui?._system_i18n === true;
          const textHtml = m.body
            ? `<div class="copilot-msg-text${useMd ? ' md' : ''}"${sysI18n ? '' : ' translate="no"'}>${useMd ? renderMarkdown(m.body, m) : esc(m.body)}</div>`
            : '';
          const attHtml = m.attachmentsHtml || '';
          const timeStr = fmtDockTime(m);
          const timeHtml = timeStr ? `<span class="copilot-msg-time" translate="no">${esc(timeStr)}</span>` : '';
          return `<div class="copilot-msg-row${isMe ? ' is-me' : ''}" data-msg-key="${esc(msgKey)}">${timeHtml}<div class="copilot-msg${isMe ? ' is-me' : ''}">${textHtml}${uiHtml}${attHtml}</div></div>`;
        }).join('');
        const prevScrollHeight = Number(body.scrollHeight) || 0;
        const prevScrollTop = Number(body.scrollTop) || 0;
        const prevClientHeight = Number(body.clientHeight) || 0;
        const wasAtBottom = prevScrollHeight <= prevClientHeight + 12 || (prevScrollHeight - prevScrollTop - prevClientHeight) < 12;
        const existingChildren = Array.from(body.children || []);
        const prevMsgKeys = existingChildren.map(c => c.getAttribute?.('data-msg-key')).filter(k => k != null);
        const prevFirstKey = prevMsgKeys[0] ?? null;
        const prevLastKey = prevMsgKeys[prevMsgKeys.length - 1] ?? null;
        const prevFirstIndexInNext = prevFirstKey != null ? nextKeys.indexOf(prevFirstKey) : -1;
        const canPatchDom = recent.length > 0
          && typeof doc.createElement === 'function'
          && typeof body.querySelectorAll === 'function'
          && typeof body.insertBefore === 'function'
          && typeof body.replaceChildren === 'function';
        if (canPatchDom) {
          const tpl = doc.createElement('template');
          tpl.innerHTML = `${olderHtml}${rows}`;
          window.OCTO_I18N?.apply?.(tpl.content, lang);
          const existingByKey = new Map();
          let existingOlder = null;
          for (const child of existingChildren) {
            const k = child.getAttribute?.('data-msg-key');
            if (k != null) existingByKey.set(k, child);
            else if (child.getAttribute?.('data-dock-older') === 'true') existingOlder = child;
            else child.remove?.();
          }
          const nextNodes = Array.from(tpl.content.children || []);
          const usedKeys = new Set();
          let usedOlder = false;
          let cursor = body.firstChild;
          let msgIdx = 0;
          for (const nextNode of nextNodes) {
            if (nextNode.getAttribute?.('data-dock-older') === 'true') {
              usedOlder = true;
              let target = nextNode;
              if (existingOlder) {
                if (existingOlder.innerHTML !== nextNode.innerHTML) existingOlder.innerHTML = nextNode.innerHTML;
                existingOlder.className = nextNode.className;
                const role = nextNode.getAttribute?.('role');
                if (role) existingOlder.setAttribute?.('role', role);
                target = existingOlder;
              }
              if (target !== cursor) body.insertBefore(target, cursor || null);
              else cursor = cursor.nextSibling;
              continue;
            }
            const k = nextNode.getAttribute?.('data-msg-key');
            const curIdx = msgIdx++;
            usedKeys.add(k);
            const oldNode = existingByKey.get(k);
            let target = nextNode;
            if (oldNode) {
              if (oldNode.innerHTML !== nextNode.innerHTML) oldNode.innerHTML = nextNode.innerHTML;
              const baseCls = nextNode.className;
              const keepNew = oldNode.classList?.contains?.('is-new');
              oldNode.className = keepNew ? `${baseCls} is-new` : baseCls;
              target = oldNode;
            } else if (dockBodyHydrated && !seenDockMsgKeys.has(k) && (prevFirstIndexInNext < 0 || curIdx > prevFirstIndexInNext)) {
              target.classList?.add?.('is-new');
              target.addEventListener?.('animationend', () => target.classList?.remove?.('is-new'), { once: true });
            }
            if (target !== cursor) body.insertBefore(target, cursor || null);
            else cursor = cursor.nextSibling;
          }
          if (existingOlder && !usedOlder) existingOlder.remove?.();
          for (const [k, oldNode] of existingByKey.entries()) {
            if (!usedKeys.has(k)) oldNode.remove?.();
          }
        } else {
          body.innerHTML = `${olderHtml}${rows || '<div class="muted small copilot-empty">自动操作中，可随时接管或发消息</div>'}`;
          window.OCTO_I18N?.apply?.(body, lang);
        }
        for (const k of nextKeys) seenDockMsgKeys.add(k);
        dockBodyHydrated = true;
        if (!minimized) {
          const nextFirstKey = nextKeys[0] ?? null;
          const nextLastKey = nextKeys[nextKeys.length - 1] ?? null;
          const prepended = prevFirstKey != null && nextFirstKey != null && nextFirstKey !== prevFirstKey && prevFirstIndexInNext >= 0;
          const appended = prevLastKey != null && nextLastKey != null && nextLastKey !== prevLastKey;
          if (dockAutoScrollInit && nextKeys.length > 0) {
            body.scrollTop = Number(body.scrollHeight) || 0;
            dockAutoScrollInit = false;
          } else if (prepended) {
            const nextScrollHeight = Number(body.scrollHeight) || 0;
            body.scrollTop = Math.max(0, prevScrollTop + (nextScrollHeight - prevScrollHeight));
          } else if (appended && wasAtBottom) {
            body.scrollTop = Number(body.scrollHeight) || 0;
          }
          if (state.mode === 'dock' && appended && wasAtBottom) {
            onRead?.();
          }
        }
      }

      if (attBox) {
        if (!hasChannel) {
          attBox.innerHTML = '';
        } else {
          const errHtml = state.uploadError ? `<span class="field-err" role="alert">${esc(state.uploadError)}</span>` : '';
          attBox.innerHTML = `${state.pendingAttachmentsHtml || ''}${errHtml}`;
          if (attBox.innerHTML) window.OCTO_I18N?.apply?.(attBox, lang);
        }
      }

      if (runbarBox && !minimized) {
        if (!hasChannel) {
          runbarBox.innerHTML = '';
        } else {
          if (state.runbarHtml) {
            runbarBox.innerHTML = state.runbarHtml;
          } else {
            const runState = ['idle', 'running', 'paused', 'sleeping'].includes(state.runState) ? state.runState : 'idle';
            const runDetail = state.runDetailHtml || '<span class="runbar-note">空闲</span>';
            runbarBox.innerHTML = `<div class="runbar is-dock"><div class="runbar-detail"><span class="runbar-indicator is-${runState}" aria-hidden="true"></span>${runDetail}</div></div>`;
          }
          window.OCTO_I18N?.apply?.(runbarBox, lang);
        }
      }

      if (foot) {
        foot.hidden = !hasChannel;
        foot.inert = !hasChannel;
        const attachBtn = foot.querySelector?.('[data-dock-act="attach-pick"]');
        attachBtn?.classList?.toggle?.('is-uploading', Boolean(state.uploading));
      }

      if (lastLang !== lang) {
        const dockLabel = lang === 'zh' ? '对话' : (window.OCTO_I18N?.tr?.('对话', lang) || '对话');
        el.setAttribute?.('aria-label', dockLabel);
        if (foot) {
          const attachBtn = foot.querySelector?.('[data-dock-act="attach-pick"]');
          if (attachBtn) attachBtn.setAttribute?.('aria-label', '添加附件');
          const ta = foot.querySelector?.('#copilot-composer');
          if (ta) ta.setAttribute?.('aria-label', '发消息');
          const sendBtn = foot.querySelector?.('[data-dock-act="send"]');
          if (sendBtn) sendBtn.textContent = '发送';
          window.OCTO_I18N?.apply?.(foot, lang);
        }
        lastLang = lang;
      }
    }

    function clearDraft() {
      state.draftText = '';
      if (state.channelId) draftByChannel.set(String(state.channelId), '');
      const ta = dockEl?.querySelector?.('#copilot-composer');
      if (ta) ta.value = '';
    }

    function reset() {
      finishDrag();
      clearMotionTimers();
      seenDockMsgKeys.clear();
      draftByChannel.clear();
      dockBodyHydrated = false;
      dockAutoScrollInit = true;
      dockLastChannel = '';
      pendingFocus = null;
      suppressFabClick = false;
      state.mode = 'hidden';
      state.resettingTheme = false;
      state.unreadCount = 0;
      state.draftText = '';
      state.channelId = '';
      state.channelName = '';
      state.projects = [];
      state.channels = [];
      state.selectedProjectId = '';
      state.hasMore = false;
      state.loadingOlder = false;
      state.olderFailed = false;
      state.runState = 'idle';
      state.runDetailHtml = '';
      state.runbarHtml = '';
      state.pendingAttachmentsHtml = '';
      state.uploadError = '';
      state.uploading = false;
      state.canSendAttachments = false;
      state.activeAgents = [];
      state.messages = [];
      state.uiDraft = null;
      state.uiPreview = null;
      state.confirmMsg = null;
      state.busy = false;
      state.error = '';
      geom.x = null;
      geom.y = null;
      geom.w = null;
      geom.h = null;
      lastLang = null;
      const ta = dockEl?.querySelector?.('#copilot-composer');
      if (ta) ta.value = '';
      render();
    }

    function getState() {
      return { ...state, geom: { ...geom } };
    }

    return { setMode, update, render, getState, clearDraft, reset };
  }

  return {
    viewIcon,
    isEscapeMode,
    channelSourceKind,
    matchesViewScope,
    matchesWidgetScope,
    resolveEffectiveSpec,
    resolveActionTarget,
    effectiveSpec,
    isSectionHidden,
    orderedNavItems,
    applySystemTheme,
    clearSystemTheme,
    extractLoginTheme,
    readLoginTheme,
    writeLoginTheme,
    clearLoginTheme,
    resetThemeIcon: DOCK_ICONS.resetTheme,
    safeRender,
    renderViewBlock,
    renderViewPage,
    renderSlotWidgets,
    swapSandboxFrame,
    cancelPendingSwap,
    cancelPendingSandboxSwaps,
    mountSandboxes,
    unmountSandboxes,
    isAllowedSameOriginArtifactUrl,
    isAllowedArtifactBlobMime,
    renderUiVersionsCard,
    isVisibleElement,
    collectUiSnapshot,
    executeUiAct,
    createCursorLayer,
    createCopilotDock,
  };
})();
