import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const RUN_DIR = '/run/octopus';
const VNC_SOCK = `${RUN_DIR}/vnc.sock`;
const BRIDGE_SOCK = `${RUN_DIR}/bridge.sock`;
const DISPLAY = ':99';
const XAUTH = `${RUN_DIR}/Xauthority`;
const MARIONETTE_PORT = 2828;
const PROFILE = '/home/browser/profile';
const FIREFOX_ENV = {
  ...process.env,
  DISPLAY,
  XAUTHORITY: XAUTH,
  HOME: '/home/browser',
  XDG_CONFIG_HOME: '/home/browser/.config',
  XDG_CACHE_HOME: '/tmp/firefox-cache',
};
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
let firefox;
let marionette;
let queue = Promise.resolve();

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
  openbox = spawn('openbox', [], { env: FIREFOX_ENV, stdio: 'ignore' });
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
  await startFirefox();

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

async function shutdown(code) {
  if (stopping) return;
  stopping = true;
  server?.close();
  marionette?.socket.destroy();
  const alive = [firefox, x11vnc, openbox, xvfb].filter((c) => c && c.exitCode === null && c.signalCode === null);
  const exited = Promise.all(alive.map((c) => new Promise((resolve) => c.once('exit', resolve))));
  for (const c of alive) c.kill('SIGTERM');
  await Promise.race([exited, sleep(5000)]);
  for (const c of alive) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  rmSync(BRIDGE_SOCK, { force: true });
  rmSync(VNC_SOCK, { force: true });
  process.exit(code);
}

async function startFirefox() {
  mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
  const prefs = {
    'browser.aboutwelcome.enabled': false,
    'browser.shell.checkDefaultBrowser': false,
    'browser.sessionstore.resume_from_crash': false,
    'datareporting.policy.dataSubmissionEnabled': false,
    'toolkit.telemetry.reportingpolicy.firstRun': false,
    'marionette.enabled': true,
    'marionette.port': MARIONETTE_PORT,
    'remote.active-protocols': 0,
  };
  writeFileSync(`${PROFILE}/user.js`, Object.entries(prefs).map(([key, value]) =>
    `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});\n`).join(''));
  const xulstore = `${PROFILE}/xulstore.json`;
  if (!existsSync(xulstore)) {
    writeFileSync(xulstore, JSON.stringify({
      'chrome://browser/content/browser.xhtml': {
        'main-window': { width: '1280', height: '800', screenX: '0', screenY: '0', sizemode: 'normal' },
      },
    }));
  }
  // 交给 Openbox 按标题栏和边框调整外框，不在 Marionette 就绪时强制等于屏幕尺寸。
  const args = ['-profile', PROFILE, '-width', '1280', '-height', '800'];
  args.push('-no-remote', '--marionette', '-remote-allow-system-access');
  firefox = spawn('firefox-esr', args, { env: FIREFOX_ENV, stdio: ['ignore', 'ignore', 'inherit'] });
  firefox.once('error', (err) => {
    console.error('bridge:', err.message);
    shutdown(1);
  });
  firefox.once('exit', (code, signal) => {
    if (!stopping) console.error(`bridge: firefox-esr exited (${code ?? signal})`);
    shutdown(1);
  });
  marionette = await connectMarionette();
  await webdriver('NewSession', { capabilities: { alwaysMatch: { timeouts: { pageLoad: NAV_TIMEOUT_MS } } } });
}

async function connectMarionette() {
  // Firefox starts listening after the profile and browser window initialize.
  for (let i = 0; i < 200 && !stopping; i++) {
    const socket = net.connect(MARIONETTE_PORT, '127.0.0.1');
    try {
      return await marionetteClient(socket);
    } catch (err) {
      socket.destroy();
      if (err.code !== 'ECONNREFUSED') throw err;
      await sleep(50);
    }
  }
  throw new Error('Marionette did not start');
}

