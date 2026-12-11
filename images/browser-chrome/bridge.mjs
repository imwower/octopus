// 浏览器容器的唯一入口：拉起 Xvfb / Openbox / x11vnc / Chromium，并在 /run/octopus 下提供 NDJSON RPC 与 VNC 两个 Unix socket。
// 容器可能与账号容器共享网络命名空间，所以这里不打开任何 TCP 监听端口。
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const RUN_DIR = '/run/octopus';
const VNC_SOCK = `${RUN_DIR}/vnc.sock`;
const BRIDGE_SOCK = `${RUN_DIR}/bridge.sock`;
const DISPLAY = ':99';
const XAUTH = `${RUN_DIR}/Xauthority`;
const PROFILE = '/home/browser/profile';
const CHROME_ENV = {
  ...process.env,
  DISPLAY,
  XAUTHORITY: XAUTH,
  HOME: '/home/browser',
  XDG_CONFIG_HOME: '/home/browser/.config',
  XDG_CACHE_HOME: '/tmp/chrome-cache',
};
const CHROME_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-sync',
  `--user-data-dir=${PROFILE}`,
  '--window-position=0,0',
  '--window-size=1280,800',
  '--remote-debugging-pipe',
];
const OP_TIMEOUT_MS = 60_000;
const NAV_TIMEOUT_MS = 30_000;
const SNAPSHOT_LIMIT = 40_000;
const SCREENSHOT_LIMIT = 8 * 1024 * 1024;

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

let stopping = false;
let server = null;
let xvfb = null;
let openbox = null;
let x11vnc = null;
let chrome = null;
let cdpNextId = 1;
const cdpPending = new Map();
const cdpListeners = new Set();
// targetId -> CDP sessionId，只含经 new_page 创建且仍存活的页面
const pages = new Map();
// 当前置前的标签页；只用于 list_pages 的 active 标记
let activePageId = null;

// ---------- serve ----------

async function serve() {
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));

  mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 });
  chmodSync(RUN_DIR, 0o700);
  rmSync(VNC_SOCK, { force: true });
  rmSync(BRIDGE_SOCK, { force: true });
  // 非 root 运行时 Xvfb 自己建不出 1777 的目录
  if (mkdirSync('/tmp/.X11-unix', { recursive: true })) chmodSync('/tmp/.X11-unix', 0o1777);
  rmSync('/tmp/.X99-lock', { force: true });

  const authority = [Buffer.from([0xff, 0xff, 0, 0])];
  for (const field of [Buffer.from(DISPLAY.slice(1)), Buffer.from('MIT-MAGIC-COOKIE-1'), randomBytes(16)]) {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(field.length);
    authority.push(length, field);
  }
  rmSync(XAUTH, { force: true });
  writeFileSync(XAUTH, Buffer.concat(authority), { mode: 0o600, flag: 'wx' });
  xvfb = spawnCritical('Xvfb', [DISPLAY, '-screen', '0', '1280x800x24', '-nolisten', 'tcp', '-auth', XAUTH]);
  await waitForPath('/tmp/.X11-unix/X99');
  openbox = spawn('openbox', [], { env: CHROME_ENV, stdio: 'ignore' });
  openbox.once('error', (err) => {
    openbox = null;
    if (!stopping) console.error(`bridge: openbox failed (${err.code})`);
  });
  openbox.once('exit', (code, signal) => { if (!stopping) console.error(`bridge: openbox exited (${code ?? signal})`); });
  // -rfbport 0 只关掉 IPv4，libvncserver 仍会在 IPv6 上监听 5900（-noipv6 也挡不住），需要 -rfbportv6 -1
  x11vnc = spawnCritical('x11vnc', [
    '-display', DISPLAY, '-auth', XAUTH, '-rfbport', '0', '-rfbportv6', '-1', '-unixsock', VNC_SOCK,
    '-forever', '-shared', '-nopw', '-noxdamage',
  ]);
  await waitForPath(VNC_SOCK);
  startChrome();

  server = net.createServer({ allowHalfOpen: true }, handleConnection);
  await new Promise((resolve, reject) => server.once('error', reject).listen(BRIDGE_SOCK, resolve));
  chmodSync(BRIDGE_SOCK, 0o600);
}

