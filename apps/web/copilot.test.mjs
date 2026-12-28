import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import { configPages } from './pages/config.js';

const here = new URL('.', import.meta.url);
const copilotSrc = readFileSync(new URL('./copilot.js', here), 'utf8');
const i18nSrc = readFileSync(new URL('./i18n.js', here), 'utf8');

function createClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...names) { for (const n of names) if (n) set.add(n); },
    remove(...names) { for (const n of names) set.delete(n); },
    contains(n) { return set.has(n); },
    toggle(n, force) {
      if (force === undefined) {
        if (set.has(n)) { set.delete(n); return false; }
        set.add(n); return true;
      }
      if (force) set.add(n); else set.delete(n);
      return Boolean(force);
    },
    toArray() { return [...set]; },
  };
}

function parseMiniHtml(html, ownerDoc) {
  const roots = [];
  const stack = [];
  const tagRe = /<\/([a-zA-Z0-9-]+)>|<([a-zA-Z0-9-]+)([^>]*?)(\/?)>/g;
  let m;
  while ((m = tagRe.exec(String(html || '')))) {
    if (m[1]) {
      stack.pop();
      continue;
    }
    const tag = m[2];
    const attrStr = m[3] || '';
    const selfClose = Boolean(m[4]);
    const attrs = {};
    const classes = [];
    for (const am of attrStr.matchAll(/([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g)) {
      const k = am[1];
      const v = am[2] ?? '';
      if (k === 'class') classes.push(...v.split(/\s+/).filter(Boolean));
      else attrs[k] = v;
    }
    const node = createFakeEl(tag, { attrs, classes });
    node._ownerDoc = ownerDoc;
    if (stack.length) stack[stack.length - 1].appendChild(node);
    else roots.push(node);
    if (!selfClose) stack.push(node);
  }
  return roots;
}

function createFakeEl(tagName, opts = {}) {
  const attrs = new Map();
  const dataset = { ...(opts.dataset || {}) };
  for (const [k, v] of Object.entries(opts.attrs || {})) {
    attrs.set(k, String(v));
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      dataset[camel] = String(v);
    }
  }
  for (const [k, v] of Object.entries(dataset)) {
    const attrName = 'data-' + k.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`);
    if (!attrs.has(attrName)) attrs.set(attrName, String(v));
  }
  const listeners = new Map();
  const styleProps = new Map();
  const children = [];
  let rawInnerHtml = '';
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    id: opts.id || attrs.get('id') || '',
    type: opts.type || attrs.get('type') || '',
    value: opts.value ?? '',
    checked: Boolean(opts.checked),
    disabled: Boolean(opts.disabled),
    readOnly: Boolean(opts.readOnly),
    required: Boolean(opts.required),
    textContent: opts.textContent ?? '',
    placeholder: opts.placeholder ?? '',
    name: opts.name ?? '',
    isConnected: opts.isConnected ?? true,
    parentNode: null,
    children,
    options: opts.options || [],
    dataset,
    classList: createClassList(opts.classes || []),
    style: {
      setProperty(k, v) { styleProps.set(k, String(v)); },
      getPropertyValue(k) { return styleProps.get(k) || ''; },
      removeProperty(k) { styleProps.delete(k); },
      _props: styleProps,
    },
    _rect: opts.rect || { left: 120, top: 200, width: 240, height: 34, right: 360, bottom: 234 },
    _events: [],
    _clicked: 0,
    _focused: 0,
    _ownerDoc: null,
    get innerHTML() { return rawInnerHtml; },
    set innerHTML(html) {
      rawInnerHtml = String(html || '');
      children.length = 0;
      for (const child of parseMiniHtml(rawInnerHtml, this._ownerDoc)) {
        this.appendChild(child);
      }
    },
    get className() { return this.classList.toArray().join(' '); },
    set className(v) {
      for (const c of this.classList.toArray()) this.classList.remove(c);
      for (const c of String(v || '').split(/\s+/).filter(Boolean)) this.classList.add(c);
    },
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k === 'type') return this.type || null;
      return attrs.has(k) ? attrs.get(k) : null;
    },
    setAttribute(k, v) {
      const s = String(v);
      attrs.set(k, s);
      if (k === 'id') this.id = s;
      if (k === 'type') this.type = s;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        dataset[camel] = s;
      }
    },
    removeAttribute(k) {
      attrs.delete(k);
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        delete dataset[camel];
      }
    },
    hasAttribute(k) { return attrs.has(k); },
    getBoundingClientRect() { return { ...this._rect }; },
    appendChild(child) {
      child.parentNode = this;
      child.isConnected = this.isConnected;
      children.push(child);
      return child;
    },
    remove() {
      this.isConnected = false;
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
      }
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      this._events.push({ type: ev.type, value: this.value, checked: this.checked });
      for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev);
      return true;
    },
    focus() {
      this._focused += 1;
      if (this._ownerDoc) this._ownerDoc.activeElement = this;
    },
    click() {
      this._clicked += 1;
      this.dispatchEvent({ type: 'click', target: this });
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    matches(selector) { return matchesSimpleSelector(this, selector); },
    querySelector(sel) { return findAll(this, sel)[0] || null; },
    querySelectorAll(sel) { return findAll(this, sel); },
  };
  return el;
}

function matchesSimpleSelector(el, selector) {
  for (const part of String(selector).split(',').map(s => s.trim()).filter(Boolean)) {
    let ok = true;
    if (part.includes(' ')) {
      const segs = part.split(/\s+/);
      if (!matchesSimpleSelector(el, segs[segs.length - 1])) {
        ok = false;
      } else {
        let p = el.parentNode;
        let matchedAncestor = false;
        while (p) {
          if (matchesSimpleSelector(p, segs.slice(0, -1).join(' '))) { matchedAncestor = true; break; }
          p = p.parentNode;
        }
        ok = matchedAncestor;
      }
    } else {
      const stripped = part.replace(/\[[^\]]*\]/g, '');
      const idM = stripped.match(/#([a-zA-Z0-9_-]+)/);
      if (idM && el.id !== idM[1]) ok = false;
      for (const cm of stripped.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
        if (!el.classList.contains(cm[1])) ok = false;
      }
      const tagM = stripped.match(/^([a-zA-Z0-9]+)/);
      if (tagM && el.tagName !== tagM[1].toUpperCase()) ok = false;
      for (const am of part.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)) {
        const [, attr, val] = am;
        const actual = el.getAttribute(attr);
        if (val === undefined) {
          if (actual == null) ok = false;
        } else if (actual !== val) {
          ok = false;
        }
      }
    }
    if (ok) return true;
  }
  return false;
}

function walkTree(root, out = []) {
  for (const child of root.children || []) {
    out.push(child);
    walkTree(child, out);
  }
  return out;
}

function findAll(root, selector) {
  return walkTree(root).filter(el => matchesSimpleSelector(el, selector));
}

function createFakeEnv({ reducedMotion = false, innerWidth = 1280, innerHeight = 800, lang = 'zh-CN' } = {}) {
  const body = createFakeEl('body', { id: 'body' });
  const documentElement = createFakeEl('html', { attrs: { lang } });
  const docListeners = new Map();
  const doc = {
    body,
    documentElement,
    activeElement: null,
    createElement(tag) {
      const el = createFakeEl(tag);
      el._ownerDoc = doc;
      return el;
    },
    createElementNS(_ns, tag) {
      const el = createFakeEl(tag);
      el._ownerDoc = doc;
      return el;
    },
    getElementById(id) {
      return walkTree(body).find(el => el.id === id) || null;
    },
    querySelector(sel) {
      return findAll(body, sel)[0] || null;
    },
    querySelectorAll(sel) {
      return findAll(body, sel);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    _emit(type, ev = {}) {
      const eventObj = { type, ...ev };
      for (const fn of [...(docListeners.get(type) || [])]) fn(eventObj);
    },
  };
  const winListeners = new Map();
  let rafSeq = 0;
  const rafQueue = new Map();
  const win = {
    innerWidth,
    innerHeight,
    location: { hash: '#settings/providers' },
    matchMedia(q) {
      return { matches: q.includes('prefers-reduced-motion') ? reducedMotion : false };
    },
    getComputedStyle(el) {
      return {
        display: el.getAttribute('data-hidden') === 'true' ? 'none' : 'block',
        visibility: 'visible',
        opacity: '1',
        borderRadius: '8px',
      };
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchWindowEvent(type) {
      for (const fn of [...(winListeners.get(type) || [])]) fn({ type });
    },
    requestAnimationFrame(cb) {
      const id = ++rafSeq;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
    flushRaf(ts) {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(ts);
    },
    pendingRafCount() { return rafQueue.size; },
    document: doc,
  };
  const EventCtor = class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
    }
  };
  const ctx = vm.createContext({
    window: win,
    document: doc,
    Event: EventCtor,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    CSS: { escape: s => String(s).replace(/(["\\])/g, '\\$1') },
    performance: { now: () => 0 },
  });
  win.window = win;
  vm.runInContext(i18nSrc, ctx);
  vm.runInContext(copilotSrc, ctx);
  return {
    C: ctx.window.OCTO_COPILOT,
    doc,
    win,
    add(el, parent = body) {
      el._ownerDoc = doc;
      parent.appendChild(el);
      return el;
    },
  };
}

test('createSpotlightController：挂在 body 兄弟节点、SVG mask 抠孔、弹簧物理收敛、reduced-motion 直跳与视口翻转', () => {
  const { C, doc, win, add } = createFakeEnv({ innerWidth: 640, innerHeight: 400 });
  const layer = add(createFakeEl('div', { id: 'copilot-layer' }));
  const inputA = add(createFakeEl('input', {
    attrs: { 'data-ai-id': 'modal.provider.name' },
    rect: { left: 40, top: 10, width: 180, height: 32, right: 220, bottom: 42 },
  }));
  const inputB = add(createFakeEl('input', {
    attrs: { 'data-ai-id': 'modal.provider.url' },
    rect: { left: 260, top: 220, width: 240, height: 36, right: 500, bottom: 256 },
  }));
  const submitBtn = add(createFakeEl('button', {
    attrs: { 'data-ai-id': 'modal.provider.save', 'data-ai-human-only': 'true' },
    textContent: '保存',
    rect: { left: 500, top: 340, width: 100, height: 34, right: 600, bottom: 374 },
  }));

  const spot = C.createSpotlightController({ doc, win });
  assert.equal(spot.focus(inputA, { action: 'fill', label: '名称' }), true);

  const root = doc.getElementById('copilot-spotlight');
  assert.ok(root, '#copilot-spotlight 应挂载到 doc.body');
  assert.equal(root.parentNode, doc.body);
  assert.equal(layer.children.length, 0, '#copilot-layer 内不得混入 spotlight 节点');
  assert.equal(root.getAttribute('data-ui-host-safe'), 'true');
  assert.ok(doc.getElementById('copilot-spotlight-mask'), '应包含 SVG <mask id="copilot-spotlight-mask">');
  assert.equal(spot.getState().visible, true);
  assert.equal(spot.getState().pillText, '正在填写 · 名称');

  // inputA 紧贴顶部（top=10），浮标应自动翻转到目标下方（pillY > goal.y + goal.h）
  const pill = root.querySelector('.copilot-spotlight-pill');
  const pillYBelow = parseFloat(pill.style.getPropertyValue('--pill-y'));
  assert.ok(pillYBelow >= inputA._rect.bottom, `顶部元素浮标应翻到下方，实际 --pill-y=${pillYBelow}`);

  // 切换到 inputB：触发 RAF 弹簧物理平滑追踪并在多帧内收敛（含 dt > 50ms 钳制）
  spot.focus(inputB, { action: 'fill', label: '地址' });
  assert.ok(win.pendingRafCount() > 0, '切换目标时应启动弹簧 RAF 循环');
  let ts = 1000;
  ts += 500; // 模拟超长跳帧，确保 dt 钳制不发散
  win.flushRaf(ts);
  const mid = spot.getState();
  assert.ok(Number.isFinite(mid.rect.x) && Number.isFinite(mid.rect.y), '超长帧钳制后坐标仍须有限');
  for (let i = 0; i < 180 && win.pendingRafCount() > 0; i++) {
    ts += 16;
    win.flushRaf(ts);
  }
  const settled = spot.getState();
  assert.equal(settled.running, false, '弹簧应在收敛阈值内自动停止 RAF');
  assert.ok(Math.abs(settled.rect.x - settled.goal.x) < 1);
  assert.ok(Math.abs(settled.rect.y - settled.goal.y) < 1);

  // confirm 模式高亮提交按钮，且用户点击该按钮后自动收起聚光灯
  spot.focus(submitBtn, { action: 'confirm', label: '保存', confirm: true });
  assert.equal(spot.getState().confirm, true);
  assert.equal(spot.getState().pillText, '请确认提交');
  const pillYAbove = parseFloat(pill.style.getPropertyValue('--pill-y'));
  assert.ok(pillYAbove < submitBtn._rect.top, `底部元素浮标应翻到上方，实际 --pill-y=${pillYAbove}`);
  submitBtn.click();
  assert.equal(spot.getState().visible, false, '点击确认按钮后聚光灯应平滑收起');

  // prefers-reduced-motion: reduce 立即贴合，不启动 RAF 弹簧
  const rmEnv = createFakeEnv({ reducedMotion: true });
  const rmInput1 = rmEnv.add(createFakeEl('input', { attrs: { 'data-ai-id': 'f1' }, rect: { left: 20, top: 20, width: 100, height: 30, right: 120, bottom: 50 } }));
  const rmInput2 = rmEnv.add(createFakeEl('input', { attrs: { 'data-ai-id': 'f2' }, rect: { left: 300, top: 300, width: 120, height: 30, right: 420, bottom: 330 } }));
  const rmSpot = rmEnv.C.createSpotlightController({ doc: rmEnv.doc, win: rmEnv.win });
  rmSpot.focus(rmInput1, { action: 'fill', label: 'A' });
  rmSpot.focus(rmInput2, { action: 'fill', label: 'B' });
  assert.equal(rmEnv.win.pendingRafCount(), 0, 'reduced-motion 禁止启动弹簧动画循环');
  assert.equal(rmSpot.getState().rect.x, rmSpot.getState().goal.x);
});

test('collectUiSnapshot：隐私屏蔽密码与敏感字段，暴露 safe_click / autosave / duplicate / min / max / maxlength', () => {
  const { C, doc, win, add } = createFakeEnv();
  add(createFakeEl('input', {
    type: 'password',
    value: 'super-secret-1',
    attrs: { 'data-ai-id': 'auth.pw' },
  }));
  add(createFakeEl('input', {
    type: 'text',
    value: 'sk-live-secret',
    attrs: { 'data-ai-id': 'modal.provider.key', 'data-ai-sensitive': 'true' },
  }));
  add(createFakeEl('input', {
    type: 'text',
    value: 'plain-secret',
    attrs: { 'data-ai-id': 'legacy.secret', 'data-secret': '1' },
  }));
  add(createFakeEl('input', {
    type: 'number',
    value: '12',
    attrs: { 'data-ai-id': 'cfg.limit', min: '1', max: '100', maxlength: '4', 'data-ai-autosave': 'true' },
  }));
  add(createFakeEl('button', {
    textContent: '添加提供商',
    attrs: { 'data-ai-id': 'settings.providers.add', 'data-ai-safe-click': 'open_form' },
  }));
  add(createFakeEl('button', {
    textContent: '重复项1',
    attrs: { 'data-ai-id': 'dup.item', 'data-ai-safe-click': 'view_detail' },
  }));
  add(createFakeEl('button', {
    textContent: '重复项2',
    attrs: { 'data-ai-id': 'dup.item', 'data-ai-safe-click': 'view_detail' },
  }));

  const snap = C.collectUiSnapshot({ doc, win, route: '#settings/providers', rev: 3 });
  const byId = new Map(snap.controls.map(t => [t.id, t]));

  for (const sid of ['auth.pw', 'modal.provider.key', 'legacy.secret']) {
    const entry = byId.get(sid);
    assert.ok(entry, `${sid} 应出现在快照中`);
    assert.equal(entry.sensitive, true);
    assert.equal('value' in entry, false, `${sid} 不得泄漏明文 value`);
  }

  const num = byId.get('cfg.limit');
  assert.equal(num.value, '12');
  assert.equal(num.min, '1');
  assert.equal(num.max, '100');
  assert.equal(num.maxlength, 4);
  assert.equal(num.autosave, true);

  const btn = byId.get('settings.providers.add');
  assert.equal(btn.safe_click, 'open_form');

  const dups = snap.controls.filter(t => t.id === 'dup.item');
  assert.equal(dups.length, 2);
  assert.equal(dups[0].duplicate, true);
});

test('verifySafeClickTarget 5 层 DOM 门禁与 validateFieldContract 表单契约校验', () => {
  const { C, doc, win, add } = createFakeEnv();
  const safeOpen = add(createFakeEl('button', {
    textContent: '添加提供商',
    attrs: { 'data-ai-id': 'settings.providers.add', 'data-ai-safe-click': 'open_form' },
  }));
  const badKind = add(createFakeEl('button', {
    textContent: '添加',
    attrs: { 'data-ai-id': 'btn.unknown', 'data-ai-safe-click': 'delete_all' },
  }));
  const dangerBtn = add(createFakeEl('button', {
    textContent: '打开',
    classes: ['btn', 'danger'],
    attrs: { 'data-ai-id': 'btn.danger', 'data-ai-safe-click': 'open_form' },
  }));
  const submitType = add(createFakeEl('button', {
    type: 'submit',
    textContent: '打开',
    attrs: { 'data-ai-id': 'btn.submit', 'data-ai-safe-click': 'open_form' },
  }));
  const modalFoot = add(createFakeEl('div', { classes: ['modal-foot'] }));
  const footPrimary = add(createFakeEl('button', {
    textContent: '继续',
    classes: ['btn', 'primary'],
    attrs: { 'data-ai-id': 'btn.foot_primary', 'data-ai-safe-click': 'open_form' },
  }), modalFoot);
  const footWizardNext = add(createFakeEl('button', {
    textContent: '下一步',
    classes: ['btn', 'primary'],
    attrs: { 'data-ai-id': 'modal.app.next', 'data-ai-safe-click': 'switch_tab' },
  }), modalFoot);
  const destructiveText = add(createFakeEl('button', {
    textContent: '删除配置',
    attrs: { 'data-ai-id': 'btn.del_text', 'data-ai-safe-click': 'open_form' },
  }));
  const humanOnly = add(createFakeEl('button', {
    textContent: '打开',
    attrs: { 'data-ai-id': 'btn.human', 'data-ai-safe-click': 'open_form', 'data-ai-human-only': 'true' },
  }));

  assert.equal(C.verifySafeClickTarget(safeOpen, 'settings.providers.add', { doc, win, matchCount: 1 }).ok, true);
  assert.equal(C.verifySafeClickTarget(footWizardNext, 'modal.app.next', { doc, win, matchCount: 1 }).ok, true);
  assert.equal(C.verifySafeClickTarget(badKind, 'btn.unknown', { doc, win, matchCount: 1 }).error.code, 'FORBIDDEN');
  assert.equal(C.verifySafeClickTarget(dangerBtn, 'btn.danger', { doc, win, matchCount: 1 }).error.code, 'FORBIDDEN');
  assert.equal(C.verifySafeClickTarget(submitType, 'btn.submit', { doc, win, matchCount: 1 }).error.code, 'FORBIDDEN');
  assert.equal(C.verifySafeClickTarget(footPrimary, 'btn.foot_primary', { doc, win, matchCount: 1 }).error.code, 'FORBIDDEN');
  assert.equal(C.verifySafeClickTarget(destructiveText, 'btn.del_text', { doc, win, matchCount: 1 }).error.code, 'FORBIDDEN');
  assert.equal(C.verifySafeClickTarget(humanOnly, 'btn.human', { doc, win, matchCount: 1 }).error.code, 'FORBIDDEN');
  assert.equal(C.verifySafeClickTarget(safeOpen, 'settings.providers.add', { doc, win, matchCount: 2 }).error.code, 'CONFLICT');

  const sel = add(createFakeEl('select', {
    attrs: { 'data-ai-id': 'sel.effort' },
    options: [{ value: 'low', textContent: '低' }, { value: 'high', textContent: '高' }],
  }));
  const selBad = C.validateFieldContract(sel, 'select', 'extreme', 'sel.effort');
  assert.equal(selBad.ok, false);
  assert.equal(selBad.error.code, 'INVALID_ARGUMENTS');
  assert.deepEqual(Array.from(selBad.error.hint.valid_options, o => o.value), ['low', 'high']);

  const num = add(createFakeEl('input', {
    type: 'number',
    attrs: { 'data-ai-id': 'num.port', min: '10', max: '20' },
  }));
  assert.equal(C.validateFieldContract(num, 'fill', '99', 'num.port').error.code, 'INVALID_ARGUMENTS');
  assert.equal(C.validateFieldContract(num, 'fill', '15', 'num.port').ok, true);

  const bounded = add(createFakeEl('input', {
    type: 'text',
    attrs: { 'data-ai-id': 'txt.short', maxlength: '3' },
  }));
  assert.equal(C.validateFieldContract(bounded, 'fill', 'abcd', 'txt.short').error.code, 'INVALID_ARGUMENTS');
  assert.equal(C.validateFieldContract(bounded, 'fill', 'abc', 'txt.short').ok, true);
});

test('executeUiAct：阻尼渐进填写、最终单次规范化事件、敏感字段拦截、随时打断与 fill_form 确认交接', async () => {
  const { C, doc, win, add } = createFakeEnv();
  const nameInput = add(createFakeEl('input', {
    type: 'text',
    attrs: { 'data-ai-id': 'modal.provider.name', 'aria-label': '名称' },
    rect: { left: 100, top: 100, width: 200, height: 34, right: 300, bottom: 134 },
  }));
  const urlInput = add(createFakeEl('input', {
    type: 'url',
    attrs: { 'data-ai-id': 'modal.provider.url', 'aria-label': '地址' },
    rect: { left: 100, top: 140, width: 200, height: 34, right: 300, bottom: 174 },
  }));
  const keyInput = add(createFakeEl('input', {
    type: 'password',
    attrs: { 'data-ai-id': 'modal.provider.key', 'data-ai-sensitive': 'true' },
    rect: { left: 100, top: 180, width: 200, height: 34, right: 300, bottom: 214 },
  }));
  const sensitiveWrap = add(createFakeEl('div', {
    attrs: { 'data-ai-sensitive': 'true' },
  }));
  const nestedSensitive = createFakeEl('input', {
    type: 'text',
    attrs: { 'data-ai-id': 'modal.custom.nested' },
    rect: { left: 100, top: 215, width: 200, height: 34, right: 300, bottom: 249 },
  });
  nestedSensitive._ownerDoc = doc;
  sensitiveWrap.appendChild(nestedSensitive);
  const saveBtn = add(createFakeEl('button', {
    textContent: '保存',
    attrs: { 'data-ai-id': 'modal.provider.save', 'data-ai-human-only': 'true' },
    rect: { left: 220, top: 260, width: 80, height: 34, right: 300, bottom: 294 },
  }));
  const spot = C.createSpotlightController({ doc, win });
  const sleeps = [];
  const sleep = async ms => { sleeps.push(ms); };

  // 1. 普通文本框走延迟阻尼渐进填写，且仅在落盘完成时派发规范化 input + change
  const fillRes = await C.executeUiAct(
    { target: 'modal.provider.name', action: 'fill', value: 'Hi!', base_rev: 0 },
    { doc, win, currentRev: 0, spotlight: spot, sleep },
  );
  assert.equal(fillRes.ok, true);
  assert.equal(nameInput.value, 'Hi!');
  assert.ok(sleeps.length >= 3, `应包含 140ms 停顿与逐字阻尼延迟，实际 sleeps=${JSON.stringify(sleeps)}`);
  assert.equal(sleeps[0], 140);
  assert.deepEqual(nameInput._events.map(e => e.type), ['input', 'change'], '阻尼填写仅在终值落盘后触发一次 input + change');

  // 2. 密码/敏感字段（含祖先标记 data-ai-sensitive="true"）严禁 AI 写入或操作，直接 FORBIDDEN
  sleeps.length = 0;
  const pwRes = await C.executeUiAct(
    { target: 'modal.provider.key', action: 'fill', value: 'secret-token', base_rev: 1 },
    { doc, win, currentRev: 1, spotlight: spot, sleep },
  );
  assert.equal(pwRes.ok, false);
  assert.equal(pwRes.error.code, 'FORBIDDEN');
  assert.equal(keyInput.value, '');
  assert.equal(keyInput._events.length, 0);

  const nestedRes = await C.executeUiAct(
    { target: 'modal.custom.nested', action: 'fill', value: 'nested-secret', base_rev: 1 },
    { doc, win, currentRev: 1, spotlight: spot, sleep },
  );
  assert.equal(nestedRes.ok, false);
  assert.equal(nestedRes.error.code, 'FORBIDDEN');
  assert.equal(nestedSensitive.value, '');

  const pwFormRes = await C.executeUiAct(
    {
      action: 'fill_form',
      base_rev: 1,
      steps: [
        { target: 'modal.provider.name', action: 'fill', value: 'SafeName', instant: true },
        { target: 'modal.provider.key', action: 'fill', value: 'secret-in-form' },
      ],
    },
    { doc, win, currentRev: 1, spotlight: spot, sleep },
  );
  assert.equal(pwFormRes.ok, false);
  assert.equal(pwFormRes.error.code, 'FORBIDDEN');
  assert.equal(pwFormRes.error.step_index, 1);
  assert.equal(keyInput.value, '');

  // 3. fill_form 顺序执行多步，完成后将聚光灯停在 confirm_target，绝不自动点击保存
  nameInput.value = '';
  urlInput.value = '';
  const formRes = await C.executeUiAct(
    {
      action: 'fill_form',
      base_rev: 2,
      confirm_target: 'modal.provider.save',
      steps: [
        { target: 'modal.provider.name', action: 'fill', value: 'Demo' },
        { target: 'modal.provider.url', action: 'fill', value: 'https://api.example.com' },
      ],
    },
    { doc, win, currentRev: 2, spotlight: spot, sleep },
  );
  assert.equal(formRes.ok, true);
  assert.equal(formRes.result.completed_steps.length, 2);
  assert.equal(urlInput.value, 'https://api.example.com');
  assert.equal(formRes.result.confirm_target, 'modal.provider.save');
  assert.equal(saveBtn._clicked, 0, 'confirm_target 只能聚光高亮，绝不能自动点击');
  assert.equal(spot.getState().visible, true);
  assert.equal(spot.getState().confirm, true);
  assert.equal(spot.getState().targetId, 'modal.provider.save');

  // 4. 填写中途人工接管立即打断并返回 interrupted: true
  let tick = 0;
  let takenOver = false;
  const interruptSleep = async () => {
    tick += 1;
    if (tick === 2) takenOver = true;
  };
  const interrupted = await C.executeUiAct(
    {
      action: 'fill_form',
      base_rev: 3,
      steps: [
        { target: 'modal.provider.name', action: 'fill', value: 'LongerValue' },
        { target: 'modal.provider.url', action: 'fill', value: 'https://never.example.com' },
      ],
    },
    { doc, win, currentRev: 3, spotlight: spot, sleep: interruptSleep, isTakenOver: () => takenOver },
  );
  assert.equal(interrupted.ok, true);
  assert.equal(interrupted.result.interrupted, true);
  assert.equal(interrupted.result.completed_steps.length, 0);
  assert.equal(spot.getState().visible, false, '人工接管打断后应立即关闭聚光灯');

  // 5. wait_ms 等待延迟挂载目标出现
  let pollCount = 0;
  const waitSleep = async () => {
    pollCount += 1;
    if (pollCount === 2) {
      add(createFakeEl('input', {
        type: 'text',
        attrs: { 'data-ai-id': 'modal.delayed.field' },
        rect: { left: 80, top: 80, width: 180, height: 32, right: 260, bottom: 112 },
      }));
    }
  };
  const waitRes = await C.executeUiAct(
    { target: 'modal.delayed.field', action: 'fill', value: 'ready', instant: true, wait_ms: 500, base_rev: 4 },
    { doc, win, currentRev: 4, spotlight: spot, sleep: waitSleep },
  );
  assert.equal(waitRes.ok, true);
  assert.equal(doc.querySelector('[data-ai-id="modal.delayed.field"]').value, 'ready');

  // 6. 弹窗程序化自动聚焦（非用户信任手势）允许 AI 填写，用户真实聚焦则仍返回 CONFLICT
  doc.activeElement = nameInput;
  const autoFocusRes = await C.executeUiAct(
    { target: 'modal.provider.name', action: 'fill', value: 'AutoFocusOK', instant: true, base_rev: 5 },
    { doc, win, currentRev: 5, spotlight: spot, sleep, isUserFocused: () => false },
  );
  assert.equal(autoFocusRes.ok, true);
  assert.equal(nameInput.value, 'AutoFocusOK');

  const userFocusRes = await C.executeUiAct(
    { target: 'modal.provider.name', action: 'fill', value: 'Blocked', instant: true, base_rev: 6 },
    { doc, win, currentRev: 6, spotlight: spot, sleep, isUserFocused: el => el === nameInput },
  );
  assert.equal(userFocusRes.ok, false);
  assert.equal(userFocusRes.error.code, 'CONFLICT');
  assert.equal(nameInput.value, 'AutoFocusOK');
});

test('安全回归：系统角色自动保存控件禁止 AI 驱动与非信任事件写入', async () => {
  const writes = [];
  const providers = [{ id: 'p1', name: 'P1', auth: 'api_key', enabled: true, models: ['m1', 'm2'], disabled_models: [] }];
  const roles = {
    public_rules: ['规则 1'],
    roles: {
      main: { model: { configured: 'p1/m1', effective: 'p1/m1' }, effort: { configured: 'medium', effective: 'medium' }, prompt: { configured: null, effective: '内置', source: 'builtin' } },
      worker: { models: { configured: ['p1/m1'], effective: ['p1/m1'], invalid: [] }, effort: { configured: 'low', effective: 'low' }, prompt: { configured: null, effective: '内置', source: 'builtin' } },
    },
  };
  const state = {};
  const pages = configPages({
    P: {},
    S: {},
    state: (k, init) => (state[k] ??= init()),
    need: () => ({ values: [roles, providers] }),
    data: k => ({ value: k === 'roles' ? roles : providers }),
    write: async (_key, cmd, args) => { writes.push({ cmd, args }); },
    render() {},
    gone: () => false,
    refreshRoles: async () => {},
  });
  const html = pages.views.roles();
  assert.match(html, /data-ai-id="settings\.role\.model\.main"[^>]*data-ai-human-only="true"/);
  assert.match(html, /data-ai-id="settings\.role\.effort\.main"[^>]*data-ai-human-only="true"/);
  assert.match(html, /class="role-pool"[^>]*data-ai-human-only="true"/);

  // 非信任事件（如合成 Event）绝不触发 role.update
  pages.onInput({ isTrusted: false, target: { dataset: { roleModel: 'main' }, value: 'p1/m2' } });
  pages.onInput({ isTrusted: false, target: { dataset: { roleEffort: 'main' }, value: 'high' } });
  pages.onInput({ isTrusted: false, target: { dataset: { poolPick: 'p1/m2' }, checked: true } });
  assert.equal(writes.length, 0);

  // 真人信任事件正常保存
  pages.onInput({ isTrusted: true, target: { dataset: { roleEffort: 'main' }, value: 'high' } });
  assert.deepEqual(writes, [{ cmd: 'role.update', args: { role: 'main', effort: 'high' } }]);

  // Copilot 前端 executeUiAct 对角色模型/思考强度下拉与模型池复选框一律 FORBIDDEN
  const { C, doc, win, add } = createFakeEnv();
  const modelSel = add(createFakeEl('select', {
    value: 'p1/m1',
    attrs: { 'data-ai-id': 'settings.role.model.main', 'data-ai-human-only': 'true' },
    options: [{ value: 'p1/m1', text: 'm1' }, { value: 'p1/m2', text: 'm2' }],
  }));
  const poolWrap = add(createFakeEl('div', { attrs: { 'data-ai-human-only': 'true' } }));
  const poolCheck = createFakeEl('input', {
    type: 'checkbox',
    attrs: { 'data-ai-id': 'settings.role.pool.m2' },
  });
  poolCheck._ownerDoc = doc;
  poolWrap.appendChild(poolCheck);

  const selRes = await C.executeUiAct(
    { target: 'settings.role.model.main', action: 'select', value: 'p1/m2', base_rev: 0 },
    { doc, win, currentRev: 0 },
  );
  assert.equal(selRes.ok, false);
  assert.equal(selRes.error.code, 'FORBIDDEN');
  assert.equal(modelSel.value, 'p1/m1');

  const poolRes = await C.executeUiAct(
    { target: 'settings.role.pool.m2', action: 'toggle', value: true, base_rev: 0 },
    { doc, win, currentRev: 0 },
  );
  assert.equal(poolRes.ok, false);
  assert.equal(poolRes.error.code, 'FORBIDDEN');
  assert.equal(poolCheck.checked, false);
});

test('稳定性回归：fill_form 跨步重检路由/弹窗/rev 漂移、自动聚焦输入识别真人打字与 select 双事件派发', async () => {
  // 1. fill_form 在步骤间遇到路由或弹窗或 rev 漂移时立即中止并返回 CONFLICT
  const { C, doc, win, add } = createFakeEnv();
  const modal = add(createFakeEl('div', { classes: ['modal'] }));
  const title = createFakeEl('h2', { id: 'm-title', textContent: '添加提供商' });
  const fieldA = createFakeEl('input', {
    type: 'text',
    attrs: { 'data-ai-id': 'modal.provider.name' },
  });
  const fieldB = createFakeEl('input', {
    type: 'url',
    attrs: { 'data-ai-id': 'modal.provider.url' },
  });
  modal.appendChild(title);
  modal.appendChild(fieldA);
  modal.appendChild(fieldB);
  const spot = C.createSpotlightController({ doc, win });

  let liveRev = 10;
  const driftRes = await C.executeUiAct(
    {
      action: 'fill_form',
      base_rev: 10,
      instant: true,
      steps: [
        { target: 'modal.provider.name', action: 'fill', value: 'Step1' },
        { target: 'modal.provider.url', action: 'fill', value: 'https://should-not-write.example' },
      ],
    },
    {
      doc,
      win,
      currentRev: 10,
      getCurrentRev: () => liveRev,
      onMutate: () => {
        liveRev += 1;
        // 模拟第一步后外部切走了路由/弹窗并额外推进 rev
        win.location.hash = '#channel/other';
        title.textContent = '其他弹窗';
        return liveRev;
      },
      spotlight: spot,
      sleep: async () => {},
    },
  );
  assert.equal(driftRes.ok, false);
  assert.equal(driftRes.error.code, 'CONFLICT');
  assert.equal(driftRes.error.step_index, 1);
  assert.equal(driftRes.error.completed_steps.length, 1);
  assert.equal(fieldB.value, '');
  assert.equal(spot.getState().visible, false);

  // 外部仅推进 liveRev（路由不变）同样触发 CONFLICT
  win.location.hash = '#settings/providers';
  title.textContent = '添加提供商';
  fieldB.value = '';
  let rev2 = 20;
  const revDriftRes = await C.executeUiAct(
    {
      action: 'fill_form',
      base_rev: 20,
      instant: true,
      steps: [
        { target: 'modal.provider.name', action: 'fill', value: 'Step1' },
        { target: 'modal.provider.url', action: 'fill', value: 'https://blocked.example' },
      ],
    },
    {
      doc,
      win,
      currentRev: 20,
      getCurrentRev: () => rev2,
      onMutate: () => {
        const ret = ++rev2;
        rev2 += 1; // 模拟并发状态变更推进 rev
        return ret;
      },
      spotlight: spot,
      sleep: async () => {},
    },
  );
  assert.equal(revDriftRes.ok, false);
  assert.equal(revDriftRes.error.code, 'CONFLICT');
  assert.equal(revDriftRes.error.step_index, 1);
  assert.equal(fieldB.value, '');

  // 2. 自动聚焦输入框在真人直接敲键/beforeinput/input 时更新 userFocusedEl 并打断进行中的 AI 填写
  let abortedCount = 0;
  let clock = 1000;
  const tracker = C.createUserFocusTracker({
    doc,
    now: () => clock,
    onUserActivity: () => { abortedCount += 1; },
  });
  doc.activeElement = fieldA;
  doc._emit('focusin', { target: fieldA });
  assert.equal(tracker.isUserFocused(fieldA), false, '弹窗程序化自动聚焦不应误判为用户主动聚焦');

  // 非信任合成事件不触发人工接管
  doc._emit('input', { target: fieldA, isTrusted: false });
  assert.equal(tracker.isUserFocused(fieldA), false);
  assert.equal(abortedCount, 0);

  // 真人直接打字（keydown / beforeinput）立即标记 userFocusedEl 并触发打断
  clock += 500;
  doc._emit('keydown', { target: fieldA, key: 'a', isTrusted: true });
  assert.equal(tracker.isUserFocused(fieldA), true);
  assert.equal(abortedCount, 1);

  const blockedAfterTyping = await C.executeUiAct(
    { target: 'modal.provider.name', action: 'fill', value: 'Overwrite', instant: true, base_rev: 30 },
    { doc, win, currentRev: 30, isUserFocused: tracker.isUserFocused },
  );
  assert.equal(blockedAfterTyping.ok, false);
  assert.equal(blockedAfterTyping.error.code, 'CONFLICT');

  // focusout 后解除锁定，且 beforeinput 也能识别真人输入
  doc._emit('focusout', { target: fieldA });
  assert.equal(tracker.isUserFocused(fieldA), false);
  doc._emit('beforeinput', { target: fieldA, isTrusted: true });
  assert.equal(tracker.isUserFocused(fieldA), true);
  assert.equal(abortedCount, 2);
  tracker.destroy();

  // 3. select 同时派发 input 与 change，且被中断时不改值也不派发事件
  const langSelect = add(createFakeEl('select', {
    value: 'zh',
    attrs: { 'data-ai-id': 'settings.lang' },
    options: [{ value: 'zh', text: '中文' }, { value: 'en', text: 'English' }],
  }));
  const selOk = await C.executeUiAct(
    { target: 'settings.lang', action: 'select', value: 'en', base_rev: 40 },
    { doc, win, currentRev: 40, isUserFocused: () => false },
  );
  assert.equal(selOk.ok, true);
  assert.equal(langSelect.value, 'en');
  assert.deepEqual(langSelect._events.map(e => e.type), ['input', 'change']);

  langSelect._events.length = 0;
  let abortSelect = false;
  const selInterrupted = await C.executeUiAct(
    { target: 'settings.lang', action: 'select', value: 'zh', wait_ms: 0, base_rev: 41 },
    {
      doc,
      win,
      currentRev: 41,
      spotlight: {
        focus() { abortSelect = true; },
        hide() {},
      },
      isTakenOver: () => abortSelect,
      isUserFocused: () => false,
    },
  );
  assert.equal(selInterrupted.ok, true);
  assert.equal(selInterrupted.result.interrupted, true);
  assert.equal(langSelect.value, 'en');
  assert.equal(langSelect._events.length, 0);
});

test('Batch 4 安全回归：project.js 与 users.js 锚点、敏感密码拦截及 isTrusted 门禁', async () => {
  const { userPages } = await import('./pages/users.js');
  const { projectPages } = await import('./pages/project.js');

  // 1. users.js 渲染新建用户弹窗含安全锚点、敏感密码标记与 human-only 提交按钮
  const uWrites = [];
  const uState = {};
  const uP = {
    projects: [{ id: 'p1', name: 'p1', kind: 'user', auto_run: false }],
    channels: [{ id: 'ch1', project: 'p1', name: 'general', archived_at: null }],
    user: { id: 'admin', role: 'owner' },
    data: { users: { value: [{ id: 'admin', account: 'admin', display_name: 'Admin', role: 'owner', status: 'active' }, { id: 'alice', account: 'alice', display_name: 'Alice', role: 'member', status: 'active' }] }, apps: { value: [] } },
    rules: [],
    modal: null,
  };
  const up = userPages({
    P: uP,
    S: { route: '#settings/users' },
    state: (k, init) => (uState[k] ??= init()),
    need: () => ({ values: [uP.data.users.value, []] }),
    data: k => uP.data[k],
    write: async (_k, cmd, args) => { uWrites.push({ cmd, args }); },
    render() {},
    openModal(m) { uP.modal = { errs: {}, form: {}, ...m }; },
    closeModal() { uP.modal = null; },
    confirm() {},
  });

  const usersHtml = up.views.users();
  const extractSafeClick = (html, aiId) => {
    const escaped = aiId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = html.match(new RegExp(`data-ai-id="${escaped}"[^>]*data-ai-safe-click="([^"]+)"|data-ai-safe-click="([^"]+)"[^>]*data-ai-id="${escaped}"`));
    return m ? (m[1] || m[2]) : null;
  };
  const usersAddSafeClick = extractSafeClick(usersHtml, 'settings.users.add');
  assert.equal(usersAddSafeClick, 'open_form');
  up.acts['user-add']();
  const createModal = up.modals['user-create'](uP.modal);
  assert.match(createModal.body, /data-ai-id="modal\.user\.account"/);
  assert.match(createModal.body, /data-ai-id="modal\.user\.password"[^>]*data-ai-sensitive="true"|data-ai-sensitive="true"[^>]*data-ai-id="modal\.user\.password"/);
  assert.match(createModal.actions, /data-ai-id="modal\.user\.create_submit"[^>]*data-ai-human-only="true"/);

  // 非信任事件无法触发 user.create 提交
  uP.modal.form = { uAccount: 'bob', uDisplayName: 'Bob', uPassword: 'demo-pass-123' };
  assert.equal(up.acts['user-create-ok']({}, { isTrusted: false }), false);
  assert.equal(uWrites.length, 0);

  // 2. 渲染 project.js project-settings 视图并提取真实 data-ai-safe-click 属性，端到端喂给 executeUiAct
  const pWrites = [];
  const pState = {};
  const projObj = { id: 'p1', name: 'p1', kind: 'user', auto_run: false };
  const chObj = { id: 'ch1', project: 'p1', name: 'general', archived_at: null };
  const pp = projectPages({
    P: {
      projects: [projObj],
      channels: [chObj],
      psProject: 'p1',
      me: { id: 'admin', role: 'owner' },
      user: { id: 'admin', role: 'owner' },
      busy: {},
      confirm: null,
      data: {
        apps: { value: [] },
        providers: { value: [{ id: 'prov1', name: 'Prov1', auth: 'api_key', enabled: true, models: ['m1'], disabled_models: [] }] },
        'roles:p1': { value: { roles: { main: { model: { effective: 'prov1/m1' }, effort: { effective: 'medium' }, prompt: { effective: 'x', source: 'builtin' } }, worker: { models: { effective: ['prov1/m1'], invalid: [] }, effort: { effective: 'low' }, prompt: { effective: 'y', source: 'builtin' } } } } },
      },
      rules: [],
      modal: null,
    },
    S: { route: '#project-settings', project: 'p1' },
    state: (k, init) => (pState[k] ??= init()),
    need: () => ({ values: [] }),
    data: () => ({ value: [] }),
    projectOf: id => (id === 'p1' ? projObj : null),
    curProject: () => projObj,
    channelsOf: () => [chObj],
    activeChannelsOf: () => [chObj],
    isArchivedChannel: () => false,
    isDefaultChannel: () => true,
    isPinnedChannel: () => false,
    skeleton: () => '',
    write: async (_k, cmd, args) => { pWrites.push({ cmd, args }); },
    render() {},
    open() {},
    close() {},
    confirm() {},
    refreshRoles: async () => {},
  });
  const projectHtml = pp.views['project-settings']();
  const autoInfoSafeClick = extractSafeClick(projectHtml, 'project.auto_run.info');
  const newChSafeClick = extractSafeClick(projectHtml, 'project.channels.new');
  assert.equal(autoInfoSafeClick, 'view_detail');
  assert.equal(newChSafeClick, 'open_form');

  // Copilot 前端 executeUiAct 拦截 modal.user.password 填值、modal.user.create_submit 点击与 project.auto_run 切换，并放行真实渲染出的安全点击控件
  const { C, doc, win, add } = createFakeEnv();
  const pwInput = add(createFakeEl('input', {
    type: 'password',
    attrs: { 'data-ai-id': 'modal.user.password', 'data-ai-sensitive': 'true' },
  }));
  const submitBtn = add(createFakeEl('button', {
    textContent: '创建',
    attrs: { 'data-ai-id': 'modal.user.create_submit', 'data-ai-human-only': 'true' },
  }));
  const usersAddBtn = add(createFakeEl('button', {
    textContent: '开通账号',
    attrs: { 'data-ai-id': 'settings.users.add', 'data-ai-safe-click': usersAddSafeClick },
  }));
  const autoInfoBtn = add(createFakeEl('button', {
    textContent: '了解自动执行',
    attrs: { 'data-ai-id': 'project.auto_run.info', 'data-ai-safe-click': autoInfoSafeClick },
  }));
  const newChBtn = add(createFakeEl('button', {
    textContent: '新建频道',
    attrs: { 'data-ai-id': 'project.channels.new', 'data-ai-safe-click': newChSafeClick },
  }));
  const autoRunChk = add(createFakeEl('input', {
    type: 'checkbox',
    attrs: { 'data-ai-id': 'project.auto_run', 'data-ai-human-only': 'true' },
  }));

  const pwAct = await C.executeUiAct({ target: 'modal.user.password', action: 'fill', value: 'secret-123', base_rev: 0 }, { doc, win, currentRev: 0 });
  assert.equal(pwAct.ok, false);
  assert.equal(pwAct.error.code, 'FORBIDDEN');
  assert.equal(pwInput.value, '');

  const subAct = await C.executeUiAct({ target: 'modal.user.create_submit', action: 'click', base_rev: 0 }, { doc, win, currentRev: 0 });
  assert.equal(subAct.ok, false);
  assert.equal(subAct.error.code, 'FORBIDDEN');
  assert.equal(submitBtn._clicked, 0);

  const autoAct = await C.executeUiAct({ target: 'project.auto_run', action: 'toggle', value: true, base_rev: 0 }, { doc, win, currentRev: 0 });
  assert.equal(autoAct.ok, false);
  assert.equal(autoAct.error.code, 'FORBIDDEN');
  assert.equal(autoRunChk.checked, false);

  for (const [target, el] of [
    ['settings.users.add', usersAddBtn],
    ['project.auto_run.info', autoInfoBtn],
    ['project.channels.new', newChBtn],
  ]) {
    const res = await C.executeUiAct({ target, action: 'click', base_rev: 0 }, { doc, win, currentRev: 0 });
    assert.equal(res.ok, true, `${target} 的真实 data-ai-safe-click 必须通过 executeUiAct 校验`);
    assert.equal(el._clicked, 1);
  }

  // 3. project.js 非信任事件拦截立即落库的自动执行与角色模型修改
  assert.equal(pp.acts['auto-toggle']({ dataset: { p: 'p1' }, checked: true }, { isTrusted: false }), false);
  pp.onInput({ isTrusted: false, target: { dataset: { psModel: 'main', p: 'p1' }, value: 'prov1/m1' } });
  pp.onInput({ isTrusted: false, target: { dataset: { psEffort: 'main', p: 'p1' }, value: 'high' } });
  assert.equal(pWrites.length, 0);

  // 4. 静态门禁：apps/web/*.js 与 apps/web/pages/*.js 中所有 data-ai-safe-click 值必须全部落在 SAFE_CLICK_KINDS 白名单内
  const allowedSafeClicks = new Set(C.SAFE_CLICK_KINDS);
  const webDirs = [here, new URL('./pages/', here)];
  const invalidSafeClicks = [];
  for (const dirUrl of webDirs) {
    for (const file of readdirSync(dirUrl)) {
      if (!file.endsWith('.js')) continue;
      const src = readFileSync(new URL(file, dirUrl), 'utf8');
      for (const m of src.matchAll(/data-ai-safe-click="([^"]+)"/g)) {
        if (!allowedSafeClicks.has(m[1])) invalidSafeClicks.push(`${file}:${m[1]}`);
      }
    }
  }
  assert.deepEqual(invalidSafeClicks, [], `存在不在 SAFE_CLICK_KINDS 白名单内的 data-ai-safe-click: ${invalidSafeClicks.join(', ')}`);
});