function marionetteClient(socket) {
  let buffer = Buffer.alloc(0);
  let nextId = 0;
  const pending = new Map();
  let greeted = false;
  return new Promise((ready, rejectGreeting) => {
    const client = {
      socket,
      get connected() { return greeted && !socket.destroyed; },
      send,
    };
    const greetingTimer = setTimeout(() => socket.destroy(new Error('Marionette greeting timed out')), 10_000);
    function disconnect(err) {
      clearTimeout(greetingTimer);
      rejectGreeting(err);
      for (const call of pending.values()) call.finish(err);
      pending.clear();
      if (greeted && !stopping) {
        greeted = false;
        console.error(`bridge: ${err.message}`);
        shutdown(1);
      }
    }
    socket.on('error', disconnect);
    socket.once('close', () => disconnect(new RpcError('BROWSER_UNAVAILABLE', 'Marionette disconnected')));
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        let separator;
        while ((separator = buffer.indexOf(58)) !== -1) {
          const size = Number(buffer.subarray(0, separator).toString('ascii'));
          if (!Number.isSafeInteger(size) || size <= 0) throw new Error('invalid Marionette frame length');
          const end = separator + 1 + size;
          if (buffer.length < end) break;
          const message = JSON.parse(buffer.toString('utf8', separator + 1, end));
          buffer = buffer.subarray(end);
          if (message.marionetteProtocol === 3) {
            clearTimeout(greetingTimer);
            greeted = true;
            ready(client);
          } else if (Array.isArray(message) && message[0] === 1) {
            const [, id, error, result] = message;
            const code = ['no such window', 'no such element'].includes(error?.error) ? 'NOT_FOUND' : 'MARIONETTE_ERROR';
            pending.get(id)?.finish(error && new RpcError(code, error.message), result);
          } else {
            throw new Error('unexpected Marionette message');
          }
        }
      } catch (err) {
        socket.destroy(err);
      }
    });
    function send(method, params) {
      if (socket.destroyed) throw new RpcError('BROWSER_UNAVAILABLE', 'Marionette disconnected');
      const id = ++nextId;
      const body = JSON.stringify([0, id, method, params]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => socket.destroy(new RpcError('TIMEOUT', `${method} timed out`)), OP_TIMEOUT_MS);
        pending.set(id, { finish(err, result) {
          clearTimeout(timer);
          pending.delete(id);
          if (err) reject(err);
          else resolve(result);
        } });
        socket.write(`${Buffer.byteLength(body)}:${body}`);
      });
    }
  });
}

const command = (method, params = {}) => marionette.send(method, params);
const webdriver = (method, params) => command(`WebDriver:${method}`, params);
const evaluate = async (script) => (await webdriver('ExecuteScript', { script, args: [] })).value;
const pageInfo = () => evaluate('return { url: location.href, title: document.title };');

async function newTab() {
  const { handle } = await webdriver('NewWindow', { type: 'tab', focus: true });
  await selectTab(handle);
  return handle;
}

async function selectTab(pageId) {
  try {
    await webdriver('SwitchToWindow', { handle: pageId, focus: true });
  } catch (err) {
    if (err.code === 'NOT_FOUND') throw new RpcError('NOT_FOUND', 'unknown page_id');
    throw err;
  }
}

async function closeTab(pageId) {
  const handles = await webdriver('GetWindowHandles');
  if (!handles.includes(pageId)) throw new RpcError('NOT_FOUND', 'unknown page_id');
  const survivor = handles.find((id) => id !== pageId) ?? await newTab();
  await selectTab(pageId);
  await webdriver('CloseWindow');
  await webdriver('SwitchToWindow', { handle: survivor, focus: false });
}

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

async function listTabs() {
  await command('Marionette:SetContext', { value: 'chrome' });
  try {
    return await evaluate(`
      const { NavigableManager } = ChromeUtils.importESModule('chrome://remote/content/shared/NavigableManager.sys.mjs');
      const foreground = Services.wm.getMostRecentWindow('navigator:browser');
      return Array.from(Services.wm.getEnumerator('navigator:browser')).flatMap(win =>
        Array.from(win.gBrowser.tabs, tab => ({
          page_id: NavigableManager.getIdForBrowser(tab.linkedBrowser),
          title: tab.linkedBrowser.contentTitle || '',
          url: tab.linkedBrowser.currentURI.spec,
          active: win === foreground && tab === win.gBrowser.selectedTab,
        })));
    `);
  } finally {
    await command('Marionette:SetContext', { value: 'content' });
  }
}