function spawnCritical(cmd, args) {
  const child = spawn(cmd, args, { stdio: 'ignore' });
  child.on('exit', (code, signal) => {
    if (stopping) return;
    console.error(`bridge: ${cmd} exited (${code ?? signal})`);
    shutdown(1);
  });
  return child;
}

async function waitForPath(path) {
  for (let i = 0; i < 200 && !stopping; i++) {
    if (existsSync(path)) return;
    await sleep(50);
  }
  throw new Error(`${path} did not appear`);
}

function startChrome() {
  // 上一个实例被杀后残留的单实例锁会让新进程误以为已有浏览器在跑
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) rmSync(`${PROFILE}/${name}`, { force: true });
  const child = spawn('chromium', CHROME_ARGS, { env: CHROME_ENV, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  attachCdp(child);
  chrome = child;
  child.on('exit', (code, signal) => {
    chrome = null;
    pages.clear();
    activePageId = null;
    for (const call of cdpPending.values()) {
      clearTimeout(call.timer);
      call.reject(new RpcError('BROWSER_RESTARTED', 'browser exited during the operation'));
    }
    cdpPending.clear();
    if (stopping) return;
    console.error(`bridge: chromium exited (${code ?? signal})`);
    setTimeout(() => { if (!stopping) startChrome(); }, 1000);
  });
}

async function shutdown(code) {
  if (stopping) return;
  stopping = true;
  server?.close();
  const alive = [chrome, x11vnc, openbox, xvfb].filter((c) => c && c.exitCode === null && c.signalCode === null);
  const exited = Promise.all(alive.map((c) => new Promise((resolve) => c.once('exit', resolve))));
  for (const c of alive) c.kill('SIGTERM');
  await Promise.race([exited, sleep(5000)]);
  for (const c of alive) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  rmSync(BRIDGE_SOCK, { force: true });
  rmSync(VNC_SOCK, { force: true });
  process.exit(code);
}

// ---------- CDP over --remote-debugging-pipe (fd 3 写入, fd 4 读出, 以 \0 分隔) ----------

function attachCdp(child) {
  const input = child.stdio[3];
  const output = child.stdio[4];
  input.on('error', () => {});
  output.on('error', () => {});
  output.setEncoding('utf8');
  let parts = [];
  output.on('data', (chunk) => {
    let end;
    while ((end = chunk.indexOf('\0')) !== -1) {
      parts.push(chunk.slice(0, end));
      handleCdpMessage(JSON.parse(parts.join('')));
      parts = [];
      chunk = chunk.slice(end + 1);
    }
    if (chunk) parts.push(chunk);
  });
}

function handleCdpMessage(msg) {
  if (msg.id !== undefined) {
    const call = cdpPending.get(msg.id);
    if (!call) return;
    cdpPending.delete(msg.id);
    clearTimeout(call.timer);
    if (msg.error) call.reject(new RpcError('CDP_ERROR', msg.error.message));
    else call.resolve(msg.result);
    return;
  }
  if (msg.method === 'Target.detachedFromTarget') {
    for (const [targetId, sessionId] of pages) if (sessionId === msg.params.sessionId) pages.delete(targetId);
  }
  for (const listener of cdpListeners) listener(msg);
}

function cdp(method, params = {}, sessionId = undefined, timeoutMs = OP_TIMEOUT_MS) {
  if (!chrome) return Promise.reject(new RpcError('BROWSER_UNAVAILABLE', 'browser is restarting'));
  const id = cdpNextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cdpPending.delete(id);
      reject(new RpcError('TIMEOUT', `${method} timed out`));
    }, timeoutMs);
    cdpPending.set(id, { resolve, reject, timer });
    chrome.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
  });
}

// 超时或取消时 promise 以 null 完成
function waitEvent(sessionId, method, ms) {
  let cancel;
  const promise = new Promise((resolve) => {
    const listener = (msg) => {
      if (msg.sessionId === sessionId && msg.method === method) done(msg.params);
    };
    const timer = setTimeout(() => done(null), ms);
    const done = (value) => {
      clearTimeout(timer);
      cdpListeners.delete(listener);
      resolve(value);
    };
    cdpListeners.add(listener);
    cancel = () => done(null);
  });
  return { promise, cancel };
}

async function evaluate(sessionId, expression) {
  const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
  if (exceptionDetails) throw new RpcError('CDP_ERROR', exceptionDetails.text);
  return result.value;
}

async function pageVisibility(targetId) {
  let temporary;
  try {
    const sessionId = pages.get(targetId) ?? (temporary = (await cdp('Target.attachToTarget', { targetId, flatten: true }, undefined, 800)).sessionId);
    const { result } = await cdp('Runtime.evaluate', { expression: "document.hasFocus() ? 'focused' : document.visibilityState", returnByValue: true }, sessionId, 800);
    return result.value;
  } catch {
    return null;
  } finally {
    if (temporary) void cdp('Target.detachFromTarget', { sessionId: temporary }, undefined, 800).catch(() => {});
  }
}

async function pageTargets(call = cdp) {
  const { targetInfos } = await call('Target.getTargets');
  return targetInfos.filter((t) => t.type === 'page' && !t.url.startsWith('devtools://') && !t.url.startsWith('chrome-extension://'));
}

async function checkedPageId(params) {
  const pageId = stringParam(params, 'page_id');
  if (!(await pageTargets()).some(({ targetId }) => targetId === pageId)) throw new RpcError('NOT_FOUND', 'unknown page_id');
  return pageId;
}

export function createPageCloser(call, forget) {
  let closing = Promise.resolve();
  const acknowledged = new Set();
  return (params) => {
    // 并发关闭也要依次检查余页，否则两个调用都可能误以为还剩另一页。
    const result = closing.then(async () => {
      const pageId = stringParam(params, 'page_id');
      const targets = new Set((await pageTargets(call)).map(({ targetId }) => targetId));
      for (const id of acknowledged) if (!targets.has(id)) acknowledged.delete(id);
      if (!targets.has(pageId)) throw new RpcError('NOT_FOUND', 'unknown page_id');
      // closeTarget 已回执的页面可能还没从 getTargets 消失，不能算作保底页。
      if (![...targets].some(id => id !== pageId && !acknowledged.has(id))) await call('Target.createTarget', { url: 'about:blank' });
      const { success } = await call('Target.closeTarget', { targetId: pageId });
      if (!success) throw new RpcError('CDP_ERROR', 'page did not close');
      acknowledged.add(pageId);
      forget(pageId);
      return { closed: true };
    });
    closing = result.then(() => {}, () => {});
    return result;
  };
}

const closePage = createPageCloser(cdp, (pageId) => {
  pages.delete(pageId);
  if (activePageId === pageId) activePageId = null;
});

const pageInfo = (sessionId) => evaluate(sessionId, '({ url: location.href, title: document.title })');

async function querySelector(sessionId, selector) {
  const { root } = await cdp('DOM.getDocument', { depth: 0 }, sessionId);
  const { nodeId } = await cdp('DOM.querySelector', { nodeId: root.nodeId, selector }, sessionId);
  if (!nodeId) throw new RpcError('NOT_FOUND', `no element matches ${selector}`);
  return nodeId;
}

async function snapshot(sessionId) {
  const { nodes } = await cdp('Accessibility.getFullAXTree', {}, sessionId);
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const lines = [];
  const walk = (node, depth) => {
    const role = node.role?.value ?? '';
    const name = node.name?.value ?? '';
    const value = node.value?.value ?? '';
    const shown = !node.ignored && role !== 'InlineTextBox' && Boolean(name || value !== '' || !['generic', 'none'].includes(role));
    if (shown) lines.push(`${'  '.repeat(depth)}${role}${name ? ` "${name}"` : ''}${value !== '' ? ` = "${value}"` : ''}`);
    for (const id of node.childIds ?? []) {
      const child = byId.get(id);
      if (child) walk(child, shown ? depth + 1 : depth);
    }
  };
  const root = nodes.find((node) => !node.parentId);
  if (root) walk(root, 0);
  const text = lines.join('\n');
  return text.length > SNAPSHOT_LIMIT ? `${text.slice(0, SNAPSHOT_LIMIT)}\n...[truncated]` : text;
}

// ---------- RPC methods ----------

function httpUrl(params) {
  const { url } = params;
  if (typeof url !== 'string' || !URL.canParse(url)) throw new RpcError('INVALID_PARAMS', 'url must be an http or https URL');
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new RpcError('INVALID_PARAMS', 'url must be an http or https URL');
  return parsed.href;
}

function stringParam(params, name) {
  const value = params[name];
  if (typeof value !== 'string' || value === '') throw new RpcError('INVALID_PARAMS', `${name} must be a non-empty string`);
  return value;
}