async function snapshot() {
  const text = await evaluate(`
    const lines = ['RootWebArea' + (document.title ? ' "' + document.title + '"' : '')];
    const roles = {
      A: 'link', BUTTON: 'button', INPUT: 'textbox', TEXTAREA: 'textbox',
      SELECT: 'combobox', OPTION: 'option', IMG: 'image', UL: 'list', OL: 'list', LI: 'listitem',
      MAIN: 'main', NAV: 'navigation', TABLE: 'table', TR: 'row', TD: 'cell', P: 'paragraph',
    };
    function walk(node, depth) {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent.trim();
        if (text) lines.push('  '.repeat(depth) + 'StaticText "' + text + '"');
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || node.getAttribute('aria-hidden') === 'true'
        || !node.checkVisibility({ visibilityProperty: true })) return;
      const tag = node.tagName;
      const role = node.getAttribute('role') || (/^H[1-6]$/.test(tag) ? 'heading' : roles[tag]);
      const named = ['button', 'link', 'heading', 'option'].includes(role);
      const name = node.getAttribute('aria-label') || node.alt ||
        Array.from(node.labels || [], label => label.innerText).join(' ') || (named ? node.innerText : '');
      const value = role === 'textbox' ? node.value : '';
      if (role) lines.push('  '.repeat(depth) + role + (name ? ' "' + name + '"' : '') + (value ? ' = "' + value + '"' : ''));
      for (const child of node.childNodes) walk(child, role ? depth + 1 : depth);
    }
    if (document.body) walk(document.body, 1);
    return lines.join('\\n').slice(0, ${SNAPSHOT_LIMIT + 1});
  `);
  return text.length > SNAPSHOT_LIMIT ? `${text.slice(0, SNAPSHOT_LIMIT)}\n...[truncated]` : text;
}

async function findElement(params) {
  const selector = stringParam(params, 'selector');
  await selectTab(stringParam(params, 'page_id'));
  const { value } = await webdriver('FindElement', { using: 'css selector', value: selector });
  return value['element-6066-11e4-a52e-4f735466cecf'];
}

async function openPage(url) {
  const pageId = await newTab();
  try {
    await webdriver('Navigate', { url });
    return { page_id: pageId, ...await pageInfo() };
  } catch (err) {
    await closeTab(pageId).catch(() => {});
    throw err;
  }
}