function sessionFor(params) {
  const sessionId = pages.get(stringParam(params, 'page_id'));
  if (!sessionId) throw new RpcError('NOT_FOUND', 'unknown page_id');
  return sessionId;
}

const methods = {
  async ping() {
    return { ok: true };
  },

  async new_page(params) {
    const url = httpUrl(params);
    const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
    try {
      const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
      pages.set(targetId, sessionId);
      await cdp('Page.enable', {}, sessionId);
      const load = waitEvent(sessionId, 'Page.loadEventFired', NAV_TIMEOUT_MS);
      const nav = await cdp('Page.navigate', { url }, sessionId);
      if (nav.errorText) {
        load.cancel();
        throw new RpcError('NAVIGATION_FAILED', nav.errorText);
      }
      if (!(await load.promise) && (await evaluate(sessionId, 'document.readyState')) === 'loading') {
        throw new RpcError('TIMEOUT', 'page load timed out');
      }
      const info = await pageInfo(sessionId);
      activePageId = targetId;
      return { page_id: targetId, url: info.url, title: info.title, snapshot: await snapshot(sessionId) };
    } catch (err) {
      pages.delete(targetId);
      await closePage({ page_id: targetId }).catch(() => {});
      throw err;
    }
  },

  async screenshot(params) {
    const sessionId = sessionFor(params);
    await cdp('Page.bringToFront', {}, sessionId);
    const options = { format: 'png', captureBeyondViewport: Boolean(params.full_page) };
    if (params.full_page) {
      const { cssContentSize } = await cdp('Page.getLayoutMetrics', {}, sessionId);
      options.clip = { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height, scale: 1 };
    }
    const { data } = await cdp('Page.captureScreenshot', options, sessionId);
    if (Buffer.byteLength(data, 'base64') > SCREENSHOT_LIMIT) {
      throw new RpcError('ARTIFACT_TOO_LARGE', 'screenshot exceeds 8 MiB');
    }
    return { page_id: params.page_id, png_base64: data };
  },

  async click(params) {
    const sessionId = sessionFor(params);
    const nodeId = await querySelector(sessionId, stringParam(params, 'selector'));
    await cdp('Page.bringToFront', {}, sessionId);
    await cdp('DOM.scrollIntoViewIfNeeded', { nodeId }, sessionId);
    const { model } = await cdp('DOM.getBoxModel', { nodeId }, sessionId);
    const [x1, y1, x2, y2, x3, y3, x4, y4] = model.content;
    const x = (x1 + x2 + x3 + x4) / 4;
    const y = (y1 + y2 + y3 + y4) / 4;
    // 主框架的 frameId 与 targetId 相同；点击触发了主框架加载才等 load
    let navigating = false;
    const onStart = (msg) => {
      if (msg.sessionId === sessionId && msg.method === 'Page.frameStartedLoading' && msg.params.frameId === params.page_id) navigating = true;
    };
    cdpListeners.add(onStart);
    const load = waitEvent(sessionId, 'Page.loadEventFired', NAV_TIMEOUT_MS);
    try {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, sessionId);
      }
      await sleep(500);
      if (navigating) await load.promise;
    } finally {
      cdpListeners.delete(onStart);
      load.cancel();
    }
    const info = await pageInfo(sessionId);
    return { page_id: params.page_id, url: info.url, title: info.title };
  },

  async type(params) {
    const sessionId = sessionFor(params);
    const nodeId = await querySelector(sessionId, stringParam(params, 'selector'));
    if (typeof params.text !== 'string') throw new RpcError('INVALID_PARAMS', 'text must be a string');
    await cdp('Page.bringToFront', {}, sessionId);
    await cdp('DOM.scrollIntoViewIfNeeded', { nodeId }, sessionId);
    await cdp('DOM.focus', { nodeId }, sessionId);
    await cdp('Input.insertText', { text: params.text }, sessionId);
    return { page_id: params.page_id };
  },

  async snapshot(params) {
    const sessionId = sessionFor(params);
    const info = await pageInfo(sessionId);
    return { page_id: params.page_id, url: info.url, title: info.title, snapshot: await snapshot(sessionId) };
  },

  async scroll(params) {
    const sessionId = sessionFor(params);
    await cdp('Page.bringToFront', {}, sessionId);
    if (typeof params.selector === 'string' && params.selector !== '') {
      const nodeId = await querySelector(sessionId, params.selector);
      await cdp('DOM.scrollIntoViewIfNeeded', { nodeId }, sessionId);
    } else {
      const amount = typeof params.amount === 'number' && Number.isFinite(params.amount) ? Math.max(1, Math.min(10000, Math.trunc(params.amount))) : 600;
      const dir = params.direction ?? 'down';
      const dx = dir === 'left' ? -amount : dir === 'right' ? amount : 0;
      const dy = dir === 'up' ? -amount : dir === 'down' ? amount : 0;
      await evaluate(sessionId, `window.scrollBy(${dx}, ${dy})`);
    }
    const pos = await evaluate(sessionId, '({ scroll_x: Math.round(window.scrollX), scroll_y: Math.round(window.scrollY) })');
    return { page_id: params.page_id, scroll_x: pos.scroll_x, scroll_y: pos.scroll_y };
  },

  async wait_for(params) {
    const sessionId = sessionFor(params);
    const timeoutMs = typeof params.timeout_ms === 'number' && Number.isFinite(params.timeout_ms)
      ? Math.max(100, Math.min(30_000, Math.trunc(params.timeout_ms))) : 10_000;
    const selector = typeof params.selector === 'string' && params.selector !== '' ? params.selector : null;
    const state = params.state ?? 'visible';
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const ok = selector
        ? await evaluate(sessionId, `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (${JSON.stringify(state)} === 'detached') return !el;
            if (!el) return false;
            if (${JSON.stringify(state)} === 'attached') return true;
            const visible = typeof el.checkVisibility === 'function' ? el.checkVisibility({ visibilityProperty: true }) : el.offsetParent !== null;
            return ${JSON.stringify(state)} === 'hidden' ? !visible : visible;
          })()`)
        : await evaluate(sessionId, "document.readyState === 'complete'");
      if (ok) return { page_id: params.page_id, matched: true };
      if (Date.now() >= deadline) throw new RpcError('TIMEOUT', selector ? `wait_for timed out for ${selector}` : 'wait_for timed out');
      await sleep(100);
    }
  },

  async press(params) {
    const sessionId = sessionFor(params);
    const key = stringParam(params, 'key');
    await cdp('Page.bringToFront', {}, sessionId);
    if (typeof params.selector === 'string' && params.selector !== '') {
      const nodeId = await querySelector(sessionId, params.selector);
      await cdp('DOM.scrollIntoViewIfNeeded', { nodeId }, sessionId);
      await cdp('DOM.focus', { nodeId }, sessionId);
    }
    const modBits = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
    const modifiers = Array.isArray(params.modifiers)
      ? params.modifiers.reduce((acc, m) => acc | (modBits[m] ?? 0), 0) : 0;
    const keyCodes = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Space: 32, ' ': 32 };
    const code = keyCodes[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    const text = key === 'Enter' ? '\r' : key.length === 1 && modifiers === 0 ? key : undefined;
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, modifiers, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, ...(text ? { text } : {}) }, sessionId);
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, modifiers, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code }, sessionId);
    await sleep(150);
    const info = await pageInfo(sessionId);
    return { page_id: params.page_id, url: info.url, title: info.title };
  },

  async navigate(params) {
    const sessionId = sessionFor(params);
    const action = stringParam(params, 'action');
    await cdp('Page.bringToFront', {}, sessionId);
    if (action === 'reload') {
      const load = waitEvent(sessionId, 'Page.loadEventFired', NAV_TIMEOUT_MS);
      try {
        await cdp('Page.reload', {}, sessionId);
        await load.promise;
      } finally {
        load.cancel();
      }
    } else if (action === 'back' || action === 'forward') {
      const { currentIndex, entries } = await cdp('Page.getNavigationHistory', {}, sessionId);
      const targetIndex = action === 'back' ? currentIndex - 1 : currentIndex + 1;
      if (targetIndex < 0 || targetIndex >= entries.length) {
        const info = await pageInfo(sessionId);
        return { page_id: params.page_id, url: info.url, title: info.title };
      }
      const started = waitEvent(sessionId, 'Page.frameStartedLoading', 1500);
      const sameDoc = waitEvent(sessionId, 'Page.navigatedWithinDocument', 1500);
      const load = waitEvent(sessionId, 'Page.loadEventFired', NAV_TIMEOUT_MS);
      try {
        await cdp('Page.navigateToHistoryEntry', { entryId: entries[targetIndex].id }, sessionId);
        const first = await Promise.race([
          sameDoc.promise.then((ev) => (ev ? 'same' : null)),
          started.promise.then((ev) => (ev ? 'load' : null)),
        ]);
        if (first === 'load') await load.promise;
      } finally {
        started.cancel();
        sameDoc.cancel();
        load.cancel();
      }
    } else {
      throw new RpcError('INVALID_PARAMS', `invalid action ${action}`);
    }
    const info = await pageInfo(sessionId);
    return { page_id: params.page_id, url: info.url, title: info.title };
  },

  async list_pages() {
    const targets = await pageTargets();
    const visibility = await Promise.all(targets.map(({ targetId }) => Promise.race([
      pageVisibility(targetId),
      sleep(800, null, { ref: false }),
    ])));
    // 两个窗口可以同时可见，只有拿到焦点的窗口才在前景。
    activePageId = targets[visibility.indexOf('focused')]?.targetId
      ?? targets.find((t, i) => t.targetId === activePageId && visibility[i] === 'visible')?.targetId
      ?? targets[visibility.indexOf('visible')]?.targetId
      ?? targets.find((t) => t.targetId === activePageId)?.targetId
      ?? targets.at(-1)?.targetId ?? null;
    return { pages: targets.map((t) => ({ page_id: t.targetId, title: t.title, url: t.url, active: t.targetId === activePageId })) };
  },

  async activate_page(params) {
    const targetId = await checkedPageId(params);
    await cdp('Target.activateTarget', { targetId });
    activePageId = targetId;
    return { activated: true };
  },

  close_page: closePage,
};

async function dispatch(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return { id: null, error: { code: 'PARSE_ERROR', message: 'request is not valid JSON' } };
  }
  if (typeof request !== 'object' || request === null) {
    return { id: null, error: { code: 'INVALID_REQUEST', message: 'request must be a JSON object' } };
  }
  const id = request.id ?? null;
  let timer;
  try {
    const { method } = request;
    if (typeof method !== 'string' || !Object.hasOwn(methods, method)) throw new RpcError('UNKNOWN_METHOD', `unknown method ${method}`);
    const params = request.params ?? {};
    if (typeof params !== 'object' || Array.isArray(params)) throw new RpcError('INVALID_PARAMS', 'params must be an object');
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new RpcError('TIMEOUT', `${method} timed out`)), OP_TIMEOUT_MS);
    });
    return { id, result: await Promise.race([methods[method](params), timeout]) };
  } catch (err) {
    if (err instanceof RpcError) return { id, error: { code: err.code, message: err.message } };
    console.error('bridge:', err);
    return { id, error: { code: 'INTERNAL', message: 'internal error' } };
  } finally {
    clearTimeout(timer);
  }
}

// 客户端半关闭（stdin 结束）后仍把未完成请求的响应写完再关闭连接
function handleConnection(socket) {
  socket.setEncoding('utf8');
  socket.on('error', () => {});
  let buffer = '';
  let inflight = 0;
  let ended = false;
  const finish = () => {
    if (ended && inflight === 0) socket.end();
  };
  const take = (line) => {
    if (!line.trim()) return;
    inflight++;
    dispatch(line).then((response) => {
      if (socket.writable) socket.write(`${JSON.stringify(response)}\n`);
      inflight--;
      finish();
    });
  };
  socket.on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) !== -1) {
      take(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
    }
  });
  socket.on('end', () => {
    take(buffer);
    buffer = '';
    ended = true;
    finish();
  });
}

// ---------- rpc / vnc: 把 stdin/stdout 原样接到容器内的 Unix socket ----------

function forward(path) {
  const socket = net.connect(path);
  socket.on('error', (err) => {
    console.error(`bridge: ${err.message}`);
    process.exit(1);
  });
  socket.on('connect', () => {
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
  });
  socket.on('close', () => process.stdout.write('', () => process.exit(0)));
  process.stdout.on('error', () => process.exit(0));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [command, flag] = process.argv.slice(2);
  if (command === 'serve' && flag === '--service') {
    serve().catch((err) => {
      console.error('bridge:', err);
      shutdown(1);
    });
  } else if (command === 'rpc') {
    forward(BRIDGE_SOCK);
  } else if (command === 'vnc') {
    forward(VNC_SOCK);
  } else {
    console.error('usage: bridge.mjs serve --service | rpc | vnc');
    process.exit(2);
  }
}