const methods = {
  async ping() {
    if (marionette?.connected !== true) {
      throw new RpcError('BROWSER_UNAVAILABLE', 'Marionette disconnected');
    }
    return { ok: true };
  },
  async new_page(params) {
    const info = await openPage(httpUrl(params));
    try {
      return { ...info, snapshot: await snapshot() };
    } catch (err) {
      await closeTab(info.page_id).catch(() => {});
      throw err;
    }
  },
  async screenshot(params) {
    await selectTab(stringParam(params, 'page_id'));
    const { value } = await webdriver('TakeScreenshot', { full: Boolean(params.full_page) });
    if (Buffer.byteLength(value, 'base64') > SCREENSHOT_LIMIT) {
      throw new RpcError('ARTIFACT_TOO_LARGE', 'screenshot exceeds 8 MiB');
    }
    return { page_id: params.page_id, png_base64: value };
  },
  async click(params) {
    await webdriver('ElementClick', { id: await findElement(params) });
    return { page_id: params.page_id, ...await pageInfo() };
  },
  async type(params) {
    if (typeof params.text !== 'string') throw new RpcError('INVALID_PARAMS', 'text must be a string');
    const id = await findElement(params);
    if (params.clear) await webdriver('ElementClear', { id });
    await webdriver('ElementSendKeys', { id, text: params.text });
    return { page_id: params.page_id };
  },
  async snapshot(params) {
    await selectTab(stringParam(params, 'page_id'));
    const info = await pageInfo();
    return { page_id: params.page_id, url: info.url, title: info.title, snapshot: await snapshot() };
  },
  async scroll(params) {
    await selectTab(stringParam(params, 'page_id'));
    if (typeof params.selector === 'string' && params.selector !== '') {
      const ok = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(params.selector)});
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        return true;
      })()`);
      if (!ok) throw new RpcError('NOT_FOUND', `no element matches ${params.selector}`);
    } else {
      const amount = typeof params.amount === 'number' && Number.isFinite(params.amount) ? Math.max(1, Math.min(10000, Math.trunc(params.amount))) : 600;
      const dir = params.direction ?? 'down';
      const dx = dir === 'left' ? -amount : dir === 'right' ? amount : 0;
      const dy = dir === 'up' ? -amount : dir === 'down' ? amount : 0;
      await evaluate(`window.scrollBy(${dx}, ${dy})`);
    }
    const pos = await evaluate('return { scroll_x: Math.round(window.scrollX), scroll_y: Math.round(window.scrollY) }');
    return { page_id: params.page_id, scroll_x: pos.scroll_x, scroll_y: pos.scroll_y };
  },
  async wait_for(params) {
    await selectTab(stringParam(params, 'page_id'));
    const timeoutMs = typeof params.timeout_ms === 'number' && Number.isFinite(params.timeout_ms)
      ? Math.max(100, Math.min(30_000, Math.trunc(params.timeout_ms))) : 10_000;
    const selector = typeof params.selector === 'string' && params.selector !== '' ? params.selector : null;
    const state = params.state ?? 'visible';
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const ok = selector
        ? await evaluate(`const el = document.querySelector(${JSON.stringify(selector)});
            if (${JSON.stringify(state)} === 'detached') return !el;
            if (!el) return false;
            if (${JSON.stringify(state)} === 'attached') return true;
            const visible = typeof el.checkVisibility === 'function' ? el.checkVisibility({ visibilityProperty: true }) : el.offsetParent !== null;
            return ${JSON.stringify(state)} === 'hidden' ? !visible : visible;`)
        : await evaluate("return document.readyState === 'complete'");
      if (ok) return { page_id: params.page_id, matched: true };
      if (Date.now() >= deadline) throw new RpcError('TIMEOUT', selector ? `wait_for timed out for ${selector}` : 'wait_for timed out');
      await sleep(100);
    }
  },
  async press(params) {
    await selectTab(stringParam(params, 'page_id'));
    const key = stringParam(params, 'key');
    const keyMap = {
      Enter: '', Return: '', Tab: '', Escape: '',
      Backspace: '', Delete: '', Insert: '', Space: ' ',
      ArrowUp: '', ArrowDown: '', ArrowLeft: '', ArrowRight: '',
      PageUp: '', PageDown: '', End: '', Home: '',
      F1: '', F2: '', F3: '', F4: '',
      F5: '', F6: '', F7: '', F8: '',
      F9: '', F10: '', F11: '', F12: '',
    };
    const modMap = { Shift: '', Control: '', Alt: '', Meta: '' };
    const value = Object.hasOwn(keyMap, key) ? keyMap[key] : ([...key].length === 1 ? key : null);
    if (value === null) throw new RpcError('INVALID_PARAMS', `unsupported key ${key}`);
    const mods = [];
    if (params.modifiers !== undefined) {
      if (!Array.isArray(params.modifiers)) throw new RpcError('INVALID_PARAMS', 'modifiers must be an array');
      for (const m of params.modifiers) {
        if (typeof m !== 'string' || !Object.hasOwn(modMap, m)) throw new RpcError('INVALID_PARAMS', `invalid modifier ${m}`);
        mods.push(modMap[m]);
      }
    }
    if (typeof params.selector === 'string' && params.selector !== '') {
      await findElement(params);
      await evaluate(`const el = document.querySelector(${JSON.stringify(params.selector)}); if (el && typeof el.focus === 'function') { el.scrollIntoView({ block: 'center' }); el.focus(); }`);
    }
    const keyActions = [
      ...mods.map((m) => ({ type: 'keyDown', value: m })),
      { type: 'keyDown', value },
      { type: 'keyUp', value },
      ...[...mods].reverse().map((m) => ({ type: 'keyUp', value: m })),
    ];
    await webdriver('PerformActions', {
      actions: [{ type: 'key', id: 'keyboard', actions: keyActions }],
    });
    return { page_id: params.page_id, ...await pageInfo() };
  },
  async navigate(params) {
    await selectTab(stringParam(params, 'page_id'));
    const action = stringParam(params, 'action');
    if (action === 'reload') await webdriver('Refresh', {});
    else if (action === 'back') await webdriver('Back', {});
    else if (action === 'forward') await webdriver('Forward', {});
    else throw new RpcError('INVALID_PARAMS', `invalid action ${action}`);
    return { page_id: params.page_id, ...await pageInfo() };
  },
  async list_pages() {
    return { pages: await listTabs() };
  },
  async activate_page(params) {
    await selectTab(stringParam(params, 'page_id'));
    return { activated: true };
  },
  async close_page(params) {
    await closeTab(stringParam(params, 'page_id'));
    return { closed: true };
  },
};

function invoke(method, params) {
  if (method === 'ping') return methods[method](params);
  // 标签页和 chrome/content 上下文由整个 Marionette 会话共享。
  const result = queue.then(() => methods[method](params));
  queue = result.catch(() => {});
  return result;
}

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
    return { id, result: await Promise.race([invoke(method, params), timeout]) };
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

const [subcommand, flag] = process.argv.slice(2);
if (subcommand === '--service' || (subcommand === 'serve' && flag === '--service')) {
  serve().catch((err) => {
    console.error('bridge:', err);
    shutdown(1);
  });
} else if (subcommand === 'rpc') {
  forward(BRIDGE_SOCK);
} else if (subcommand === 'vnc') {
  forward(VNC_SOCK);
} else {
  console.error('usage: bridge.mjs serve --service | rpc | vnc');
  process.exit(2);
}
