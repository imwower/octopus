// 端到端烟测：起一个真实的 daemon（临时状态目录、没配 AI 提供商，不调用模型），写几条等待确认的示例请求，
// 在 node:vm 里用最小假 DOM 跑 apps/web 的脚本，经真实的 /login 和 cmd 入口走一遍登录、频道、待确认、规则、设置和登出。
// 只检查渲染出的 HTML 和调用结果，不是浏览器验收：布局、焦点、滚动没有验证。WebSocket 是假的，由测试决定何时连上、断开和推送；
// crypto 只有 getRandomValues，同经 http 访问局域网地址时的浏览器（不是安全上下文，没有 randomUUID）。
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../daemon/src/store.ts';
import { systemTypes } from '../daemon/src/events.ts';
import { createProject } from '../daemon/src/manage.ts';
import { openProviders } from '../daemon/src/ai-provider.ts';
import { paramsOf } from './pages/connectors.js';

const WEB = new URL('./', import.meta.url);
const MAIN = new URL('../daemon/src/main.ts', import.meta.url).pathname;
const ADMIN = new URL('../daemon/src/admin-cli.ts', import.meta.url).pathname;
const PASSWORD = 'smoke-test-password';

// 等待确认的请求：发起它的那一轮不在了（相当于 daemon 重启前发起的），approval.list 照样列出，可以同意、拒绝和保存规则。
function seed(db, nodeApproval, channelActivity, scheduleApprovals, seedApprovals, billingTarget) {
  const store = openStore(db);
  const now = Date.now();
  const at = min => new Date(now - min * 60000).toISOString();
  const channel = name => { createProject(store, name); return store.listChannels(name)[0]; };
  const acme = channel('acme-web'), billing = channel('billing');
  let n = 0;
  const ask = (ch, from, cmd, target, risk, say) => {
    n++;
    const chain = `seed-${n}`;
    const cause = store.insert({ project: ch.project, channel: ch.id, from: 'user:admin', to: `main.${ch.id}.local`, kind: 'message', body: say, status: 'done', request_id: null, chain_id: chain, hops: 0, created_at: at(20 - n), origin: 'user' });
    return store.insert({
      project: ch.project, channel: ch.id, from: `${from}.${ch.id}.local`, to: 'daemon', kind: 'call', status: 'done', request_id: chain, chain_id: chain, hops: 1, created_at: at(19 - n),
      cmd, target, state: 'waiting', body: JSON.stringify({ arguments: { host: target, n }, approval: { risk, reason: '会向外部接口发送请求', cause_id: cause.id } }),
    }).id;
  };
  const ids = seedApprovals ? [
    ask(acme, 'w1', 'http.post', 'shop', 'external', '给订单 1024 退款'),
    ask(acme, 'w2', 'http.post', 'shop', 'external', '订单 1025 也退了'),
    ask(acme, 'main', 'desktop.restart', null, 'interrupt', '重启 w1 的桌面'),
    ask(billing, 'w1', 'http.post', billingTarget, 'external', '作废发票 77'),
  ] : [];
  if (nodeApproval) {
    ids.push(store.insert({
      project: acme.project, channel: null, origin: 'node', from: 'main.acme-web.remote-peer', to: 'daemon', kind: 'call',
      status: 'done', request_id: 'remote-approval', chain_id: null, hops: 0, created_at: at(25),
      cmd: 'http.post', target: 'remote', state: 'waiting',
      body: JSON.stringify({ arguments: { host: 'remote' }, approval: { risk: 'external', reason: '会向外部接口发送请求', cause_id: null, source: { kind: 'peer', peer: 'remote-peer' } } }),
    }).id);
  }
  if (channelActivity) for (let i = 0; i < 46; i++) {
    store.insert({ project: acme.project, channel: acme.id, from: `w1.${acme.id}.local`, to: `main.${acme.id}.local`, kind: 'message', body: `Activity ${i}`, status: 'done', request_id: null, chain_id: null, hops: i < 21 ? 0 : 1, created_at: at(100 - i) });
  }
  if (scheduleApprovals) for (const [ch, name] of [[acme, '发布检查'], [acme, '待取消计划'], [billing, '账单检查']]) {
    const args = { name, trigger_kind: 'cron', cron_expr: '0 9 * * 1-5', prompt: '检查进度并汇报' };
    store.insert({ project: ch.project, channel: ch.id, from: `main.${ch.id}.local`, to: 'daemon', kind: 'call', status: 'done',
      request_id: `plan-${name}`, chain_id: null, hops: 0, created_at: at(3), cmd: 'schedule.create', target: 'local', state: 'waiting',
      body: JSON.stringify({ arguments: args, schedule_summary: { ...args, channel: ch.name, channel_id: ch.id }, approval: { risk: 'external', reason: '需要确认', cause_id: null } }),
    });
  }
  store.close();
  return ids;
}

// provider 给出时写进状态目录（同 pnpm provider import 的结果），只有配置和假密钥，不调用。
async function startDaemon(t, { provider, nodeApproval = false, channelActivity = false, scheduleApprovals = false, seedApprovals = true, billingTarget = 'shop', extraEnv = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-web-smoke-'));
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); });
    }
    rmSync(dir, { recursive: true, force: true });
  });
  // 所有冒烟实例都使用临时 CLI，避免启动探测读取本机的登录态。
  for (const [name, script] of Object.entries({
    claude: `case "$1" in --version) printf '2.1.0\\n';; *) printf '{"loggedIn":false}\\n'; exit 1;; esac`,
    codex: `case "$1" in --version) printf '0.99.1\\n';; *) exit 1;; esac`,
    agy: 'exit 1',
  })) writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const env = { ...process.env, OCTOPUS_STATE_DIR: dir, OCTOPUS_DB: join(dir, 'octopus.sqlite'), CODEX_HOME: join(dir, 'codex-home'), PORT: '0', OCTOPUS_HOST: '127.0.0.1', ...extraEnv, PATH: `${dir}:${extraEnv.PATH ?? process.env.PATH}` };
  assert.equal(spawnSync(process.execPath, [ADMIN, 'set-password'], { env, input: PASSWORD + '\n' }).status, 0);
  const ids = seed(env.OCTOPUS_DB, nodeApproval, channelActivity, scheduleApprovals, seedApprovals, billingTarget);
  if (provider) {
    const providers = openProviders(dir);
    providers.repository.save(provider);
    providers.keys.write(provider.id, 'fake-key-not-real');
  }
  child = spawn(process.execPath, [MAIN], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const base = await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { out += chunk; const m = /Octopus daemon (http:\/\/\S+)/.exec(out); if (m) resolve(m[1]); });
    child.stderr.on('data', chunk => { out += chunk; });
    child.once('exit', code => reject(new Error(`daemon 退出 ${code}：${out}`)));
  });
  // 另一个会话（如另一个浏览器 tab）直接调 cmd。
  const login = await fetch(base + '/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: 'admin', password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const other = async (name, args = {}) => {
    const response = await fetch(base + '/execute', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ name, arguments: args }) });
    assert.equal(response.status, 200, name);
    return (await response.json()).result;
  };
  return { base, ids, other, dir };
}

// apps/web 是同源 ES 模块：vm 里把每个模块包成一个函数，按 import 关系依次求值。只认本目录里的命名导入（import { a, b } from './x.js'）
// 和顶层的 export function / const / class，正好是 apps/web 的写法；各模块的顶层名字互不影响。
function bundle(entry, fakeRfb) {
  const exported = new Map(), out = [];
  const IMPORT = /^import \{([^}]+)\} from '([^']+)';$/gm;
  (function visit(url) {
    if (exported.has(url.href)) return;
    exported.set(url.href, null);
    const input = readFileSync(url, 'utf8');
    const src = fakeRfb ? input.replace("import('/vendor/novnc/core/rfb.js')", 'Promise.resolve({ default: FakeRfb })') : input;
    for (const m of src.matchAll(IMPORT)) {
      const dep = new URL(m[2], url);
      visit(dep);
      // 浏览器链接模块时导入不存在的名字会报错，这里同样拦下。
      const missing = m[1].split(',').map(s => s.trim().split(/\s+as\s+/)[0]).filter(n => n && !exported.get(dep.href).includes(n));
      assert.deepEqual(missing, [], `${url.pathname} 从 ${m[2]} 导入了不存在的名字`);
    }
    const names = [...src.matchAll(/^export (?:async )?(?:function|const|class) (\w+)/gm)].map(m => m[1]);
    exported.set(url.href, names);
    const body = src.replace(IMPORT, (_, list, path) => `const {${list.replace(/ as /g, ': ')}} = __m[${JSON.stringify(new URL(path, url).href)}];`).replace(/^export /gm, '');
    const probe = url.href === entry.href ? 'window.readProjects = () => ctx.P.projects;' : '';
    out.push(`__m[${JSON.stringify(url.href)}] = (() => {\n${body}\n${probe}\nreturn { ${names.join(', ')} };\n})();`);
  })(entry);
  return `const __m = {};\n${out.join('\n')}`;
}

function boot(base, { hash = '', search = '', lang = 'zh', cookie: session = '', intercept = (_cmd, response) => response, mock, fakeRfb = false, width = 1440, tlScroll = null, querySelector = null, bodyAppendChild = null, makeElement = null, makeRoot = null } = {}) {
  const source = bundle(new URL('app.js', WEB), fakeRfb);
  let cookie = session;
  const fields = { '#login-user': 'admin', '#login-pass': '', '#composer': '' };
  const root = makeRoot?.() ?? { innerHTML: '', on: {}, addEventListener(k, f) { this.on[k] = f; }, querySelectorAll: () => [] };
  const seen = { focused: null };
  const panelBody = { dataset: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 200 };
  let panelHtml = '';
  const rows = () => [...panelHtml.matchAll(/class="rec" data-id="(\d+)"/g)].map(([, id], index) => ({
    dataset: { id },
    getBoundingClientRect() {
      const top = index * 30 + (panelHtml.includes('tl-more') ? 30 : 0) - panelBody.scrollTop;
      return { top, bottom: top + 30 };
    },
  }));
  Object.assign(panelBody, {
    id: 'activity-body',
    getBoundingClientRect: () => ({ top: 0, bottom: panelBody.clientHeight }),
    querySelectorAll: rows,
    querySelector: selector => (selector === '.tl-more' ? (panelHtml.includes('tl-more') ? {} : null) : rows().find(row => selector === `.rec[data-id="${row.dataset.id}"]`)),
  });
  let htmlBefore = '';
  const panelNode = () => {
    if (root.innerHTML !== htmlBefore) {
      htmlBefore = root.innerHTML;
      const match = /id="activity-body"[^>]*data-channel="([^"]+)" data-tab="([^"]+)"(?: data-history-pages="([^"]+)" data-last-record="([^"]*)")?/.exec(htmlBefore);
      panelHtml = htmlBefore.split('id="activity-body"')[1] ?? '';
      if (!match) return null;
      Object.assign(panelBody, {
        dataset: { channel: match[1], tab: match[2], historyPages: match[3], lastRecord: match[4] }, scrollTop: 0,
        scrollHeight: (htmlBefore.match(/class="rec-line"/g) ?? []).length * 30 + (htmlBefore.includes('tl-more') ? 30 : 0),
      });
    }
    return panelHtml ? panelBody : null;
  };
  const pgList = { dataset: {}, scrollTop: 0 };
  let pgHtmlBefore = '';
  const pgListNode = () => {
    if (root.innerHTML !== pgHtmlBefore) {
      pgHtmlBefore = root.innerHTML;
      const modalHtml = pgHtmlBefore.split('modal-pg')[1] ?? '';
      const match = /<ul class="pg-items" data-pg-tab="([^"]+)">/.exec(modalHtml);
      if (!match) { pgList.dataset = {}; return null; }
      pgList.dataset = { pgTab: match[1] };
      pgList.scrollTop = 0;
    }
    return pgList.dataset.pgTab ? pgList : null;
  };
  const node = sel => ({ value: fields[sel], dataset: {}, focus() { seen.focused = sel; }, scrollIntoView() {}, closest: () => null, querySelectorAll: () => [], getBoundingClientRect: () => ({ top: 0, bottom: 0 }) });
  const problems = [];
  const sockets = [], frames = [];
  const docOn = {}, winOn = {}, hashWrites = [];
  const location = { hash, pathname: '/', search, protocol: 'http:', host: new URL(base).host };
  const drop = { cmd: null };
  const copied = [];
  let clipboardInput;
  const prefs = new Map([['octopus.lang', lang]]);
  const connections = [];
  const slot = () => {
    const vnc = fakeRfb && /data-vnc="([^"]+)" data-br-name="([^"]+)" data-scope="([^"]*)"/.exec(root.innerHTML);
    return vnc ? { dataset: { vnc: vnc[1], brName: vnc[2], scope: vnc[3] }, append() {} } : null;
  };
  const runbarLiveNode = () => {
    const re = /(<span class="runbar-live" id="runbar-live" translate="no">)([\s\S]*?)(<\/span>)/;
    if (!re.test(root.innerHTML)) return null;
    const decode = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    const encode = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    return {
      get textContent() {
        const m = re.exec(root.innerHTML);
        return m ? decode(m[2]) : '';
      },
      set textContent(value) {
        root.innerHTML = root.innerHTML.replace(re, (_, open, _old, close) => `${open}${encode(value)}${close}`);
      },
    };
  };
  const autoSlot = () => {
    const html = root.innerHTML;
    const match = /data-br-autostart="([^"]+)"/.exec(html);
    return match ? { dataset: { brAutostart: match[1] }, get isConnected() { return root.innerHTML === html; } } : null;
  };
  const context = {
    queueMicrotask,
    NodeFilter: { SHOW_TEXT: 4 },
    FakeRfb: class extends EventTarget {
      constructor(_holder, url) { super(); this.url = url; this.disconnected = false; assert.ok(connections.every(c => c.disconnected)); connections.push(this); }
      disconnect() { this.disconnected = true; }
    },
    document: {
      body: { dataset: {}, append(input) { clipboardInput = input; }, ...(bodyAppendChild ? { appendChild: bodyAppendChild } : {}) },
      createElement(tag) {
        const override = makeElement?.(tag);
        if (override) return override;
        const elListeners = {};
        return {
          tagName: String(tag || '').toUpperCase(),
          style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
          dataset: {},
          setAttribute() {},
          removeAttribute() {},
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener(t, f) { elListeners[t] = f; },
          removeEventListener() {},
          _listeners: elListeners,
          select() {},
          remove() { clipboardInput = undefined; },
        };
      },
      execCommand(command) { assert.equal(command, 'copy'); copied.push(clipboardInput.value); return true; },
      createTreeWalker: () => ({ currentNode: null, nextNode: () => false }),
      documentElement: (() => {
        const props = new Map();
        return { dataset: {}, lang: '', style: { setProperty: (k, v) => props.set(k, String(v)), removeProperty: k => props.delete(k), getPropertyValue: k => props.get(k) || '' } };
      })(), title: '', activeElement: null, visibilityState: 'visible',
      querySelector: s => (s === '#root' ? root : s === '#runbar-live' ? runbarLiveNode() : s === '#tl-scroll' ? (typeof tlScroll === 'function' ? tlScroll(root.innerHTML) : tlScroll) : s === '[data-vnc]' ? slot() : s === '[data-br-autostart]' ? autoSlot() : s === '.panel-body' && root.innerHTML.includes('id="activity-body"') ? panelNode() : s === '.modal-pg .pg-items, .app-wizard-list' ? pgListNode() : querySelector?.(s, root.innerHTML) ?? (s in fields || (/^#(?:side-(?:open|close)|prov-[\w-]+)$/.test(s) && root.innerHTML.includes(`id="${s.slice(1)}"`)) ? node(s) : null)), querySelectorAll: () => [], getElementById: () => null, addEventListener: (k, f) => { docOn[k] = f; },
    },
    navigator: { clipboard: { async writeText(text) { copied.push(text); } } },
    console: { log() {}, warn: (...a) => problems.push(a.join(' ')), error: (...a) => problems.push(a.map(String).join(' ')) },
    // 中文界面：i18n.apply 在 zh 下不改 DOM，假 DOM 不用实现 TreeWalker；三种语言的文案覆盖见 files.test.mjs。
    localStorage: { getItem: k => prefs.get(k) ?? null, setItem: (k, value) => prefs.set(k, value), removeItem: k => prefs.delete(k) },
    CSS: { escape: value => value.replace(/["\\]/g, '\\$&') },
    location,
    history: Object.fromEntries(['replaceState', 'pushState'].map(method => [method, (_state, _title, url) => { hashWrites.push(method); location.hash = url.startsWith('#') ? url : ''; }])),
    addEventListener: (k, f) => { winOn[k] = f; }, innerWidth: width, innerHeight: 900, requestAnimationFrame(callback) { frames.push(callback); setTimeout(() => frames.shift()?.(), 0); }, setInterval: () => 0, clearInterval() {}, setTimeout, clearTimeout, Intl, Date, Headers, URL, URLSearchParams,
    crypto: { getRandomValues: bytes => crypto.getRandomValues(bytes) },
    WebSocket: class { constructor() { this.readyState = 1; this.sent = []; sockets.push(this); } send(data) { this.sent.push(String(data)); } close() { this.readyState = 3; } },
    async fetch(path, init = {}) {
      const request = path === '/execute' ? JSON.parse(init.body) : null;
      const mocked = request && mock ? await mock(request.name, request.arguments) : undefined;
      if (mocked !== undefined) return mocked;
      const response = await fetch(base + path, { ...init, headers: { ...init.headers, cookie } });
      // 模拟 daemon 已处理、响应在路上丢了：这一次当成网络错误
      if (drop.cmd && String(init.body).includes(`"name":"${drop.cmd}"`)) { drop.cmd = null; throw new TypeError('Failed to fetch'); }
      const set = response.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return intercept(request?.name, response, request?.arguments, path);
    },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(readFileSync(new URL('i18n.js', WEB), 'utf8'), context);
  vm.runInContext(readFileSync(new URL('gen-ui.js', WEB), 'utf8'), context);
  vm.runInContext(readFileSync(new URL('capture.js', WEB), 'utf8'), context);
  vm.runInContext(readFileSync(new URL('copilot.js', WEB), 'utf8'), context);
  vm.runInContext(readFileSync(new URL('canvas.js', WEB), 'utf8'), context);
  vm.runInContext(source, context);
  const html = () => root.innerHTML;
  return {
    fields, html, problems, sockets, seen, root, drop, location, hashWrites, panelBody, pgList, copied, connections, win: context,
    get cookie() { return cookie; },
    hash(hash) { location.hash = hash; winOn.hashchange(); },
    socket: () => sockets.at(-1),
    async reconnect() {
      const count = sockets.length;
      sockets.at(-1).onclose();
      await this.until(() => sockets.length === count + 1, 'WebSocket 重连');
      sockets.at(-1).onopen();
    },
    frameMessage: (source, data, origin = 'null') => winOn.message?.({ source, data, origin }),
    push: frame => sockets.at(-1).onmessage({ data: JSON.stringify(frame) }),
    flushFrame: () => frames.splice(0).forEach(callback => callback()),
    outsideClick: () => docOn.click({ target: { closest: () => null } }),
    act: (act, dataset = {}, stopPropagation = () => {}) => root.on.click({ stopPropagation, target: { closest: s => (s === '[data-act]' ? { dataset: { act, ...dataset }, closest: () => ({}) } : null) } }),
    change: (id, value) => root.on.change({ target: { id, value } }),
    input: (dataset, value) => root.on.input({ target: { id: '', dataset, value } }),
    inputId: (id, value, dataset = {}) => root.on.input({ target: { id, dataset, value } }),
    check: (dataset, checked, id = '') => root.on.input({ target: { id, dataset, checked } }),
    escape: () => docOn.keydown({ key: 'Escape' }),
    scroll: target => root.on.scroll({ target }),
    async until(re, label) {
      for (let i = 0; i < 100; i++) { if (typeof re === 'function' ? re() : re.test(html())) return; await new Promise(r => setTimeout(r, 30)); }
      assert.fail(`等不到 ${label}：${html().slice(0, 400)}`);
    },
    async quiet() { await new Promise(r => setTimeout(r, 200)); },
  };
}

test('首屏与 WS 首连共用目录、配置、审批、Agent 和画布读取，仅补消息游标', { timeout: 30000 }, async t => {
  const { base } = await startDaemon(t);
  const requests = [];
  const b = boot(base, { intercept(name, response, args) {
    if (name) requests.push([name, args]);
    return response;
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(() => b.socket(), '首次 WS');
  b.socket().onopen();
  await b.until(() => requests.some(([name, args]) => name === 'channel.read' && args.after != null), '从游标增量补齐');
  await b.quiet();
  for (const cmd of ['project.list', 'channel.list', 'approval.list', 'rule.list', 'ui.version_list', 'agent.list']) {
    assert.equal(requests.filter(([name]) => name === cmd).length, 1, cmd);
  }
  assert.equal(requests.filter(([name]) => name === 'canvas.list').length, 2, '频道和项目固定画布各读取一次');
  assert.equal(requests.filter(([name]) => name === 'channel.read').length, 2, '首屏和一次增量游标');
  await b.reconnect();
  await b.until(() => requests.filter(([name]) => name === 'canvas.list').length === 4, '重连后补齐项目和频道画布');
  for (const cmd of ['project.list', 'channel.list', 'approval.list', 'rule.list', 'ui.version_list', 'agent.list']) {
    assert.equal(requests.filter(([name]) => name === cmd).length, 2, cmd);
  }
  assert.deepEqual(b.problems, []);
});

test('WS 首屏配置读取失败时首连补齐完整快照', { timeout: 30000 }, async t => {
  const { base } = await startDaemon(t);
  let versions = 0, directories = 0;
  const b = boot(base, { intercept(name, response) {
    if (name === 'project.list') directories++;
    if (name === 'ui.version_list' && ++versions === 1) return Response.json({}, { status: 503 });
    return response;
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(() => b.socket(), '首次 WS');
  b.socket().onopen();
  await b.until(() => versions === 2, '配置全量补齐');
  assert.equal(directories, 2);
  assert.deepEqual(b.problems, []);
});

test('WS 仅即时刷新当前动态页签，隐藏资源在再次打开时补拉', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t, { channelActivity: true });
  const ch = (await other('channel.list')).channels.find(c => c.project === 'acme-web').id;
  const reads = new Map();
  const b = boot(base, { hash: `#channel/${ch}`, intercept(name, response) {
    reads.set(name, (reads.get(name) ?? 0) + 1);
    return response;
  } });
  const count = name => reads.get(name) ?? 0;
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(() => b.socket() && b.html().includes('id="composer"'), '频道');
  b.act('panel');
  b.act('activity-tab', { tab: 'assets' });
  await b.until(() => count('asset.list') > 0, '资源已读');
  b.act('activity-tab', { tab: 'records' });
  await b.until(() => b.html().includes('data-history-pages="1"'), '记录已读');
  await b.quiet();
  const assets = count('asset.list'), history = count('history.search'), conns = count('conn.list');
  b.push({ type: 'message', message: { id: 900001, channel: ch, kind: 'message', from: 'daemon', to: 'channel', hops: 0, origin: 'chat', body: '合并后的可见推送', created_at: new Date().toISOString() } });
  b.push({ type: 'conn', channel: ch });
  await b.until(() => count('history.search') > history, '扫描当前记录');
  await b.quiet();
  assert.equal(count('asset.list'), assets);
  assert.equal(count('conn.list'), conns);
  assert.match(b.html(), /合并后的可见推送/);
  b.act('activity-tab', { tab: 'assets' });
  await b.until(() => count('asset.list') === assets + 1, '切回资源补拉一次');
  b.act('activity-tab', { tab: 'status' });
  await b.until(() => count('conn.list') === conns + 1, '切回连接补拉一次');
  assert.deepEqual(b.problems, []);
});

test('UI 输入上屏同步且 ui.state 合并，IME 中文草稿不丢失', { timeout: 30000 }, async t => {
  const { base } = await startDaemon(t);
  const b = boot(base);
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(() => b.socket() && b.html().includes('id="composer"'), '频道');
  b.socket().onopen();
  await b.quiet();
  const socket = b.socket();
  const states = () => socket.sent.map(s => JSON.parse(s)).filter(frame => frame.type === 'ui.state');
  const start = states().length;
  const composer = { id: 'composer', value: '', isConnected: true, style: {}, scrollHeight: 40 };
  b.root.on.compositionstart({ target: composer });
  for (const value of ['n', 'ni', 'nih', 'nihao']) {
    composer.value = value;
    b.root.on.input({ target: composer, isComposing: true });
  }
  composer.value = '你好';
  b.root.on.compositionend({ type: 'compositionend', target: composer });
  assert.equal(states().length, start);
  b.act('panel');
  assert.match(b.html(), /id="composer"[^>]*>你好<\/textarea>/);
  await b.until(() => states().length >= start + 1, '一次防抖发送');
  assert.equal(states().length, start + 1);
  assert.deepEqual(b.problems, []);
});

test('三态小窗：聚焦输入框后最小化，焦点落在章鱼按钮而非 body，展开后回到最小化按钮', () => {
  // 最小化/展开会切换章鱼 FAB 与小窗顶栏：聚焦 #copilot-composer 后点击最小化，焦点必须落在章鱼展开按钮而非 body
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(readFileSync(new URL('copilot.js', WEB), 'utf8'), ctx);
  let dockEl = null;
  const handlers = {};
  const doc = { documentElement: { lang: 'zh' }, activeElement: null };
  doc.body = { appendChild: el => { dockEl = el; } };
  const mkEl = () => ({
    dataset: {}, style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, removeEventListener() {},
  });
  const focusable = el => Object.assign(el, { focus: () => { doc.activeElement = el; } });
  const composer = focusable(mkEl());
  composer.id = 'copilot-composer';
  const collapsible = Object.assign(mkEl(), { contains: x => x === composer });
  const fabBadgeCls = new Set(['is-hidden']);
  const fabBadge = Object.assign(mkEl(), {
    textContent: '',
    classList: {
      add(c) { fabBadgeCls.add(c); },
      remove(c) { fabBadgeCls.delete(c); },
      toggle(c, f) { if (f) fabBadgeCls.add(c); else fabBadgeCls.delete(c); },
      contains(c) { return fabBadgeCls.has(c); },
    },
  });
  const fabBtn = focusable(mkEl());
  fabBtn.dataset.dockAct = 'restore';
  fabBtn.label = '展开对话';
  fabBtn.querySelector = s => (s === '.copilot-fab-badge' ? fabBadge : null);
  fabBtn.closest = s => (s === '.copilot-fab' || s.includes('data-dock-act') ? fabBtn : null);
  let headBtns = [];
  const head = mkEl();
  const draftBox = mkEl();
  const bodyBox = mkEl();
  const attBox = mkEl();
  const runbarBox = mkEl();
  let headTitle = '';
  Object.defineProperty(head, 'innerHTML', {
    get: () => headTitle,
    set(html) {
      headTitle = String(html);
      if (headBtns.includes(doc.activeElement)) doc.activeElement = doc.body;
      headBtns = [...html.matchAll(/data-dock-act="(\w+)" aria-label="([^"]+)"/g)].map(([, act, label]) => {
        const b = focusable(mkEl());
        b.dataset.dockAct = act;
        b.label = label;
        b.closest = () => b;
        return b;
      });
    },
  });
  head.contains = x => headBtns.includes(x);
  head.querySelector = s => headBtns.find(b => s === `[data-dock-act="${b.dataset.dockAct}"]`) || null;
  const dockStyles = new Map();
  doc.createElement = () => {
    const el = mkEl();
    el.style = {
      setProperty(k, v) { dockStyles.set(k, String(v)); },
      removeProperty(k) { dockStyles.delete(k); },
      getPropertyValue(k) { return dockStyles.get(k) || ''; },
    };
    el.getBoundingClientRect = () => {
      const min = String(el.className || '').includes('is-minimized');
      const w = min ? 52 : (Number.parseFloat(dockStyles.get('--dock-w')) || 360);
      const h = min ? 52 : (Number.parseFloat(dockStyles.get('--dock-h')) || 460);
      const left = String(el.className || '').includes('is-custom-pos') ? Number.parseFloat(dockStyles.get('--dock-x')) : (1400 - 16 - w);
      const top = String(el.className || '').includes('is-custom-pos') ? Number.parseFloat(dockStyles.get('--dock-y')) : (900 - 16 - h);
      return { left, top, width: w, height: h };
    };
    el.addEventListener = (t, fn) => { handlers[t] = fn; };
    el.querySelector = s => ({
      '.copilot-dock-head': head,
      '.copilot-dock-draft': draftBox,
      '.copilot-dock-body': bodyBox,
      '.copilot-dock-attachments': attBox,
      '.copilot-dock-runbar': runbarBox,
      '.copilot-dock-collapsible': collapsible,
      '#copilot-composer': composer,
      '.copilot-fab': fabBtn,
      '.copilot-fab-badge': fabBadge,
    })[s] || null;
    return el;
  };
  const dockActions = [];
  const dock = ctx.window.OCTO_COPILOT.createCopilotDock({
    doc,
    win: { innerWidth: 1400, innerHeight: 900, addEventListener() {} },
    onAction: (act, _e, payload) => dockActions.push([act, payload]),
  });
  dock.update({
    mode: 'dock',
    channelName: 'default',
    uiDraft: { id: 'd1', title: '深海主题' },
    runbarHtml: '<div class="runbar is-dock"><div class="runbar-detail"><span class="runbar-indicator is-running"></span><span class="runbar-note">处理中</span></div><div class="runbar-actions"><button data-act="run-shot"></button><button data-act="run-pause"></button></div></div>',
    pendingAttachmentsHtml: '<div class="attachment-draft"><button data-act="asset-preview" data-kind="image" data-url="/assets/1"></button></div>',
    messages: [
      { id: 'm1', origin: 'user', timeText: '14:10', body: 'hi' },
      { id: 'm2', origin: 'agent', created_at: '2026-12-06T06:11:00.000Z', body: 'hello' },
    ],
  });
  assert.match(head.innerHTML, /class="copilot-dock-title"[^>]*># default<\/span>/);
  assert.match(draftBox.innerHTML, /<span class="tag">草稿<\/span>/);
  assert.match(draftBox.innerHTML, /data-act="ui-version-publish"[^>]*>发布<\/button>/);
  assert.match(draftBox.innerHTML, /data-act="ui-version-discard"[^>]*>撤回<\/button>/);
  assert.match(runbarBox.innerHTML, /class="runbar is-dock"/);
  assert.match(attBox.innerHTML, /class="attachment-draft"/);
  assert.match(bodyBox.innerHTML, /<div class="copilot-msg-row is-me" data-msg-key="m1"><span class="copilot-msg-time" translate="no">14:10<\/span>/);
  assert.match(bodyBox.innerHTML, /<div class="copilot-msg-row" data-msg-key="m2"><span class="copilot-msg-time" translate="no">\d{2}:\d{2}<\/span>/);
  const dockRectBeforeMin = dockEl.getBoundingClientRect();
  const minBtn = () => head.querySelector('[data-dock-act="minimize"]');
  const clickMin = ({ focusButton = true } = {}) => {
    const b = minBtn();
    if (focusButton) b.focus();
    handlers.click({ target: b });
  };
  composer.focus();
  clickMin();
  assert.ok(dockEl, '小窗应已挂载');
  const fabRectAfterMin = dockEl.getBoundingClientRect();
  assert.equal(Math.round(fabRectAfterMin.left + fabRectAfterMin.width), Math.round(dockRectBeforeMin.left + dockRectBeforeMin.width), '最小化后章鱼圆球应锚定原小窗右上角（右缘对齐）');
  assert.equal(Math.round(fabRectAfterMin.top), Math.round(dockRectBeforeMin.top), '最小化后章鱼圆球应锚定原小窗右上角（顶缘对齐）');
  assert.notEqual(doc.activeElement, doc.body, '最小化后焦点不应落到 body');
  assert.equal(doc.activeElement, fabBtn, '最小化后焦点应落在章鱼展开按钮');
  assert.equal(fabBtn.label, '展开对话');
  // 最小化期间外部单一数据源更新未读数；模拟鼠标 pointerdown -> pointerup -> click（位移 < 4px）不抢占 pointerCapture，准确还原小窗且不静默清零未读数
  dock.update({ unreadCount: 2 });
  assert.equal(fabBadge.classList.contains('is-hidden'), false);
  assert.equal(fabBadge.textContent, '2');
  let capturedCount = 0;
  dockEl.setPointerCapture = () => { capturedCount += 1; };
  dockEl.releasePointerCapture = () => {};
  handlers.pointerdown({ target: fabBtn, currentTarget: dockEl, button: 0, pointerId: 1, clientX: 1340, clientY: 440 });
  assert.equal(capturedCount, 0, '最小化章鱼按钮 pointerdown 不应立即抢占 setPointerCapture');
  handlers.pointermove({ pointerId: 1, clientX: 1342, clientY: 441 });
  assert.equal(capturedCount, 0, '位移未超过 4px 阈值不应触发 setPointerCapture');
  handlers.pointerup({ pointerId: 1, clientX: 1342, clientY: 441 });
  fabBtn.focus();
  handlers.click({ target: fabBtn });
  assert.equal(dock.getState().mode, 'dock', '位移 < 4px 的鼠标点击应还原小窗');
  const restoredDockRect = dockEl.getBoundingClientRect();
  assert.equal(Math.round(restoredDockRect.left + restoredDockRect.width), Math.round(fabRectAfterMin.left + fabRectAfterMin.width), '还原小窗右缘应对齐章鱼圆球右上角');
  assert.equal(Math.round(restoredDockRect.top), Math.round(fabRectAfterMin.top), '还原小窗顶缘应对齐章鱼圆球右上角');
  assert.equal(dock.getState().unreadCount, 2, '模式切换不应静默清零未读数');
  dock.update({ unreadCount: 0 });
  assert.equal(fabBadge.classList.contains('is-hidden'), true);
  assert.equal(dock.getState().unreadCount, 0);
  assert.equal(doc.activeElement, minBtn(), '展开后焦点应落在最小化按钮');
  assert.equal(minBtn().label, '最小化');
  // 拖动超过 4px 时才捕获指针，松手后的 click 被抑制不误还原
  clickMin();
  handlers.pointerdown({ target: fabBtn, currentTarget: dockEl, button: 0, pointerId: 2, clientX: 1340, clientY: 440 });
  handlers.pointermove({ pointerId: 2, clientX: 1320, clientY: 420 });
  assert.equal(capturedCount, 1, '位移超过 4px 后应进入拖动并捕获指针');
  handlers.pointerup({ pointerId: 2, clientX: 1320, clientY: 420 });
  handlers.click({ target: fabBtn });
  assert.equal(dock.getState().mode, 'minimized', '拖动松手后的 click 不应误还原小窗');
  dock.setMode('dock');
  // 点击不聚焦按钮的浏览器：焦点仍在被折叠的输入框，同样交给章鱼按钮
  composer.focus();
  clickMin({ focusButton: false });
  assert.equal(doc.activeElement, fabBtn);
  // 焦点不在小窗内时重绘不抢焦
  doc.activeElement = doc.body;
  dock.update({ runState: 'running' });
  assert.equal(doc.activeElement, doc.body);
});

test('界面：刷新恢复地址，导航写入历史', { timeout: 60000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const channel = channels.find(c => c.project === 'billing');
  const id = encodeURIComponent(channel.id);
  const b = boot(base);
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="composer"/, '默认频道');
  assert.equal(b.hashWrites[0], 'replaceState');
  const routes = [
    ['open', { id: channel.id }, `#channel/${id}`, new RegExp(`id="tab-${channel.id}" aria-selected="true"`)],
    ['go', { view: 'approvals', tab: 'pending' }, '#approvals', /aria-selected="true" data-act="appr-tab" data-v="pending"/],
    ['appr-tab', { v: 'rules' }, '#rules', /aria-selected="true" data-act="appr-tab" data-v="rules"/],
    ['go', { view: 'settings', set: 'apps' }, '#apps', /<h1>应用<\/h1>/],
    ['go', { view: 'project-settings', pid: 'billing' }, '#project-settings/billing/ch', /billing<\/span> · 管理/],
    ['ps-tab', { v: 'role' }, '#project-settings/billing/role', /aria-selected="true" data-act="ps-tab" data-v="role"/],
  ];
  for (const [act, ds, hash, pattern] of routes) {
    b.act(act, ds);
    assert.equal(b.location.hash, hash);
    assert.equal(b.hashWrites.at(-1), 'pushState');
    const reload = boot(base, { hash, cookie: b.cookie });
    await reload.until(pattern, hash);
    assert.equal(reload.location.hash, hash);
    assert.deepEqual(reload.hashWrites, []);
  }
  const count = b.hashWrites.length;
  b.hash('#rules');
  assert.match(b.html(), /aria-selected="true" data-act="appr-tab" data-v="rules"/);
  b.act('appr-tab', { v: 'rules' });
  assert.equal(b.hashWrites.length, count);
});

test('计划仅管理和审批：两页共用决定状态，运行和删除接入真实 cmd', { timeout: 30000 }, async t => {
  const { base, other, dir } = await startDaemon(t, { scheduleApprovals: true });
  let scrollView = { top: 60, bottom: 660 };
  let scrolledIntoView = null;
  const pageScroll = { scrollTop: 0, getBoundingClientRect: () => scrollView };
  const b = boot(base, {
    hash: '#schedules/acme-web',
    querySelector(sel, html) {
      if (sel === '.main .scroll:not(#tl-scroll)') return pageScroll;
      const match = /^\.schedule-run-toggle\[data-key="([^"]+)"\]$/.exec(sel);
      if (!match || !html.includes(`data-key="${match[1]}"`)) return null;
      const runEl = {
        closest: s => (s === '.scroll' ? pageScroll : null),
        getBoundingClientRect: () => ({ top: 320 - pageScroll.scrollTop, bottom: 440 - pageScroll.scrollTop }),
      };
      return {
        dataset: { key: match[1] },
        closest: s => (s === '.schedule-run' ? runEl : s === '.scroll' ? pageScroll : null),
        getBoundingClientRect: () => ({ top: 416 - pageScroll.scrollTop, bottom: 440 - pageScroll.scrollTop }),
        scrollIntoView(opts) { scrolledIntoView = opts; },
      };
    },
  });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/schedule-approvals[^]*发布检查[^]*检查进度并汇报[^]*批准[^]*拒绝[^]*在频道里请 Agent 创建计划/, '当前项目待审批和计划空态');
  assert.equal(b.location.hash, '#schedules/acme-web');
  assert.match(b.html(), /data-view="approvals"[^>]*>[^]*审批[^]*data-view="schedules"[^]*data-view="project-settings"/);
  assert.doesNotMatch(b.html(), /schedule-new|schedule-edit|schedule-save|账单检查|class="count[^"]*">0</);
  const { approvals } = await other('approval.list');
  const approve = approvals.find(a => a.schedule_summary?.name === '发布检查');
  const reject = approvals.find(a => a.schedule_summary?.name === '待取消计划');
  b.act('appr-once', { id: String(approve.id) });
  await b.until(/^(?![^]*发布检查)[^]*待取消计划/, '批准后移除对应卡片');
  b.act('schedule-reject', { id: String(reject.id) });
  await b.until(/^(?![^]*schedule-approvals)[^]*在频道里请 Agent 创建计划/, '处理完隐藏计划审批区');
  b.act('go', { view: 'approvals' });
  await b.until(/<h1>审批<\/h1>[^]*账单检查/, '审批页同步，其他项目请求仍在');
  assert.doesNotMatch(b.html(), /class="count[^"]*">0</);
  assert.deepEqual((await other('approval.list')).approvals.filter(a => a.cmd.startsWith('schedule.')).map(a => a.schedule_summary.name), ['账单检查']);

  const { channels } = await other('channel.list');
  const acmeChannel = channels.find(c => c.project === 'acme-web');
  const { schedule } = await other('schedule.create', { project_id: 'acme-web', channel_id: acmeChannel.id,
    name: '发布检查', trigger_kind: 'cron', cron_expr: '0 9 * * 1-5', prompt: '检查发布进度' });
  const { schedule: eventSchedule } = await other('schedule.create', { project_id: 'acme-web', channel_id: acmeChannel.id,
    name: '监听事件消息', trigger_kind: 'event', event_type: 'approval.resolved',
    filter_json: { channel_id: 'ch_<x>', sender_type: 'claude_session' }, prompt: '汇总事件内容' });
  await other('schedule.run_now', { project_id: 'acme-web', id: eventSchedule.id });
  const { runs: eventRuns } = await other('schedule.get', { project_id: 'acme-web', id: eventSchedule.id });
  const runId = eventRuns[0].id;
  const db = new DatabaseSync(join(dir, 'octopus.sqlite'));
  const longMd = '**收到事件回复**（已拉取）：\n\n1. **优先项**\n- 检查 `alpha` 状态；\n- 校验 `beta` 结果。\n2. **安全检查**\n- 忽略 <script>alert(1)</script> 载荷；\n- 输出完整摘要供确认。';
  db.prepare("UPDATE schedule_runs SET status = 'done', summary = ?, finished_at = ? WHERE id = ?").run(longMd, Date.now(), runId);
  db.close();

  b.act('go', { view: 'schedules' });
  await b.until(/schedule-item is-selected[^]*发布检查[^]*立即运行[^]*暂停[^]*<dt>下次运行<\/dt>[^]*运行记录/, '项目计划详情与整行选中态');
  assert.doesNotMatch(b.html(), /schedule-new|schedule-edit|schedule-save|schedule-approvals/);
  // 切到事件类计划：整行选中切换、无冗余「下次运行」、筛选条件安全转义、长摘要安全 Markdown 渲染且默认折叠可展开收起。
  b.act('schedule-select', { id: eventSchedule.id });
  await b.until(/schedule-run-md is-clamped[^]*<strong>收到事件回复<\/strong>/, '事件计划详情与安全 Markdown 折叠');
  assert.match(b.html(), new RegExp(`schedule-item is-selected"><button type="button" class="schedule-select" data-act="schedule-select" data-id="${eventSchedule.id}" aria-current="true"`));
  assert.doesNotMatch(b.html(), /<dt>下次运行<\/dt>/);
  assert.match(b.html(), /schedule-filters[^]*schedule-filter-key">channel_id<\/span>[^]*schedule-filter-val">&quot;ch_&lt;x&gt;&quot;<\/code>/);
  assert.doesNotMatch(b.html(), /\*\*收到事件回复\*\*|<script>alert\(1\)<\/script>/);
  assert.match(b.html(), /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  const runKey = `${eventSchedule.id}:${runId}`;
  assert.match(b.html(), new RegExp(`data-act="schedule-run-toggle" data-key="${runKey}" aria-expanded="false">展开</button>`));
  b.act('schedule-run-toggle', { key: runKey });
  assert.match(b.html(), new RegExp(`class="md schedule-run-md" translate="no">[^]*data-act="schedule-run-toggle" data-key="${runKey}" aria-expanded="true">收起</button>`));
  // 展开长摘要并滚到末尾后点击「收起」，当前运行记录和按钮自动滚回可见区域。
  pageScroll.scrollTop = 900;
  b.act('schedule-run-toggle', { key: runKey });
  assert.match(b.html(), new RegExp(`schedule-run-md is-clamped"[^]*data-key="${runKey}" aria-expanded="false">展开</button>`));
  assert.equal(pageScroll.scrollTop, 248);
  // 运行记录和按钮本就在视口内时，收起不误跳滚动位置。
  b.act('schedule-run-toggle', { key: runKey });
  pageScroll.scrollTop = 200;
  b.act('schedule-run-toggle', { key: runKey });
  assert.equal(pageScroll.scrollTop, 200);
  // 无真实布局测量的环境退化到 scrollIntoView({ block: 'nearest' }) 且不报错。
  b.act('schedule-run-toggle', { key: runKey });
  scrollView = { top: 0, bottom: 0 };
  b.act('schedule-run-toggle', { key: runKey });
  assert.equal(scrolledIntoView?.block, 'nearest');
  scrollView = { top: 60, bottom: 660 };

  b.act('schedule-select', { id: schedule.id });
  await b.until(/schedule-item is-selected[^]*发布检查[^]*<dt>下次运行<\/dt>[^]*检查发布进度/, '切回定时计划并显示下次运行');
  b.act('schedule-toggle', { id: schedule.id, v: 'false' });
  await b.until(/data-v="true" data-ai-human-only="true">启用<\/button>/, '暂停后可启用');
  assert.equal((await other('schedule.get', { project_id: 'acme-web', id: schedule.id })).schedule.enabled, false);
  b.act('schedule-toggle', { id: schedule.id, v: 'true' });
  await b.until(/data-v="false" data-ai-human-only="true">暂停<\/button>/, '重新启用');
  b.act('schedule-run', { id: schedule.id });
  await b.until(/运行记录[^]*运行中/, '立即运行写入历史');
  b.act('schedule-delete', { id: schedule.id });
  assert.match(b.html(), /删除 发布检查？/);
  b.act('schedule-delete-ok');
  await b.until(/^(?![^]*发布检查)[^]*监听事件消息/, '删除定时计划后保留事件计划');
  b.act('schedule-delete', { id: eventSchedule.id });
  assert.match(b.html(), /删除 监听事件消息？/);
  b.act('schedule-delete-ok');
  await b.until(/还没有计划/, '删除全部后回到空态');
  assert.deepEqual(b.problems, []);
});

test('桌面主导航：跨页保留收起状态并迁移焦点', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const b = boot(base);
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="composer"/, '默认频道');
  const channel = /^#channel\//.test(b.location.hash) ? b.location.hash : `#channel/${encodeURIComponent(channels[0].id)}`;
  assert.match(b.html(), /class="brand"[^]*id="side-close"[^>]*aria-expanded="true"/);
  b.act('side');
  assert.equal(b.seen.focused, '#side-open');
  assert.match(b.html(), /class="app[^"]* side-off"[^]*class="topbar[^"]*"[^]*id="side-open"[^]*class="tabs"/);
  for (const route of ['#approvals', '#config', '#connectors', '#project', `#project-settings/${channels[0].project}/app`]) {
    b.hash(route);
    assert.match(b.html(), /class="app[^"]* side-off"/);
    assert.match(b.html(), /class="head(?: side-head)?"><button[^>]*id="side-open"[^>]*aria-expanded="false"/);
    assert.doesNotMatch(b.html(), /id="side-open"[^>]*title=/);
  }
  b.hash('#browsers');
  assert.match(b.html(), /class="br-window\b/);
  b.act('br-overlay-close');
  b.act('side');
  assert.equal(b.seen.focused, '#side-close');
  assert.doesNotMatch(b.html(), /class="app[^"]* side-off"|id="side-open"/);
  b.act('side');
  b.hash(channel);
  assert.match(b.html(), /class="topbar[^"]*"[^]*id="side-open"[^]*class="tabs"/);
  b.act('side');
  assert.equal(b.seen.focused, '#side-close');
});

function assertGroupedModels(html, id, label, ref, model) {
  const select = [...html.matchAll(/<select\b[^>]*>([^]*?)<\/select>/g)].find(([markup]) => markup.includes(`id="${id}"`))?.[1];
  assert.ok(select, id);
  const group = [...select.matchAll(/<optgroup label="([^"]+)"[^>]*>([^]*?)<\/optgroup>/g)].find(([, name]) => name === label)?.[2];
  assert.ok(group, `${id}: ${label}`);
  assert.ok([...group.matchAll(/<option value="([^"]+)"[^>]*>([^<]+)<\/option>/g)].some(([, value, text]) => value === ref && text === model), `${id}: ${ref}`);
  return select;
}

test('频道状态栏：角色强度、活动推送、暂停恢复和急停', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t, { seedApprovals: false, provider: {
    id: 'zhipu', name: 'Zhipu', runtime: 'claude', api: 'anthropic', auth: 'api_key', base_url: 'https://api.example.invalid',
    models: ['glm-4.6', 'glm-4.5-air'], default_model: 'glm-4.6', status: 'unchecked', checked_at: null, error: null,
  } });
  const { channels } = await other('channel.list', {});
  const channel = channels.find(c => c.project === 'acme-web').id;
  const alternate = channels.find(c => c.project === 'billing').id;
  await other('role.update', { role: 'main', effort: 'low' });
  await other('role.update', { project: 'acme-web', role: 'main', effort: 'medium' });
  await other('role.update', { project: 'acme-web', role: 'main', model: 'zhipu/glm-4.5-air' });
  await other('role.update', { project: 'acme-web', role: 'worker', models: ['zhipu/glm-4.5-air'] });
  const interruptCalls = [];
  const b = boot(base, { intercept: (name, response, args) => {
    if (name === 'agent.interrupt') interruptCalls.push(args);
    return response;
  } });
  const scrim = { dataset: { act: 'scrim' }, closest: s => s === '[data-act]' ? scrim : null };
  const clickScrim = () => b.root.on.click({ target: scrim });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/runbar-note">空闲<\/span>/, '运行栏空闲');
  assert.doesNotMatch(b.html(), /runbar-config|runbar-model|data-view="channel-settings"/);
  assert.match(b.html(), /id="run-model" data-act="run-model" aria-label="频道设置"/);
  assert.match(b.html(), /id="run-emergency" data-act="run-emergency" aria-label="紧急急停" disabled><svg/);
  b.act('run-model');
  await b.until(/class="modal modal-md modal-fixed"[^]*频道设置[^]*继承项目（glm-4\.5-air · Zhipu）[^]*思考强度/, '频道设置弹窗');
  assert.doesNotMatch(b.html(), /data-role="chat"|ps-model-chat|<h3>chat<\/h3>|data-ps-models-mode/);
  assert.match(b.html(), /aria-selected="true" data-act="cs-tab" data-v="role"/);
  assert.match(b.html(), /id="ps-prompt-toggle-main"[^>]*aria-expanded="false"/);
  assert.match(b.html(), /id="ps-duty-main" hidden>/);
  assert.match(b.html(), /id="ps-model-main"[^>]*><option value="" selected>继承项目（glm-4\.5-air · Zhipu）<\/option>/);
  assert.match(b.html(), /id="ps-effort-main"[^>]*><option value="" selected>继承项目（中）<\/option>/);
  assert.match(b.html(), /data-act="cs-save" disabled>保存/);
  // 仅展开/收起折叠面板不弄脏草稿，点遮罩仍可关闭
  b.act('ps-prompt-toggle', { role: 'main' });
  assert.match(b.html(), /id="ps-prompt-toggle-main"[^>]*aria-expanded="true"/);
  b.act('ps-models-toggle');
  assert.match(b.html(), /id="ps-models-pool-worker"/);
  clickScrim();
  assert.doesNotMatch(b.html(), /id="m-title"/);
  assert.equal((await other('role.get', { project: 'acme-web', channel })).roles.main.model.configured, null);
  b.act('run-model');
  const select = assertGroupedModels(b.html(), 'ps-model-main', 'Zhipu', 'zhipu/glm-4.6', 'glm-4.6');
  assert.match(select, /^<option value="" selected>继承项目（glm-4\.5-air · Zhipu）<\/option>/);
  b.input({ psModel: 'main' }, 'zhipu/glm-4.6');
  b.input({ psEffort: 'main' }, 'high');
  assert.doesNotMatch(b.html(), /data-act="ps-(?:model|effort|models)-save"/);
  assert.equal((await other('role.get', { project: 'acme-web', channel })).roles.main.effort.configured, null);
  b.act('cs-save');
  await b.until(/^(?![\s\S]*id="m-title")/, '模型配置保存并关闭弹窗');
  const { roles } = await other('role.get', { project: 'acme-web', channel });
  assert.equal(roles.main.model.configured, 'zhipu/glm-4.6');
  assert.equal(roles.main.effort.configured, 'high');
  b.act('run-model');
  await b.until(/modal-md modal-fixed[^]*频道覆盖/, '弹窗刷新频道覆盖');
  // 即使当前层已覆盖，第一项仍显示实际解析后的上层继承值
  assert.match(b.html(), /id="ps-model-main"[^>]*><option value="" >继承项目（glm-4\.5-air · Zhipu）<\/option>/);
  assert.match(b.html(), /id="ps-effort-main"[^>]*><option value="" >继承项目（中）<\/option>/);
  b.input({ psEffort: 'main' }, '');
  clickScrim();
  assert.match(b.html(), /id="m-title"/);
  b.input({ psModel: 'main' }, '');
  b.act('ps-models-toggle');
  assert.match(b.html(), /data-ps-models="zhipu\/glm-4\.5-air" checked disabled/);
  b.check({ psModels: 'zhipu/glm-4.6' }, true);
  b.act('cs-save');
  await b.until(/^(?![\s\S]*id="m-title")/, '模型配置保存并关闭弹窗');
  const locked = (await other('role.get', { project: 'acme-web', channel })).roles;
  assert.equal(locked.main.effort.configured, null);
  assert.equal(locked.main.effort.effective, 'medium');
  assert.equal(locked.main.model.configured, null);
  assert.equal(locked.main.model.effective, 'zhipu/glm-4.5-air');
  assert.deepEqual(locked.worker.models.configured, ['zhipu/glm-4.6', 'zhipu/glm-4.5-air']);
  b.act('run-model');
  await b.until(/data-act="ps-inherit" data-role="worker" data-f="models"/, 'worker 模型频道覆盖重置按钮');
  b.act('ps-inherit', { role: 'worker', f: 'models' });
  b.act('cs-save');
  await b.until(/^(?![\s\S]*id="m-title")/, 'worker 模型恢复默认');
  assert.equal((await other('role.get', { project: 'acme-web', channel })).roles.worker.models.configured, null);
  b.act('run-model');
  b.input({ psEffort: 'main' }, 'high');
  b.input({ psEffort: 'main' }, '');
  clickScrim();
  assert.doesNotMatch(b.html(), /id="m-title"/);
  await other('role.update', { project: 'acme-web', channel, role: 'main', model: null });
  await other('role.update', { project: 'acme-web', role: 'main', model: null });

  const address = `main.${channel}.local`;
  const at = new Date().toISOString();
  const frame = { type: 'agent', address, channel, role: 'main', running_since: at, sleep_until: null, paused_report: null, pause_code: null, pause_message: null, stopped_at: null };
  const activity = { type: 'agent.activity', address, channel, role: 'main', at };
  b.push(frame);
  b.push({ ...activity, kind: 'tool', summary: '读取文档' });
  b.flushFrame();
  const beforeOutput = b.html();
  b.root.innerHTML += '<!-- 保留本地 DOM -->';
  b.push(frame);
  b.push({ ...activity, kind: 'output', line: '<done>' });
  b.flushFrame();
  assert.ok(b.html().endsWith('<!-- 保留本地 DOM -->'), 'output 活动帧应局部更新 #runbar-live，不重建整页 DOM');
  assert.match(b.html(), /is-running[^]*class="runbar-core"><code translate="no">main<\/code> <span>处理中<\/span><\/span><span class="runbar-summary" translate="no">· 读取文档<\/span><span class="runbar-elapsed">· <span id="elapsed"/);
  assert.match(b.html(), /<span class="runbar-live" id="runbar-live" translate="no">&lt;done&gt;<\/span>/);
  assert.equal(b.html().replace('&lt;done&gt;', ''), `${beforeOutput}<!-- 保留本地 DOM -->`);

  // 仅 worker 运行中、main 空闲未暂停时，#run-pause 保持可点击
  const workerAddr = `w1.${channel}.local`;
  b.push({ ...frame, running_since: null });
  b.push({ type: 'agent', address: workerAddr, channel, role: 'worker', running_since: at, sleep_until: null, retry_at: null, paused_report: null, pause_code: null, pause_message: null, stopped_at: null });
  b.flushFrame();
  assert.match(b.html(), /id="run-pause" data-act="run-pause" aria-label="暂停当前对话"><svg/);

  // Agent 处于退避重试期（retry_at 在未来）时，状态栏显示 "<agent> · 等待重试 HH:mm" 且 #run-pause 可点
  const futureRetry = new Date(Date.now() + 5 * 60_000).toISOString();
  b.push({ type: 'agent', address: workerAddr, channel, role: 'worker', running_since: null, sleep_until: null, retry_at: futureRetry, paused_report: null, pause_code: null, pause_message: null, stopped_at: null });
  b.flushFrame();
  assert.match(b.html(), /<code translate="no">w1<\/code> · <span>等待重试<\/span>/);
  assert.match(b.html(), /id="run-pause" data-act="run-pause" aria-label="暂停当前对话"><svg/);
  b.push({ type: 'agent', address: workerAddr, channel, role: 'worker', running_since: null, sleep_until: null, retry_at: null, paused_report: null, pause_code: null, pause_message: null, stopped_at: at });
  b.push(frame);
  b.flushFrame();
  b.push({ ...activity, kind: 'clear' });
  b.flushFrame();
  assert.doesNotMatch(b.html(), /读取文档|&lt;done&gt;/);
  b.push({ ...activity, kind: 'tool', summary: '原频道活动' });
  b.act('open', { id: alternate });
  b.push({ ...activity, kind: 'output', line: '迟到的活动' });
  assert.doesNotMatch(b.html(), /原频道活动|迟到的活动/);
  b.act('open', { id: channel });
  assert.doesNotMatch(b.html(), /原频道活动|迟到的活动/);
  b.push({ ...frame, running_since: null, sleep_until: new Date(Date.now() + 60_000).toISOString() });
  b.flushFrame();
  assert.match(b.html(), /is-sleeping[^]*>main<\/code> · <span translate="no">[^<]+<\/span>/);
  assert.doesNotMatch(b.html(), /runbar-live/);
  b.push({ ...frame, running_since: null, sleep_until: null, paused_report: null });
  b.flushFrame();
  assert.doesNotMatch(b.html(), /runbar-live/);
  for (const pause_code of ['manual', 'no_model', 'model_unrecognized', 'auth_required', 'auth_expired', 'quota_exceeded']) {
    b.push({ ...frame, running_since: null, paused_report: 12345, pause_code, pause_message: '提供商认证失败' });
    b.flushFrame();
    const actions = b.html().match(/class="runbar-actions">(.*?)<\/div>/)[1];
    assert.equal(actions.match(/<button/g).length, 7);
    assert.match(actions, /id="chat-compact" data-act="chat-compact" aria-label="小窗"[^>]*><svg[^]*<\/svg><\/button><span class="runbar-sep"/);
    assert.doesNotMatch(actions, / title=/);
    assert.equal(/class="icon is-warning"[^>]*data-act="run-model"/.test(actions), pause_code !== 'manual');
    b.act('run-model');
    assert.equal(/data-act="run-provider-settings">AI 提供商设置<\/button>/.test(b.html()), ['auth_required', 'auth_expired', 'quota_exceeded'].includes(pause_code));
    b.act('modal-close');
  }
  assert.match(b.html(), /data-act="run-status"><span translate="no">main 已暂停：提供商认证失败/);
  b.act('run-status');
  assert.match(b.html(), /id="activity-tab-status" role="tab" aria-selected="true"/);
  assert.doesNotMatch(b.html(), /class="role-sub"/);
  assert.match(b.html(), /data-act="activity-role"[^>]*aria-expanded="false"/);
  b.act('activity-role', { v: address });
  assert.match(b.html(), /aria-expanded="true"[^]*class="role-sub"/);
  b.act('activity-role', { v: address });
  assert.doesNotMatch(b.html(), /class="role-sub"/);
  b.act('activity-tab', { tab: 'records' });
  b.act('run-status');
  assert.match(b.html(), /id="activity-tab-status" role="tab" aria-selected="true"/);
  b.act('run-model');
  b.act('run-provider-settings');
  await b.until(/<h1>AI 提供商<\/h1>/, '提供商设置');
  assert.equal(b.location.hash, '#config');
  assert.doesNotMatch(b.html(), /role="dialog"/);
  b.act('go', { view: 'channel' });
  b.push(frame);
  b.act('run-pause');
  await b.until(/main 已暂停：用户暂停/, '真实暂停原因');
  assert.deepEqual(interruptCalls.at(-1), { channel, mode: 'main' });
  assert.equal((await other('agent.list', { channel })).agents.find(a => a.role === 'main')?.pause_code, 'manual');
  assert.doesNotMatch(b.html(), /class="notice"[^<]*<span[^]*data-act="resume"/);
  b.act('run-resume');
  await b.until(/id="run-resume" data-act="run-resume" aria-label="恢复" disabled/, '真实恢复');
  // 用户的控制通知只进聊天时间线，恢复不会给 main 投递信件。
  assert.equal((await other('agent.list', { channel })).agents.find(a => a.role === 'main').pause_code, null);
  // P1-9：仅 worker 处于退避重试窗口（无运行中/休眠中 Agent）时，紧急急停按钮仍可点击；退避到期后单次定时器自动刷新 runbar
  b.push({
    type: 'agent', channel, address: workerAddr, role: 'worker',
    running_since: null, sleep_until: null, retry_at: new Date(Date.now() + 120).toISOString(),
    paused_report: null, pause_code: null, pause_message: null, stopped_at: null,
  });
  b.flushFrame();
  assert.match(b.html(), /id="run-emergency" data-act="run-emergency" aria-label="紧急急停"><svg/);
  await b.until(/id="run-emergency" data-act="run-emergency" aria-label="紧急急停" disabled><svg/, '退避到期后自动刷新 runbar 状态');
  b.push(frame);
  b.act('run-emergency');
  await b.until(/main 已暂停：用户紧急暂停了频道/, '真实急停原因');
  assert.deepEqual(interruptCalls.at(-1), { channel, mode: 'emergency' });
  const { agents: stopped } = await other('agent.list', { channel });
  assert.equal(stopped.find(a => a.role === 'chat'), undefined);
  const main = stopped.find(a => a.role === 'main');
  assert.equal(main?.stopped_at, null);
  assert.equal(main?.pause_code, 'emergency_stop');
  assert.ok(main?.paused_report != null);
  assert.deepEqual(b.problems, []);
});

test('频道附件和动态抽屉使用真实上传、发送和分页接口', { timeout: 30000 }, async t => {
  const { base, other, dir } = await startDaemon(t, { channelActivity: true });
  const { channels } = await other('channel.list', {});
  const queries = [];
  const connCalls = [];
  let delayAppend, delayRefresh, expired = false;
  const b = boot(base, { intercept: (name, response, args, path) => {
    if (name === 'asset.list' || name === 'history.search') queries.push([name, args]);
    if (name === 'conn.list') connCalls.push(args);
    if (name === 'history.search' && args.view === 'activity' && args.before === undefined && delayRefresh) return delayRefresh.promise.then(() => response);
    if (name === 'asset.list' && args.offset > 0 && delayAppend) return delayAppend.promise.then(() => response);
    if (expired && path.startsWith('/assets?')) return new Response(null, { status: 401 });
    return response;
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="composer"/, '频道');
  const ch = /id="tl-scroll" data-ch="([^"]+)"/.exec(b.html())[1];
  const otherChannel = channels.find(c => c.id !== ch).id;
  const file = new File(['test contents'], 'attachment-only.txt', { type: 'text/plain' });
  assert.match(b.html(), /<button class="icon composer-attach" data-act="attachment-pick" aria-label="添加附件"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"\/><\/svg><\/button>/);
  b.root.on.change({ target: { id: 'attachment-picker', files: [file] } });
  assert.match(b.html(), /attachment-only\.txt[^]*上传中/);
  assert.match(b.html(), /class="icon composer-attach is-uploading" data-act="attachment-pick"/);
  await b.until(/class="attachment-draft"[^]*data-act="send">/, '附件上传完成');
  assert.doesNotMatch(b.html(), /class="icon composer-attach is-uploading"/);
  b.act('open', { id: otherChannel });
  assert.doesNotMatch(b.html(), /attachment-only\.txt/);
  b.act('open', { id: ch });
  b.act('attachment-remove', { index: '0' });
  assert.doesNotMatch(b.html(), /class="attachment-draft"/);
  b.root.on.change({ target: { id: 'attachment-picker', files: [file] } });
  await b.until(/class="attachment-draft"[^]*data-act="send">/, '附件重新上传');
  b.act('send');
  await b.until(/class="attachments"[^]*attachment-only\.txt/, '仅附件消息');
  assert.match(b.html(), /class="bubble"><div class="md" translate="no">[^<]*<\/div><div class="attachments"[^]*? download>下载/);
  const link = 'https://en.wikipedia.org/wiki/Markdown_(software)';
  b.fields['#composer'] = `[Markdown](${link}) · https://example.org/long${'.'.repeat(12000)}`;
  b.act('send');
  await b.until(/href="https:\/\/en\.wikipedia\.org\/wiki\/Markdown_\(software\)"[^>]*>Markdown<\/a>/, '配对括号链接');
  assert.match(b.html(), /href="https:\/\/example\.org\/long"/);
  const png = new File([Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])], '', { type: 'image/png' });
  b.root.on.paste({ target: { id: 'composer' }, clipboardData: { files: [png] }, preventDefault() {} });
  await b.until(/class="attachment-draft"[^]*class="icon attachment-image"[^]*alt="image.png"/, '无名 PNG 可预览');
  const imageThumb = b.html().match(/data-kind="image" data-url="([^"]+)" data-download="([^"]+)" data-name="image.png"/);
  assert.ok(imageThumb);
  b.act('asset-preview', { kind: 'image', url: imageThumb[1], download: imageThumb[2], name: 'image.png' });
  assert.match(b.html(), /aria-label="图片预览"[^]*?aria-pressed="false"/);
  b.act('asset-zoom');
  assert.match(b.html(), /data-act="asset-zoom"[^>]*aria-pressed="true"/);
  b.act('asset-zoom');
  assert.match(b.html(), /data-act="asset-zoom"[^>]*aria-pressed="false"/);
  // 存在真实 .asset-full 节点时，原地切换类名与 aria-pressed，不重建 <img> 节点。
  const imgNode = { tagName: 'IMG', src: imageThumb[1] };
  const zoomClasses = new Set(['asset-full']);
  const zoomAttrs = new Map([['aria-pressed', 'false']]);
  const zoomBtn = {
    dataset: { act: 'asset-zoom' },
    firstChild: imgNode,
    classList: {
      contains: c => zoomClasses.has(c),
      toggle: (c, force) => (force ? zoomClasses.add(c) : zoomClasses.delete(c)),
    },
    setAttribute: (k, v) => zoomAttrs.set(k, String(v)),
    getAttribute: k => zoomAttrs.get(k) ?? null,
    closest: sel => (sel === '[data-act]' ? zoomBtn : null),
  };
  const htmlBeforeZoom = b.html();
  b.root.on.click({ target: zoomBtn });
  assert.equal(b.html(), htmlBeforeZoom, '原地放大不应触发全量重绘替换 lightbox');
  assert.equal(zoomBtn.firstChild, imgNode, '放大后必须复用同一 <img> 节点');
  assert.equal(zoomClasses.has('is-zoomed'), true);
  assert.equal(zoomAttrs.get('aria-pressed'), 'true');
  b.root.on.click({ target: zoomBtn });
  assert.equal(b.html(), htmlBeforeZoom, '原地还原不应触发全量重绘替换 lightbox');
  assert.equal(zoomBtn.firstChild, imgNode, '还原后必须复用同一 <img> 节点');
  assert.equal(zoomClasses.has('is-zoomed'), false);
  assert.equal(zoomAttrs.get('aria-pressed'), 'false');
  b.act('asset-close');
  b.act('attachment-remove', { index: '0' });
  const clip = new File([Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3])], 'capture-preview.webm', { type: 'video/webm' });
  b.root.on.change({ target: { id: 'attachment-picker', files: [clip] } });
  const videoPattern = /data-kind="video" data-url="([^"]+)" data-download="([^"]+)" data-name="capture-preview.webm"/;
  await b.until(videoPattern, '视频草稿缩略图');
  assert.match(b.html(), /class="attachment-draft"[^]*?class="runbar"[^]*?class="composer-box"/);
  const openClip = () => {
    const [, url, download] = b.html().match(videoPattern);
    b.act('asset-preview', { kind: 'video', url, download, name: clip.name });
    assert.match(b.html(), /aria-label="视频预览"[^]*?<video class="asset-player" src="\/assets\/[^"]+" controls autoplay playsinline/);
    b.act('asset-close');
    assert.doesNotMatch(b.html(), /class="asset-player"/);
  };
  openClip();
  b.act('send');
  await b.until(/<video class="attachment-video"[^>]*aria-label="capture-preview\.webm"/, '发送视频附件');
  b.act('panel');
  b.act('activity-tab', { tab: 'assets' });
  await b.until(videoPattern, '资源面板视频缩略图');
  openClip();
  b.act('panel');
  const uploadedRefs = [];
  for (let i = 0; i < 30; i++) {
    const response = await fetch(`${base}/assets?channel=${encodeURIComponent(ch)}&name=attachment-only-${i}.txt`, { method: 'POST', headers: { cookie: b.cookie }, body: file });
    assert.equal(response.status, 201);
    const meta = await response.json();
    uploadedRefs.push(meta.ref);
  }
  for (let i = 0; i < uploadedRefs.length; i += 10) {
    await other('channel.post', { channel: ch, attachments: uploadedRefs.slice(i, i + 10) });
  }
  b.act('panel');
  b.act('activity-tab', { tab: 'assets' });
  b.act('activity-kind', { kind: 'file' });
  b.inputId('activity-search', 'attachment-only');
  await b.until(/class="resource-title" translate="no">attachment-only-\d+\.txt/, '资源文件');
  for (let i = 0; i < 30 && !queries.some(([name, args]) => name === 'asset.list' && args.q === 'attachment-only'); i++) await b.quiet();
  assert.ok(queries.some(([name, args]) => name === 'asset.list' && args.q === 'attachment-only' && args.kind === 'file' && args.limit === 30 && args.offset === 0));
  await b.until(/data-act="activity-more" data-tab="assets"/, '资源可分页');
  b.act('activity-more', { tab: 'assets' });
  await b.until(/class="resource-title" translate="no">attachment-only\.txt/, '资源下一页');
  assert.ok(queries.some(([name, args]) => name === 'asset.list' && args.offset === 30));
  b.act('activity-kind', { kind: 'file' });
  await b.until(/data-act="activity-more" data-tab="assets"/, '资源首屏');
  delayAppend = Promise.withResolvers();
  const beforeRace = queries.length;
  b.act('activity-more', { tab: 'assets' });
  for (let i = 0; i < 20 && !queries.slice(beforeRace).some(([name, args]) => name === 'asset.list' && args.offset === 30); i++) await b.quiet();
  assert.ok(queries.slice(beforeRace).some(([name, args]) => name === 'asset.list' && args.offset === 30));
  b.act('activity-kind', { kind: 'link' });
  delayAppend.resolve();
  await b.until(/没有符合条件的资源/, '链接筛选没有匹配资源');
  assert.deepEqual(queries.slice(beforeRace).filter(([name, args]) => name === 'asset.list' && args.kind === 'link').map(([, args]) => args.offset), [0]);
  b.act('activity-tab', { tab: 'records' });
  await b.until(/class="rec-line"/, '紧凑记录');
  assert.equal((b.html().match(/class="rec-line"/g) ?? []).length, 20);
  assert.ok(queries.some(([name, args]) => name === 'history.search' && args.view === 'activity' && args.limit === 20 && args.before === undefined));
  const history = () => b.html().split('id="activity-body"')[1];
  assert.doesNotMatch(history(), /加载历史记录/);
  const recordIds = () => [...history().matchAll(/data-act="act-toggle" data-id="(\d+)" aria-expanded="(?:true|false)">(?:展开|收起)原文/g)].map(([, id]) => id);
  const latest = recordIds();
  const bottom = () => b.panelBody.scrollHeight - b.panelBody.clientHeight;
  const project = channels.find(c => c.id === ch).project;
  const pushRecord = () => b.push({ type: 'record', project, channel: ch });
  const insertRecord = () => {
    const store = openStore(join(dir, 'octopus.sqlite'));
    try {
      return String(store.insert({ project, channel: ch, from: `w1.${ch}.local`, to: `main.${ch}.local`, kind: 'message', body: 'New activity', status: 'done', request_id: null, chain_id: null, hops: 1, created_at: new Date().toISOString() }).id);
    } finally { store.close(); }
  };
  assert.equal(b.panelBody.scrollTop, bottom());
  const nearBottom = b.panelBody.scrollTop = bottom() - 25;
  b.act('act-toggle', { id: latest.at(-1) });
  await b.until(/aria-expanded="true">收起原文/, '展开记录原文');
  await b.quiet();
  assert.equal(b.panelBody.scrollTop, nearBottom);
  b.act('act-toggle', { id: latest.at(-1) });
  assert.equal(b.panelBody.scrollTop, nearBottom);

  const firstPush = insertRecord();
  delayRefresh = Promise.withResolvers();
  const beforeRefresh = queries.length;
  pushRecord();
  for (let i = 0; i < 20 && queries.length === beforeRefresh; i++) await b.quiet();
  assert.equal(queries[beforeRefresh]?.[0], 'history.search');
  b.panelBody.scrollTop = 40;
  const anchor = b.panelBody.querySelectorAll('.rec').find(row => row.getBoundingClientRect().bottom > 0);
  const oldOffset = anchor.getBoundingClientRect().top;
  b.root.on.scroll({ target: b.panelBody });
  b.root.on.scroll({ target: b.panelBody });
  assert.match(history(), /class="tl-more" role="status">加载中…/);
  delayRefresh.resolve();
  await b.until(/data-history-pages="2"/, '实时刷新中的滚动自动加载得到处理');
  assert.doesNotMatch(history(), /加载中…/);
  assert.ok(queries.slice(beforeRefresh).some(([name, args]) => name === 'history.search' && args.view === 'activity' && typeof args.before === 'number'));
  assert.equal(b.panelBody.querySelector(`.rec[data-id="${anchor.dataset.id}"]`).getBoundingClientRect().top, oldOffset);
  const records = recordIds();
  assert.equal(records.length, 26);
  assert.equal(new Set(records).size, records.length);
  assert.deepEqual(records, records.toSorted((a, b) => Number(a) - Number(b)));
  assert.deepEqual(records.slice(-latest.length - 1), [...latest, firstPush]);
  const endsWith = id => new RegExp(`data-act="act-toggle" data-id="${id}"(?![^]*data-act="act-toggle")`);
  b.panelBody.scrollTop = bottom() - 25;
  const secondPush = insertRecord();
  pushRecord();
  await b.until(endsWith(secondPush), '贴底时收到新记录');
  assert.equal(b.panelBody.scrollTop, bottom());
  // 动态面板状态页调用 conn.list，conn 推送触发实时刷新，记录页展示规则范围标签与转义后的脱敏失败原因
  assert.ok(connCalls.some(args => args.channel_id === ch));
  b.act('activity-tab', { tab: 'status' });
  const beforeConnPush = connCalls.length;
  b.push({ type: 'conn', channel: ch });
  for (let i = 0; i < 20 && connCalls.length === beforeConnPush; i++) await b.quiet();
  assert.ok(connCalls.slice(beforeConnPush).some(args => args.channel_id === ch));
  b.act('activity-tab', { tab: 'records' });
  {
    const store = openStore(join(dir, 'octopus.sqlite'));
    try {
      store.insert({
        project, channel: ch, from: `w1.${ch}.local`, to: 'daemon', kind: 'call', status: 'done',
        request_id: null, chain_id: null, hops: 1, created_at: new Date().toISOString(),
        cmd: 'shell.exec', target: 'local', state: 'result', authorization: 'rule', outcome: 'failed',
        body: JSON.stringify({
          arguments: { host: 'local', command: 'ls' },
          rule: { id: 9, scope: 'project', project, cmd: 'shell.exec', target_id: 'local' },
          error: { code: 'EXECUTION_FAILED', message: 'upstream https://example.com/x?sig=secret\n    at run (/app/x.js:1:1)' },
        }),
      });
      store.insert({
        project, channel: ch, from: `w1.${ch}.local`, to: 'daemon', kind: 'call', status: 'done',
        request_id: null, chain_id: null, hops: 1, created_at: new Date(Date.now() + 1000).toISOString(),
        cmd: 'shell.exec', target: 'local', state: 'result', authorization: null, outcome: 'rejected',
        body: JSON.stringify({
          arguments: { host: 'local', command: 'rm -rf /' },
          error: { code: 'FORBIDDEN', message: '用户拒绝了这次调用：危险 <script>x</script>', note: '危险 <script>x</script>' },
        }),
      });
    } finally { store.close(); }
  }
  pushRecord();
  await b.until(/<span class="tag">规则·本项目<\/span>[^]*class="rec-err" translate="no">执行失败<\/div>[^]*class="rec-err" translate="no">用户拒绝了这次调用：危险 &lt;script&gt;x&lt;\/script&gt;<\/div>/, '规则标签与转义后的失败摘要');
  assert.doesNotMatch(b.html(), /sig=secret/);
  b.act('activity-tab', { tab: 'assets' });
  b.act('activity-tab', { tab: 'records' });
  assert.equal(b.panelBody.scrollTop, bottom());
  assert.doesNotMatch(b.html(), /class="rec-kv"/);
  b.panelBody.scrollTop = 84;
  b.act('panel');
  b.act('panel');
  assert.equal(b.panelBody.scrollTop, bottom());
  b.panelBody.scrollTop = 84;
  b.act('open', { id: otherChannel });
  b.act('open', { id: ch });
  assert.equal(b.panelBody.scrollTop, bottom());
  b.act('activity-copy', { url: link });
  await b.quiet();
  assert.deepEqual(b.copied, [link]);
  expired = true;
  b.root.on.change({ target: { id: 'attachment-picker', files: [file] } });
  await b.until(/id="login-user"/, '附件上传会话失效后回到登录页');
});

test('界面：登录、频道、待确认、规则、设置和登出都走真实的 cmd 入口', { timeout: 60000 }, async t => {
  const { base, ids, other } = await startDaemon(t);
  const [refund1, refund2, restart, voidInvoice] = ids;
  const b = boot(base);
  await b.until(/id="login-user"/, '登录页');
  assert.match(b.html(), /<h1 translate="no"><img class="brand-logo" src="assets\/logo-small\.png" width="28" height="28" alt="">Octopus<\/h1>/);
  b.fields['#login-pass'] = 'wrong';
  b.act('login');
  await b.until(/账号或密码不正确/, '登录失败提示');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  // /ws 还没连上时另一个会话发的消息：连上后补齐
  await b.until(/class="appr is-pending"/, '时间线');
  await other('channel.post', { channel: 'ch1', body: '连上之前发的' });
  assert.doesNotMatch(b.html(), /连上之前发的/);
  b.socket().onopen();
  await b.until(/连上之前发的/, '连上后补齐');
  assert.doesNotMatch(b.html(), /连接已断开/);
  // 进来后打开第一个用户项目的第一个频道；时间线里有起因消息和等待中的确认卡片；侧栏带待确认数
  await b.until(/class="appr is-pending"/, '时间线里的确认卡片');
  assert.match(b.html(), /<span class="ellip" translate="no">acme-web<\/span>/);
  assert.match(b.html(), /<span class="count warn" aria-label="4 个待审批">4<\/span>/);
  assert.match(b.html(), /给订单 1024 退款/);
  assert.match(b.html(), /w1 要在 shop 上执行 http\.post/);
  // 发消息：没配模型，main 暂停（之后的系统通知经 /ws 推送，这里不验）
  b.fields['#composer'] = '你好';
  b.act('send');
  await b.until(/<div class="bubble"><div class="md" translate="no"><p>你好<\/p><\/div>/, '自己发的消息');
  // 动态面板：角色、运行记录（时间线上已有的消息不列）、运行连接；再点一次关闭，焦点回到按钮
  b.act('panel');
  await b.until(/<aside class="panel" aria-label="动态">[\s\S]*role-name/, '动态面板的状态');
  assert.doesNotMatch(b.html(), /<span class="role-name" translate="no">chat<\/span>/);
  assert.match(b.html(), /<span class="role-name" translate="no">main<\/span>/);
  assert.match(b.html(), /class="role-top"><span class="role-name" translate="no">main<\/span>\s*<span class="role-model-name[^>]*title="main\.ch1\.local(?: · [^"]+)?">[^<]*<\/span>\s*<span class="role-inbox[^>]*>收信 [^]*?class="pill s-/);
  b.act('activity-tab', { tab: 'records' });
  await b.until(/<aside class="panel" aria-label="动态">[\s\S]*http\.post/, '动态面板的记录');
  const panel = b.html().slice(b.html().indexOf('<aside class="panel"'));
  assert.match(b.html(), /class="app has-panel/);
  assert.match(b.html(), /id="panel-btn" data-act="panel" aria-pressed="true"/);
  assert.match(panel, /<strong translate="no">w1<\/strong> <code class="addr" translate="no">w1\.ch1<span class="host">\.local<\/span><\/code>/);
  assert.match(panel, /<span class="pill s-sleeping">待确认<\/span>/);
  assert.doesNotMatch(panel, /rec-kv/);
  assert.doesNotMatch(panel, /给订单 1024 退款/);
  b.act('activity-tab', { tab: 'status' });
  await b.until(/<h3 class="group-h">运行连接<\/h3>/, '运行连接');
  b.fields['#panel-btn'] = '';
  b.act('panel');
  assert.doesNotMatch(b.html(), /<aside class="panel"/);
  assert.equal(b.seen.focused, '#panel-btn');
  // 新建频道：名称为空时错误在输入框下（假 DOM 读不到输入，表单为空）；输入后推送引起的重新渲染不清掉输入
  b.act('newch');
  assert.match(b.html(), /<h2 id="m-title">新建频道<\/h2>/);
  b.act('newch-ok');
  await b.until(/<span class="field-err" id="e-chname">请填写频道名称<\/span>/, '名称为空的提示');
  b.input({ field: 'chname' }, 'release notes');
  b.push({ type: 'approval', approval: { id: 999, state: 'waiting', project: 'acme-web', channel: 'ch1' } });
  await b.until(/id="f-chname" data-field="chname"[^>]*value="release notes"/, '推送刷新保留频道名称');
  b.act('newch-ok');
  await b.until(/<span class="ellip" translate="no">release-notes<\/span>/, '新频道');
  assert.doesNotMatch(b.html(), /role="dialog"/);
  b.act('open', { id: 'ch1' });
  // 项目切换面板：点空白处关闭，焦点回到按钮
  b.act('proj-panel');
  assert.match(b.html(), /id="proj-panel"/);
  b.fields['#proj-btn'] = '';
  b.outsideClick();
  assert.doesNotMatch(b.html(), /id="proj-panel"/);
  assert.equal(b.seen.focused, '#proj-btn');

  // 断线期间另一个会话处理了一条：重新连上后卡片显示结果；补齐前一直显示断线
  b.socket().onclose();
  assert.match(b.html(), /连接已断开，正在重连/);
  await other('approval.decide', { id: refund1, decision: 'once' });
  const count = b.sockets.length;
  for (let i = 0; i < 100 && b.sockets.length === count; i++) await new Promise(r => setTimeout(r, 30));
  assert.equal(b.sockets.length, count + 1, '没有重连');
  b.socket().onopen();
  await b.until(/已同意这次/, '断线期间处理的结果');
  await b.until(/<span class="count warn" aria-label="3 个待审批">3<\/span>/, '待确认数');
  // 待确认数会先渲染，断线提示要等重连补齐全部完成才消失。
  await b.until(/^(?![^]*连接已断开)/, '重连补齐完成');
  assert.doesNotMatch(b.html(), /连接已断开/);

  // 时间线上的“查看详情”：底部弹层里是同一张卡片；拒绝后可返回，稍后再说关闭弹层
  b.act('sheet', { id: String(refund2) });
  assert.match(b.html(), /class="modal sheet"[^]*w2 要在 shop 上执行 http\.post[^]*稍后再说/);
  b.act('appr-deny', { id: String(refund2) });
  assert.match(b.html(), new RegExp(`id="deny-sheet-${refund2}"`));
  b.act('deny-back', { id: String(refund2) });
  assert.doesNotMatch(b.html(), /id="deny-sheet-/);
  // 关闭后焦点回到打开它的“查看详情”（“稍后再说”和 Esc 都是）
  const opener = `[data-act="sheet"][data-id="${refund2}"]`;
  b.fields[opener] = '';
  b.act('sheet-close');
  assert.doesNotMatch(b.html(), /class="modal sheet"/);
  assert.equal(b.seen.focused, opener);
  b.act('sheet', { id: String(refund2) });
  b.seen.focused = null;
  b.escape();
  assert.doesNotMatch(b.html(), /class="modal sheet"/);
  assert.equal(b.seen.focused, opener);
  delete b.fields[opener];

  // 待确认页：按项目分组，当前项目在前；详情里有起因
  b.act('go', { view: 'approvals' });
  await b.until(/<h2 class="sub-h"><span translate="no">billing<\/span>/, '待确认列表');
  assert.deepEqual([...b.html().matchAll(/id="appr-i-(\d+)"/g)].map(m => +m[1]), [refund2, restart, voidInvoice]);
  await b.until(/起因/, '起因');
  // 上下键移动选中，详情跟着切换
  const arrow = (key, id) => b.root.on.keydown({ key, target: { id: '', dataset: { apprItem: '1', id: String(id) } }, preventDefault() {} });
  arrow('ArrowDown', refund2);
  assert.match(b.html(), new RegExp(`id="appr-i-${restart}"[^>]*aria-current="true"`));
  arrow('ArrowUp', restart);
  assert.match(b.html(), new RegExp(`id="appr-i-${refund2}"[^>]*aria-current="true"`));
  // 长期同意：始终同意会一并放行另一个项目里同一 cmd × 目标的请求
  b.act('appr-long', { id: String(refund2) });
  assert.match(b.html(), /同意项目内 · acme-web/);
  b.act('scope-sel', { id: String(refund2), v: 'all' });
  assert.equal((b.html().match(/class="also-item"/g) ?? []).length, 1);
  b.act('scope-ok', { id: String(refund2) });
  await b.until(new RegExp(`id="appr-i-${restart}"[^]*?aria-current="true"`), '处理后选中下一条');
  b.act('appr-deny', { id: String(restart) });
  b.input({ deny: String(restart) }, '先别重启');
  b.act('deny-ok', { id: String(restart) });
  await b.until(/没有待确认的请求/, '全部处理完');
  assert.match(b.html(), /<h2 class="sub-h">刚处理的<\/h2>/);
  assert.doesNotMatch(b.html(), /class="count warn"/);
  b.act('appr-sel', { id: String(restart) });
  assert.match(b.html(), /已拒绝[^]*先别重启/);

  // 规则：一条始终同意的规则，撤销要先确认
  b.act('appr-tab', { v: 'rules' });
  await b.until(/class="rule-row"/, '规则');
  assert.match(b.html(), /<code>http\.post<\/code>[^]*<code>shop<\/code>[^]*所有项目/);
  const rule = /data-act="rule-revoke" data-id="(\d+)"/.exec(b.html())[1];
  b.act('rule-revoke', { id: rule });
  assert.match(b.html(), /会重新询问。/);
  b.act('rule-revoke-ok', { id: rule });
  await b.until(/还没有规则/, '撤销后');

  // 回到频道：卡片按执行记录显示结果
  b.act('open', { id: 'ch1' });
  await b.until(/已同意这次/, '时间线里的结果');
  assert.match(b.html(), /已始终同意/);
  assert.match(b.html(), /已拒绝/);

  // 重新打开（新的页面）：结果从 approval.decide 的执行记录推出，撤销规则后“始终同意”仍在
  const again = boot(base);
  await again.until(/id="login-user"/, '登录页');
  again.fields['#login-pass'] = PASSWORD;
  again.act('login');
  await again.until(/已始终同意/, '重新打开后的结果');
  assert.match(again.html(), /已同意这次/);
  assert.match(again.html(), /已拒绝/);
  assert.deepEqual(again.problems, []);

  b.act('go', { view: 'settings', set: 'accounts' });
  assert.match(b.html(), /data-act="logout">退出登录</);
  b.act('logout');
  await b.until(/id="login-user"/, '登出后的登录页');
  await b.quiet();
  assert.deepEqual(b.problems, []);
});

// 本机假 HTTP 应用（只监听 127.0.0.1）给扩展连接器读接口文档，不连外部应用。
async function fakeApi(t) {
  let baseUrl = '';
  const doc = {
    openapi: '3.0.3', info: { title: 'shop', version: '1' },
    'x-octopus': {
      events: [
        { name: 'shop.order.created', description: 'New order created <script>alert(1)</script>' },
        'shop.order.refunded',
      ],
    },
    'x-octopus-service-schema': {
      auth: { mode: 'optional', types: ['token', 'password', 'headers'] },
      fields: [
        { name: 'region', label: 'Region', type: 'text', default: 'us', pattern: '^[a-z]+$' },
        { name: 'limit', label: 'Limit', type: 'number', default: 3, min: 1, max: 5 },
        { name: 'active', label: 'Active', type: 'boolean', default: false },
        { name: 'tier', label: 'Tier', type: 'select', default: 'basic', options: ['basic', 'pro'] },
        { name: 'base_url', label: '应用地址', type: 'url', required: true },
      ],
    },
    paths: {
      '/orders': { get: { operationId: 'listOrders', summary: '列出订单' } },
      '/orders/{id}/refund': { post: { operationId: 'refund', summary: '退款', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }] } },
    },
  };
  const publicDoc = () => ({
    openapi: '3.0.3', info: { title: 'public', version: '1' },
    servers: [{ url: baseUrl }],
    'x-octopus-service-schema': { auth: { mode: 'none' }, fields: [] },
    paths: { '/orders': { get: { operationId: 'list_orders', summary: '列出订单' } } },
  });
  const requiredDoc = {
    openapi: '3.0.3', info: { title: 'required', version: '1' },
    security: [{ bearerAuth: [] }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    paths: { '/orders': { get: { operationId: 'listOrders', summary: '列出订单' } } },
  };
  const optionalBasicDoc = {
    openapi: '3.0.3', info: { title: 'optional-basic', version: '1' },
    security: [{}, { basicAuth: [] }],
    components: { securitySchemes: { basicAuth: { type: 'http', scheme: 'basic' } } },
    paths: { '/orders': { get: { operationId: 'listOrders', summary: '列出订单' } } },
  };
  const wsEventsDoc = {
    openapi: '3.0.3', info: { title: 'ws_events', version: '1' },
    'x-octopus': {
      ws: { path: '/ws', protocol: 'octopus-http-ws-v1' },
      events: [
        {
          name: 'ws_events.message',
          description: 'Live message <b>received</b>',
          payload_schema: {
            type: 'object',
            required: ['room'],
            properties: { room: { type: 'string', description: 'Room ID' } },
          },
        },
        'ws_events.ping',
      ],
    },
    'x-octopus-service-schema': { auth: { mode: 'none' }, fields: [{ name: 'base_url', label: '应用地址', type: 'url', required: true }] },
    paths: { '/send': { post: { operationId: 'sendMessage', summary: '发送消息' } } },
  };
  const edgeEventsDoc = {
    openapi: '3.0.3', info: { title: 'edge_events', version: '1' },
    'x-octopus': {
      events: [
        {
          name: 'edge_events.map',
          description: 'Dynamic map payload',
          payload_schema: { type: 'object', additionalProperties: { type: 'string', description: '<b>tag</b>' } },
        },
        {
          name: 'edge_events.items',
          description: 'Array payload',
          payload_schema: { type: 'array', items: { type: 'number' } },
        },
        {
          name: 'edge_events.weird_type',
          description: 'Mixed type array',
          payload_schema: {
            type: 'object',
            properties: {
              kind: { type: [123, null, { bad: true }, 'string', 'integer'], description: 'Kind field' },
            },
          },
        },
      ],
    },
    'x-octopus-service-schema': { auth: { mode: 'none' }, fields: [{ name: 'base_url', label: '应用地址', type: 'url', required: true }] },
    paths: { '/ping': { get: { operationId: 'ping', summary: '心跳' } } },
  };
  for (let i = 0; i < 5; i++) doc.paths[`/products/${i}`] = { get: { operationId: `product_${i}`, summary: `Product ${i}` } };
  const changed = structuredClone(doc);
  changed.info.version = '2';
  changed.paths['/orders/new'] = { get: { operationId: 'new_orders' } };
  changed.paths['/orders/list'] = changed.paths['/orders'];
  delete changed.paths['/orders'];
  delete changed.paths['/products/0'];
  changed.paths['/products/1'].get.description = 'Changed product documentation.';
  changed['x-octopus-service-schema'].fields.push({ name: 'tenant', label: 'Tenant', type: 'text', required: true });
  const server = createServer((req, res) => {
    const routes = {
      '/api/openapi.json': [200, doc],
      '/api/updated.json': [200, changed],
      '/api/optional-basic.json': [200, optionalBasicDoc],
      '/api/public.json': [200, publicDoc()],
      '/api/required.json': [200, requiredDoc],
      '/api/ws-events.json': [200, wsEventsDoc],
      '/api/edge-events.json': [200, edgeEventsDoc],
      '/api/locked.json': [401, {}],
      '/api/headers.json': req.headers['x-tenant'] === 'fake-tenant' && req.headers['x-region'] === 'fake-region'
        && req.headers['x-removed'] === undefined ? [200, doc] : [401, {}],
    };
    const [status, body] = routes[req.url] ?? [404, {}];
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
  t.after(() => new Promise(resolve => server.close(resolve)));
  return baseUrl;
}

// 设置各页共用一个 daemon 和一次登录，按页拆成顺序执行的测试；后面的页用到前面建的凭证、应用、模型和密码，不能单独跑其中一个。
describe('设置各页和项目设置都走真实的 cmd 入口', () => {
  const cleanups = [];
  const scope = { after: f => cleanups.push(f) };
  let b, other, api, go, shopDev, dir, base, onFetch = null;
  before(async () => {
    // 假提供商：地址以 .invalid 结尾，没有设给 main，不会有 Agent 用它。
    const provider = {
      id: 'zhipu', name: 'Zhipu', runtime: 'claude', api: 'anthropic', auth: 'api_key', base_url: 'https://api.example.invalid/anthropic',
      models: ['glm-4.6', 'glm-4.5-air', 'embedding-test'], model_capabilities: { 'embedding-test': { agent: false } }, default_model: 'glm-4.6', status: 'unchecked', checked_at: null, error: null,
    };
    ({ base, other, dir } = await startDaemon(scope, { provider }));
    api = await fakeApi(scope);
    b = boot(base, { intercept: (name, response, args, path) => (onFetch ? onFetch(name, response, args, path) : response) });
    await b.until(/id="login-user"/, '登录页');
    b.fields['#login-pass'] = PASSWORD;
    b.act('login');
    await b.until(/class="appr is-pending"/, '时间线');
    b.socket().onopen();
    go = set => b.act('go', { view: 'settings', set });
  }, { timeout: 60000 });
  after(async () => { for (const f of cleanups.reverse()) await f(); });

  test("常规页、3 组 10 Tab 导航与旧路由兼容", { timeout: 30000 }, async () => {
    await other('account.discover', {});
    go('general');
    await b.until(/已运行 0 天/, '常规页');
    // 不经 bootloader 运行：daemon 没有版本，写明而不是空着
    assert.match(b.html(), /<span class="muted">未经 bootloader 启动<\/span>/);
    assert.match(b.html(), /个人偏好/);
    assert.match(b.html(), /<h2>账号<\/h2>/);
    assert.match(b.html(), /<h2>关于<\/h2>/);
    assert.ok(b.html().indexOf('<h2>关于</h2>') < b.html().indexOf('<h2>界面版本</h2>'), '关于卡片应位于界面版本上方');
    assert.match(b.html(), /github\.com\/imwower\/octopus/);
    // 页面的 CSP 不允许行内 style
    assert.doesNotMatch(b.html(), /\sstyle\s*=/);
    // 3 组 10 项设置导航（基础含常规/用户/访问令牌，能力与安全含应用/技能/连接器/凭证）
    assert.deepEqual([...b.html().matchAll(/class="nav-grp-title[^"]*"[^>]*>([^<]+)</g)].map(m => m[1]), ['基础', '工作空间', '能力与安全']);
    assert.deepEqual([...b.html().matchAll(/id="setting-tab-(\w+)"/g)].map(m => m[1]), ['general', 'users', 'tokens', 'projects', 'providers', 'roles', 'apps', 'skills', 'connectors', 'credentials']);
    assert.match(b.html(), /id="setting-tab-tokens"[^>]*>访问令牌<\/button>/);

    // 旧路由平滑回退到常规 / 凭证 / 令牌
    for (const legacy of ['system', 'about', 'account', 'accounts', 'agents', 'logs']) {
      b.hash(`#${legacy}`);
      await b.until(/<h1>常规<\/h1>/, `旧路由 #${legacy} 回退常规`);
      assert.match(b.html(), /id="setting-tab-general"[^>]*aria-current="page"/);
    }
    b.hash('#security');
    await b.until(/<h1>凭证<\/h1>/, '旧路由 #security 回退凭证');
    assert.match(b.html(), /id="setting-tab-credentials"[^>]*aria-current="page"/);
    b.hash('#credentials');
    await b.until(/<h1>凭证<\/h1>/, '路由 #credentials 命中凭证');
    assert.match(b.html(), /id="setting-tab-credentials"[^>]*aria-current="page"/);
    b.hash('#tokens');
    await b.until(/id="setting-tab-tokens"[^>]*aria-current="page"/, '路由 #tokens 命中令牌');
    assert.doesNotMatch(b.html(), /<h1>令牌<\/h1>/);
    assert.deepEqual(b.problems.splice(0), []);
  });

  test('提供商编辑保留模型设置', { timeout: 30000 }, async () => {
    go('providers');
    await b.until(/<span class="item-name" translate="no">Zhipu<\/span>/, '提供商页');
    assert.doesNotMatch(b.html(), /fake-key-not-real/);
    b.act('prov-edit', { id: 'zhipu' });
    assert.match(b.html(), /编辑 Zhipu/);
    assert.doesNotMatch(b.html(), /提供商属性|模型属性/);
    b.act('prov-save');
    await b.until(/^(?![^]*role="dialog")/, '保存提供商');
    const saved = (await other('account.list', {})).find(p => p.id === 'zhipu');
    assert.equal('attrs' in saved || 'model_attrs' in saved, false);
    assert.deepEqual(b.problems.splice(0), []);
  });

  test("角色：职责和模型", { timeout: 30000 }, async () => {
    // 角色：系统默认的职责可以编辑、恢复内置
    go('roles');
    await b.until(/<ul class="role-list">/, '角色页');
    assert.doesNotMatch(b.html(), /id="sys-model-chat"|<h3>chat<\/h3>/);
    const select = assertGroupedModels(b.html(), 'sys-model-main', 'Zhipu', 'zhipu/glm-4.6', 'glm-4.6');
    assert.doesNotMatch(select, /embedding-test/);
    assert.doesNotMatch(b.html(), /角色指令声明/);

    b.act('role-edit', { role: 'main' });
    b.input({ draft: 'role' }, '先列计划再派 worker');
    b.act('role-save');
    await b.until(/<span class="tag">自定义<\/span>/, '自定义职责');
    assert.equal((await other('role.get', {})).roles.main.prompt.configured, '先列计划再派 worker');
    // 恢复内置职责只填进草稿，保存才清除；清空正文不能保存
    b.act('role-builtin', { role: 'main' });
    assert.match(b.html(), /<span class="tag">自定义<\/span>/);
    b.input({ draft: 'role' }, '  ');
    b.act('role-save');
    assert.match(b.html(), /请填写职责提示词/);
    b.act('role-builtin', { role: 'main' });
    b.act('role-save');
    await b.until(/^(?![^]*<span class="tag">自定义<\/span>)/, '恢复内置职责');
    assert.equal((await other('role.get', {})).roles.main.prompt.configured, null);
    assert.match(b.html(), /<h2>公共规则<\/h2>/);
    assert.match(b.html(), /请选择模型/);
    // 选了模型立即保存
    b.inputId('sys-model-main', 'zhipu/glm-4.5-air', { roleModel: 'main' });
    await b.until(/value="zhipu\/glm-4\.5-air" selected translate="no"/, '保存模型');
    assert.equal((await other('role.get', {})).roles.main.model.configured, 'zhipu/glm-4.5-air');
    assert.equal((b.html().match(/网络：开启/g) ?? []).length, 1);
    // worker 是“可用模型”多选，勾了立即保存；只剩一个时它不能取消
    assert.doesNotMatch(b.html(), /id="sys-model-worker"/);
    b.check({ poolPick: 'zhipu/glm-4.5-air' }, true);
    await b.until(/data-pool-pick="zhipu\/glm-4\.5-air" checked disabled/, '勾第一个可用模型');
    b.check({ poolPick: 'zhipu/glm-4.6' }, true);
    await b.until(/data-pool-pick="zhipu\/glm-4\.6" checked>/, '勾第二个可用模型');
    assert.deepEqual((await other('role.get', {})).roles.worker.models.configured, ['zhipu/glm-4.6', 'zhipu/glm-4.5-air']);
    b.check({ poolPick: 'zhipu/glm-4.5-air' }, false);
    await b.until(/data-pool-pick="zhipu\/glm-4\.6" checked disabled/, '取消一个');
    assert.deepEqual((await other('role.get', {})).roles.worker.models.configured, ['zhipu/glm-4.6']);
    assert.deepEqual(b.problems.splice(0), []);
  });

  test("账号：修改密码", { timeout: 30000 }, async () => {
    // 账号：修改密码的校验和错误在字段下，密码不进页面 HTML
    go('accounts');
    b.act('pw-open');
    b.act('pw-save');
    assert.match(b.html(), /<span class="field-err" id="e-pwCurrent">请填写当前密码<\/span>/);
    b.input({ field: 'pwCurrent' }, 'wrong-password-123');
    b.input({ field: 'pwNew' }, 'new-smoke-password');
    b.input({ field: 'pwConfirm' }, 'other-password');
    b.act('pw-save');
    assert.match(b.html(), /两次输入的新密码不一致/);
    b.input({ field: 'pwConfirm' }, 'new-smoke-password');
    b.act('pw-save');
    await b.until(/当前密码不正确/, '当前密码不对');
    assert.doesNotMatch(b.html(), /wrong-password-123|new-smoke-password/);
    b.input({ field: 'pwCurrent' }, PASSWORD);
    b.act('pw-save');
    await b.until(/密码已修改/, '改好密码');
    assert.doesNotMatch(b.html(), /role="dialog"/);
    await b.quiet();
    assert.deepEqual(b.problems.splice(0), ['user.set_password CURRENT_PASSWORD_INCORRECT']);
  });

  test('凭证：四类纯认证、只写密文和更新版本', { timeout: 30000 }, async () => {
    go('credentials');
    await b.until(/还没有凭证/, '凭证空状态');
    assert.match(b.html(), /class="split prog-split"><div class="card prog-list conn-list"><div class="search cred-search"><input[^>]*id="cred-q"[^]*<select[^>]*id="cred-type"[^]*<ul><li class="card-empty"><span>还没有凭证<\/span><button[^>]*id="cred-new-empty" data-act="cred-new"/);
    assert.doesNotMatch(b.html(), /prog-detail|没有匹配的凭证/);
    b.act('cred-new');
    assert.match(b.html(), /class="modal modal-cred modal-md modal-fixed"[^]*添加凭证[^]*aria-label="关闭"[^]*<select class="sel" id="f-cred-type"[^]*id="f-name"/);
    assert.deepEqual([...b.html().match(/id="f-cred-type"[^>]*>(.*?)<\/select>/s)[1].matchAll(/<option value="(\w+)"/g)].map(m => m[1]), ['token', 'password', 'key', 'headers']);
    b.change('f-cred-type', 'password');
    b.act('cred-save');
    assert.match(b.html(), /id="e-name">请填写名称/);
    assert.match(b.html(), /id="e-username">请填写用户名/);
    assert.match(b.html(), /id="e-secret">请填写密码/);
    b.input({ field: 'name' }, 'basic-api');
    b.input({ field: 'username' }, 'ops');
    b.input({ field: 'secret' }, 'fake-basic-password');
    b.act('cred-save');
    await b.until(/<dt>用户名<\/dt><dd translate="no">ops/, '账号密码详情');
    assert.doesNotMatch(b.html(), /fake-basic-password|目标范围|管理规则|cred-copy/);

    b.act('cred-add');
    b.input({ field: 'name' }, 'shop-dev');
    b.change('f-cred-type', 'password');
    b.input({ field: 'secret' }, 'fake-password-discarded');
    b.change('f-cred-type', 'token');
    assert.match(b.html(), /id="f-name"[^>]*value="shop-dev"/);
    assert.doesNotMatch(b.html(), /id="f-username"|id="f-url"/);
    b.act('cred-save');
    assert.match(b.html(), /id="e-secret">请填写令牌/);
    b.input({ field: 'secret' }, 'fake-token-not-real');
    b.act('cred-save');
    await b.until(/<h2 class="item-main"><code translate="no">shop-dev<\/code><\/h2>[^]*cred-secret-val" translate="no">••••••••<\/code><span class="muted small">· <code translate="no">v1<\/code><\/span><button[^>]*id="cred-reveal"/, '令牌凭证');
    const list = async () => (await other('credential.list', {})).credentials;
    shopDev = (await list()).find(c => c.name === 'shop-dev');
    assert.deepEqual(shopDev.fields, {});
    assert.deepEqual(shopDev.used_by, []);
    // 详情页点击眼睛图标可查看明文，再点击隐藏，切换凭证自动清空
    b.act('cred-reveal', { id: shopDev.id });
    await b.until(/cred-secret-val" translate="no">fake-token-not-real<\/code>/, '详情页查看令牌明文');
    b.act('cred-reveal', { id: shopDev.id });
    await b.until(/cred-secret-val" translate="no">••••••••<\/code>/, '详情页隐藏令牌明文');
    assert.doesNotMatch(b.html(), /fake-token-not-real/);
    b.act('cred-reveal', { id: shopDev.id });
    await b.until(/fake-token-not-real/, '再次查看令牌明文');
    const basicApi = (await list()).find(c => c.name === 'basic-api');
    b.act('cred-sel', { id: basicApi.id });
    assert.doesNotMatch(b.html(), /fake-token-not-real/);
    b.act('cred-sel', { id: shopDev.id });
    assert.doesNotMatch(b.html(), /fake-token-not-real/);
    // 详情页点 A 眼睛后、响应返回前通过搜索筛切到 B 再切回 A，旧响应被作废，A 仍保持掩码态
    let releaseDetailReveal;
    const detailRevealStarted = new Promise(resolve => {
      onFetch = (_name, response, _args, path) => {
        if (!path?.endsWith('/reveal')) return response;
        onFetch = null;
        resolve();
        return new Promise(done => { releaseDetailReveal = () => done(response); });
      };
    });
    b.act('cred-reveal', { id: shopDev.id });
    await detailRevealStarted;
    assert.match(b.html(), /id="cred-reveal"[^>]*disabled/);
    b.inputId('cred-q', 'basic-api');
    assert.match(b.html(), /<h2 class="item-main"><code translate="no">basic-api<\/code><\/h2>/);
    b.inputId('cred-q', '');
    assert.match(b.html(), /<h2 class="item-main"><code translate="no">shop-dev<\/code><\/h2>/);
    releaseDetailReveal();
    await b.quiet();
    assert.match(b.html(), /cred-secret-val" translate="no">••••••••<\/code>/);
    assert.doesNotMatch(b.html(), /fake-token-not-real/);

    b.act('cred-edit', { id: shopDev.id });
    assert.match(b.html(), /class="txt is-masked" id="f-secret"[^>]*placeholder="••••••••"[^]*id="cred-secret-toggle"/);
    // 弹窗内点眼睛查看后不修改直接保存，不递增版本、不把掩码当作真值提交
    b.act('cred-secret-toggle');
    await b.until(/id="f-secret"[^>]*type="text"/, '编辑弹窗查看令牌明文');
    b.input({ field: 'name' }, 'shop-qa');
    b.push({ type: 'approval', approval: { id: 999, state: 'waiting', project: 'acme-web', channel: 'ch1' } });
    await b.until(/data-field="name"[^>]*value="shop-qa"/, '推送刷新保留凭证名称');
    b.act('cred-save');
    b.act('modal-close');
    b.act('newch');
    await b.quiet();
    assert.match(b.html(), /<h2 id="m-title">新建频道<\/h2>/);
    b.act('modal-close');
    assert.equal((await list()).find(c => c.id === shopDev.id).version, 1);
    b.act('cred-edit', { id: shopDev.id });
    b.input({ field: 'name' }, 'basic-api');
    b.act('cred-save');
    assert.match(b.html(), /id="e-name">已有同名凭证/);
    b.input({ field: 'name' }, 'shop-dev');
    b.input({ field: 'secret' }, 'fake-token-2');
    b.act('cred-save');
    await b.until(/cred-secret-val" translate="no">••••••••<\/code><span class="muted small">· <code translate="no">v2<\/code><\/span>/, '换令牌');

    b.act('cred-add');
    b.change('f-cred-type', 'key');
    assert.match(b.html(), /<textarea class="txt area secret" id="f-secret"[^>]*data-secret="1"/);
    b.input({ field: 'name' }, 'web1');
    b.input({ field: 'secret' }, 'fake-key-line-1\nfake-key-line-2');
    b.act('cred-save');
    await b.until(/<h2 class="item-main"><code translate="no">web1<\/code><\/h2>[^]*cred-secret-val" translate="no">••••••••<\/code><span class="muted small">· <code translate="no">v1<\/code><\/span>/, '密钥凭证');
    assert.deepEqual((await list()).find(c => c.name === 'web1').fields, {});
    assert.doesNotMatch(b.html(), /fake-key-line/);

    b.act('cred-add');
    b.change('f-cred-type', 'headers');
    assert.doesNotMatch(b.html(), /id="f-secret"|id="f-username"/);
    b.input({ field: 'name' }, 'crm');
    b.act('cred-save');
    assert.match(b.html(), /请填写至少一项请求头/);
    b.input({ field: 'hdrKnew' }, 'X-Tenant');
    b.input({ field: 'hdrVnew' }, 'fake-tenant');
    b.act('hdr-add');
    b.input({ field: 'hdrKnew' }, 'x-tenant');
    b.input({ field: 'hdrVnew' }, 'fake-removed');
    b.act('cred-save');
    assert.match(b.html(), /请求头名称不能重复/);
    b.input({ field: 'hdrKnew' }, 'X-Removed');
    b.act('cred-save');
    await b.until(/<code translate="no">X-Removed<\/code>/, '已保存请求头');
    const crm = (await list()).find(c => c.name === 'crm');
    assert.deepEqual([crm.fields, crm.header_names, crm.has_secret], [{}, ['X-Tenant', 'X-Removed'], false]);
    b.act('cred-edit', { id: crm.id });
    assert.match(b.html(), /编辑 crm<\/h2><span class="modal-meta">请求头<\/span>/);
    assert.doesNotMatch(b.html(), /id="f-cred-type"/);
    assert.match(b.html(), /data-field="hdrV0" value="" placeholder="••••••••"[^]*id="hdr-eye-0"/);
    // 点第 1 行眼睛后、响应返回前删除第 1 行，旧响应绝不写入第 2 行（现第 1 行）
    let releaseHdrReveal;
    const hdrRevealStarted = new Promise(resolve => {
      onFetch = (_name, response, _args, path) => {
        if (!path?.endsWith('/reveal')) return response;
        onFetch = null;
        resolve();
        return new Promise(done => { releaseHdrReveal = () => done(response); });
      };
    });
    b.act('hdr-secret-toggle', { i: '0' });
    await hdrRevealStarted;
    b.act('hdr-del', { i: '0' });
    releaseHdrReveal();
    await b.quiet();
    assert.match(b.html(), /data-field="hdrK0" value="X-Removed"[^]*type="password" data-secret="1" data-field="hdrV0" value="" placeholder="••••••••"/);
    assert.doesNotMatch(b.html(), /fake-tenant|fake-removed/);
    b.act('modal-close');
    b.act('cred-edit', { id: crm.id });
    b.act('hdr-secret-toggle', { i: '0' });
    await b.until(/type="text" data-secret="1" data-field="hdrV0"/, '编辑请求头查看明文');
    // 重命名已揭示行后直接保存，不会把旧请求头明文当作新请求头值绕过必填校验
    b.input({ field: 'hdrK0' }, 'X-Tenant-New');
    assert.match(b.html(), /data-field="hdrK0" value="X-Tenant-New"[^]*type="password" data-secret="1" data-field="hdrV0" value="" placeholder="值"/);
    b.act('cred-save');
    assert.match(b.html(), /请填写请求头的值/);
    b.input({ field: 'hdrK0' }, 'X-Tenant');
    b.input({ field: 'hdrK1' }, 'X-Region');
    b.act('cred-save');
    assert.match(b.html(), /请填写请求头的值/);
    b.act('hdr-del', { i: '1' });
    b.input({ field: 'hdrKnew' }, 'X-Region');
    b.input({ field: 'hdrVnew' }, 'fake-region');
    b.act('cred-save');
    await b.until(/<code translate="no">X-Region<\/code>/, '请求头更新');
    const updated = (await list()).find(c => c.id === crm.id);
    assert.deepEqual([updated.header_names, updated.version], [['X-Tenant', 'X-Region'], 2]);
    assert.doesNotMatch(b.html(), /fake-tenant|fake-region|X-Removed/);
    const preview = await other('connector.read', { spec: `${api}/headers.json`, credential: crm.id });
    assert.equal(preview.cmds.length, 7);

    b.inputId('cred-type', 'headers');
    assert.match(b.html(), /data-act="cred-sel"[^>]*><code translate="no">crm<\/code>/);
    assert.doesNotMatch(b.html(), /data-act="cred-sel"[^>]*><code translate="no">shop-dev<\/code>/);
    b.inputId('cred-type', 'all');
    assert.deepEqual(b.problems.splice(0), []);
  });

  test('应用和连接器单列表、连接器安装与差异更新、应用配置及跨页引用', { timeout: 30000 }, async () => {
    go('apps');
    await b.until(/data-act="svc-sel"[^>]*data-v="browser"/, '没有已添加应用时仍列内置应用');
    b.act('svc-add');
    assert.match(b.html(), /id="svc-connector"[^>]*>[^]*<option value="peer"[^>]*>节点/);
    assert.doesNotMatch(b.html(), /id="svc-next"[^>]*disabled/);
    assert.doesNotMatch(b.html(), /octopus\.client|app-new-cred/);
    b.act('modal-close');
    go('connectors');
    await b.until(/data-act="pg-sel" data-v="peer" aria-current="true"/, '没有外部连接器时默认选中节点');
    assert.doesNotMatch(b.html(), /id="pg-(edit|del)"/);
    b.act('pg-new');
    assert.doesNotMatch(b.html(), /id="pg-type"|id="f-name"/);
    assert.match(b.html(), /id="pg-save"[^>]*disabled/);
    b.input({ field: 'spec' }, `${api}/locked.json`);
    b.act('pg-read');
    await b.until(/无法读取连接器/, '读取失败');
    b.input({ field: 'spec' }, `${api}/openapi.json`);
    b.act('pg-read');
    await b.until(/1 · http[^]*id="pg-tab-opts" aria-selected="true"/, '自动识别 HTTP 并默认选中选项');
    assert.deepEqual([...b.html().matchAll(/id="pg-tab-(\w+)"/g)].map(m => m[1]), ['opts', 'cmds', 'events']);
    assert.match(b.html(), /data-field="name"[^>]*value="shop"/);
    assert.match(b.html(), /应用地址/);
    assert.match(b.html(), /id="pg-tab-events"[^>]*><span>事件<\/span><span class="pg-count muted small">2<\/span>/);
    b.act('pg-modal-tab', { v: 'events' });
    assert.match(b.html(), /shop\.order\.created[^]*New order created &lt;script&gt;alert\(1\)&lt;\/script&gt;[^]*shop\.order\.refunded/);
    b.pgList.scrollTop = 36;
    b.act('pg-modal-tab', { v: 'cmds' });
    assert.equal(b.pgList.scrollTop, 0);
    assert.match(b.html(), /id="pg-cq"/);
    b.pgList.scrollTop = 180;
    b.act('pg-modal-tab', { v: 'events' });
    assert.equal(b.pgList.scrollTop, 36);
    b.act('pg-modal-tab', { v: 'cmds' });
    assert.equal(b.pgList.scrollTop, 180);
    b.inputId('pg-cq', 'refund');
    assert.match(b.html(), /shop\.refund/);
    assert.doesNotMatch(b.html(), /shop\.product_1/);
    b.act('pg-cmd-open', { v: 'shop.refund' }, 'pg-t-1');
    assert.match(b.html(), /class="pg-params"/);
    b.act('pg-modal-tab', { v: 'opts' });
    assert.match(b.html(), /应用地址/);
    b.act('pg-modal-tab', { v: 'cmds' });
    assert.match(b.html(), /value="refund"/);
    assert.equal(b.pgList.scrollTop, 180);
    b.input({ field: 'spec' }, `${api}/updated.json`);
    assert.match(b.html(), /id="pg-save"[^>]*disabled/);
    b.input({ field: 'spec' }, `${api}/openapi.json`);
    b.act('pg-read');
    await b.until(() => b.pgList.scrollTop === 0, '重新读取后重置列表滚动位置');
    b.act('pg-save');
    await b.until(/data-act="pg-sel" data-v="shop" aria-current="true"[^]*去添加应用/, '安装成功与添加入口');
    const connectorRows = () => [...b.html().matchAll(/<button [^>]*data-act="pg-sel" data-v="([^"]+)"[^>]*>(.*?)<\/button>/g)].map(([, name, row]) => [name, row]);
    assert.deepEqual(connectorRows(), [
      ['shop', '<code translate="no">shop</code>'],
      ['peer', '<code translate="no">peer</code><span class="tag">内置</span>'],
      ['git', '<code translate="no">git</code><span class="tag">未启动</span>'],
      ['ssh', '<code translate="no">ssh</code><span class="tag">未启动</span>'],
    ]);
    b.inputId('pg-q', 'peer.cancel');
    assert.deepEqual(connectorRows().map(([name]) => name), ['peer']);
    b.inputId('pg-q', 'shop.refund');
    assert.deepEqual(connectorRows().map(([name]) => name), ['shop']);
    b.inputId('pg-q', '');
    assert.deepEqual((await other('connector.list')).connectors.map(c => c.name), ['shop']);
    b.act('svc-add-from-connector', { v: 'shop' });
    await b.until(/value="shop" selected[^>]*>shop/, '预选连接器');
    assert.match(b.html(), /aria-current="step"[^]*选择连接器[^]*认证与选项[^]*选择功能/);
    assert.match(b.html(), /<span>连接器 <span class="req" aria-hidden="true">\*<\/span><\/span><select class="sel" id="svc-connector"/);
    assert.doesNotMatch(b.html(), /octopus\.client|app-new-cred|id="svc-credential"/);
    const fieldTarget = (field, value, errId) => {
      const attrs = new Map([['aria-invalid', 'true'], ...(errId ? [['aria-describedby', errId]] : [])]);
      let errNode = { id: errId ?? '', remove() { errNode = null; } };
      const el = {
        id: `f-${field}`, dataset: { field }, value,
        getAttribute: name => attrs.get(name) ?? null,
        setAttribute: (name, v) => attrs.set(name, v),
        removeAttribute: name => attrs.delete(name),
        closest: sel => (sel === '.field' ? { querySelector: s => (s === '.field-err' ? errNode : null) } : null),
      };
      return { el, attrs, hasErr: () => errNode !== null };
    };
    b.act('svc-next');
    assert.match(b.html(), /id="f-name"[^>]*aria-invalid="true"[^]*请填写名称/);
    const beforeNameClear = `${b.html()}<!-- keep-name-input -->`;
    b.root.innerHTML = beforeNameClear;
    const nameInput = fieldTarget('name', 'fetch', 'e-name');
    const nameInputRef = nameInput.el;
    b.root.on.input({ target: nameInput.el });
    assert.equal(b.html(), beforeNameClear);
    assert.equal(nameInput.el, nameInputRef);
    assert.equal(nameInput.attrs.has('aria-invalid'), false);
    assert.equal(nameInput.attrs.has('aria-describedby'), false);
    assert.equal(nameInput.hasErr(), false);
    b.act('svc-next');
    assert.match(b.html(), /id="f-name"[^>]*aria-invalid="true"[^]*已有同名应用/);
    const beforeDupClear = `${b.html()}<!-- keep-dup-input -->`;
    b.root.innerHTML = beforeDupClear;
    const dupInput = fieldTarget('name', 'shop_dev', 'e-name');
    b.root.on.input({ target: dupInput.el });
    assert.equal(b.html(), beforeDupClear);
    assert.equal(dupInput.attrs.has('aria-invalid'), false);
    assert.equal(dupInput.attrs.has('aria-describedby'), false);
    assert.equal(dupInput.hasErr(), false);
    b.act('svc-next');
    assert.match(b.html(), /aria-current="step"[^]*认证与选项/);
    assert.match(b.html(), /id="svc-more"[^>]*aria-expanded="true"/);
    assert.doesNotMatch(b.html(), /app-new-cred|svc-new-cred/);
    b.act('svc-next');
    assert.match(b.html(), /请填写此项/);
    const beforeUrlClear = `${b.html()}<!-- keep-url-input -->`;
    b.root.innerHTML = beforeUrlClear;
    const urlInput = fieldTarget('config:base_url', api);
    b.root.on.input({ target: urlInput.el });
    assert.equal(b.html(), beforeUrlClear);
    assert.equal(urlInput.attrs.has('aria-invalid'), false);
    assert.equal(urlInput.hasErr(), false);
    b.inputId('svc-credential', shopDev.id);
    assert.doesNotMatch(b.html(), /请填写此项/);
    b.input({ field: 'config:limit' }, '4');
    b.input({ field: 'config:active' }, 'true');
    b.input({ field: 'config:tier' }, 'pro');
    b.act('svc-next');
    assert.match(b.html(), /已启用 7 \/ 7/);
    b.inputId('svc-wizard-q', 'refund');
    assert.doesNotMatch(b.html(), /app-switch-shop\.product_1/);
    b.act('svc-wizard-open', { v: 'shop.refund' });
    assert.match(b.html(), /class="pg-params"/);
    b.act('svc-wizard-toggle', { v: 'shop.refund' });
    assert.match(b.html(), /已启用 6 \/ 7/);
    b.act('svc-step', { v: '2' });
    assert.match(b.html(), /data-field="config:limit"[^>]*value="4"/);
    b.act('svc-next');
    assert.match(b.html(), /id="app-switch-shop\.refund"[^>]*aria-label="启用 shop\.refund">/);
    b.act('svc-save');
    await b.until(/id="svc-edit"[^]*id="svc-detail-tab-opts" aria-selected="true"/, '应用详情三标签默认选项');
    const appRows = () => [...b.html().matchAll(/<button [^>]*data-act="svc-sel" data-v="([^"]+)"[^>]*>(.*?)<\/button>/g)].map(([, name, row]) => [name, row]);
    assert.deepEqual(appRows()[0], ['shop_dev', '<code translate="no">shop_dev</code>']);
    assert.ok(appRows().slice(1).every(([name, html]) => html === `<code translate="no">${name}</code><span class="tag">内置</span>`));
    const sidebar = () => b.html().split('class="card prog-list conn-list"')[1].split('</ul>')[0];
    assert.doesNotMatch(sidebar(), /role="tab/);
    b.inputId('svc-q', 'shop-dev');
    assert.deepEqual(appRows().map(([name]) => name), ['shop_dev']);
    b.inputId('svc-q', 'fetch.page');
    assert.deepEqual(appRows().map(([name]) => name), ['fetch']);
    b.inputId('svc-q', '');
    b.act('svc-detail-tab', { v: 'cmds' });
    await b.until(/id="app-cq"/, '应用功能可搜索');
    const stored = async () => (await other('app.list')).apps.find(a => a.name === 'shop_dev');
    assert.deepEqual((await stored()).config, { region: 'us', limit: 4, active: true, tier: 'pro', base_url: api });
    assert.deepEqual([(await stored()).connector, (await stored()).credential.id], ['shop', shopDev.id]);
    assert.deepEqual((await other('credential.list')).credentials.find(c => c.id === shopDev.id).used_by, ['shop_dev']);
    b.inputId('app-cq', 'refund');
    b.act('svc-cmd-open', { v: 'shop_dev|shop.refund' });
    assert.match(b.html(), /class="pg-params"/);
    assert.equal((await stored()).cmds.find(c => c.name === 'shop.refund').enabled, false);
    assert.equal((await stored()).cmds.find(c => c.name !== 'shop.refund').enabled, true);
    b.act('svc-detail-tab', { v: 'opts' });
    b.act('svc-cred', { id: shopDev.id });
    await b.until(/id="cred-del"[^>]*disabled[^]*关联应用[^]*shop_dev/, '凭证删除保护及反向链接');
    b.act('svc-open', { v: 'shop_dev' });
    b.act('pg-goto', { v: 'shop' });
    await b.until(/id="pg-del"[^>]*disabled/, '连接器卸载保护');
    b.act('pg-edit', { v: 'shop' });
    b.input({ field: 'spec' }, `${api}/updated.json`);
    b.act('pg-read');
    await b.until(/id="pg-tab-opts" aria-selected="true"[^]*Tenant/, '更新读取默认选中选项');
    b.act('pg-modal-tab', { v: 'cmds' });
    assert.match(b.html(), /\+1 · ~2 · −1/);
    b.act('pg-only');
    assert.match(b.html(), /接口变更/);
    b.act('pg-modal-tab', { v: 'opts' });
    assert.match(b.html(), /Tenant/);
    b.act('pg-save');
    await b.until(/2 · http[^]*连接器地址/, '更新连接器');
    b.act('svc-open', { v: 'shop_dev' });
    await b.until(/待补充配置/, '新必填项触发状态');
    assert.equal((await stored()).needs_config, true);
    b.act('svc-edit', { v: 'shop_dev' });
    assert.doesNotMatch(b.html(), /app-steps|svc-new-cred|app-new-cred|id="f-name"|readonly/);
    assert.match(b.html(), /<dl class="kv"><dt>名称<\/dt><dd><code translate="no">shop_dev<\/code><\/dd><\/dl><dl class="kv"><dt>连接器<\/dt><dd><code translate="no">shop<\/code><\/dd><\/dl>/);
    assert.match(b.html(), /id="svc-more"[^>]*aria-expanded="true"/);
    b.input({ field: 'config:tenant' }, 'acme');
    b.act('svc-save');
    await b.until(/新(?:增)|id="svc-edit"/, '配置已补齐');
    await b.quiet();
    const saved = await stored();
    assert.equal(saved.needs_config, false);
    assert.equal(saved.cmds.find(c => c.name === 'shop.refund').enabled, false);
    assert.equal(saved.cmds.find(c => c.name === 'shop.new_orders').enabled, false);
    await other('connector.install', { name: 'unused', spec: `${api}/public.json` });
    b.act('pg-goto', { v: 'unused' });
    await b.until(/id="pg-del"[^>]*data-v="unused">卸载/, '未引用连接器可以卸载');
    assert.match(b.html(), /id="pg-detail-tab-events"[^>]*><span>事件<\/span><\/button>/);
    b.act('pg-modal-tab', { v: 'events' });
    assert.match(b.html(), /无自定义事件/);
    b.act('pg-del', { v: 'unused' });
    b.act('pg-del-ok');
    await b.quiet();
    assert.deepEqual((await other('connector.list')).connectors.map(c => c.name), ['shop']);
    await other('connector.install', { name: 'conductor', spec: `${api}/public.json` });
    b.act('svc-open', { v: 'shop_dev' });
    await b.until(/<h1>应用<\/h1>/, '应用页');
    b.act('svc-add');
    await b.until(/<option value="conductor"/, '已安装连接器可选');
    b.input({ field: 'name' }, 'shop_reset');
    b.inputId('svc-connector', 'conductor');
    b.act('svc-next');
    assert.match(b.html(), /该连接器无需额外配置/);
    assert.doesNotMatch(b.html(), /id="svc-credential"|id="svc-more"/);
    b.act('svc-next');
    assert.match(b.html(), /已启用 1 \/ 1/);
    b.act('svc-wizard-toggle', { v: 'conductor.list_orders' });
    assert.match(b.html(), /已启用 0 \/ 1/);
    b.act('svc-step', { v: '1' });
    b.inputId('svc-connector', 'shop');
    b.inputId('svc-connector', 'conductor');
    b.act('svc-next');
    b.act('svc-next');
    assert.match(b.html(), /已启用 1 \/ 1/);
    b.act('modal-close');
  });

  test('内置 fetch 编辑、数组配置和功能启停', { timeout: 30000 }, async () => {
    go('apps');
    b.act('svc-sel', { v: 'daemon' });
    b.act('svc-detail-tab', { v: 'cmds' });
    await b.until(/app\.list/, '内置 daemon 应用功能');
    assert.doesNotMatch(b.html(), /token\.grant_|inbox\.read/);
    b.act('svc-sel', { v: 'fetch' });
    b.act('svc-detail-tab', { v: 'cmds' });
    await b.until(/fetch\.get[^]*fetch\.page/, '内置 fetch 和两条功能');
    b.act('svc-detail-tab', { v: 'opts' });
    assert.deepEqual((await other('app.list')).apps.filter(a => a.builtin).map(a => a.name).sort(), ['artifact', 'browser', 'canvas', 'daemon', 'fetch', 'fs', 'schedules', 'shell', 'ui']);
    assert.doesNotMatch(b.html(), /id="svc-del"/);
    b.act('svc-edit', { v: 'fetch' });
    assert.doesNotMatch(b.html(), /id="svc-credential"|id="svc-connector"/);
    assert.match(b.html(), /id="svc-more"[^>]*aria-expanded="true"/);
    for (const field of ['allow_domains', 'deny_domains', 'proxy', 'timeout_sec', 'max_kb']) {
      assert.ok(b.html().includes(`id="f-config:${field}"`), field);
    }
    b.input({ field: 'config:allow_domains' }, 'docs.example.test, api.example.test\ncdn.example.test');
    b.input({ field: 'config:deny_domains' }, 'private.example.test');
    b.input({ field: 'config:proxy' }, 'http://proxy.example.test:8080');
    b.input({ field: 'config:timeout_sec' }, '20');
    b.input({ field: 'config:max_kb' }, '512');
    b.act('svc-save');
    await b.until(/docs\.example\.test, api\.example\.test, cdn\.example\.test/, '显示域名配置');
    const fetchApp = async () => (await other('app.list')).apps.find(a => a.name === 'fetch');
    assert.deepEqual((await fetchApp()).config, { allow_domains: ['docs.example.test', 'api.example.test', 'cdn.example.test'], deny_domains: ['private.example.test'], proxy: 'http://proxy.example.test:8080', timeout_sec: 20, max_kb: 512 });
    b.act('svc-edit', { v: 'fetch' });
    assert.match(b.html(), /id="svc-more"[^>]*aria-expanded="true"/);
    b.act('modal-close');
    b.act('svc-detail-tab', { v: 'cmds' });
    b.act('svc-cmd-open', { v: 'fetch|fetch.get' });
    await b.until(/输入 schema[^]*&quot;url&quot;/, '抓取功能的入参');
    b.act('svc-cmd-toggle', { v: 'fetch|fetch.get' });
    await b.quiet();
    assert.equal((await fetchApp()).cmds.find(c => c.name === 'fetch.get').enabled, false);
    // 应用级全局启用/禁用总开关：内置能力应用可切换，核心调度应用（daemon）不渲染总开关
    assert.match(b.html(), /id="svc-enable"[^>]*checked/);
    b.act('svc-enable', { v: 'fetch' });
    await b.until(/class="pill s-idle">已禁用<\/span>/, '禁用 fetch 后展示已禁用状态');
    assert.equal((await fetchApp()).enabled, false);
    assert.match(b.html(), /id="app-switch-fetch\|fetch\.get"[^>]*disabled/);
    b.act('svc-enable', { v: 'fetch' });
    await b.quiet();
    assert.equal((await fetchApp()).enabled, true);
    assert.doesNotMatch(b.html(), /class="pill s-idle">已禁用<\/span>/);
    b.act('svc-sel', { v: 'daemon' });
    assert.doesNotMatch(b.html(), /id="svc-enable"/);
  });

  test('应用：签发、复制、重置并吊销 HTTP 入站令牌', { timeout: 30000 }, async () => {
    assert.doesNotMatch(b.html(), /data-act="svc-ingest-issue"/);
    b.act('svc-open', { v: 'shop_dev' });
    await b.until(/HTTP 入站令牌[^]*未签发[^]*生成入站令牌/, '未签发');
    b.act('svc-detail-tab', { v: 'events' });
    assert.match(b.html(), /<ul class="pg-items app-events">[^]*<code translate="no">shop\.order\.created<\/code>[^]*New order created &lt;script&gt;alert\(1\)&lt;\/script&gt;[^]*<code translate="no">shop\.order\.refunded<\/code>/);
    assert.doesNotMatch(b.html(), /<script>alert\(1\)<\/script>|事件推送|WebSocket 实时/);
    b.act('svc-detail-tab', { v: 'opts' });
    b.act('svc-ingest-issue', { v: 'shop_dev' });
    await b.until(/modal-sm[^]*入站令牌已签发[^]*只显示这一次/, '一次性令牌');
    const readToken = () => /<code id="token-val" translate="no">([\w-]{43})<\/code>/.exec(b.html())?.[1];
    const token = readToken();
    assert.ok(token);
    b.act('tok-copy');
    await b.until(/已复制/, '复制令牌');
    assert.ok(b.copied.at(-1) === token, '剪贴板应收到本次签发的令牌');
    b.act('modal-close');
    await b.until(/HTTP 入站令牌[^]*已签发[^]*重置入站令牌/, '已签发');
    assert.ok(!b.html().includes(token));
    b.act('svc-ingest-issue', { v: 'shop_dev' });
    assert.match(b.html(), /重置入站令牌？/);
    b.act('svc-ingest-ok');
    await b.until(/入站令牌已签发/, '重置签发');
    const next = readToken();
    assert.ok(next && next !== token, '重置应签发新令牌');
    b.act('modal-close');
    b.act('svc-ingest-revoke', { v: 'shop_dev' });
    assert.match(b.html(), /吊销令牌？/);
    assert.equal((await other('app.get', { name: 'shop_dev' })).event_ingest_key_set, true);
    b.act('svc-ingest-ok');
    await b.until(/HTTP 入站令牌[^]*未签发[^]*生成入站令牌/, '吊销后刷新');
    assert.doesNotMatch(b.html(), /data-act="svc-ingest-revoke"/);
    assert.ok(![b.html(), ...b.problems].some(text => text.includes(next) || text.includes(token)));
    assert.equal((await other('app.get', { name: 'shop_dev' })).event_ingest_key_set, false);
  });

  test('应用：WS 连接器展示自定义事件列表与说明，不显示传输协议或入站令牌', { timeout: 30000 }, async () => {
    await other('connector.install', { name: 'ws_events', spec: `${api}/ws-events.json` });
    await other('app.add', { name: 'ws_demo', connector: 'ws_events', config: { base_url: api } });
    try {
      b.act('svc-open', { v: 'ws_demo' });
      await b.until(/<h2 class="item-main"><code translate="no">ws_demo<\/code><\/h2>[^]*id="svc-detail-tab-events"[^>]*><span>事件<\/span><span class="pg-count muted small">2<\/span>/, 'WS 应用事件角标');
      assert.doesNotMatch(b.html(), /事件推送|WebSocket 实时|HTTP 入站令牌|data-act="svc-ingest-issue"/);
      b.act('svc-detail-tab', { v: 'events' });
      await b.until(/<ul class="pg-items app-events">[^]*<code translate="no">ws_events\.message<\/code>/, 'WS 自定义事件列表');
      assert.match(b.html(), /<code translate="no">ws_events\.message<\/code>[^]*Live message &lt;b&gt;received&lt;\/b&gt;[^]*<code translate="no">ws_events\.ping<\/code>/);
      assert.doesNotMatch(b.html(), /<b>received<\/b>|事件推送|WebSocket 实时|HTTP 入站令牌|data-act="svc-ingest-issue"/);
      b.act('pg-goto', { v: 'ws_events' });
      await b.until(/id="pg-detail-tab-events"[^>]*><span>事件<\/span><span class="pg-count muted small">2<\/span>/, '连接器详情事件角标');
      assert.deepEqual([...b.html().matchAll(/id="pg-detail-tab-(\w+)"/g)].map(m => m[1]), ['opts', 'cmds', 'events']);
      assert.match(b.html(), /id="pg-detail-tab-opts" aria-selected="true"/);
      b.act('pg-modal-tab', { v: 'events' });
      assert.match(b.html(), /<code id="pg-detail-ev-i-0" translate="no">ws_events\.message<\/code>[^]*Live message &lt;b&gt;received&lt;\/b&gt;[^]*ws_events\.ping/);
      b.act('pg-cmd-open', { v: 'event:ws_events.message' }, 'pg-detail-ev-t-0');
      assert.match(b.html(), /<span class="pg-sub">载荷<\/span>[^]*room[^]*Room ID/);
    } finally {
      await other('app.remove', { name: 'ws_demo' });
      await other('connector.uninstall', { name: 'ws_events' });
    }
  });

  test('连接器事件：无顶层 properties 展示转义只读 JSON，异常 type 数组不抛错', { timeout: 30000 }, async () => {
    assert.deepEqual(
      paramsOf({ properties: { weird: { type: [Object.create(null), 123, 'string', 'null'], description: 'Safe' } } }),
      [{ name: 'weird', required: false, description: 'Safe', type: 'string | null' }],
    );
    assert.deepEqual(paramsOf({ properties: ['not-an-object'] }), []);
    await other('connector.install', { name: 'edge_events', spec: `${api}/edge-events.json` });
    try {
      b.act('pg-goto', { v: 'edge_events' });
      await b.until(/id="pg-detail-tab-events"[^>]*><span>事件<\/span><span class="pg-count muted small">3<\/span>/, '边界事件连接器详情');
      b.act('pg-modal-tab', { v: 'events' });
      assert.match(b.html(), /id="pg-detail-ev-t-0"[^>]*edge_events\.map[^]*id="pg-detail-ev-t-1"[^>]*edge_events\.items[^]*id="pg-detail-ev-t-2"[^>]*edge_events\.weird_type/);
      b.act('pg-cmd-open', { v: 'event:edge_events.map' }, 'pg-detail-ev-t-0');
      assert.match(b.html(), /<span class="pg-sub">载荷<\/span><pre translate="no">[^]*&quot;additionalProperties&quot;[^]*&lt;b&gt;tag&lt;\/b&gt;[^]*<\/pre>/);
      assert.doesNotMatch(b.html(), /<b>tag<\/b>/);
      b.act('pg-cmd-open', { v: 'event:edge_events.items' }, 'pg-detail-ev-t-1');
      assert.match(b.html(), /<span class="pg-sub">载荷<\/span><pre translate="no">[^]*&quot;items&quot;[^]*<\/pre>/);
      b.act('pg-cmd-open', { v: 'event:edge_events.weird_type' }, 'pg-detail-ev-t-2');
      assert.match(b.html(), /<code translate="no">kind<\/code><span class="muted small" translate="no">string \| integer<\/span>/);
    } finally {
      await other('connector.uninstall', { name: 'edge_events' });
    }
  });

  test('Peer 应用：内置节点、多地址创建编辑、项目选项和远端事件订阅', { timeout: 30000 }, async t => {
    const key = `oct_${'a'.repeat(43)}`, args = [];
    const remote = createServer((req, res) => {
      req.resume();
      const allowed = req.method === 'POST' && req.url === '/node/v1/discover' && req.headers.authorization === `Bearer ${key}`;
      res.writeHead(allowed ? 200 : 401, { 'content-type': 'application/json' });
      res.end(JSON.stringify(allowed ? { node_id: 'lab-node', projects: [
        { id: 'acme-web', name: 'acme-web', apps: ['wiki'], events: ['wiki.published'] },
        { id: 'other-project', name: '<Lab>', apps: ['reporting'], events: ['report.ready'] },
      ] } : {}));
    });
    await new Promise(resolve => remote.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { remote.close(resolve); remote.closeAllConnections(); }));
    const address = `http://127.0.0.1:${remote.address().port}`;
    const credential = await other('credential.add', { name: 'peer_token', type: 'token', secret: key });
    const peerUI = boot(base, { cookie: b.cookie, hash: '#apps', intercept: (name, response, input) => { args.push([name, input]); return response; } });
    try {
      await peerUI.until(/data-act="svc-sel"/, '应用数据已读取'); peerUI.act('svc-add');
      assert.match(peerUI.html(), /<option value="peer"[^>]*>节点<\/option>/);
      assert.deepEqual(args.find(([name]) => name === 'connector.list')[1], { include_builtin: true });
      peerUI.input({ field: 'name' }, 'smoke-peer'); peerUI.inputId('svc-connector', 'peer'); peerUI.act('svc-next');
      peerUI.inputId('svc-credential', credential.id);
      peerUI.input({ field: 'config:endpoints' }, Array(9).fill(address).join('\n')); peerUI.act('svc-next');
      assert.match(peerUI.html(), /最多填写 8 个节点地址/);
      peerUI.input({ field: 'config:endpoints' }, `${address}\nhttps://backup.example.test`); peerUI.act('svc-next');
      for (const cmd of ['peer.delegate', 'peer.status', 'peer.cancel']) assert.ok(peerUI.html().includes(`data-v="${cmd}"`), cmd);
      peerUI.act('svc-save');
      await peerUI.until(/<h2 class="item-main"><code translate="no">smoke-peer<\/code>/, '已创建节点应用');
      const input = args.find(([name]) => name === 'app.add')[1];
      assert.deepEqual({ ...input, cmds: [...input.cmds].sort() }, { name: 'smoke-peer', kind: 'connector', connector: 'peer', credential: credential.id,
        config: { endpoints: [address, 'https://backup.example.test'] }, cmds: ['peer.cancel', 'peer.delegate', 'peer.status'] });
      peerUI.act('svc-edit', { v: 'smoke-peer' });
      peerUI.input({ field: 'config:endpoints' }, address); peerUI.act('svc-save');
      await peerUI.until(() => args.some(([name]) => name === 'app.update'), '提交节点地址编辑');
      await peerUI.until(/^(?![^]*id="m-title")/, '编辑完成');
      assert.match(peerUI.html(), /data-act="pg-goto" data-v="peer">节点<\/button>/);
      peerUI.act('pg-goto', { v: 'peer' });
      await peerUI.until(/<h2[^>]*><code translate="no">peer<\/code><\/h2>/, '打开内置节点详情');
      assert.match(peerUI.html(), /<span class="muted small" translate="no">peer<\/span>/);
      assert.match(peerUI.html(), /<dt id="pg-used">关联应用<\/dt>[^]*data-act="svc-open" data-v="smoke-peer"/);
      assert.match(peerUI.html(), /id="pg-detail-tab-opts" aria-selected="true"[^]*凭证[^]*令牌[^]*配置项[^]*节点地址[^]*本机令牌编号[^]*项目选项[^]*目标项目/);
      assert.doesNotMatch(peerUI.html(), /id="pg-(edit|del)"|<dt>最近读取<\/dt>|<dt>连接器地址<\/dt>/);
      peerUI.act('pg-modal-tab', { v: 'cmds' });
      for (const cmd of ['peer.delegate', 'peer.status', 'peer.cancel']) assert.ok(peerUI.html().includes(`translate="no">${cmd}</code>`), cmd);
      peerUI.act('pg-modal-tab', { v: 'events' });
      assert.match(peerUI.html(), new RegExp(`id="pg-detail-tab-events"[^>]*><span>事件<\\/span><span class="pg-count muted small">${systemTypes.length}<\\/span>`));
      assert.match(peerUI.html(), /class="peer-tag-list is-events"[^]*class="peer-tag peer-event-tag" translate="no">ui\.capability\.granted<\/code>[^]*class="peer-events-note muted small">自定义事件按具体节点应用动态发现<\/p>/);
      assert.doesNotMatch(peerUI.html(), /class="peer-events-hint"|无自定义事件/);
      // 永久回归门禁：全部内置应用命令摘要均须具备完整的 en（无中文残留）与 ja 译文。
      const builtinApps = (await other('app.list', {})).apps.filter(a => a.builtin);
      assert.ok(builtinApps.length >= 9, '内置应用列表完整');
      for (const app of builtinApps) {
        for (const cmd of app.cmds) {
          const en = peerUI.win.OCTO_I18N.tr(cmd.summary, 'en');
          const ja = peerUI.win.OCTO_I18N.tr(cmd.summary, 'ja');
          assert.ok(en && !/[㐀-鿿]/.test(en), `内置应用 ${app.name} 命令 ${cmd.name} 缺少英文译文或含中文残留: ${en}`);
          assert.ok(ja && ja !== cmd.summary, `内置应用 ${app.name} 命令 ${cmd.name} 缺少日文译文`);
        }
      }
      peerUI.act('go', { view: 'project-settings', pid: 'acme-web' });
      peerUI.act('ps-tab', { v: 'app' });
      await peerUI.until(/data-act="psvc-add"/, '项目应用列表');
      peerUI.act('psvc-add'); peerUI.act('psvc-pick', { v: 'smoke-peer' }); peerUI.act('psvc-ok');
      await peerUI.until(/data-act="psvc-options" data-v="smoke-peer"/, '项目应用声明的通用选项');
      peerUI.act('psvc-options', { v: 'smoke-peer' });
      await peerUI.until(/目标项目[^]*value="acme-web" selected[^]*&lt;Lab&gt;[^]*推荐/, '推荐选项与远端名称转义');
      peerUI.input({ field: 'target_project' }, 'other-project'); peerUI.act('psvc-options-save');
      await peerUI.until(/^(?![^]*id="m-title")/, '保存项目选项');
      assert.deepEqual(args.find(([name]) => name === 'app.project_options')[1], { name: 'smoke-peer', project: 'acme-web' });
      assert.deepEqual(args.find(([name, input]) => name === 'project.update' && input.project_options)[1], { id: 'acme-web', project_options: { 'smoke-peer': { target_project: 'other-project' } } });
      assert.deepEqual((await other('project.get', { id: 'acme-web' })).project_options['smoke-peer'], { target_project: 'other-project' });
      peerUI.act('svc-open', { v: 'smoke-peer' }); peerUI.act('svc-detail-tab', { v: 'events' });
      await peerUI.until(/class="peer-proj-card"[^]*wiki\.published[^]*&lt;Lab&gt;[^]*report\.ready/, '发现能力标签卡片');
      assert.doesNotMatch(peerUI.html(), /data-act="peer-subscribe"|添加订阅/);
      assert.match(peerUI.html(), /暂无事件订阅，可在频道对话中让 Agent 通过事件计划订阅或取消/);
      peerUI.act('peer-discover', { v: 'smoke-peer' });
      await peerUI.until(/class="peer-tag peer-event-tag is-custom" translate="no">report\.ready<\/code>/, '重新发现并标签化渲染');
      const acmeChannel = (await other('channel.list', {})).channels.find(c => c.project === 'acme-web');
      const { schedule: agentSch } = await other('schedule.create', {
        project_id: 'acme-web', channel_id: acmeChannel.id, name: '监听远端报告',
        trigger_kind: 'event', source_app: 'smoke-peer', event_type: 'report.ready', prompt: '处理远端报告',
      });
      peerUI.act('peer-discover', { v: 'smoke-peer' });
      await peerUI.until(/Agent 事件订阅[^]*监听远端报告[^]*已启用[^]*report\.ready[^]*data-act="go" data-view="schedules" data-pid="acme-web"/, 'Agent 事件计划展示与计划页跳转入口');
      assert.doesNotMatch(peerUI.html(), /历史手动订阅/);
      const { subscription: sub } = await other('event.subscribe', { project_id: 'acme-web', channel_id: acmeChannel.id, event_type: 'report.ready', target_role: 'main' });
      peerUI.act('peer-discover', { v: 'smoke-peer' });
      await peerUI.until(/Agent 事件订阅[^]*监听远端报告[^]*历史手动订阅[^]*report\.ready[^]*取消订阅/, 'Agent 事件计划与历史手动订阅分组展示');
      peerUI.act('go', { view: 'schedules', pid: 'acme-web', sid: agentSch.id });
      await peerUI.until(/<h1>计划<\/h1>[^]*监听远端报告/, '点击查看计划跳转到对应项目计划页');
      peerUI.act('svc-open', { v: 'smoke-peer' }); peerUI.act('svc-detail-tab', { v: 'events' });
      await peerUI.until(/历史手动订阅[^]*data-act="peer-unsubscribe"/, '返回节点事件页');
      peerUI.act('peer-unsubscribe', { id: sub.id }); peerUI.act('peer-subscription-save');
      await peerUI.until(/^(?![^]*历史手动订阅)[^]*Agent 事件订阅[^]*监听远端报告/, '取消历史手动订阅后仅保留 Agent 事件订阅');
      assert.deepEqual((await other('event.subscriptions', {})).subscriptions, []);
      await other('schedule.delete', { project_id: 'acme-web', id: agentSch.id });
      peerUI.act('peer-discover', { v: 'smoke-peer' });
      await peerUI.until(/暂无事件订阅，可在频道对话中让 Agent 通过事件计划订阅或取消/, '删除 Agent 事件计划后显示空态引导');
      peerUI.act('go', { view: 'project-settings', pid: 'acme-web' });
      peerUI.act('psvc-options', { v: 'smoke-peer' });
      await peerUI.until(/value="other-project" selected/, '远端项目覆盖仍在表单中');
      peerUI.input({ field: 'target_project' }, ''); peerUI.act('psvc-options-save');
      await peerUI.until(/^(?![^]*id="m-title")/, '清空项目选项');
      assert.equal(peerUI.win.readProjects().find(p => p.id === 'acme-web').project_options, undefined);
      peerUI.act('svc-open', { v: 'smoke-peer' }); peerUI.act('svc-detail-tab', { v: 'events' });
      await peerUI.until(/class="peer-tag peer-event-tag is-custom" translate="no">wiki\.published<\/code>/, '切回节点事件标签视图');
      assert.doesNotMatch(peerUI.html(), /data-act="peer-subscribe"|添加订阅/);
      assert.ok(!peerUI.html().includes(key));
    } finally {
      await other('app.remove', { name: 'smoke-peer' }).catch(() => {});
      await other('credential.delete', { id: credential.id });
    }
  });

  test('Peer 迁移：旧节点有标识，只能删除，不能编辑或探测', async () => {
    const store = openStore(join(dir, 'octopus.sqlite'));
    const at = new Date().toISOString();
    store.addApp({ name: 'old-node', kind: 'node', connector: null, credential: null, config: { base_url: 'https://old.example.test' }, created_at: at, updated_at: at });
    store.close();
    go('apps');
    await b.until(/data-v="old-node"[^]*旧节点/, '旧节点列表标识');
    b.act('svc-open', { v: 'old-node' });
    assert.match(b.html(), /<h2[^>]*><code translate="no">old-node[^]*旧节点[^]*data-act="svc-del"/);
    assert.doesNotMatch(b.html(), /data-act="svc-edit"|data-act="svc-enable"|id="svc-detail-tab-opts"/);
    b.act('svc-del', { v: 'old-node' }); b.act('svc-del-ok', { id: 'old-node' });
    await b.until(/^(?![^]*old-node)/, '删除旧节点');
    assert.ok(!(await other('app.list', {})).apps.some(a => a.name === 'old-node'));
  });

  test('令牌：开启节点接入，确认后关闭，并读回状态', async () => {
    go('tokens');
    await b.until(/id="node-access"[^>]+data-act="node-access">/, '节点接入默认关闭');
    b.act('node-access');
    await b.until(/id="node-access"[^>]+ checked>/, '节点接入开启');
    b.act('node-access');
    assert.match(b.html(), /其他节点将无法连接本机，令牌保留。/);
    b.act('node-access-off');
    await b.until(/id="node-access"[^>]+data-act="node-access">/, '节点接入关闭');
  });

  test('Peer 令牌：内置项目、三档审批策略、一次性明文和撤销', { timeout: 30000 }, async () => {
    go('tokens'); await b.until(/还没有访问令牌/, '访问令牌空状态');
    b.act('tok-add');
    assert.match(b.html(), /value="local" selected/);
    assert.match(b.html(), /data-act="tok-pick" data-v="octopus"/);
    b.act('tok-save');
    assert.match(b.html(), /请填写标签[^]*至少选择一个项目/);
    b.input({ field: 'label' }, 'osaka-nas');
    b.act('tok-pick', { v: 'octopus' });
    b.act('tok-save');
    await b.until(/<h2 id="m-title">令牌已创建<\/h2>/, '原文弹窗');
    const key = /<code id="token-val" translate="no">(oct_[\w-]+)<\/code>/.exec(b.html())[1];
    b.act('tok-copy'); await b.until(/已复制/, '复制原文'); assert.equal(b.copied.at(-1), key);
    const scrim = { dataset: { act: 'scrim' } };
    scrim.closest = s => (s === '[data-act]' ? scrim : null);
    b.root.on.click({ target: scrim }); assert.match(b.html(), /令牌已创建/);
    b.act('modal-close'); await b.until(/osaka-nas[^]*本机审批/, '令牌行');
    assert.ok(!b.html().includes(key));
    const read = async () => (await other('account.token_list', {})).tokens.find(token => token.label === 'osaka-nas');
    const { id } = await read();
    assert.deepEqual((await read()).projects, ['octopus']); assert.equal((await read()).approval_policy, 'local');
    b.act('tok-scope', { id }); assert.match(b.html(), /审批策略<\/dt><dd>本机审批/);
    b.act('tok-edit', { id }); b.act('tok-all-projects'); b.input({ field: 'approval_policy' }, 'delegate'); b.act('tok-save');
    await b.until(/所有项目[^]*委派审批/, '委派审批与通配项目');
    assert.deepEqual((await read()).projects, ['*']); assert.equal((await read()).approval_policy, 'delegate');
    b.act('tok-edit', { id }); b.act('tok-all-projects'); b.act('tok-pick', { v: 'acme-web' });
    b.input({ field: 'approval_policy' }, 'auto'); b.act('tok-save');
    await b.until(/自动执行/, '自动审批'); assert.deepEqual((await read()).projects, ['acme-web']); assert.equal((await read()).approval_policy, 'auto');
    b.act('tok-revoke', { id }); b.act('tok-revoke-ok', { id });
    await b.until(/已撤销/, '已撤销'); assert.ok((await read()).revoked_at);
    assert.doesNotMatch(b.html(), /data-act="tok-edit"|data-act="tok-revoke"/);
    b.act('tok-add'); b.input({ field: 'label' }, 'lost-reply'); b.act('tok-pick', { v: 'acme-web' }); b.drop.cmd = 'account.token_issue'; b.act('tok-save');
    await b.until(/无法保存，请重试。/, '签发响应丢失'); b.act('tok-save');
    await b.until(/没有收到令牌原文，无法再查看。请撤销这枚令牌后重新创建。/, '同请求不重放原文');
    assert.doesNotMatch(b.html(), /id="token-val"/); b.act('modal-close');
    assert.equal((await other('account.token_list', {})).tokens.filter(t => t.label === 'lost-reply').length, 1);
    await b.quiet();
    assert.deepEqual(b.problems.splice(0).map(p => p.split('\n')[0]), ['account.token_issue NETWORK']);
  });

  test("项目设置：应用、角色覆盖、记录、自动执行", { timeout: 30000 }, async () => {
    // 项目管理：从已有应用里添加，禁用、启用立即生效；新建应用去设置 · 应用的添加弹窗
    b.act('go', { view: 'project-settings' });
    await b.until(/acme-web<\/span> · 管理/, '项目管理');
    b.act('ps-tab', { v: 'app' });
    await b.until(/data-act="psvc-toggle" data-v="browser"[^>]* checked/, '项目默认启用浏览器');
    assert.doesNotMatch(b.html(), /data-act="psvc-remove" data-v="(?:browser|fetch)"/);
    for (const name of ['browser', 'fetch', 'artifact', 'ui', 'daemon']) {
      assert.match(b.html(), new RegExp(`data-act="psvc-toggle" data-v="${name}"[^>]* checked`), name);
      assert.match(b.html(), new RegExp(`<button type="button" class="btn sm" aria-label="移除 ${name}" disabled>移除</button>`));
    }
    assert.match(b.html(), /<li class="psvc-item"><div class="psvc-main"><code class="psvc-name">browser<\/code><span class="psvc-progs"><span class="tag">内置<\/span><\/span><\/div>/);
    b.act('psvc-toggle', { v: 'fetch' });
    await b.until(/is-off"><div class="psvc-main"><code class="psvc-name">fetch/, '禁用项目 fetch');
    assert.deepEqual((await other('project.get', { id: 'acme-web' })).disabled_apps, ['fetch']);
    b.act('psvc-toggle', { v: 'fetch' });
    await b.until(/data-act="psvc-toggle" data-v="fetch"[^>]* checked/, '重新启用项目 fetch');
    b.act('psvc-toggle', { v: 'browser' });
    await b.until(/is-off"><div class="psvc-main"><code class="psvc-name">browser/, '禁用项目浏览器');
    assert.deepEqual((await other('project.get', { id: 'acme-web' })).disabled_apps, ['browser']);
    b.act('psvc-toggle', { v: 'browser' });
    await b.until(/data-act="psvc-toggle" data-v="browser"[^>]* checked/, '重新启用项目浏览器');
    b.act('psvc-add');
    assert.match(b.html(), /data-act="psvc-new"[^>]*>新建应用<\/button>[^]*data-act="psvc-ok"[^>]* disabled/);
    b.act('psvc-pick', { v: 'shop_dev' });
    b.act('psvc-ok');
    await b.until(/<li class="psvc-item"><div class="psvc-main"><code class="psvc-name">shop_dev<\/code>/, '加应用');
    assert.match(b.html(), /<button type="button" class="btn sm" data-act="psvc-remove" data-v="shop_dev"[^>]* aria-label="移除 shop_dev">移除<\/button>/);
    assert.deepEqual((await other('project.get', { id: 'acme-web' })).apps, ['browser', 'fetch', 'artifact', 'ui', 'daemon', 'shell', 'fs', 'schedules', 'canvas', 'shop_dev']);
    b.act('psvc-toggle', { v: 'shop_dev' });
    await b.until(/<li class="psvc-item is-off"><div class="psvc-main"><code class="psvc-name">shop_dev/, '禁用应用');
    assert.deepEqual((await other('project.get', { id: 'acme-web' })).disabled_apps, ['shop_dev']);
    b.act('psvc-toggle', { v: 'shop_dev' });
    await b.until(/<li class="psvc-item"><div class="psvc-main"><code class="psvc-name">shop_dev/, '启用应用');
    b.act('psvc-add');
    assert.match(b.html(), /没有可添加的应用/);
    b.act('psvc-new');
    await b.until(/<h1>应用<\/h1>[^]*id="f-name"/, '新建应用弹窗');
    b.act('modal-close');
    b.act('go', { view: 'project-settings' });
    await b.until(/acme-web<\/span> · 管理/, '回到项目管理');
    b.act('ps-tab', { v: 'role' });
    await b.until(/id="ps-prompt-toggle-main"[^>]*aria-expanded="false"/, '角色 tab');
    assert.doesNotMatch(b.html(), /data-role="chat"|<h3>chat<\/h3>|<span class="tag">系统默认<\/span>/);
    assert.match(b.html(), /id="ps-duty-main" hidden>/);
    b.act('ps-prompt-toggle', { role: 'main' });
    assert.match(b.html(), /id="ps-prompt-toggle-main"[^>]*aria-expanded="true"/);
    b.act('ps-edit', { role: 'main', f: 'prompt' });
    b.input({ draft: 'ps-role' }, '回复用中文');
    b.act('ps-prompt-save');
    await b.until(/项目覆盖<\/span>[^]*回复用中文<\/p>/, '项目覆盖');
    // 职责的继承系统默认：直接清除覆盖，不强制二次保存
    b.act('ps-unprompt', { role: 'main' });
    await b.until(/^(?![^]*项目覆盖)/, '继承系统默认');
    assert.doesNotMatch(b.html(), /id="role-edit"/);
    assert.equal((await other('role.get', { project: 'acme-web' })).roles.main.prompt.configured, null);
    // 模型直接下拉覆盖：系统默认是 glm-4.5-air，项目里改成 glm-4.6 即时保存，再选继承系统默认恢复
    const projModelSel = assertGroupedModels(b.html(), 'ps-model-main', 'Zhipu', 'zhipu/glm-4.6', 'glm-4.6');
    assert.match(projModelSel, /^<option value="" selected>继承系统默认（glm-4\.5-air · Zhipu）<\/option>/);
    b.input({ psModel: 'main' }, 'zhipu/glm-4.6');
    await b.until(/<span class="tag">项目覆盖<\/span>[^]*id="ps-model-main"/, '模型覆盖');
    assert.equal((await other('role.get', { project: 'acme-web' })).roles.main.model.configured, 'zhipu/glm-4.6');
    b.input({ psModel: 'main' }, '');
    await b.until(/^(?![^]*项目覆盖)/, '模型继承');
    assert.equal((await other('role.get', { project: 'acme-web' })).roles.main.model.configured, null);
    // 思考强度直接下拉覆盖并即时保存
    b.input({ psEffort: 'main' }, 'high');
    await b.until(/<span class="tag">项目覆盖<\/span>[^]*id="ps-effort-main"/, '思考强度覆盖');
    assert.equal((await other('role.get', { project: 'acme-web' })).roles.main.effort.configured, 'high');
    b.input({ psEffort: 'main' }, '');
    await b.until(/^(?![^]*项目覆盖)/, '思考强度继承');
    assert.equal((await other('role.get', { project: 'acme-web' })).roles.main.effort.configured, null);
    // worker 的可用模型：展开选择模型后勾选即时保存，再继承系统默认
    b.act('ps-models-toggle');
    assert.match(b.html(), /data-ps-models="zhipu\/glm-4\.6"[^>]* checked disabled/);
    b.check({ psModels: 'zhipu/glm-4.5-air' }, true);
    await b.until(/<span class="tag">项目覆盖<\/span>[^]*<ul class="role-models" role="list"><li><code translate="no">glm-4\.6 · Zhipu<\/code><\/li><li><code translate="no">glm-4\.5-air · Zhipu<\/code><\/li><\/ul>/, '可用模型覆盖');
    assert.deepEqual((await other('role.get', { project: 'acme-web' })).roles.worker.models.configured, ['zhipu/glm-4.6', 'zhipu/glm-4.5-air']);
    b.act('ps-inherit', { role: 'worker', f: 'models' });
    await b.until(/^(?![^]*项目覆盖)/, '可用模型继承');
    assert.equal((await other('role.get', { project: 'acme-web' })).roles.worker.models.configured, null);
    await other('role.update', { role: 'main', model: null });
    b.act('ps-tab', { v: 'rec' });
    await b.until(/<ul class="prec-list">/, '项目动态');
    assert.match(b.html(), /<span class="pill s-sleeping">待确认<\/span>/);
    assert.match(b.html(), /<div class="seg" role="group" aria-label="类型"><button type="button" data-act="rec-kind" data-v="all"[^>]* aria-pressed="true">全部<\/button>/);
    assert.doesNotMatch(b.html(), /prec-th|class="kinds"|<span class="prec-scope">—|<span class="prec-meta">—/);
    // 别处执行的指令有了结果：/ws 推 {type: 'record'}，记录随之重读；无频道记录显示「项目」标签而非 —
    const recCount = () => b.html().match(/data-act="rec-open"/g).length;
    const before = recCount();
    await other('project.update', { id: 'acme-web', apps: ['shop_dev'] });
    b.push({ type: 'record', project: 'acme-web' });
    await b.until({ test: () => recCount() === before + 1 }, '推送后重读记录');
    assert.match(b.html(), /<span class="prec-scope"><span class="tag" data-sg>项目<\/span><\/span>/);
    const rec = /data-act="rec-open" data-id="(\d+)"/.exec(b.html())[1];
    b.act('rec-open', { id: rec });
    await b.until(/<dt>参数<\/dt>/, '记录详情');
    b.act('rec-kind', { v: 'report' });
    assert.doesNotMatch(b.html(), /id="rec-result"/);
    b.act('rec-kind', { v: 'call' });
    await b.until(/<ul class="prec-list">/, '切回指令执行加载完成');
    assert.match(b.html(), /id="rec-result"/);
    b.inputId('rec-result', 'fail', { rec: 'result' });
    assert.match(b.html(), /没有符合条件的记录/);
    b.inputId('rec-result', 'all', { rec: 'result' });
    b.act('rec-kind', { v: 'all' });
    // 自动执行：启用前弹窗确认一次（取消就关掉），启用后本项目等待中的普通请求放行，会中断 Agent 的仍等确认
    // 标题旁的 ⓘ 展开、收起说明
    b.act('auto-info');
    assert.match(b.html(), /aria-expanded="true" aria-controls="auto-help"[^]*id="auto-help"><p class="muted small">启用后，本项目 Agent 的普通操作直接执行/);
    b.act('auto-info');
    assert.doesNotMatch(b.html(), /id="auto-help"/);
    b.act('auto-toggle');
    assert.match(b.html(), /启用自动执行？[^]*的普通操作不再询问/);
    b.act('modal-close');
    assert.doesNotMatch(b.html(), /的普通操作不再询问/);
    b.act('auto-toggle');
    assert.match(b.html(), /<p>acme-web 的普通操作不再询问，仍会记录。<\/p>/);
    b.act('auto-ok');
    await b.until(/id="auto-toggle" aria-label="自动执行" data-act="auto-toggle" checked/, '自动执行已开');
    assert.equal((await other('project.get', { id: 'acme-web' })).auto_run, true);
    assert.deepEqual((await other('approval.list', {})).approvals.map(a => `${a.project} ${a.cmd}`).sort(), ['acme-web desktop.restart', 'billing http.post']);
    await b.until(/aria-label="2 个待审批"/, '待确认数');
    // 频道设置：顶栏无重复齿轮，由发送区上方滑杆统一打开 640px 定高弹窗，默认“角色”页，切换“应用”保留草稿，取消不发请求，保存仅提交变更项
    b.act('go', { view: 'channel' });
    await b.until(/id="run-model" data-act="run-model" aria-label="频道设置"/, '状态栏频道设置入口');
    assert.doesNotMatch(b.html(), /data-view="channel-settings"/);
    b.act('run-model');
    await b.until(/class="modal modal-md modal-fixed"[^]*<h2 id="m-title">频道设置<\/h2>[^]*id="ps-prompt-toggle-main"/, '频道设置弹窗');
    assert.match(b.html(), /aria-selected="true" data-act="cs-tab" data-v="role"/);
    assertGroupedModels(b.html(), 'ps-model-main', 'Zhipu', 'zhipu/glm-4.6', 'glm-4.6');
    b.act('ps-prompt-toggle', { role: 'main' });
    b.act('ps-edit', { role: 'main', f: 'prompt' });
    b.input({ psPrompt: 'main' }, '未保存的草稿职责');
    b.act('cs-tab', { v: 'app' });
    assert.doesNotMatch(b.html(), /psvc-add|psvc-remove/);
    assert.match(b.html(), /data-act="cs-toggle" data-v="browser" checked/);
    assert.match(b.html(), /data-act="cs-toggle" data-v="fetch" checked/);
    b.act('cs-toggle', { v: 'shop_dev' });
    assert.match(b.html(), /<span class="tag">频道设置<\/span><button type="button" class="btn sm" data-act="cs-inherit" data-v="shop_dev"/);
    // 切回“角色”保留草稿，点取消不发请求
    b.act('cs-tab', { v: 'role' });
    assert.match(b.html(), /id="ps-prompt-main"[^>]*>未保存的草稿职责<\/textarea>/);
    b.act('modal-close');
    const ch = (await other('channel.list', {})).channels.find(c => c.project === 'acme-web');
    assert.deepEqual(ch.apps ?? {}, {});
    assert.equal((await other('role.get', { project: 'acme-web', channel: ch.id })).roles.main.prompt.configured, null);
    // 重新打开：同时改角色职责和禁用应用，点保存后统一提交
    b.act('run-model');
    await b.until(/id="m-title">频道设置<\/h2>/, '再次打开频道设置弹窗');
    b.act('ps-prompt-toggle', { role: 'main' });
    b.act('ps-edit', { role: 'main', f: 'prompt' });
    b.input({ psPrompt: 'main' }, '只在这个频道用英文');
    b.act('cs-tab', { v: 'app' });
    b.act('cs-toggle', { v: 'fetch' });
    b.act('cs-toggle', { v: 'shop_dev' });
    b.act('cs-save');
    await b.until(/^(?![\s\S]*id="m-title")/, '统一保存并关闭');
    assert.equal((await other('role.get', { project: 'acme-web', channel: ch.id })).roles.main.prompt.configured, '只在这个频道用英文');
    assert.equal((await other('role.get', { project: 'acme-web' })).roles.main.prompt.configured, null);
    const updatedCh = (await other('channel.list', {})).channels.find(c => c.id === ch.id);
    assert.deepEqual(updatedCh.apps, { fetch: false, shop_dev: false });
    // 兼容历史 hash：#channel-settings/<ch>/app 打开应用页并恢复沿用项目
    b.hash(`#channel-settings/${ch.id}/app`);
    await b.until(/aria-selected="true" data-act="cs-tab" data-v="app"/, '历史链接打开应用页');
    b.act('cs-inherit', { v: 'fetch' });
    b.act('cs-inherit', { v: 'shop_dev' });
    b.act('cs-save');
    await b.until(/^(?![\s\S]*id="m-title")/, '保存沿用项目');
    assert.deepEqual((await other('channel.list', {})).channels.find(c => c.id === ch.id).apps, {});
    // 兼容历史 hash：#channel-settings/<proj>/<ch> 默认打开角色页，展开后恢复继承项目
    b.hash(`#channel-settings/acme-web/${ch.id}`);
    await b.until(/<span class="tag">频道覆盖<\/span>[^]*id="ps-prompt-toggle-main"/, '历史链接打开角色页');
    b.act('ps-prompt-toggle', { role: 'main' });
    assert.match(b.html(), /只在这个频道用英文<\/p>/);
    b.act('ps-unprompt', { role: 'main' });
    b.act('cs-save');
    await b.until(/^(?![\s\S]*id="m-title")/, '保存继承项目');
    assert.equal((await other('role.get', { project: 'acme-web', channel: ch.id })).roles.main.prompt.configured, null);
    assert.deepEqual(b.problems.splice(0), []);
  });

  test("新建项目", { timeout: 30000 }, async () => {
    // 新建项目时可选普通应用和角色设置
    go('projects');
    await b.until(/id="newproj-btn"/, '项目页');
    b.act('newproj');
    assert.match(b.html(), /新建项目/);
    assert.doesNotMatch(b.html(), /data-act="newproj-svc" data-v="browser"/);
    b.input({ field: 'projname' }, 'Shop Ops');
    b.act('newproj-svc', { v: 'shop_dev' });
    assert.match(b.html(), /<span class="tok-cat-n"(?: id="[^"]+")? translate="no">1\/1<\/span>/);
    b.act('newproj-tab', { v: 'role' });
    assert.doesNotMatch(b.html(), /f-chatModel|f-chatPrompt|<h3>chat<\/h3>/);
    const select = assertGroupedModels(b.html(), 'f-mainModel', 'Zhipu', 'zhipu/glm-4.6', 'glm-4.6');
    assert.match(select, /^<option value="">沿用系统设置<\/option>/);
    assert.doesNotMatch(select, /embedding-test/);
    b.input({ field: 'workerPrompt' }, '只读，不改数据');
    b.act('newproj-ok');
    await b.until(/<span class="ellip" translate="no">shop-ops<\/span>/, '新项目');
    const ops = await other('project.get', { id: 'shop-ops' });
    assert.deepEqual(ops.apps, ['browser', 'fetch', 'artifact', 'ui', 'daemon', 'shell', 'fs', 'schedules', 'canvas', 'shop_dev']);
    assert.equal('attrs' in ops, false);
    assert.equal((await other('role.get', { project: 'shop-ops' })).roles.worker.prompt.configured, '只读，不改数据');
    assert.deepEqual(b.problems.splice(0), []);
  });

  test("删除应用和凭证", { timeout: 30000 }, async () => {
    // 删除应用：写明会从哪些项目移除；删除凭证后应用页回到空状态
    go('apps');
    await b.until(/id="svc-del"/, '应用概览');
    b.act('svc-del', { v: 'shop_dev' });
    await b.until(/会从 acme-web、shop-ops 中移除。/, '删除应用的确认');
    b.act('svc-del-ok', { id: 'shop_dev' });
    await b.until(/^(?![^]*data-act="svc-sel" data-v="shop_dev")[^]*data-act="svc-sel" data-v="browser"/, '删掉应用后仍列内置应用');
    go('credentials');
    await b.until(/id="cred-del"/, '凭证页');
    b.act('cred-sel', { id: shopDev.id });
    b.act('cred-del', { id: shopDev.id });
    assert.match(b.html(), /删除 shop-dev？/);
    b.act('cred-del-ok', { id: shopDev.id });
    await b.until(/^(?![^]*shop-dev)/, '删掉凭证');
    assert.deepEqual((await other('credential.list', {})).credentials.map(c => c.name), ['basic-api', 'crm', 'web1']);
    assert.deepEqual(b.problems.splice(0), []);
  });
});

test('Peer 审批：无本地频道仍显示结构化来源并可提交决定', { timeout: 15000 }, async t => {
  const { base, ids, other } = await startDaemon(t, { nodeApproval: true });
  const nodeId = ids.at(-1);
  const record = await other('history.get', { id: nodeId });
  assert.equal(record.origin, 'node');
  // 执行记录的 credential_id 是目标 ID（app:<应用名>）：详情只显示应用名和凭证版本
  const b = boot(base, { async intercept(name, response, args) {
    if (name !== 'history.get' || args.id !== nodeId) return response;
    const body = await response.json();
    Object.assign(body.result, { credential_id: 'app:sample-shop', credential_version: 2 });
    return Response.json(body);
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/class="appr is-pending"/, '时间线');
  b.act('go', { view: 'approvals' });
  await b.until(new RegExp(`id="appr-i-${nodeId}"[^]*来访节点`), '来访节点列表项');
  b.act('appr-sel', { id: String(nodeId) });
  await b.until(/class="sub-h appr-detail-h"><span translate="no">acme-web<\/span> · 来访节点 · <span translate="no">remote-peer<\/span><\/h2>/, '来访节点详情');
  assert.doesNotMatch(b.html(), /data-act="open" data-id="null"|data-act="appr-long"/);
  b.act('go', { view: 'project-settings', pid: 'acme-web' });
  b.act('ps-tab', { v: 'rec' });
  await b.until(/class="prec-src">来访节点<\/span>/, '项目记录来源');
  b.act('rec-open', { id: String(nodeId) });
  await b.until(/<dt data-sg>应用<\/dt><dd><code>sample-shop · v2<\/code><\/dd>/, '记录详情的应用');
  assert.doesNotMatch(b.html(), /app:sample-shop|凭证记录/);
  b.act('go', { view: 'approvals' });
  b.act('appr-once', { id: String(nodeId) });
  await b.until(/已同意这次/, '批准无频道请求');
  assert.ok(!(await other('approval.list', {})).approvals.some(a => a.id === nodeId));
});

test('Peer 运行：结果未知不报成功，远端制品走反代并显示离线', { timeout: 15000 }, async t => {
  const { base, other, dir } = await startDaemon(t, { seedApprovals: false });
  const ch = (await other('channel.list', {})).channels.find(c => c.project === 'acme-web');
  const store = openStore(join(dir, 'octopus.sqlite'));
  const ref = 'reports/final draft.txt', run = 'delegation-1', peer = 'mock-peer';
  const put = (state, extra = {}) => store.insert({ project: ch.project, channel: ch.id, from: `main.acme-web.${peer}`,
    to: `main.${ch.id}.local`, kind: 'message', status: 'queued', origin: 'node', hops: 1, created_at: new Date().toISOString(),
    body: JSON.stringify({ type: 'peer.result', delegation_id: run, state, ...extra }) });
  const uncertain = put('uncertain');
  const result = '制品报告正文'.repeat(120);
  const done = put('completed', { result, artifacts: [ref] });
  store.close();
  const paths = [];
  const b = boot(base, { async intercept(name, response, args, path) {
    if (!path.startsWith('/api/peers/')) return response;
    paths.push(path);
    return Response.json({ error: { code: 'PEER_OFFLINE', message: 'private technical error' } }, { status: 503 });
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD; b.act('login');
  await b.until(/id="panel-btn"/, '频道页'); b.act('open', { id: ch.id }); b.act('panel'); b.act('activity-tab', { tab: 'records' });
  await b.until(/data-act="peer-artifact-download"/, '制品入口');
  const row = id => b.html().match(new RegExp(`data-id="${id}"[^]*?(?=<div class="rec(?: [^"]*)?" data-id=|$)`))?.[0] ?? '';
  assert.match(row(uncertain.id), /s-uncertain[^]*结果未知/);
  assert.doesNotMatch(row(uncertain.id), /s-ok/);
  const { messages } = await other('history.search', { project: ch.project, channel: ch.id });
  assert.ok(messages.find(r => r.id === done.id).preview.length < done.body.length);
  assert.match(row(done.id), /class="rec-source"><span translate="no">mock-peer<\/span><\/span>[^]*s-ok/);
  assert.match(row(done.id), /class="tag" translate="no">mock-peer<\/span>/);
  assert.doesNotMatch(row(done.id), /来访节点|class="addr"/);
  b.act('peer-artifact-download', { peer, ref, run });
  await b.until(/节点离线，暂时无法下载。/, '离线提示');
  assert.deepEqual(paths, ['/api/peers/mock-peer/artifacts/reports%2Ffinal%20draft.txt?run=delegation-1']);
  assert.doesNotMatch(b.html(), /private technical error|\/assets\/reports/);
});

// 浏览器引擎检查通过测试专用的 Docker 命令返回安装状态。
function fakeDocker(t) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-smoke-docker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return { extraEnv: { PATH: `${dir}:${process.env.PATH}` } };
}

test('提供商：宿主 CLI 发现、状态、模型折叠和编辑弹窗', { timeout: 30000 }, async t => {
  const provider = {
    id: 'claude', name: 'Claude', runtime: 'claude', api: 'anthropic', auth: 'oauth',
    models: ['sonnet', 'opus', 'haiku', 'opus-next'], default_model: 'sonnet',
    status: 'not_installed', checked_at: null, error: null,
  };
  const { base, other, dir } = await startDaemon(t, { provider });
  const calls = [];
  const b = boot(base, { hash: '#config', async intercept(name, response, args) {
    if (name === 'account.discover') calls.push(args);
    if (name !== 'account.list' || calls.length) return response;
    // 未安装的显示使用列表夹具，避免依赖运行测试的机器有没有安装 CLI。
    const data = await response.json();
    const claude = data.result.find(p => p.id === 'claude');
    Object.assign(claude, { status: 'not_installed', cli_version: null });
    return Response.json(data);
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/请在终端安装对应 CLI，然后刷新。/, '未安装');
  assert.equal(b.location.hash, '#config');
  assert.match(b.html(), /<nav class="settings-nav" aria-label="设置" data-pl>/);
  assert.match(b.html(), /id="setting-tab-providers"[^>]*>模型<\/button>/);
  assert.match(b.html(), /id="prov-discover" data-act="prov-discover">全部刷新/);
  assert.match(b.html(), /role="columnheader">模型/);
  const modelCell = () => b.html().match(/<span class="prov-model-tags" role="cell">([^]*?)<\/span>/)[1];
  assert.equal((modelCell().match(/<code class="tag"/g) ?? []).length, 2);
  assert.match(modelCell(), /id="prov-models-claude" data-act="prov-edit" data-id="claude" aria-label="编辑 Claude 的模型（已启用 4 \/ 4）">4 \/ 4<\/button>/);
  assert.doesNotMatch(modelCell(), /title=|haiku|opus-next|展开|收起/);
  b.act('prov-edit', { id: 'claude' });
  assert.match(b.html(), /编辑 Claude/);
  b.escape();

  b.act('prov-discover');
  await b.until(/请在终端登录对应 CLI，然后刷新。/, '需终端登录');
  await b.until(/id="prov-discover" data-act="prov-discover">全部刷新[^]*0\.99\.1[^]*需在终端登录/, '全量刷新后的版本和状态');
  assert.match(b.html(), /不可用<\/span><span class="muted small">无法检查，请重试。/);
  assert.match(b.html(), /id="prov-discover-codex" data-act="prov-discover" data-id="codex"/);
  writeFileSync(join(dir, 'codex'), '#!/bin/sh\ncase "$1" in --version) printf "0.100.0\\n";; esac\n', { mode: 0o755 });
  b.act('prov-discover', { id: 'codex' });
  await b.until(/0\.100\.0[^]*class="pill s-ok">可用/, '单项刷新后可用');
  assert.deepEqual(calls, [{}, { id: 'codex' }]);

  b.act('prov-edit', { id: 'claude' });
  assert.match(b.html(), /<div class="prov-top"><div class="field"><span class="field-label">类型<\/span><span><span translate="no">CLI · Claude<\/span> <code translate="no">2\.1\.0<\/code><\/span><\/div><\/div>/);
  const modalHtml = b.html().slice(b.html().indexOf('class="scrim'));
  assert.match(modalHtml, /id="prov-models-l" data-pl>模型<\/span>/);
  assert.match(modalHtml, /id="prov-cli-refresh" data-act="prov-cli-refresh">刷新<\/button>/);
  assert.doesNotMatch(modalHtml, /role="switch"/);
  b.escape();

  // CLI 编辑弹窗内点刷新：即时更新弹窗内的 CLI 版本与最新模型列表
  b.act('prov-edit', { id: 'codex' });
  assert.match(b.html().slice(b.html().indexOf('class="scrim')), /CLI · Codex<\/span> <code translate="no">0\.100\.0<\/code>/);
  mkdirSync(join(dir, 'codex-home'), { recursive: true });
  writeFileSync(join(dir, 'codex-home', 'models_cache.json'), JSON.stringify({
    models: [
      { slug: 'gpt-6.3-astra', priority: 1, visibility: 'list' },
      { slug: 'gpt-6.3-preview', priority: 2, visibility: 'list' },
    ],
  }));
  writeFileSync(join(dir, 'codex'), '#!/bin/sh\ncase "$1" in --version) printf "0.120.0\\n";; esac\n', { mode: 0o755 });
  b.act('prov-cli-refresh');
  await b.until(/CLI · Codex<\/span> <code translate="no">0\.120\.0<\/code>[^]*gpt-6\.3-preview/, '弹窗内刷新后更新版本和模型');
  assert.deepEqual(calls, [{}, { id: 'codex' }, { id: 'codex' }]);
  b.escape();

  // 角色页模型选择器保持单数语义（无 data-pl）
  b.act('go', { view: 'settings', set: 'roles' });
  await b.until(/id="role-models-main">模型<\/span>/, '角色页单数模型标签');

  // 切回模型页：关闭供应商开关，变灰“已禁用”、行内刷新禁用、保留模型列表
  b.act('go', { view: 'settings', set: 'providers' });
  await b.until(/id="prov-enable-codex"/, '切回模型页');
  b.act('prov-toggle', { id: 'codex' });
  await b.until(/id="prov-discover-codex"[^>]*disabled>刷新/, '禁用 codex 后禁用行内刷新');
  assert.match(b.html(), /id="prov-enable-codex" data-act="prov-toggle" data-id="codex" aria-label="启用 Codex">/);
  assert.doesNotMatch(b.html(), /id="prov-enable-codex"[^>]*checked/);
  const codexRow = b.html().slice(b.html().indexOf('Codex'), b.html().indexOf('id="prov-edit-codex"'));
  assert.match(codexRow, /class="pill s-idle">已禁用<\/span>/);
  assert.match(codexRow, /gpt-6\.3-astra<\/code>/);
  b.act('prov-toggle', { id: 'codex' });
  await b.until(/id="prov-enable-codex"[^>]*checked/, '重新启用 codex');
  assert.deepEqual(b.problems, []);
});

test('提供商：额度冷却、清除命令与过期隐藏', { timeout: 30000 }, async t => {
  const reset = new Date(Date.now() + 25 * 60_000);
  const { base, other } = await startDaemon(t, { provider: {
    id: 'quota-test', name: 'Quota test', runtime: 'claude', api: 'anthropic', auth: 'api_key',
    base_url: 'https://quota.invalid', models: ['test'], default_model: 'test', status: 'available',
    quota_exhausted_at: new Date().toISOString(), quota_reset_at: reset.toISOString(), quota_reason: '测试额度',
  } });
  const calls = [];
  let lists = 0;
  const b = boot(base, { hash: '#config', async intercept(name, response, args) {
    if (name === 'account.clear_quota') calls.push(args);
    if (name !== 'account.list' || ++lists === 1) return response;
    const data = await response.json();
    const provider = data.result.find(p => p.id === 'quota-test');
    assert.equal(provider.quota_reset_at, undefined);
    provider.quota_reset_at = new Date(0).toISOString();
    return Response.json(data);
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/<span class="tag warn">额度受限 · \d{2}:\d{2} 恢复<\/span>/, '显示额度恢复时间');
  assert.ok(b.html().includes(`额度受限 · ${reset.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} 恢复`));
  assert.match(b.html(), /data-act="prov-clear-quota" data-id="quota-test">清除冷却/);
  b.act('prov-clear-quota', { id: 'quota-test' });
  assert.match(b.html(), /data-act="prov-clear-quota" data-id="quota-test" disabled/);
  b.act('prov-clear-quota', { id: 'quota-test' });
  await b.until(/^(?![\s\S]*prov-clear-quota)/, '清除后隐藏操作');
  assert.ok(lists >= 2);
  assert.deepEqual(calls, [{ id: 'quota-test' }]);
  assert.equal((await other('account.list', {})).find(p => p.id === 'quota-test').quota_reset_at, undefined);
  assert.doesNotMatch(b.html(), /额度受限|prov-clear-quota/);
  assert.deepEqual(b.problems, []);
});

test('提供商：模型启停、筛选及历史禁用引用', { timeout: 30000 }, async t => {
  const special = 'other"\\4';
  const models = ['model-alpha', 'model-beta', 'model-gamma', 'other-1', 'other-2', 'other-3', special];
  const { base, other } = await startDaemon(t, { provider: {
    id: 'test-provider', name: 'Test provider', api: 'anthropic', base_url: 'https://example.invalid',
    models, default_model: models[0], status: 'unchecked', checked_at: null, error: null,
  } });
  const ref = `test-provider/${models[0]}`;
  await other('role.update', { role: 'main', model: ref });
  await other('role.update', { role: 'worker', models: [ref, 'test-provider/model-beta'] });
  await other('account.update', { id: 'test-provider', disabled_models: [models[0], 'old-model'] });
  let simulateMissing = false;
  const b = boot(base, { hash: '#config', async intercept(name, response, args) {
    if (!simulateMissing || name !== 'role.get' || args.project !== 'acme-web' || args.channel) return response;
    const body = await response.json();
    const model = body.result.roles.main.model;
    Object.assign(model, { configured: 'test-provider/missing', effective: 'test-provider/missing', error: 'MODEL_REFERENCE_INVALID', source: 'project' });
    return Response.json(body);
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/已启用 6 \/ 7/, '部分禁用');
  assert.match(b.html(), /<div class="head"><h1>AI 提供商<\/h1><\/div>[^]*class="card-head prov-card-head"><button[^>]*id="prov-discover"/);
  assert.doesNotMatch(b.html(), /<code class="tag" translate="no">model-alpha/);
  b.act('prov-edit', { id: 'test-provider' });
  assert.match(b.html(), /class="modal modal-md modal-fixed"[^]*class="modal-body"[^]*id="prov-filter"[^]*class="modal-actions"/);
  assert.doesNotMatch(b.html(), /prov-split/);
  assert.doesNotMatch(b.html(), /prov-attrs|pm-attrs/);
  b.inputId('prov-filter', 'MODEL-');
  assert.equal((b.html().match(/data-pm-on=/g) ?? []).length, 3);
  b.act('prov-select-none'); assert.match(b.html(), /已启用 4 \/ 7/);
  b.act('prov-select-all'); assert.match(b.html(), /已启用 7 \/ 7/);
  b.check({ pmOn: '0' }, false, 'pm-on-0'); assert.match(b.html(), /data-pm-on="0"><code/);
  b.inputId('prov-filter', '');
  b.act('prov-select-none'); b.act('prov-save');
  await b.until(/已全部禁用/, '全部禁用');
  const saved = (await other('account.list', {})).find(p => p.id === 'test-provider');
  assert.deepEqual(saved.models, models);
  assert.deepEqual(saved.disabled_models, [...models, 'old-model']);
  b.hash('#roles');
  await b.until(/selected>model-alpha · 已禁用<\/option>/, '所选模型回显');
  assert.doesNotMatch(b.html(), /<optgroup label="Test provider"/);
  assert.match(b.html(), /data-pool-pick="test-provider\/model-alpha" checked>[^]*<span class="tag warn">已禁用<\/span>/);
  b.inputId('sys-effort-main', 'high', { roleEffort: 'main' });
  await b.until(/id="sys-effort-main"[^>]*>[^<]*(?:<option[^>]*>[^<]*<\/option>)*<option value="high" selected/, '仅保存思考强度');
  const cfg = (await other('role.get', {})).roles.main;
  assert.equal(cfg.model.configured, ref);
  assert.equal(cfg.effort.configured, 'high');
  b.check({ poolPick: ref }, false);
  assert.match(b.html(), /data-act="role-pool-cancel"/);
  assert.deepEqual((await other('role.get', {})).roles.worker.models.configured, [ref, 'test-provider/model-beta']);
  assert.match(b.html(), /取消勾选已禁用模型后保存/);
  b.hash('#config');
  b.hash('#roles');
  assert.doesNotMatch(b.html(), /data-act="role-pool-cancel"/);
  assert.match(b.html(), /data-pool-pick="test-provider\/model-alpha" checked/);

  b.hash('#project-settings/acme-web/role');
  await b.until(/id="ps-model-main"[^>]*><option value="" selected>继承系统默认（model-alpha · 已禁用）<\/option>/, '项目角色');
  assert.match(b.html(), /<span class="tag warn">已禁用<\/span>/);
  assert.equal((await other('role.get', { project: 'acme-web' })).roles.main.model.configured, null);
  simulateMissing = true;
  b.hash('#config');
  b.hash('#project-settings/acme-web/role');
  await b.until(/<span class="tag warn">不可用<\/span>[^]*id="ps-model-main"[^]*<option value="test-provider\/missing" selected translate="no">test-provider\/missing<\/option>/, '失效模型引用提示');
  assert.match(b.html(), /<option value="" >继承系统默认（model-alpha · 已禁用）<\/option>/);
  assert.match(b.html(), /这个模型已不可用，请重新选择/);
  simulateMissing = false;
  const { channels } = await other('channel.list', {});
  const channel = channels.find(c => c.project === 'acme-web').id;
  b.hash(`#ch/${channel}`);
  await b.until(/id="run-model"/, '频道状态栏');
  b.act('run-model');
  await b.until(/id="ps-model-main"[^>]*><option value="" selected>继承系统默认（model-alpha · 已禁用）<\/option>/, '状态栏模型弹窗');
  assert.match(b.html(), /<span class="tag warn">已禁用<\/span>/);
  b.input({ psEffort: 'main' }, 'medium');
  assert.match(b.html(), /data-act="cs-save" >/);
  b.act('ps-models-toggle');
  for (const model of (await other('role.get', { project: 'acme-web', channel })).roles.worker.models.effective) {
    b.check({ psModels: model }, false);
  }
  assert.match(b.html(), /data-act="cs-save" disabled/);
  b.act('ps-inherit', { role: 'worker', f: 'models' });
  b.act('cs-save');
  await b.until(/^(?![\s\S]*id="m-title")/, '模型配置保存并关闭弹窗');
  const channelRole = (await other('role.get', { project: 'acme-web', channel })).roles.main;
  assert.equal(channelRole.model.effective, ref);
  assert.equal(channelRole.model.error, 'MODEL_DISABLED');
  assert.doesNotMatch(b.html(), /runbar-model/);
  b.hash('#config');
  await b.until(/已全部禁用/, '返回提供商');
  b.act('prov-edit', { id: 'test-provider' });
  b.act('prov-select-all'); b.act('prov-save');
  await b.until(/model-alpha<\/code><code class="tag"[^>]*>model-beta/, '重新启用模型');
  b.hash(`#channel/${channel}`);
  b.act('run-model');
  await b.until(/id="ps-model-main"/, '重新打开频道模型');
  b.input({ psModel: 'main' }, ref);
  await b.until(/data-act="cs-save" >/, '已启用模型可保存');
  assert.doesNotMatch(b.html(), /selected>model-alpha · 已禁用/);
  b.act('modal-close');
  const specialRef = `test-provider/${special}`;
  const escapedRef = String.raw`test-provider/other\"\\4`;
  for (const [hash, attr, dataset] of [
    ['#roles', 'data-pool-pick', 'poolPick'],
    ['#project-settings/acme-web/role', 'data-ps-models', 'psModels'],
    [`#channel-settings/${channel}/role`, 'data-ps-models', 'psModels'],
  ]) {
    b.hash(hash);
    if (dataset === 'psModels') {
      await b.until(/id="ps-models-toggle"/, hash);
      b.act('ps-models-toggle');
    }
    assert.ok(b.html().includes(`${attr}="test-provider/other&quot;\\4"`), hash);
    const selector = `[${attr}="${escapedRef}"]`;
    b.fields[selector] = '';
    b.seen.focused = null;
    b.check({ [dataset]: specialRef }, true);
    assert.equal(b.seen.focused, selector, hash);
  }
  assert.deepEqual(b.problems, []);
});

test('提供商：添加、读取模型、编辑与删除（含引用保护）', { timeout: 30000 }, async t => {
  const upstream = createServer((req, res) => {
    if (req.url === '/v1/models' && req.headers['x-api-key'] === 'sk-smoke-1') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'proxy-sonnet' }, { id: 'proxy-haiku' }] }));
      return;
    }
    res.writeHead(401).end();
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const mockBase = `http://127.0.0.1:${upstream.address().port}`;

  const { base, other } = await startDaemon(t);
  const b = boot(base, { hash: '#config' });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="prov-add" data-act="prov-add">添加<\/button>/, 'AI 提供商页');

  // 添加第三方提供商并读取 /v1/models
  b.act('prov-add');
  assert.match(b.html(), /class="modal modal-md modal-fixed"[^]*<h2 id="m-title">添加提供商<\/h2>/);
  b.input({ field: 'name' }, 'My Proxy');
  b.input({ field: 'url' }, mockBase);
  b.input({ field: 'key' }, 'sk-smoke-1');
  b.act('prov-read');
  await b.until(/proxy-haiku<\/code>[^]*proxy-sonnet<\/code>/, '探测到去重排序后的模型列表');
  b.act('prov-save');
  await b.until(/^(?![\s\S]*id="m-title")/, '保存后关闭添加弹窗');
  await b.until(/<span class="item-name" translate="no">My Proxy<\/span>/, '新提供商出现在列表');
  assert.doesNotMatch(b.html(), /sk-smoke-1/);

  // 编辑名称、留空密钥保持不变
  b.act('prov-edit', { id: 'my-proxy' });
  assert.match(b.html(), /id="prov-del" data-act="prov-del" data-id="my-proxy">删除提供商/);
  assert.match(b.html(), /placeholder="已配置，留空表示不更换"/);
  b.input({ field: 'name' }, 'My Proxy Renamed');
  b.act('prov-save');
  await b.until(/<span class="item-name" translate="no">My Proxy Renamed<\/span>/, '改名成功');

  // 被系统角色引用时拒绝删除
  await other('role.update', { role: 'main', model: 'my-proxy/proxy-sonnet' });
  b.act('prov-edit', { id: 'my-proxy' });
  b.act('prov-del', { id: 'my-proxy' });
  assert.match(b.html(), /<h2 id="m-title">删除 My Proxy Renamed？<\/h2>/);
  b.act('prov-del-ok', { id: 'my-proxy' });
  await b.until(/系统默认 · main/, '引用保护阻止删除');
  assert.ok((await other('account.list', {})).some(p => p.id === 'my-proxy'));
  b.act('modal-close');
  b.act('modal-close');

  // 解除引用后删除成功
  await other('role.update', { role: 'main', model: null });
  b.act('prov-edit', { id: 'my-proxy' });
  b.act('prov-del', { id: 'my-proxy' });
  b.act('prov-del-ok', { id: 'my-proxy' });
  await b.until(/^(?![\s\S]*id="m-title")/, '删除确认弹窗关闭');
  await b.until(/^(?![\s\S]*My Proxy Renamed)/, '提供商从列表移除');
  assert.ok(!(await other('account.list', {})).some(p => p.id === 'my-proxy'));
  // 预期一次引用保护报错日志，其余无异常
  assert.deepEqual(b.problems.splice(0).map(p => p.split('\n')[0]), ['account.delete INVALID_ARGUMENTS']);
});

test('浏览器：容器引擎与内置应用指令', { timeout: 60000 }, async t => {
  // 假 docker：image inspect 成功（container:chrome 已安装）、ps 没有容器。不起真的 Docker 容器。
  const docker = fakeDocker(t);
  const { base, other } = await startDaemon(t, { extraEnv: docker.extraEnv });
  let holdEngines = false;
  let engineReads = 0;
  const staleStarted = Promise.withResolvers();
  const releaseStale = Promise.withResolvers();
  const b = boot(base, { async intercept(cmd, response) {
    if (cmd !== 'browsers.engines') return response;
    engineReads++;
    if (!holdEngines) return response;
    holdEngines = false;
    const snapshot = await response.json();
    snapshot.result.engines[1] = installingFirefox;
    staleStarted.resolve();
    await releaseStale.promise;
    return Response.json(snapshot);
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/class="appr is-pending"/, '时间线');
  b.socket().onopen();

  // 连接器页：browser 连接器的引擎卡片来自真实的 browsers.engines；container:chrome 已安装、启用，没有“安装”按钮
  b.act('go', { view: 'settings', set: 'apps' });
  b.act('svc-sel', { v: 'browser' });
  await b.until(/id="eng-on-container-chrome"/, '引擎卡片');
  assert.match(b.html(), /浏览器引擎/);
  assert.match(b.html(), /id="eng-on-container-chrome"[^>]* checked/);
  assert.doesNotMatch(b.html(), /data-act="eng-(install|detect)"/);
  assert.equal((b.html().match(/data-act="eng-on"/g) ?? []).length, 2);
  const firefox = { id: 'container:firefox', kind: 'container', browser: 'firefox', label: '容器 Firefox', target: 'octopus-browser-firefox:2', supported: true };
  const installingFirefox = { ...firefox, installed: false, enabled: false, status: 'installing',
    install: { state: 'running', step: 1, total: 2, percent: 45, message: '安装浏览器' } };
  b.push({ type: 'browser.engine', engine: installingFirefox });
  b.flushFrame();
  assert.match(b.html(), /id="eng-on-container-firefox"[^>]*checked disabled/);
  assert.match(b.html(), /aria-valuenow="45"[^]*data-css="width:45%"[^]*安装中 45% · 安装浏览器/);
  holdEngines = true;
  await b.reconnect();
  await staleStarted.promise;
  const previousReads = engineReads;
  b.push({ type: 'browser.engine', engine: { ...firefox, installed: true, enabled: true, status: 'ready' } });
  b.flushFrame();
  assert.match(b.html(), /id="eng-on-container-firefox"[^>]*checked>/);
  assert.doesNotMatch(b.html(), /class="eng-prog"/);
  releaseStale.resolve();
  for (let i = 0; i < 100 && engineReads === previousReads; i++) await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(engineReads, previousReads + 1);
  assert.doesNotMatch(b.html(), /class="eng-prog"/);
  assert.deepEqual(b.problems.splice(0), []);

  b.act('go', { view: 'settings', set: 'apps' });
  await b.until(/id="svc-add"/, '应用页');
  b.act('svc-add');
  assert.match(b.html(), /id="svc-connector"/);
  assert.doesNotMatch(b.html(), /svc-kind|svc-persist|f-engine/);
  b.act('modal-close');
  b.act('svc-sel', { v: 'browser' });
  await b.until(/浏览器引擎/, '内置浏览器概览');
  assert.match(b.html(), /id="svc-edit"/);
  assert.doesNotMatch(b.html(), /id="svc-del"/);
  const browser = async () => (await other('app.list', {})).apps.find(s => s.name === 'browser');
  b.act('svc-edit', { v: 'browser' });
  assert.match(b.html(), /id="f-config:allow_domains"/);
  assert.match(b.html(), /id="f-config:deny_domains"/);
  b.input({ field: 'config:allow_domains' }, 'docs.example.com');
  b.input({ field: 'config:deny_domains' }, 'private.example.com');
  b.act('svc-save');
  await b.quiet();
  assert.deepEqual((await browser()).config, { allow_domains: ['docs.example.com'], deny_domains: ['private.example.com'] });
  b.act('svc-detail-tab', { v: 'cmds' });
  assert.equal((b.html().match(/data-act="svc-cmd-toggle"/g) ?? []).length, 10);
  assert.ok((await browser()).engines.some(e => e.engine === 'container:chrome'));
  b.act('svc-cmd-toggle', { v: 'browser|browser.click' });
  await b.until(/data-v="browser\|browser\.click" aria-label="启用 browser\.click">/, '禁用浏览器指令');
  assert.equal((await browser()).cmds.find(c => c.name === 'browser.click').enabled, false);
  b.act('svc-cmd-toggle', { v: 'browser|browser.click' });
  await b.until(/data-v="browser\|browser\.click" aria-label="启用 browser\.click" checked>/, '重新启用浏览器指令');
  b.act('svc-detail-tab', { v: 'opts' });
  await b.until(/data-act="br-open" data-v="chrome"/, '应用页显示 Chrome 实例');
  assert.match(b.html(), /data-act="br-power" data-v="chrome"[^>]*>启动/);
  b.act('br-clear', { v: 'chrome' });
  assert.match(b.html(), /清空 Chrome 的登录态/);
  b.act('modal-close');
  b.act('br-open', { v: 'chrome' });
  assert.match(b.html(), /class="br-window\b/);
  assert.doesNotMatch(b.html(), /br-top|br-instance|暂停接管|data-view="browsers"/);
  b.escape();
  assert.match(b.html(), /class="br-window\b/);
  b.act('br-overlay-close');
  await b.quiet();
  assert.deepEqual(b.problems.splice(0), []);
});


test('浏览器入口保持具名目标，停靠和悬浮交接单一画面', { timeout: 60000 }, async t => {
  const { base, other } = await startDaemon(t, { extraEnv: fakeDocker(t).extraEnv });
  const requests = [];
  const states = { chrome: 'running', firefox: 'stopped' };
  const closePopup = Promise.withResolvers();
  let activationFails = true;
  let pages = [
    { page_id: 'tab', title: 'Example', url: 'https://example.com', active: true },
    { page_id: 'popup', title: '', url: 'https://login.example.com/verify?secret=hidden', active: false },
  ];
  const clear = Promise.withResolvers();
  const refresh = Promise.withResolvers();
  let clearing = false;
  const intercept = async (cmd, response, args) => {
    if (cmd) requests.push({ cmd, args });
    if (cmd === 'approval.list') {
      const snapshot = await response.json();
      const browser = { ...snapshot.result.approvals[0], cmd: 'browser.click', target: 'chrome', browser: 'chrome' };
      return Response.json({ result: { approvals: [browser, { ...browser, id: 999, channel: null }] } });
    }
    if (cmd === 'browsers.list' && clearing && states.firefox === 'stopped') await refresh.promise;
    if (cmd === 'browsers.list') return Response.json({ result: { apps: Object.entries(states).map(([name, status]) => ({
      name, label: name === 'chrome' ? 'Chrome' : 'Firefox', engine: `container:${name}`, status, vnc_id: `svc:${name}`, pages: name === 'chrome' ? pages : [],
    })) } });
    if (cmd === 'browsers.activate_page') {
      assert.deepEqual(args, { target: 'chrome', page_id: 'popup' });
      if (activationFails) {
        activationFails = false;
        return Response.json({ error: { code: 'EXECUTION_FAILED', message: '模拟失败' } }, { status: 500 });
      }
      pages = pages.map(page => ({ ...page, active: page.page_id === args.page_id }));
      return Response.json({ result: { activated: true } });
    }
    if (cmd === 'browsers.close_page') {
      assert.deepEqual(args, { target: 'chrome', page_id: 'popup' });
      await closePopup.promise;
      pages = pages.filter(page => page.page_id !== args.page_id);
      return Response.json({ result: { closed: true } });
    }
    if (['browsers.start', 'browsers.stop', 'browsers.clear_profile'].includes(cmd)) {
      if (cmd === 'browsers.clear_profile') { clearing = true; await clear.promise; }
      states[args.name] = cmd === 'browsers.start' ? 'running' : 'stopped';
      return Response.json({ result: {} });
    }
    return response;
  };
  const b = boot(base, { fakeRfb: true, intercept });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="composer"/, '频道');
  b.act('go', { view: 'approvals' });
  await b.until(/data-act="br-open" data-channel="([^"]+)" data-v="chrome"/, '频道审批的查看画面入口');
  const channel = /data-act="br-open" data-channel="([^"]+)" data-v="chrome"/.exec(b.html())[1];
  b.act('appr-sel', { id: '999' });
  assert.match(b.html(), /data-act="br-open" data-channel="" data-v="chrome"/);
  b.act('br-open', { v: 'chrome' });
  await b.until(/class="br-window\b[^]*class="br-pages"[^]*data-vnc="svc:chrome"/, '无频道审批的全局画面及页面条');
  assert.match(b.html(), /login\.example\.com/);
  assert.doesNotMatch(b.html(), /secret=hidden/);
  b.act('br-page-activate', { target: 'chrome', id: 'popup' });
  await b.until(/role="alert">无法切换页面，请重试。/, '切换失败时提示重试');
  b.act('br-page-activate', { target: 'chrome', id: 'popup' });
  await b.until(/data-act="br-page-activate" data-target="chrome" data-id="popup" aria-pressed="true"/, '切换前景页面后刷新');
  await Promise.resolve();
  b.escape();
  assert.equal(b.connections.at(-1).disconnected, false);
  b.act('br-overlay-close');
  assert.equal(b.connections.at(-1).disconnected, true);
  b.hash('#browsers/firefox');
  await b.until(/class="br-window\b[^]*data-vnc="svc:firefox"/, '打开时自动启动 Firefox');
  assert.deepEqual(requests.filter(r => r.cmd === 'browsers.start').map(r => r.args), [{ name: 'firefox' }]);
  const reloaded = boot(base, { hash: b.location.hash, cookie: b.cookie, fakeRfb: true, intercept, width: 390 });
  await reloaded.until(/class="br-window\b[^]*data-vnc="svc:firefox"/, '刷新保留 Firefox');
  assert.equal(reloaded.location.hash, '#browsers/firefox');
  reloaded.act('br-overlay-close');
  assert.match(reloaded.location.hash, /^#channel\//);
  b.hash('#browsers/chrome_personal');
  assert.match(b.html(), /该浏览器实例当前不可用/);
  assert.doesNotMatch(b.html(), /data-vnc=/);
  b.act('br-overlay-close');
  assert.equal(b.location.hash, '#approvals');
  b.act('br-open', { v: 'chrome', channel });
  await b.until(/id="activity-body"[^]*class="br-pages"[^]*data-vnc="svc:chrome"/, '频道抽屉的画面及页面条');
  let stopped = 0;
  for (let i = 0; i < 2; i++) b.act('br-page-close', { target: 'chrome', id: 'popup' }, () => { stopped++; });
  assert.equal(stopped, 2);
  assert.match(b.html(), /data-act="br-page-close" data-target="chrome" data-id="popup"[^>]*aria-disabled="true"/);
  closePopup.resolve();
  await b.until(() => !b.html().includes('data-id="popup"'), '关闭后立即刷新并去掉弹窗');
  assert.equal(requests.filter(r => r.cmd === 'browsers.close_page').length, 1);
  assert.equal(requests.filter(r => r.cmd === 'browsers.activate_page').length, 2);
  await Promise.resolve();
  const docked = b.connections.at(-1);
  b.act('drawer-tool-float');
  assert.equal(docked.disconnected, true);
  assert.doesNotMatch(b.html(), /data-drawer-wide|br-top|br-instance/);
  assert.match(b.html(), /data-act="br-dock"/);
  await Promise.resolve();
  const floating = b.connections.at(-1);
  b.act('drawer-tool-menu');
  assert.match(b.html(), /data-name="chrome"[^]*data-name="firefox"/);
  b.act('drawer-tool-open', { v: 'browser', name: 'chrome' });
  assert.equal(floating.disconnected, false);
  b.act('br-dock');
  assert.equal(floating.disconnected, true);
  assert.match(b.html(), /data-drawer-wide/);
  await Promise.resolve();
  const switched = b.connections.at(-1);
  const { channels } = await other('channel.list', {});
  b.act('open', { id: channels.find(c => c.id !== channel).id });
  assert.equal(switched.disconnected, true);
  assert.equal(requests.some(r => r.cmd === 'browsers.stop'), false);
  reloaded.act('br-open', { v: 'chrome', channel });
  await reloaded.until(/data-vnc="svc:chrome"/, '移动端频道画布');
  assert.doesNotMatch(reloaded.html(), /data-act="drawer-tool-float"/);
  b.hash('#apps');
  await b.until(/data-act="svc-sel"/, '应用页');
  b.act('svc-sel', { v: 'browser' });
  await b.until(/data-act="br-clear" data-v="firefox"/, '应用页 Firefox');
  b.act('br-clear', { v: 'firefox' });
  b.act('br-clear-ok', { v: 'firefox' });
  const connections = b.connections.length;
  b.act('br-open', { v: 'firefox' });
  await b.until(/class="br-window\b[^]*role="status">处理中/, '清空期间打开画面');
  assert.equal(b.connections.length, connections);
  const refreshCount = requests.filter(r => r.cmd === 'browsers.list').length;
  clear.resolve();
  await b.until(() => requests.filter(r => r.cmd === 'browsers.list').length > refreshCount, '清空后等待列表刷新');
  assert.match(b.html(), /role="status">处理中/);
  assert.equal(b.connections.length, connections);
  b.act('br-overlay-close');
  refresh.resolve();
  await b.until(/data-act="br-power" data-v="firefox"[^>]*>启动/, '清空后停止');
  assert.deepEqual(requests.find(r => r.cmd === 'browsers.clear_profile')?.args.name, 'firefox');
});

test('项目设置动态：分段筛选、单行流式排版、错误摘要与切筛选防旧缓存错显空态', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const ch = channels.find(c => c.project === 'acme-web');
  const now = new Date().toISOString();
  const sample = {
    call: [{
      id: 901, kind: 'call', project: 'acme-web', channel: null, from: `w1.${ch.id}.local`,
      cmd: 'ssh.exec', target: 'web1', rule_scope: 'project', outcome: 'failed',
      error_summary: '目录不存在：/srv/web', created_at: now,
    }],
    report: [{
      id: 902, kind: 'report', project: 'acme-web', channel: ch.id, from: 'daemon',
      preview: '定时任务：每日生产巡检与回归验证脚本已触发', outcome: null, created_at: now,
    }],
  };
  let callGate = null, failCall = false;
  const b = boot(base, { hash: '#project-settings/acme-web/rec', async intercept(name, response, args) {
    if (name !== 'history.search' || args.project !== 'acme-web') return response;
    if (args.kind === 'call' && callGate) await callGate.promise;
    if (args.kind === 'call' && failCall) return Response.json({ ok: false, error: { code: 'INTERNAL', message: 'boom' } }, { status: 500 });
    return Response.json({ ok: true, result: { messages: sample[args.kind] ?? [], next_offset: null } });
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/class="rec prec-row"/, '项目动态列表');
  const s = b.html();
  assert.doesNotMatch(s, /prec-th|class="kinds"|class="rec-note"|<span class="prec-scope">—|<span class="prec-meta">—/);
  assert.match(s, /<span class="prec-scope"><span class="tag" data-sg>项目<\/span><\/span>/);
  assert.match(s, /<span class="prec-cmd"><code translate="no">ssh\.exec<\/code> @ <span translate="no">web1<\/span><\/span><span class="tag">规则·本项目<\/span>/);
  assert.match(s, /<span class="pill s-paused">失败<\/span>/);
  assert.match(s, /<div class="rec-err" translate="no">目录不存在：\/srv\/web<\/div>/);
  assert.match(s, /<span class="prec-text" translate="no">定时任务：每日生产巡检与回归验证脚本已触发<\/span>/);
  assert.match(s, /<span class="prec-meta"><span class="rec-t">/);
  // P1-1 回归：先在指令执行选失败，切系统事件加载完，再切回指令执行时不得用旧事件缓存误显“没有符合条件的记录”
  b.inputId('rec-result', 'fail', { rec: 'result' });
  assert.doesNotMatch(b.html(), /定时任务：每日生产巡检/);
  b.act('rec-kind', { v: 'report' });
  await b.until(/定时任务：每日生产巡检与回归验证脚本已触发/, '切换到系统事件不受结果筛选影响');
  assert.doesNotMatch(b.html(), /id="rec-result"|ssh\.exec/);
  callGate = Promise.withResolvers();
  failCall = true;
  b.act('rec-kind', { v: 'call' });
  assert.match(b.html(), /class="skeleton"/);
  assert.doesNotMatch(b.html(), /没有符合条件的记录/);
  callGate.resolve();
  callGate = null;
  await b.until(/data-act="data-retry"/, '切回指令执行失败时显示重试而非空态');
  assert.doesNotMatch(b.html(), /没有符合条件的记录/);
  failCall = false;
  b.act('data-retry');
  await b.until(/ssh\.exec/, '重试后恢复显示指令执行');
  assert.match(b.html(), /id="rec-result"/);
  assert.doesNotMatch(b.html(), /定时任务：每日生产巡检/);
  assert.deepEqual(b.problems, ['Error: INTERNAL']);
});

test('聊天增量游标：readNew 多页分页不跳过第 2 页，WS 高 ID 推送不提前推进 tl.after', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const ch = channels.find(c => c.project === 'acme-web').id;
  const now = new Date().toISOString();
  const afterArgs = [];
  let mode = 'init';
  const b = boot(base, { async intercept(name, response, args) {
    if (name !== 'channel.read' || args.channel !== ch) return response;
    if (args.after === undefined && args.before === undefined) {
      return Response.json({ ok: true, result: {
        name: 'general',
        messages: [{ id: 100, channel: ch, from: 'user:admin', to: `chat.${ch}.local`, kind: 'message', hops: 0, body: '首屏消息 100', created_at: now }],
        has_more: false, next_before: null, cursor: 100,
      } });
    }
    afterArgs.push(args.after);
    if (mode === 'multipage') {
      if (args.after === 100) {
        return Response.json({ ok: true, result: {
          name: 'general',
          messages: [{ id: 101, channel: ch, from: `chat.${ch}.local`, to: 'channel', kind: 'message', hops: 0, body: '增量第一页 101', created_at: now }],
          next_after: 101, cursor: 102,
        } });
      }
      if (args.after === 101) {
        return Response.json({ ok: true, result: {
          name: 'general',
          messages: [{ id: 102, channel: ch, from: `chat.${ch}.local`, to: 'channel', kind: 'message', hops: 0, body: '增量第二页 102', created_at: now }],
          next_after: null, cursor: 102,
        } });
      }
    }
    if (mode === 'decouple') {
      return Response.json({ ok: true, result: {
        name: 'general',
        messages: [{
          id: 201, channel: ch, from: 'user:admin', to: 'daemon', kind: 'call', hops: 0,
          cmd: 'approval.decide', outcome: 'succeeded', state: 'result', authorization: 'direct',
          arguments: { id: 199, decision: 'project' }, result: { released: [199] }, created_at: now,
        }],
        next_after: null, cursor: 205,
      } });
    }
    return Response.json({ ok: true, result: { name: 'general', messages: [], next_after: null, cursor: 100 } });
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/首屏消息 100/, '首屏加载完成');

  // 1) readNew 跨多页增量分页：即使第 1 页响应带更高的 cursor=102，下一页仍必须以 next_after=101 继续，绝不跳过第 2 页
  mode = 'multipage';
  b.socket().onopen();
  await b.until(/增量第一页 101[^]*增量第二页 102/, '增量分页加载完两页');
  assert.deepEqual(afterArgs.slice(-2), [100, 101]);

  // 2) receive 收到更高 ID（205）的通知/消息时，不推进 tl.after，后续增量仍从 102 补齐更小 ID（201）的 approval.decide
  const beforeDecouple = afterArgs.length;
  b.push({ type: 'message', message: { id: 205, channel: ch, from: 'daemon', to: `chat.${ch}.local`, kind: 'report', hops: 0, body: '高序号系统通知 205', created_at: now } });
  await b.until(/高序号系统通知 205/, 'WS 高 ID 通知渲染');
  mode = 'decouple';
  await b.reconnect();
  await b.until(() => afterArgs.length > beforeDecouple, '触发增量补齐');
  assert.equal(afterArgs[beforeDecouple], 102);
  assert.deepEqual(b.problems, []);
});

test('聊天窗口互斥与滚动锚点：loadingOlder 期间不裁剪、切频道丢弃过期历史且不误用旧频道 scrollHeight', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const ch1 = channels.find(c => c.project === 'acme-web').id;
  const ch2 = (await other('channel.create', { project: 'acme-web', name: 'second' })).id;
  const now = new Date().toISOString();
  const makeMsg = (channel, id) => ({
    id, channel, from: `chat.${channel}.local`, to: 'channel', kind: 'message', hops: 0, body: `消息-${channel}-${id}`, created_at: now,
  });
  const olderGate = Promise.withResolvers();
  let olderRequests = 0;
  let scrollCh = ch1;
  let scrollTopVal = 0;
  let scrollHeightVal = 4000;
  const scMock = {
    id: 'tl-scroll',
    get dataset() { return { ch: scrollCh }; },
    get scrollTop() { return scrollTopVal; },
    set scrollTop(v) { scrollTopVal = v; },
    get scrollHeight() { return scrollHeightVal; },
    clientHeight: 500,
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, bottom: 500 }),
  };
  let serveScroll = false;
  const b = boot(base, {
    tlScroll: html => {
      if (!serveScroll) return null;
      const m = /id="tl-scroll"[^>]*data-ch="([^"]+)"/.exec(html);
      if (m) {
        scrollCh = m[1];
        scrollHeightVal = scrollCh === ch1 ? 9000 : 600;
      }
      return m ? scMock : null;
    },
    async intercept(name, response, args) {
      if (name !== 'channel.read') return response;
      if (args.channel === ch1 && args.before === undefined && args.after === undefined) {
        return Response.json({ ok: true, result: {
          name: 'general',
          messages: Array.from({ length: 130 }, (_, i) => makeMsg(ch1, 101 + i)),
          has_more: true, next_before: 101, cursor: 230,
        } });
      }
      if (args.channel === ch1 && args.before === 101) {
        olderRequests += 1;
        await olderGate.promise;
        return Response.json({ ok: true, result: {
          name: 'general',
          messages: [makeMsg(ch1, 99), makeMsg(ch1, 100)],
          has_more: false, next_before: null, cursor: 230,
        } });
      }
      if (args.channel === ch2 && args.before === undefined && args.after === undefined) {
        return Response.json({ ok: true, result: {
          name: 'second',
          messages: [makeMsg(ch2, 301), makeMsg(ch2, 302)],
          has_more: false, next_before: null, cursor: 302,
        } });
      }
      return Response.json({ ok: true, result: { name: args.channel, messages: [], next_after: null, cursor: 302 } });
    },
  });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(new RegExp(`消息-${ch1}-101`), 'ch1 初始 130 条消息加载完成');

  // 预加载 ch2 后切回 ch1，便于后续同步验证 ch1 -> ch2 切换时的滚动锚点隔离
  b.act('open', { id: ch2 });
  await b.until(new RegExp(`消息-${ch2}-302`), 'ch2 预加载完成');
  b.act('open', { id: ch1 });
  await b.until(new RegExp(`消息-${ch1}-101`), '切回 ch1');

  // 触发 loadOlder(ch1)，挂起在 olderGate
  b.scroll({ id: 'tl-scroll', dataset: { ch: ch1 }, scrollTop: 0, scrollHeight: 4000, clientHeight: 500 });
  await b.until(() => olderRequests === 1, '已发起 loadOlder');

  // loadingOlder 期间收到新消息（且处于底部）：不得裁剪顶部消息 101
  b.push({ type: 'message', message: makeMsg(ch1, 231) });
  await b.until(new RegExp(`消息-${ch1}-231`), '新消息到达');
  assert.match(b.html(), new RegExp(`消息-${ch1}-101`));

  // 切到已加载的 ch2（启用 tlScroll 观测滚动恢复），再让 ch1 过期的 loadOlder 返回
  serveScroll = true;
  scrollCh = ch1;
  scrollHeightVal = 9000;
  scrollTopVal = 400;
  b.act('open', { id: ch2 });
  serveScroll = false;
  // ch2 应正常落到底部（600 - 500 = 100），绝不套用 ch1（scrollHeight=9000）的滚动锚点
  assert.equal(scrollTopVal, 100);

  olderGate.resolve();
  await b.quiet();
  // 切回 ch1：过期响应已被丢弃，未写入 99/100
  b.act('open', { id: ch1 });
  await b.until(new RegExp(`消息-${ch1}-231`), '切回 ch1');
  assert.doesNotMatch(b.html(), new RegExp(`消息-${ch1}-99`));
  assert.deepEqual(b.problems, []);
});

test('右侧动态记录：断线期间新增超过一页且与缓存无交集时重置为最新页并保持可连续向上翻页', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const ch = channels.find(c => c.project === 'acme-web').id;
  const now = new Date().toISOString();
  const makeRec = id => ({
    id, kind: 'call', project: 'acme-web', channel: ch, from: `w1.${ch}.local`,
    cmd: `tool.step_${id}`, target: 'local', outcome: 'succeeded', created_at: now,
  });
  let headWave = 1;
  const beforeArgs = [];
  const b = boot(base, { async intercept(name, response, args) {
    if (name !== 'history.search' || args.view !== 'activity' || args.channel !== ch) return response;
    if (args.before !== undefined) {
      beforeArgs.push(args.before);
      if (args.before === 21) {
        return Response.json({ ok: true, result: {
          messages: Array.from({ length: 20 }, (_, i) => makeRec(20 - i)),
          has_more: false, next_before: null,
        } });
      }
      if (args.before === 46) {
        return Response.json({ ok: true, result: {
          messages: Array.from({ length: 20 }, (_, i) => makeRec(45 - i)),
          has_more: true, next_before: 26,
        } });
      }
    }
    if (headWave === 1) {
      return Response.json({ ok: true, result: {
        messages: Array.from({ length: 20 }, (_, i) => makeRec(40 - i)),
        has_more: true, next_before: 21,
      } });
    }
    // 重连后新增了 25 条（41..65），最新一页为 46..65，与旧缓存 1..40 无交集
    return Response.json({ ok: true, result: {
      messages: Array.from({ length: 20 }, (_, i) => makeRec(65 - i)),
      has_more: true, next_before: 46,
    } });
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="composer"/, '默认频道');
  b.act('panel');
  b.act('activity-tab', { tab: 'records' });
  await b.until(/tool\.step_40[^]*tool\.step_21|tool\.step_21[^]*tool\.step_40/, '加载第 1 页记录 21..40');

  // 加载第 2 页，此时 pages=2，本地缓存 1..40
  b.act('activity-more', { tab: 'records' });
  await b.until(/tool\.step_1</, '加载第 2 页记录 1..20');
  assert.deepEqual(beforeArgs, [21]);

  // 断线重连刷新头部：拿到 46..65（与 1..40 无交集），应重置为 46..65 而非拼接成 1..40 + 46..65
  headWave = 2;
  await b.reconnect();
  await b.until(/tool\.step_65</, '重连刷新为最新一页 46..65');
  assert.match(b.html(), /tool\.step_46</);
  assert.doesNotMatch(b.html(), /tool\.step_1</);

  // 继续向上翻页应从 before=46 拉取 26..45，中间 41..45 绝不丢失
  b.act('activity-more', { tab: 'records' });
  await b.until(/tool\.step_45</, '从 46 连续向上翻回 41..45');
  assert.deepEqual(beforeArgs, [21, 46]);
  assert.deepEqual(b.problems, []);
});

test('频道设置弹窗：切频道自动关闭、busy 禁关、部分失败保留已保存角色缓存且不重发、IME 组字不中断', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const ch1 = channels.find(c => c.project === 'acme-web').id;
  const ch2 = (await other('channel.create', { project: 'acme-web', name: 'second' })).id;
  const now = new Date().toISOString();

  let holdRoleUpdate = false;
  let roleUpdateGate = Promise.withResolvers();
  let roleUpdateStarted = Promise.withResolvers();
  let roleUpdateCount = 0;
  let channelUpdateCount = 0;
  let failChannelUpdate = false;
  let failRoleGet = false;

  const b = boot(base, { async intercept(name, response, args) {
    if (name === 'role.update' && args.channel === ch1) {
      roleUpdateCount++;
      if (holdRoleUpdate) {
        roleUpdateStarted.resolve();
        await roleUpdateGate.promise;
      }
      return response;
    }
    if (name === 'channel.update' && args.id === ch1) {
      channelUpdateCount++;
      if (failChannelUpdate) {
        return Response.json({ error: { code: 'INTERNAL', message: '模拟频道保存失败' } }, { status: 500 });
      }
      return response;
    }
    if (name === 'role.get' && args.channel === ch1 && failRoleGet) {
      return Response.json({ error: { code: 'INTERNAL', message: '模拟角色读回失败' } }, { status: 500 });
    }
    return response;
  } });

  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="run-model"/, '默认频道');

  // 1) 切换频道或视图后旧 channel-settings 弹窗自动关闭
  b.act('run-model');
  await b.until(/id="m-title">频道设置<\/h2>/, '打开 ch1 频道设置');
  b.hash(`#channel/${ch2}`);
  assert.doesNotMatch(b.html(), /id="m-title">频道设置<\/h2>/);
  assert.match(b.html(), new RegExp(`id="tab-${ch2}" aria-selected="true"`));

  b.act('run-model');
  await b.until(/id="m-title">频道设置<\/h2>/, '打开 ch2 频道设置');
  b.hash('#approvals');
  assert.doesNotMatch(b.html(), /id="m-title">频道设置<\/h2>/);

  // 回到 ch1
  b.hash(`#channel/${ch1}`);
  await b.until(/id="run-model"/, '回到 ch1');

  // 2) & 3) busy 期间禁止关闭弹窗；role.update 成功 + channel.update 失败 + role.get 失败时展示新角色值且重试不重发 role.update
  b.act('run-model');
  await b.until(/id="ps-prompt-toggle-main"/, 'ch1 频道设置角色页');
  b.act('ps-prompt-toggle', { role: 'main' });
  b.act('ps-edit', { role: 'main', f: 'prompt' });
  b.input({ psPrompt: 'main' }, '新角色职责-仅本频道');
  b.act('cs-tab', { v: 'app' });
  b.act('cs-toggle', { v: 'fetch' });

  holdRoleUpdate = true;
  failChannelUpdate = true;
  failRoleGet = true;
  b.act('cs-save');
  await roleUpdateStarted.promise;

  // busy 期间：取消按钮禁用，Esc / 取消 / 遮罩 / 弹窗内跳转均不能关闭
  assert.match(b.html(), /data-act="modal-close" disabled>取消<\/button>/);
  b.escape();
  b.act('modal-close');
  const scrimEl = { dataset: { act: 'scrim' }, closest: s => (s === '[data-act]' ? scrimEl : null) };
  b.root.on.click({ target: scrimEl });
  b.act('run-provider-settings');
  b.act('cs-project-settings', { pid: 'acme-web' });
  assert.match(b.html(), /id="m-title">频道设置<\/h2>/);

  // 放行 role.update（成功），随后 channel.update 失败且 role.get 读回失败
  holdRoleUpdate = false;
  roleUpdateGate.resolve();
  await b.until(/无法保存，请重试。/, '部分保存失败提示');
  assert.equal(roleUpdateCount, 1);
  assert.equal(channelUpdateCount, 1);

  // 切回角色页：即使 role.get 失败，仍应展示刚保存成功的新职责（而非旧缓存）
  b.act('cs-tab', { v: 'role' });
  assert.match(b.html(), /<span class="tag">频道覆盖<\/span>[^]*id="ps-prompt-toggle-main"/);
  assert.match(b.html(), /新角色职责-仅本频道<\/p>/);

  // 恢复 channel.update 与 role.get，再次点保存：只重试 channel.update，不重发已成功的 role.update
  failChannelUpdate = false;
  failRoleGet = false;
  b.act('cs-save');
  await b.until(/^(?![\s\S]*id="m-title">频道设置<\/h2>)/, '重试保存完成并关闭');
  assert.equal(roleUpdateCount, 1);
  assert.equal(channelUpdateCount, 2);
  assert.equal((await other('role.get', { project: 'acme-web', channel: ch1 })).roles.main.prompt.configured, '新角色职责-仅本频道');
  assert.deepEqual((await other('channel.list', {})).channels.find(c => c.id === ch1).apps, { fetch: false });

  // 4) IME 组字期间收到 WS 推送不替换正在输入的弹窗 DOM，compositionend 后正常补刷
  b.act('run-model');
  await b.until(/id="m-title">频道设置<\/h2>/, '再次打开频道设置');
  b.act('ps-edit', { role: 'main', f: 'prompt' });
  assert.match(b.html(), /id="ps-prompt-main"/);
  const imeTarget = { id: 'ps-prompt-main', isConnected: true, closest: s => (s === '.modal' ? {} : null) };
  b.root.on.compositionstart({ target: imeTarget });
  const beforePushHtml = b.html();
  b.push({ type: 'message', message: { id: 9999, channel: ch1, from: `main.${ch1}.local`, to: 'channel', kind: 'message', origin: 'main', hops: 0, body: 'IME组字期间到达的新消息', created_at: now } });
  b.flushFrame();
  assert.equal(b.html(), beforePushHtml);

  b.root.on.compositionend({ type: 'compositionend', target: imeTarget });
  b.flushFrame();
  assert.match(b.html(), /IME组字期间到达的新消息/);
  assert.match(b.html(), /id="ps-prompt-main"/);
  b.act('modal-close');
});

test('聊天真流式渲染：stream.delta 局部更新、正式 message 原子替换、stream.end(null) 清理与 stream.snapshot 恢复', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const channel = channels.find(c => c.project === 'acme-web').id;
  let streamEl = null;
  const tlEl = {
    querySelector(sel) {
      if (sel === '.tl-stream') return streamEl;
      return null;
    },
    append(el) {
      if (el.className === 'msg bot tl-stream') {
        const md = { innerHTML: '' };
        streamEl = Object.assign(el, {
          dataset: {},
          querySelector: s => (s === '.md' ? md : null),
          remove() { streamEl = null; },
        });
      }
    },
  };
  const sc = {
    dataset: { ch: channel },
    scrollTop: 500,
    scrollHeight: 600,
    clientHeight: 100,
    querySelector: sel => (sel === '.tl' ? tlEl : null),
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, bottom: 100 }),
  };
  const b = boot(base, { hash: `#channel/${channel}`, tlScroll: () => sc });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/给订单 1024 退款/, '默认频道的时间线已加载');

  // 0. 仅空白字符的前导 stream.delta 不创建空气泡，后续正文到达时保持 seq 连续并正常渲染
  const htmlBeforeDelta = b.html();
  b.push({ type: 'stream.delta', project: 'acme-web', channel, stream_id: 'turn_1', seq: 1, delta: ' ' });
  b.push({ type: 'stream.delta', project: 'acme-web', channel, stream_id: 'turn_1', seq: 2, delta: '\n\n' });
  b.flushFrame();
  assert.equal(streamEl, null, '纯空白前导流增量不应创建空白 Bot 气泡');
  assert.equal(b.html(), htmlBeforeDelta);

  // 1. stream.delta 局部更新：不触发整条 #tl 重建，只更新 .tl-stream .md
  b.push({ type: 'stream.delta', project: 'acme-web', channel, stream_id: 'turn_1', seq: 3, delta: '你好，' });
  b.push({ type: 'stream.delta', project: 'acme-web', channel, stream_id: 'turn_1', seq: 4, delta: '**世界**' });
  b.flushFrame();
  assert.equal(b.html(), htmlBeforeDelta);
  assert.ok(streamEl, '应创建暂态流气泡');
  assert.equal(streamEl.dataset.streamId, 'turn_1');
  assert.match(streamEl.innerHTML, /class="msg-bot-av"[^>]*><img src="assets\/logo-small\.png"/);
  assert.doesNotMatch(streamEl.innerHTML, /msg-sender/);
  assert.match(streamEl.querySelector('.md').innerHTML, /你好，<strong>世界<\/strong>/);

  // 2. 收到正式 main message + stream.end(message_id)：原子替换，无重复气泡
  b.push({
    type: 'message',
    message: { id: 9999, project: 'acme-web', channel, from: `main.${channel}.local`, to: 'channel', kind: 'message', hops: 0, body: '你好，**世界**', origin: 'main', created_at: new Date().toISOString() },
  });
  b.push({ type: 'stream.end', project: 'acme-web', channel, stream_id: 'turn_1', message_id: 9999 });
  b.flushFrame();
  assert.equal(streamEl, null, '正式消息到达后暂态气泡应被清除');
  assert.match(b.html(), /class="msg bot" data-mark="9999"[^>]*><span class="msg-bot-av"[^>]*><img src="assets\/logo-small\.png"[^]*你好，<strong>世界<\/strong>/);
  assert.doesNotMatch(b.html(), /class="msg bot" data-mark="9999"[\s\S]*?msg-sender/);
  assert.equal((b.html().match(/你好，<strong>世界<\/strong>/g) ?? []).length, 1);

  // 2b. 启动迁移后的历史回复（from 保留旧地址，origin 已统一为 main）与新回复在同一时间线正常共存渲染
  b.push({
    type: 'message',
    message: { id: 9998, project: 'acme-web', channel, from: `chat.${channel}.local`, to: 'channel', kind: 'message', hops: 0, body: '历史对话回复', origin: 'main', created_at: new Date().toISOString() },
  });
  b.flushFrame();
  assert.match(b.html(), /<div class="msg bot" data-mark="9998"[^]*历史对话回复/);
  assert.match(b.html(), /<div class="msg bot" data-mark="9999"[^]*你好，<strong>世界<\/strong>/);

  // 3. stream.end(null) 清理暂态气泡；新流以纯空白覆盖旧流时亦移除旧气泡，待正文到达再渲染
  b.push({ type: 'stream.delta', project: 'acme-web', channel, stream_id: 'turn_2', seq: 1, delta: '将被取消' });
  b.flushFrame();
  assert.ok(streamEl);
  b.push({ type: 'stream.snapshot', project: 'acme-web', channel, stream_id: 'turn_2b', seq: 1, text: '\n  ', from: `main.${channel}.local` });
  b.flushFrame();
  assert.equal(streamEl, null, '纯空白新快照替换已有流气泡时应移除旧气泡');
  b.push({ type: 'stream.delta', project: 'acme-web', channel, stream_id: 'turn_2b', seq: 2, delta: '将被取消' });
  b.flushFrame();
  assert.ok(streamEl, '空白快照后收到正文应渲染流气泡');
  assert.equal(streamEl.dataset.streamId, 'turn_2b');
  b.push({ type: 'stream.end', project: 'acme-web', channel, stream_id: 'turn_2b', message_id: null });
  b.flushFrame();
  assert.equal(streamEl, null, 'stream.end(null) 应清理暂态气泡');

  // 4. stream.snapshot 刷新/重连恢复并继续流式追加（且忽略过期 seq）
  b.push({ type: 'stream.snapshot', project: 'acme-web', channel, stream_id: 'turn_3', seq: 2, text: '已生成片段', from: `main.${channel}.local` });
  b.push({ type: 'stream.delta', project: 'acme-web', channel, stream_id: 'turn_3', seq: 2, delta: '重复片段' });
  b.push({ type: 'stream.delta', project: 'acme-web', channel, stream_id: 'turn_3', seq: 3, delta: '+后续' });
  b.flushFrame();
  assert.ok(streamEl);
  assert.equal(streamEl.dataset.streamId, 'turn_3');
  assert.match(streamEl.querySelector('.md').innerHTML, /已生成片段\+后续/);
  assert.doesNotMatch(streamEl.querySelector('.md').innerHTML, /重复片段/);

  // 5. P1-6：断线重连期间另一窗口新建频道，stream.snapshot 先于 channel.list 到达时保留快照，待频道列表补齐切换后正常渲染
  const created = await other('channel.create', { project: 'acme-web', name: 'reconnect-stream' });
  const newChannel = created.id;
  b.socket().onclose();
  assert.equal(streamEl, null, '断线后应清理暂态气泡');
  const prevSockets = b.sockets.length;
  for (let i = 0; i < 100 && b.sockets.length === prevSockets; i++) await new Promise(r => setTimeout(r, 30));
  assert.equal(b.sockets.length, prevSockets + 1);
  // 推流先于 channel.list 完成到达（此时 P.channels 中尚无 newChannel）
  b.push({ type: 'stream.snapshot', project: 'acme-web', channel: newChannel, stream_id: 'turn_new', seq: 2, text: '新频道快照', from: `main.${newChannel}.local` });
  b.push({ type: 'stream.delta', project: 'acme-web', channel: newChannel, stream_id: 'turn_new', seq: 3, delta: '+增量' });
  b.socket().onopen();
  await b.until(/reconnect-stream/, '重连后补齐新频道列表');
  sc.dataset.ch = newChannel;
  b.act('open', { id: newChannel });
  await b.until(/data-act="open" data-id="[^"]+"[^>]*aria-current="page"[^]*reconnect-stream/, '切换到新频道');
  await b.quiet();
  assert.ok(streamEl, '切到新频道后应渲染重连前保留的快照气泡');
  assert.equal(streamEl.dataset.streamId, 'turn_new');
  assert.match(streamEl.querySelector('.md').innerHTML, /新频道快照\+增量/);
  b.push({ type: 'stream.end', project: 'acme-web', channel: newChannel, stream_id: 'turn_new', message_id: null });
  b.flushFrame();
  assert.equal(streamEl, null, 'stream.end 应清理新频道暂态气泡');
  assert.deepEqual(b.problems, []);
});

test('全局 IME 中文输入保护：聊天发送框、搜索框与弹窗在组字期间不被 WS/input 重绘打断，Enter/Escape 不误触', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const ch = channels.find(c => c.project === 'acme-web').id;
  const b = boot(base);
  await b.until(/id="login-pass"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="composer"/, '主频道加载完成');
  await b.quiet();

  // 1) 聊天发送框 #composer：组字期间收到 WS 消息/活动推送不重绘、按 Enter(229) 不误发送，compositionend 后同步草稿并补刷
  const composerEl = { id: 'composer', value: 'ni', isConnected: true, style: {}, scrollHeight: 40 };
  b.root.on.compositionstart({ target: composerEl });
  b.root.on.input({ target: composerEl, isComposing: true });
  const beforeComposerPush = b.html();
  let enterPrevented = false;
  b.root.on.keydown({ target: composerEl, key: 'Enter', keyCode: 229, isComposing: false, shiftKey: false, preventDefault: () => { enterPrevented = true; } });
  assert.equal(enterPrevented, false, 'IME 选词回车（keyCode=229）不应触发发送');
  const now = new Date().toISOString();
  b.push({ type: 'message', message: { id: 9901, channel: ch, from: `chat.${ch}.local`, to: 'channel', kind: 'message', hops: 0, body: '发送框组字期间到达的新消息', created_at: now } });
  b.flushFrame();
  assert.equal(b.html(), beforeComposerPush, '发送框组字期间收到 WS 推送不应替换 DOM');

  composerEl.value = '你好世界';
  b.root.on.compositionend({ type: 'compositionend', target: composerEl });
  b.flushFrame();
  assert.match(b.html(), /发送框组字期间到达的新消息/, 'compositionend 后应补刷挂起的 WS 推送');
  assert.match(b.html(), /id="composer"[^>]*>你好世界<\/textarea>/, 'compositionend 后应保留上屏的中文草稿');

  // 2) 非弹窗搜索框 #svc-q：onInput 返回 true 时，组字期间不触发同步重绘，上屏后补刷
  b.act('go', { view: 'settings', set: 'apps' });
  await b.until(/id="svc-q"/, '打开应用设置页');
  await b.quiet();
  const searchEl = { id: 'svc-q', value: 'zho', isConnected: true };
  b.root.on.compositionstart({ target: searchEl });
  const beforeSearchInput = b.html();
  b.root.on.input({ target: searchEl, isComposing: true });
  assert.equal(b.html(), beforeSearchInput, '搜索框组字期间 input 不应同步重建 DOM');
  searchEl.value = '中文应用';
  b.root.on.input({ target: searchEl, isComposing: true });
  assert.equal(b.html(), beforeSearchInput, '搜索框组字未结束前持续延后重绘');
  b.root.on.compositionend({ type: 'compositionend', target: searchEl });
  b.flushFrame();
  assert.match(b.html(), /id="svc-q"[^>]*value="中文应用"/, '搜索框 compositionend 后应补刷最新搜索词');

  // 3) 弹窗输入框 #f-chname：组字期间按 Enter(229) 不提交、按 Escape 不关闭弹窗
  b.act('go', { view: 'channel' });
  await b.until(/id="composer"/, '返回频道页');
  b.act('newch');
  await b.until(/id="f-chname"/, '打开新建频道弹窗');
  const chNameEl = { id: 'f-chname', value: 'ceshi', dataset: { field: 'chname' }, isConnected: true, closest: s => (s === '.modal' ? {} : null) };
  b.root.on.compositionstart({ target: chNameEl });
  let modalEnterPrevented = false;
  b.root.on.keydown({ target: chNameEl, key: 'Enter', keyCode: 229, isComposing: false, preventDefault: () => { modalEnterPrevented = true; } });
  assert.equal(modalEnterPrevented, false, '弹窗输入框 IME 选词回车不应提交');
  b.escape();
  assert.match(b.html(), /id="f-chname"/, '组字期间按 Escape 不应关闭弹窗');
  chNameEl.value = '测试频道';
  b.root.on.compositionend({ type: 'compositionend', target: chNameEl });
  b.flushFrame();
  assert.match(b.html(), /id="f-chname"/, 'compositionend 后弹窗仍保持打开');
  b.act('modal-close');
  assert.deepEqual(b.problems, []);
});

test('IME 回归：切频道草稿归属、发送清空防回写、同文件重选与组字期流式衔接', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const ch1 = channels.find(c => c.project === 'acme-web').id;
  const ch2 = (await other('channel.create', { project: 'acme-web', name: 'ime-target' })).id;
  const now = new Date().toISOString();

  let postGate = null;
  let postCount = 0;
  let streamEl = null;
  const tlEl = {
    querySelector(sel) {
      if (sel === '.tl-stream') return streamEl;
      return null;
    },
    append(el) {
      if (el.className === 'msg bot tl-stream') {
        const md = { innerHTML: '' };
        streamEl = Object.assign(el, {
          dataset: {},
          querySelector: s => (s === '.md' ? md : null),
          remove() { streamEl = null; },
        });
      }
    },
  };
  const sc = {
    dataset: { ch: ch1 },
    scrollTop: 500,
    scrollHeight: 600,
    clientHeight: 100,
    querySelector: sel => (sel === '.tl' ? tlEl : sel === '.tl-stream' ? streamEl : null),
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ bottom: 100 }),
  };

  const b = boot(base, {
    tlScroll: html => (html.includes(`id="tl-scroll" data-ch="${sc.dataset.ch}"`) ? sc : null),
    async intercept(name, response) {
      if (name === 'channel.post') {
        postCount += 1;
        if (postGate) {
          const gate = postGate;
          postGate = null;
          await gate.promise;
        }
      }
      return response;
    },
  });
  await b.until(/id="login-pass"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(new RegExp(`id="composer" data-cid="${ch1}"`), '主频道发送框带 data-cid');
  await b.quiet();

  // 1) A 频道组字期间通过路由切到 B，立即渲染 B 且不把 A 的内容覆盖到 B 的草稿
  sc.dataset.ch = ch2;
  b.hash(`#channel/${ch2}`);
  await b.until(new RegExp(`id="composer" data-cid="${ch2}"`), '切到 B 频道');
  const composerB = { id: 'composer', dataset: { cid: ch2 }, value: 'B频道原有草稿', isConnected: true, style: {}, scrollHeight: 40 };
  b.root.on.input({ target: composerB, isComposing: false });
  sc.dataset.ch = ch1;
  b.hash(`#channel/${ch1}`);
  await b.until(new RegExp(`id="composer" data-cid="${ch1}"`), '切回 A 频道');

  const composerA = { id: 'composer', dataset: { cid: ch1 }, value: 'A频道组字中', isConnected: true, style: {}, scrollHeight: 40 };
  b.root.on.compositionstart({ target: composerA });
  b.root.on.input({ target: composerA, isComposing: true });
  sc.dataset.ch = ch2;
  b.hash(`#channel/${ch2}`);
  assert.match(b.html(), new RegExp(`id="composer" data-cid="${ch2}"[^>]*>B频道原有草稿</textarea>`), '组字期间路由切到 B 应立即渲染 B 且保留 B 草稿');
  // 滞后到达的 A 发送框事件仍归属 A，不污染 B 草稿
  composerA.value = 'A频道最终文字';
  b.root.on.input({ target: composerA, isComposing: false });
  b.root.on.compositionend({ type: 'compositionend', target: composerA });
  b.flushFrame();
  assert.match(b.html(), new RegExp(`id="composer" data-cid="${ch2}"[^>]*>B频道原有草稿</textarea>`), 'A 发送框滞后事件不应覆盖 B 草稿');
  sc.dataset.ch = ch1;
  b.hash(`#channel/${ch1}`);
  await b.until(new RegExp(`id="composer" data-cid="${ch1}"[^>]*>A频道最终文字</textarea>`), '切回 A 频道保留 A 的草稿');

  // 2) 发送在途开启组字并取消组字，不把已发送正文写回草稿；若期间实际输入新内容则保留
  const sendComposer = { id: 'composer', dataset: { cid: ch1 }, value: '准备发送的正文', isConnected: true, style: {}, scrollHeight: 40 };
  b.root.on.input({ target: sendComposer, isComposing: false });
  b.fields['#composer'] = '准备发送的正文';
  postGate = Promise.withResolvers();
  b.act('send');
  b.root.on.compositionstart({ target: sendComposer });
  postGate.resolve();
  await b.quiet();
  // 发送已成功但组字保护令旧正文留在 DOM，取消组字（value 未变）不应把旧正文写回草稿
  b.root.on.compositionend({ type: 'compositionend', target: sendComposer });
  b.flushFrame();
  assert.equal(sendComposer.value, '', '取消组字后应清空已发送正文');
  assert.match(b.html(), new RegExp(`id="composer" data-cid="${ch1}"[^>]*></textarea>`), '取消组字后草稿保持为空');
  delete b.fields['#composer'];
  const countBeforeEnter = postCount;
  b.root.on.keydown({ target: sendComposer, key: 'Enter', isComposing: false, shiftKey: false, preventDefault() {} });
  await b.quiet();
  assert.equal(postCount, countBeforeEnter, '空草稿按 Enter 不应重复发送已发送正文');

  // 3) 选中文件触发 change 后立即清空 input.value，移除附件后可立即再次选择同一文件
  const makeFile = () => new File(['report-content'], 'report.pdf', { type: 'application/pdf' });
  const picker = { id: 'attachment-picker', value: 'C:\\fakepath\\report.pdf', files: [makeFile()] };
  b.root.on.change({ target: picker });
  assert.equal(picker.value, '', 'change 回调应立即清空 file input 的 value');
  await b.until(/report\.pdf/, '首次选择附件上传成功');
  b.act('attachment-remove', { index: '0' });
  assert.doesNotMatch(b.html(), /report\.pdf/, '移除附件后预览消失');
  picker.value = 'C:\\fakepath\\report.pdf';
  picker.files = [makeFile()];
  b.root.on.change({ target: picker });
  assert.equal(picker.value, '', '再次选择同名文件后也应立即清空 value');
  await b.until(/report\.pdf/, '移除后可立即重选同一文件并上传');
  b.act('attachment-remove', { index: '0' });

  // 4) 组字期间正式 message 到达时，.tl-stream 预览不提前消失，组字结束后无缝切换为正式消息
  b.push({ type: 'stream.delta', project: 'acme-web', channel: ch1, stream_id: 'ime_stream_1', seq: 1, delta: '流式回复进行中' });
  b.flushFrame();
  assert.ok(streamEl, '流式预览气泡已渲染');
  assert.match(streamEl.querySelector('.md').innerHTML, /流式回复进行中/);

  const streamComposer = { id: 'composer', dataset: { cid: ch1 }, value: 'ni', isConnected: true, style: {}, scrollHeight: 40 };
  b.root.on.compositionstart({ target: streamComposer });
  b.push({ type: 'stream.delta', project: 'acme-web', channel: ch1, stream_id: 'ime_stream_1', seq: 2, delta: '，即将完成' });
  b.push({
    type: 'message',
    message: { id: 9955, channel: ch1, from: `main.${ch1}.local`, to: 'channel', kind: 'message', origin: 'main', hops: 0, body: '流式回复进行中，即将完成（正式）', created_at: now },
  });
  b.push({ type: 'stream.end', project: 'acme-web', channel: ch1, stream_id: 'ime_stream_1', message_id: 9955 });
  b.flushFrame();
  assert.ok(streamEl, '组字期间正式消息未落 DOM 前，.tl-stream 预览不应提前消失');
  assert.doesNotMatch(b.html(), /流式回复进行中，即将完成（正式）/, '组字期间不重建时间线 DOM');

  streamComposer.value = '你好';
  b.root.on.compositionend({ type: 'compositionend', target: streamComposer });
  b.flushFrame();
  assert.match(b.html(), /流式回复进行中，即将完成（正式）/, '组字结束后正式消息渲染到时间线');
  assert.equal(streamEl, null, '正式消息落 DOM 后同步移除 .tl-stream 避免双气泡');
  assert.deepEqual(b.problems, []);
});

test('Gen UI 聊天内交互块：渲染、决策点击锁定、表单校验与提交、刷新保持锁定', { timeout: 60000 }, async t => {
  const { base, other, dir } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const ch = channels.find(c => c.project === 'acme-web');
  const store = openStore(join(dir, 'octopus.sqlite'));
  const actionMsg = store.insert({
    project: ch.project, channel: ch.id, from: `chat.${ch.id}.local`, to: 'channel', kind: 'message',
    body: '请选择方案', status: 'done', request_id: null, chain_id: null, hops: 0, created_at: new Date().toISOString(), origin: 'chat',
    ui: {
      version: 1, title: '部署方式',
      blocks: [
        { type: 'kv', items: [{ label: '版本', value: 'v3.2' }] },
        { type: 'actions', items: [{ id: 'canary', label: '灰度发布', style: 'primary' }, { id: 'full', label: '全量发布' }] },
      ],
    },
  });
  const formMsg = store.insert({
    project: ch.project, channel: ch.id, from: `chat.${ch.id}.local`, to: 'channel', kind: 'message',
    body: '请填写参数', status: 'done', request_id: null, chain_id: null, hops: 0, created_at: new Date().toISOString(), origin: 'chat',
    ui: {
      version: 1,
      blocks: [
        { type: 'chart', kind: 'bar', title: '阶段', items: [{ label: '构建', value: 12, unit: 's', tone: 'accent' }] },
        { type: 'form', id: 'f1', fields: [{ name: 'reason', label: '说明', type: 'text', required: true }, { name: 'notify', label: '通知', type: 'checkbox' }], submit_label: '确认提交' },
      ],
    },
  });
  const dupMsg = store.insert({
    project: ch.project, channel: ch.id, from: `chat.${ch.id}.local`, to: 'channel', kind: 'message',
    body: '发布申请\n• 应用：demo\n• 版本：v1.2', status: 'done', request_id: null, chain_id: null, hops: 0, created_at: new Date().toISOString(), origin: 'chat',
    ui: {
      version: 1, title: '发布申请',
      blocks: [
        { type: 'card', title: '发布申请', blocks: [{ type: 'text', content: '应用：demo\n版本：v1.2' }] },
      ],
    },
  });
  store.close();

  const b = boot(base);
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(new RegExp(`data-genui-msg="${actionMsg.id}"`), '渲染交互块');
  await b.until(new RegExp(`data-genui-msg="${dupMsg.id}"`), '渲染重复正文卡片');
  assert.match(b.html(), /class="genui-bar-svg"/);
  assert.doesNotMatch(b.html(), /class="genui[^"]*"[^>]*style=/);
  assert.match(b.html(), /<div class="md" translate="no"><p>请选择方案<\/p><\/div>/, '独立引导语正文照常渲染');
  assert.doesNotMatch(b.html(), /class="md"[^>]*><p>发布申请/, '与卡片标题和内容重复的 body 不重复渲染');
  assert.match(b.html(), new RegExp(`<div class="genui-title" translate="no">发布申请</div>[\\s\\S]*<span class="genui-card-title" translate="no">发布申请</span>`));

  const meBubbles = html => html.split('<div class="msg ').slice(1).filter(s => /^me(?:\s|")/.test(s));
  const initialMeCount = meBubbles(b.html()).length;

  // 点击决策按钮：立即锁定卡片状态栏，不额外渲染独立用户回显气泡
  b.act('genui-action', { msg: String(actionMsg.id), action: 'canary' });
  await b.until(new RegExp(`class="genui is-locked" data-genui-msg="${actionMsg.id}"`), '决策块锁定');
  assert.match(b.html(), /已选择：灰度发布/);
  assert.equal(meBubbles(b.html()).length, initialMeCount);
  assert.equal(meBubbles(b.html()).some(s => s.includes('已选择：灰度发布')), false);

  // 表单缺必填项：显示校验错误且不锁定
  b.act('genui-submit', { msg: String(formMsg.id) });
  assert.match(b.html(), /请填写必填项/);

  // 填写必填项并提交：原地锁定卡片，不额外渲染独立用户回显气泡
  b.root.on.input({ target: { value: '紧急修复', dataset: { genuiField: 'reason', genuiType: 'text' }, closest: s => (s === '[data-genui-form]' ? { dataset: { genuiForm: String(formMsg.id) }, closest: () => null } : null) } });
  b.act('genui-submit', { msg: String(formMsg.id) });
  await b.until(new RegExp(`class="genui is-locked" data-genui-msg="${formMsg.id}"`), '表单块锁定');
  assert.match(b.html(), /已提交：说明：紧急修复；通知：否/);
  assert.equal(meBubbles(b.html()).length, initialMeCount);
  assert.equal(meBubbles(b.html()).some(s => s.includes('已提交：说明：紧急修复')), false);

  // 模拟刷新页面：重新加载时间线后两块都保持锁定态，且不渲染重复的 ui_answer 用户气泡
  const b2 = boot(base, { cookie: b.cookie });
  await b2.until(new RegExp(`class="genui is-locked" data-genui-msg="${actionMsg.id}"`), '刷新后决策块保持锁定');
  assert.match(b2.html(), new RegExp(`class="genui is-locked" data-genui-msg="${formMsg.id}"`));
  assert.equal(meBubbles(b2.html()).length, initialMeCount);
  assert.equal(meBubbles(b2.html()).some(s => s.includes('已选择：灰度发布') || s.includes('已提交：说明：紧急修复')), false);
  assert.deepEqual(b.problems, []);
  assert.deepEqual(b2.problems, []);
});

test('界面：Gen UI 乱序 message.update、旧历史快照不倒退锁定态与安全表单采集', { timeout: 60000 }, async t => {
  const { base, other, dir } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const ch = channels.find(c => c.project === 'acme-web');
  const store = openStore(join(dir, 'octopus.sqlite'));
  const msg = store.insert({
    project: ch.project, channel: ch.id, from: `chat.${ch.id}.local`, to: 'channel', kind: 'message',
    body: '请选择策略', status: 'done', request_id: null, chain_id: null, hops: 0, created_at: new Date().toISOString(), origin: 'chat',
    ui: {
      version: 1,
      blocks: [
        { type: 'actions', items: [{ id: 'a', label: '方案 A', style: 'primary' }, { id: 'b', label: '方案 B' }] },
      ],
    },
  });
  store.close();

  // 1) 拦截首次 channel.read：先延后放行，期间让 message.update（带 ui_answer）先到，再返回不带 ui_answer 的旧快照
  let releaseRead;
  let readHit;
  const readReached = new Promise(resolve => { readHit = resolve; });
  const readGate = new Promise(resolve => { releaseRead = resolve; });
  let stripFirstRead = true;
  const b = boot(base, {
    async intercept(name, response) {
      if (name === 'channel.read' && stripFirstRead) {
        stripFirstRead = false;
        const body = await response.json();
        readHit();
        await readGate;
        // 返回不含 ui_answer 的旧快照
        const stale = {
          ...body,
          result: {
            ...body.result,
            messages: body.result.messages.map(m => (m.id === msg.id ? { ...m, ui_answer: undefined } : m)),
          },
        };
        return new Response(JSON.stringify(stale), { status: response.status, headers: { 'content-type': 'application/json' } });
      }
      return response;
    },
  });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await readReached;
  await b.until(() => b.sockets.length > 0, 'WebSocket 建连');

  // message.update 先于 channel.read 到达（此时 msg 尚未在本地时间线缓存中）
  const lockedAnswer = {
    reply_id: msg.id + 100, answered_by: 'user:admin', answered_at: new Date().toISOString(),
    kind: 'action', action_id: 'a', label: '方案 A', summary: '已选择：方案 A',
  };
  b.push({ type: 'message.update', message: { id: msg.id, channel: ch.id, kind: 'message', from: `chat.${ch.id}.local`, body: '请选择策略', created_at: msg.created_at, origin: 'chat', ui: msg.ui, ui_answer: lockedAnswer } });

  // 放行旧快照：合并后不得丢失锁定态
  releaseRead();
  await b.until(new RegExp(`class="genui is-locked" data-genui-msg="${msg.id}"`), '乱序快照后仍锁定');
  assert.match(b.html(), /已选择：方案 A/);

  // 2) 再次收到不含 ui_answer 的旧快照更新：锁定态只进不退
  b.push({ type: 'message.update', message: { id: msg.id, channel: ch.id, kind: 'message', from: `chat.${ch.id}.local`, body: '请选择策略', created_at: msg.created_at, origin: 'chat', ui: msg.ui } });
  b.flushFrame();
  assert.match(b.html(), new RegExp(`class="genui is-locked" data-genui-msg="${msg.id}"`));

  // 2.5) 另一窗口仅推送 ui_answer 的 WS message（不带 message.update）：仍原地更新原卡锁定态，且不渲染独立用户回显气泡
  const wsCardId = msg.id + 200;
  b.push({
    type: 'message',
    message: {
      id: wsCardId, channel: ch.id, kind: 'message', from: `main.${ch.id}.local`, to: 'channel', hops: 0,
      body: '请确认审批', created_at: msg.created_at, origin: 'main',
      ui: { version: 1, blocks: [{ type: 'actions', items: [{ id: 'approve', label: '同意通过', style: 'primary' }] }] },
    },
  });
  b.flushFrame();
  assert.match(b.html(), new RegExp(`class="genui" data-genui-msg="${wsCardId}"`));
  b.push({
    type: 'message',
    message: {
      id: wsCardId + 1, channel: ch.id, kind: 'message', from: 'user:admin', to: `main.${ch.id}.local`, hops: 0,
      body: '已选择：同意通过', created_at: msg.created_at, origin: 'user', reply_to: wsCardId, event_type: 'ui_answer',
      ui_response: { kind: 'action', action_id: 'approve', label: '同意通过' },
    },
  });
  b.flushFrame();
  assert.match(b.html(), new RegExp(`class="genui is-locked" data-genui-msg="${wsCardId}"`));
  assert.match(b.html(), /已选择：同意通过/);
  assert.doesNotMatch(b.html(), new RegExp(`data-mark="${wsCardId + 1}"`));

  // 3) gen-ui.js 导出不包含未使用的 hasInteractiveUi，且 collectUiForm 返回无原型对象并忽略保留字段名
  const genCtx = { window: {} };
  vm.createContext(genCtx);
  vm.runInContext(readFileSync(new URL('gen-ui.js', WEB), 'utf8'), genCtx);
  const GENUI = genCtx.window.OCTO_GENUI;
  assert.equal('hasInteractiveUi' in GENUI, false);
  const fakeForm = {
    querySelectorAll: () => [
      { dataset: { genuiField: 'note' }, value: 'ok' },
      { dataset: { genuiField: '__proto__' }, value: 'bad' },
      { dataset: { genuiField: 'constructor' }, value: 'bad' },
    ],
  };
  const collected = GENUI.collectUiForm(fakeForm, {
    version: 1,
    blocks: [{ type: 'form', fields: [{ name: 'note', label: '备注', type: 'text' }, { name: '__proto__', label: 'P', type: 'text' }, { name: 'constructor', label: 'C', type: 'text' }] }],
  });
  assert.equal(Object.getPrototypeOf(collected), null);
  assert.deepEqual(Object.keys(collected), ['note']);
  assert.equal(collected.note, 'ok');
  assert.deepEqual(b.problems, []);
});

test('P1-1 与 P1-5：截屏录屏严格绑定发起频道，切频道/关标签/退登立刻取消且不跨频道误传，超限不被已自动停止覆盖', { timeout: 60000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const ch1 = channels.find(c => c.project === 'acme-web');
  const ch2 = await other('channel.create', { project: ch1.project, name: 'cap-other' });
  const uploads = [];
  const b = boot(base, {
    intercept(_cmd, response, _args, path) {
      if (path?.startsWith('/assets?')) uploads.push(path);
      return response;
    },
  });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="tl-scroll"/, '登录后进入频道');
  await b.until(new RegExp(`data-id="${ch2.id}"`), '第二个频道出现在侧栏');

  // 接管 OCTO_CAPTURE 捕获 opts 与 cancel 调用次数
  let lastOpts = null;
  let cancelCount = 0;
  const origShot = b.win.OCTO_CAPTURE.screenshot;
  const origCancel = b.win.OCTO_CAPTURE.cancel;
  b.win.OCTO_CAPTURE.screenshot = opts => { lastOpts = opts; };
  b.win.OCTO_CAPTURE.cancel = () => { cancelCount += 1; };

  // 1) 在 ch1 发起截屏后切到 ch2：必须立刻 cancel，且 ch1 的迟到 onFile 绝不上传到 ch2
  b.act('open', { id: ch1.id });
  b.act('run-shot');
  assert.ok(lastOpts, 'ch1 应发起截屏');
  const ch1Opts = lastOpts;
  const beforeSwitchCancel = cancelCount;
  b.act('open', { id: ch2.id });
  assert.ok(cancelCount > beforeSwitchCancel, '切频道应立刻取消进行中的采集');
  ch1Opts.onFile(new File(['png'], 'late.png', { type: 'image/png' }));
  ch1Opts.onError('迟到错误不应写到 ch2');
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(uploads, []);
  assert.doesNotMatch(b.html(), /迟到错误不应写到 ch2/);

  // 2) 在 ch2 发起截屏后关闭 ch2 标签页：立刻 cancel，迟到 onFile 绝不回退上传到 ch1
  b.act('run-shot');
  const ch2Opts = lastOpts;
  const beforeCloseCancel = cancelCount;
  b.act('tab-close', { id: ch2.id });
  assert.ok(cancelCount > beforeCloseCancel, '关闭发起频道标签页应立刻取消采集');
  ch2Opts.onFile(new File(['png'], 'late-closed.png', { type: 'image/png' }));
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(uploads, []);

  // 3) P1-5：超过当前上限（默认 100 MiB）的文件即使带 limited: true，也不会被“已自动停止”覆盖报错
  b.act('open', { id: ch1.id });
  b.act('run-shot');
  const overFile = { name: 'big.webm', size: 100 * 1024 * 1024 + 1, type: 'video/webm' };
  lastOpts.onFile(overFile, { limited: true });
  assert.match(b.html(), /role="alert">单个附件不能超过 100 MiB</);
  assert.doesNotMatch(b.html(), /录屏已达 100 MiB 上限，已自动停止/);
  assert.deepEqual(uploads, []);

  // 4) 退出登录立刻 cancel，迟到 onFile 绝不触发上传
  b.act('run-shot');
  const logoutOpts = lastOpts;
  const beforeLogoutCancel = cancelCount;
  b.act('logout');
  assert.ok(cancelCount > beforeLogoutCancel, '退出登录应立刻取消采集');
  await b.until(/id="login-user"/, '退出登录回到登录页');
  logoutOpts.onFile(new File(['png'], 'after-logout.png', { type: 'image/png' }));
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(uploads, []);

  b.win.OCTO_CAPTURE.screenshot = origShot;
  b.win.OCTO_CAPTURE.cancel = origCancel;
  assert.deepEqual(b.problems, []);
});

test('审批卡只提交动作 ID，撤回即时生效且草稿冲突不锁卡', { timeout: 30000 }, async t => {
  const { base, other, dir } = await startDaemon(t);
  const { channels } = await other('channel.list');
  const ch = channels.find(c => c.project === 'acme-web');
  const store = openStore(join(dir, 'octopus.sqlite'));
  const spec = { version: 1, views: [{ id: 'confirm-preview', title: '预览界面', blocks: [{ type: 'text', content: '草稿' }] }] };
  const draft = await other('ui.draft_save', { title: '界面草稿', summary: '草稿预览', spec });
  function seedCard(draftId, body) {
    return store.insert({
      project: ch.project, channel: ch.id, from: `chat.${ch.id}.local`, to: 'channel', kind: 'message', body,
      status: 'done', request_id: null, chain_id: null, hops: 0, created_at: new Date().toISOString(), origin: 'chat',
      ui: { version: 1, _exec_user: 'user:admin', blocks: [{ type: 'actions', items: [
        { id: 'discard', label: '撤回草稿', style: 'danger', exec: { cmd: 'ui.version_discard', args: { draft_id: draftId } } },
        { id: 'cancel', label: '暂不发布' },
      ] }] },
    });
  }
  const stale = seedCard('stale', '过期审批'), card = seedCard(draft.draft.id, '当前审批');
  store.close();
  const writes = [];
  const b = boot(base, { hash: `#channel/${ch.id}`, intercept(name, response, args) {
    if (name === 'channel.ui_respond' || name?.startsWith('ui.version_')) writes.push([name, args]);
    return response;
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/data-ai-id="nav\.view\.confirm-preview"/, '应用初始草稿');
  await b.until(/当前审批/, '读取审批卡');
  b.act('genui-action', { msg: String(stale.id), action: 'discard' });
  await b.until(/草稿已变更，请刷新后重新确认。/, '展示真实冲突');
  assert.ok(!b.html().includes(`class="genui is-locked" data-genui-msg="${stale.id}"`));
  assert.match(b.html(), /data-ai-id="nav\.view\.confirm-preview"/);
  b.act('genui-action', { msg: String(card.id), action: 'discard' });
  await b.until(/已执行：撤回草稿/, '按实际结果锁卡');
  await b.until(/^(?![\s\S]*data-ai-id="nav\.view\.confirm-preview")/, '无需 WS 注入或 AI 响应即可应用最新界面');
  assert.ok(b.html().includes(`class="genui is-locked" data-genui-msg="${card.id}"`));
  assert.deepEqual(writes.filter(([name]) => name === 'channel.ui_respond'), [
    ['channel.ui_respond', { channel_id: ch.id, message_id: stale.id, action_id: 'discard' }],
    ['channel.ui_respond', { channel_id: ch.id, message_id: card.id, action_id: 'discard' }],
  ]);
  assert.ok(writes.some(([name]) => name === 'ui.version_list'));
  assert.ok(writes.every(([name]) => name === 'channel.ui_respond' || name === 'ui.version_list'));
  assert.deepEqual(b.problems, []);
});

test('Gen UI：自定义视图审批投影、版本生命周期、sandbox_html 隔离与 WS ui.rpc 闭环', { timeout: 30000 }, async t => {
  const secretTarget = 'https://fake-user:mock-password@private.example.test/path?token=fake-token';
  const { base, other } = await startDaemon(t, { billingTarget: secretTarget });
  const { approvals } = await other('approval.list');
  assert.ok(approvals.some(a => a.target === 'shop'));
  assert.ok(approvals.some(a => a.target === secretTarget));
  assert.ok(approvals.every(a => !Object.hasOwn(a, 'status') && !Object.hasOwn(a, 'state')));
  const b = boot(base, { hash: '#accounts' });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/<h1>常规<\/h1>/, '旧路由 #accounts 进入常规设置页');
  await b.until(/data-ui-host-safe="true"[^]*界面版本/, '常规页渲染界面版本卡片');

  // 1) 通过真实 daemon 创建草稿并推送 ui.version.updated
  const spec = {
    version: 1,
    theme: { mode: 'auto', density: 'compact', radius: 'rounded', surface: 'cool' },
    views: [
      {
        id: 'ops-board',
        title: '值班总览',
        icon: 'chart',
        data_sources: [{ id: 'pending', kind: 'approvals' }],
        blocks: [
          { type: 'hero', title: '值班总览', subtitle: '实时巡检' },
          { type: 'table', title: '待审批', source: 'pending', columns: [
            { key: 'project', label: '项目' }, { key: 'status', label: '状态' }, { key: 'state', label: '兼容状态' }, { key: 'target', label: '目标' },
          ] },
          { type: 'chart', kind: 'line', title: '吞吐', items: [{ label: '09:00', value: 5, unit: '次' }, { label: '10:00', value: 12, unit: '次' }] },
          { type: 'sandbox_html', id: 'sb-ops', title: '速记沙箱', height: 150, html: '<div>sandbox</div>' },
        ],
      },
    ],
  };
  const draftRes = await other('ui.draft_save', { title: '值班总览 v1', summary: '包含折线图与沙箱', spec });
  assert.ok(draftRes.draft?.id, 'daemon 创建草稿成功');
  b.push({ type: 'ui.version.updated', state: draftRes.state });
  await b.until(/data-act="ui-version-publish"/, '账号页展示草稿预览与发布按钮');

  // 2) 非真人点击（isTrusted: false）被拒绝，真人点击发布成功
  b.root.on.click({
    isTrusted: false,
    target: { closest: s => (s === '[data-act]' ? { dataset: { act: 'ui-version-publish', draftId: draftRes.draft.id } } : null) },
  });
  await b.quiet();
  assert.match(b.html(), /data-act="ui-version-publish"/, 'isTrusted=false 不应触发发布');

  b.act('ui-version-publish', { draftId: draftRes.draft.id });
  await b.until(/^(?![\s\S]*data-act="ui-version-publish")/, '发布完成后草稿栏消失');
  assert.match(b.html(), /data-ai-id="nav\.view\.ops-board"/, '发布后侧栏保留个人视图入口');

  // 3) 打开个人视图 #view/ops-board：验证折线图与 sandbox_html 走 /ui/sandbox URL 严格隔离
  b.hash('#view/ops-board');
  await b.until(/data-cview-id="ops-board"[^]*data-col="目标" translate="no">shop<\/td>/, '自定义视图读取真实审批数据');
  const searchKey = /data-cview-search="([^"]+)"/.exec(b.html())[1];
  b.input({ cviewSearch: searchKey }, 'pending');
  assert.match(b.html(), /data-col="状态" translate="no">pending<\/td><td[^>]*>pending<\/td><td[^>]*>shop<\/td>/);
  assert.match(b.html(), /data-col="项目" translate="no">billing<\/td><td[^>]*>pending<\/td><td[^>]*>pending<\/td><td[^>]*>—<\/td>/);
  assert.doesNotMatch(b.html(), /fake-user|mock-password|private\.example\.test|fake-token/);
  assert.match(b.html(), /class="cview-line-svg"/);
  assert.match(b.html(), /<polyline/);
  assert.match(b.html(), /sandbox="allow-scripts"/);
  assert.match(b.html(), /referrerpolicy="no-referrer"/);
  assert.match(b.html(), /data-sandbox-url="\/ui\/sandbox\?[^"]*block_id=sb-ops/);
  assert.match(b.html(), /data-sandbox-url="\/ui\/sandbox\?[^"]*view_id=ops-board/);
  assert.doesNotMatch(b.html(), /allow-same-origin|srcdoc=|copilot-escape-bar/);

  // 4) WS ui.rpc：ui.snapshot 不含重复 elements，ui.act 缺少 base_rev 返回 CONFLICT，ui.navigate 正常跳转
  await b.until(() => b.sockets.length > 0, 'WebSocket 建连');
  const ws = b.sockets.at(-1);
  ws.sent.splice(0);
  b.push({ type: 'ui.rpc', rpc_id: 'rpc-snap-1', method: 'ui.snapshot', params: { include_elements: true } });
  await b.until(() => ws.sent.some(m => m.includes('rpc-snap-1')), '回发 ui.snapshot 结果');
  const snapReply = JSON.parse(ws.sent.find(m => m.includes('rpc-snap-1')));
  assert.equal(snapReply.type, 'ui.rpc.result');
  assert.equal(snapReply.ok, true);
  assert.equal(snapReply.result.route, '#view/ops-board');
  assert.equal('elements' in snapReply.result, false, 'ui.snapshot 不应重复返回 elements');

  b.push({ type: 'ui.rpc', rpc_id: 'rpc-act-norev', method: 'ui.act', params: { target: 'nav.accounts', action: 'click' } });
  await b.until(() => ws.sent.some(m => m.includes('rpc-act-norev')), '回发 ui.act 缺少 base_rev 冲突');
  const actNoRev = JSON.parse(ws.sent.find(m => m.includes('rpc-act-norev')));
  assert.equal(actNoRev.ok, false);
  assert.equal(actNoRev.error.code, 'CONFLICT');

  b.push({ type: 'ui.rpc', rpc_id: 'rpc-nav-1', method: 'ui.navigate', params: { route: '#accounts' } });
  await b.until(() => ws.sent.some(m => m.includes('rpc-nav-1')), '回发 ui.navigate 结果');
  await b.until(/<h1>常规<\/h1>/, 'ui.navigate 跳转回常规页');

  // 5) 恢复系统默认
  b.act('ui-version-reset');
  await b.until(/<span class="pill s-idle">系统默认<\/span>/, '恢复系统默认生效');
  assert.doesNotMatch(b.html(), /data-ai-id="nav\.view\.ops-board"/);
  assert.deepEqual(b.problems, []);
});

test('Gen UI 场景 2：画布内嵌预览卡、全幅沙盒画布、源码切换、历史版本恢复与顶栏快捷入口', { timeout: 60000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const ch = channels.find(c => c.project === 'billing') ?? channels[0];

  // 1) 通过真实 daemon 创建双版本画布并发送聊天内画布预览卡
  const created = await other('canvas.create', {
    project: ch.project,
    channel: ch.id,
    title: 'Release Live Board',
    kind: 'html',
    summary: 'Initial v1',
    html: '<h1>v1 baseline</h1>',
  });
  const canvasId = created.canvas?.id;
  assert.ok(canvasId);
  const updated = await other('canvas.update', {
    canvas_id: canvasId,
    summary: 'Upgraded v2',
    html: '<h1>v2 interactive</h1>',
  });
  assert.equal(updated.canvas?.current_version ?? updated.version, 2);
  await other('channel.post', {
    channel: ch.id,
    body: 'Canvas ready.',
    canvas: { id: canvasId },
  });

  // 2) 打开频道，验证顶栏画布菜单、内嵌沙盒卡与隔离属性
  let dockEl = null;
  const b = boot(base, {
    hash: `#channel/${encodeURIComponent(ch.id)}`,
    bodyAppendChild(el) { if (el.id === 'copilot-dock') dockEl = el; },
  });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/class="canvas-card"/, '渲染聊天内嵌画布预览卡');
  await b.until(/data-act="canvas-menu"/, '画布列表返回后顶栏显示快捷菜单');
  assert.match(b.html(), /sandbox="allow-scripts"/);
  assert.match(b.html(), /referrerpolicy="no-referrer"/);
  assert.match(b.html(), /src="\/canvas\/sandbox\?id=/);
  assert.doesNotMatch(b.html(), /allow-same-origin/);

  // 3) 点开全幅画布工作区，验证首次带 is-entering、同画布重绘复用 iframe 且不再带 is-entering
  b.act('canvas-open', { canvasId, canvasVersion: '2' });
  await b.until(/id="canvas-stage"[\s\S]*mode=full/, '打开全幅沙盒画布');
  const srcMatch = b.html().match(/<iframe class="canvas-frame is-full"[^>]*src="([^"]+)"/);
  assert.ok(srcMatch, '全幅画布应渲染带 src 的 iframe');
  const liveFrame = {
    dataset: { canvasId, canvasVersion: '2' },
    getAttribute: k => (k === 'src' ? srcMatch[1].replace(/&amp;/g, '&') : null),
  };
  let reusedCount = 0;
  let queryCalls = 0;
  b.root.querySelector = sel => {
    if (sel !== '#canvas-stage iframe.canvas-frame.is-full') return null;
    queryCalls += 1;
    if (queryCalls === 1) return liveFrame;
    return { replaceWith(node) { if (node === liveFrame) reusedCount += 1; } };
  };
  // 同频道收到新消息触发重绘：不应销毁重载全幅画布 iframe，也不应再带 is-entering
  const posted = await other('channel.post', { channel: ch.id, body: 'background ping' });
  b.push({ type: 'message', message: { id: posted.id, channel: ch.id, from: `chat.${ch.id}.local`, to: 'channel', kind: 'message', hops: 0, body: 'background ping', created_at: '2026-12-06T12:00:00Z' } });
  await b.until(() => reusedCount === 1, '全幅画布存活时同频道重绘应原位复用 iframe.canvas-frame.is-full');
  assert.doesNotMatch(b.html(), /id="canvas-stage" class="canvas-stage is-entering"/, '同画布重绘不应再次输出 is-entering');
  delete b.root.querySelector;

  // 4) 源码切换与历史版本恢复（daemon 非破坏性将 current_version 切回 v1）
  b.act('canvas-toggle-source');
  await b.until(/class="canvas-source"/, '切换源码视图');
  assert.match(b.html(), /&lt;h1&gt;v2 interactive&lt;\/h1&gt;/);
  b.act('canvas-toggle-source');
  await b.until(/class="canvas-frame is-full"/, '切回实时预览');

  b.root.on.change({ target: { dataset: { act: 'canvas-version-select' }, value: '1' } });
  await b.until(/data-act="canvas-restore"/, '历史版本展示恢复按钮');
  b.act('canvas-restore', { canvasId, canvasVersion: '1' });
  await b.until(/已恢复至 v1/, '恢复历史版本至 v1');
  assert.match(b.html(), /<option value="1" selected translate="no">v1 \(当前\)/);
  assert.doesNotMatch(b.html(), /class="canvas-stage-summary"/);
  assert.doesNotMatch(b.html(), /data-act="canvas-restore"/);

  // 5) 全幅画布打开时点击小窗「全屏」按钮，准确退出全幅画布回到聊天界面
  assert.ok(dockEl?._listeners?.click, '打开全幅画布应挂载小窗');
  const expandBtn = { dataset: { dockAct: 'expand' }, closest: s => (s.includes('data-dock-act') ? expandBtn : null) };
  dockEl._listeners.click({ target: expandBtn });
  await b.until(/class="canvas-card"/, '点击小窗全屏后应退出全幅画布回到聊天界面');
  assert.doesNotMatch(b.html(), /id="canvas-stage"/);

  // 6) 再次打开全幅画布后关闭当前 Tab，准确清空 canvasStage
  b.act('canvas-open', { canvasId, canvasVersion: '1' });
  await b.until(/id="canvas-stage"[\s\S]*mode=full/, '再次打开全幅沙盒画布');
  b.act('tab-close', { id: ch.id });
  await b.until(/^(?![\s\S]*id="canvas-stage")/, '关闭当前 Tab 应清空 canvasStage');
  assert.deepEqual(b.problems, []);
});

test('条件式顶部告警条：无告警不渲染、有告警展示摘要并支持跳转内部频道与按 latest_at 关闭重现', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const internalCh = channels.find(c => c.project === 'octopus' && c.name === 'default');
  assert.ok(internalCh, '存在内部 octopus #default 频道');
  const pausedChannelAgent = {
    address: 'w2.ch.local', channel: channels[0].id, role: 'worker',
    running_since: null, sleep_until: null, retry_at: null,
    paused_report: 999, pause_code: 'quota_exceeded', pause_message: '提供商额度不足',
    stopped_at: null, sweep_failed_at: null,
  };

  let alertReply = { count: 0, paused_agents: [], recent_errors: [], latest_at: null, dismissed_at: null, internal_channel: internalCh.id };
  const dismissedKeys = new Set();
  let failNextDismiss = false;
  const dismissCalls = [];
  const stopCalls = [];
  const visibleReply = () => {
    const paused_agents = alertReply.paused_agents.filter(a => !a.key || !dismissedKeys.has(a.key));
    const recent_errors = alertReply.dismissed_at
      ? alertReply.recent_errors.filter(e => !e.time || Date.parse(e.time) > Date.parse(alertReply.dismissed_at))
      : alertReply.recent_errors;
    return { ...alertReply, paused_agents, recent_errors, count: paused_agents.length + recent_errors.length };
  };
  const b = boot(base, {
    async intercept(name, response, args) {
      if (name === 'agent.list' && (args?.channel === channels[0].id || args?.project === channels[0].project)) {
        const body = await response.json();
        const agents = [...(body?.result?.agents ?? []), pausedChannelAgent];
        return new Response(JSON.stringify({ ok: true, result: { agents } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (name === 'system.alerts') return new Response(JSON.stringify({ ok: true, result: visibleReply() }), { status: 200, headers: { 'content-type': 'application/json' } });
      if (name === 'system.alerts_dismiss') {
        dismissCalls.push(args ?? {});
        if (failNextDismiss) {
          failNextDismiss = false;
          return new Response(JSON.stringify({ ok: false, error: { code: 'EXECUTION_FAILED', message: 'disk error' } }), { status: 500, headers: { 'content-type': 'application/json' } });
        }
        if (args?.key) {
          dismissedKeys.add(args.key);
          return new Response(JSON.stringify({ ok: true, result: { dismissed_at: alertReply.dismissed_at ?? null, dismissed_key: args.key } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        const activeKeys = new Set(alertReply.paused_agents.map(a => a.key).filter(Boolean));
        if (Array.isArray(args?.keys)) {
          for (const k of args.keys) if (activeKeys.has(k)) dismissedKeys.add(k);
        } else if (args?.at === undefined) {
          for (const k of activeKeys) dismissedKeys.add(k);
        }
        if (args?.at !== undefined || (args?.at === undefined && args?.keys === undefined)) {
          const at = args?.at ?? '2026-12-06T06:30:00.000Z';
          alertReply = { ...alertReply, dismissed_at: at };
        }
        return new Response(JSON.stringify({ ok: true, result: { dismissed_at: alertReply.dismissed_at ?? null } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (name === 'worker.stop') {
        stopCalls.push(args?.address);
        alertReply = { ...alertReply, paused_agents: alertReply.paused_agents.filter(a => a.address !== args?.address) };
        alertReply.count = alertReply.paused_agents.length + alertReply.recent_errors.length;
        return new Response(JSON.stringify({ ok: true, result: { address: args?.address, stopped: true } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return response;
    },
  });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="composer"/, '进入主界面');

  // 1) count === 0 时完全不渲染告警条
  assert.doesNotMatch(b.html(), /id="sys-alert"/);

  // 2) WS 推送轻量 system.alert 帧后刷新 system.alerts，count > 0 时渲染紧凑告警条（不往聊天记录写消息）
  alertReply = {
    count: 3,
    paused_agents: [{ key: 'key-w1', project: 'acme-web', channel: channels[0].id, address: 'w1.ch.local', role: 'worker', reason: 'quota_exceeded' }],
    recent_errors: [
      { time: '2026-12-06T06:28:00.000Z', source: 'runner', message: 'rate limit', count: 2 },
      { time: '2026-12-06T06:30:00.000Z', source: 'http-connector', message: '应用 shop 执行 shop.get：对方返回 504', count: 1 },
    ],
    latest_at: '2026-12-06T06:30:00.000Z',
    dismissed_at: null,
    internal_channel: internalCh.id,
  };
  b.push({ type: 'system.alert' });
  await b.until(/id="sys-alert"/, '有告警时渲染顶部告警条');
  assert.match(b.html(), /1 个 Agent 已暂停 · 2 条近期异常/);
  assert.match(b.html(), /id="sys-alert-open"[^>]*>查看详情</);
  assert.match(b.html(), /id="sys-alert-dismiss"[^>]*aria-label="关闭告警"/);

  // 3) 点击「查看详情」直接打开异常明细弹窗，展示暂停 Agent、单条「忽略」、折叠次数、worker「停止」按钮与「全部忽略」
  b.act('alert-open');
  await b.until(/id="m-title">系统异常</, '打开系统异常明细弹窗');
  assert.match(b.html(), /已暂停的 Agent[^]*w1\.ch\.local[^]*前往频道/);
  assert.match(b.html(), /data-act="alert-dismiss-item" data-key="key-w1">忽略</);
  assert.match(b.html(), /data-act="worker-stop-ask"[^>]*data-addr="w1\.ch\.local"[^>]*>停止</);
  assert.match(b.html(), /近期异常[^]*runner[^]*×2[^]*rate limit/);
  assert.match(b.html(), /应用 shop 执行 shop\.get：对方返回 504/);
  assert.match(b.html(), /id="sys-alert-dismiss-all"[^>]*>全部忽略</);

  // 3a) 在明细弹窗点击 worker「停止」先弹出工作区清理危险确认，确认后才调用 worker.stop
  b.act('worker-stop-ask', { addr: 'w1.ch.local', ch: channels[0].id, scope: 'alerts' });
  await b.until(/停止后将清理工作区文件且不可恢复。[^]*data-act="worker-stop-ok"[^>]*>确认停止</, '点击停止后展示二次危险确认');
  assert.deepEqual(stopCalls, [], '未确认前不得调用 worker.stop');
  b.act('worker-stop-ok', { addr: 'w1.ch.local', ch: channels[0].id });
  await b.until(() => stopCalls.includes('w1.ch.local') && !/w1\.ch\.local/.test(b.html()), '确认停止后调用 worker.stop 并从告警明细中消失');
  // 恢复两条暂停 Agent（含部分清理失败态）以便验证「重试清理」「单条忽略」「仅暂停 Agent 关闭按钮与全部忽略」与失败回滚
  alertReply = {
    ...alertReply,
    paused_agents: [
      { key: 'key-w2', project: 'acme-web', channel: channels[0].id, address: 'w2.ch.local', role: 'worker', reason: '工作区清理未完成，请重试清理', stopped_at: '2026-12-06T06:30:00.000Z', sweep_failed_at: '2026-12-06T06:30:05.000Z' },
      { key: 'key-w3', project: 'acme-web', channel: channels[0].id, address: 'w3.ch.local', role: 'worker', reason: 'model_disabled' },
    ],
    count: 2 + alertReply.recent_errors.length,
  };
  b.push({ type: 'system.alert' });
  await b.until(/data-act="worker-stop-retry"[^>]*data-addr="w2\.ch\.local"[^>]*>重试清理</, '部分清理失败时展示重试清理按钮');

  // 3b) 单条「忽略」失败时恢复显示并给出错误提示，成功时仅隐藏该项
  failNextDismiss = true;
  b.act('alert-dismiss-item', { key: 'key-w3' });
  await b.until(/无法忽略告警，请重试。[^]*w3\.ch\.local/, '单条忽略失败时恢复条目并提示错误');
  b.act('alert-dismiss-item', { key: 'key-w3' });
  await b.until(() => dismissedKeys.has('key-w3') && !/w3\.ch\.local/.test(b.html()) && /w2\.ch\.local/.test(b.html()), '单条忽略成功后仅隐藏 w3，保留 w2 与近期异常');

  // 3c) 暂停的 Agent 可一键跳去对应频道并关闭弹窗，频道内暂停状态栏正常显示
  b.act('alert-go-channel', { ch: channels[0].id });
  await b.until(() => b.location.hash === `#channel/${encodeURIComponent(channels[0].id)}` && !/id="m-title">系统异常</.test(b.html()), '跳转到暂停 Agent 频道并关闭弹窗');
  await b.until(/data-act="run-status"[^]*已暂停/, '频道内暂停状态栏可见');

  // 4) 仅剩暂停 Agent 时：顶栏关闭按钮失败回滚并展示错误，弹窗「全部忽略」成功隐藏全局告警但保留频道内暂停状态栏
  alertReply = { ...alertReply, recent_errors: [], count: 1 };
  b.push({ type: 'system.alert' });
  await b.until(/id="sys-alert"[^]*1 个 Agent 已暂停[^]*id="sys-alert-dismiss"/, '仅暂停 Agent 时顶栏仍显示关闭按钮');
  failNextDismiss = true;
  b.act('alert-dismiss');
  await b.until(/id="sys-alert"[^]*class="sys-alert-err">无法忽略告警，请重试。<\/span>/, '顶栏关闭失败时恢复告警条并展示错误提示');
  b.act('alert-open');
  await b.until(/id="sys-alert-dismiss-all"[^>]*>全部忽略</, '仅暂停 Agent 时明细弹窗仍显示全部忽略');
  b.act('alert-dismiss-all');
  await b.until(() => dismissedKeys.has('key-w2') && !/id="sys-alert"/.test(b.html()) && !/id="m-title">系统异常</.test(b.html()), '全部忽略后同时隐藏暂停 Agent 与弹窗');
  assert.deepEqual(dismissCalls.at(-1), { keys: ['key-w2'] }, '弹窗「全部忽略」应显式传入当前可见的暂停告警 keys');
  assert.match(b.html(), /data-act="run-status"[^]*已暂停/, '全局忽略后频道内暂停状态栏仍保留可见');
  b.push({ type: 'system.alert' });
  await new Promise(r => setTimeout(r, 60));
  assert.doesNotMatch(b.html(), /id="sys-alert"/);

  // 4b) 新暂停事件到达后可由顶栏关闭按钮直接忽略，且传可见 keys 不吞掉并发新到达的未见暂停告警
  alertReply = {
    ...alertReply,
    paused_agents: [{ key: 'key-w4', project: 'acme-web', channel: channels[0].id, address: 'w4.ch.local', role: 'worker', reason: 'quota_exceeded' }],
    recent_errors: [],
    count: 1,
    latest_at: '2026-12-06T06:32:00.000Z',
  };
  b.push({ type: 'system.alert' });
  await b.until(/id="sys-alert"[^]*1 个 Agent 已暂停[^]*id="sys-alert-dismiss"/, '新暂停事件到达后顶栏重新显示关闭按钮');
  // 模拟用户在点击关闭前，服务端并发新增一条未见暂停告警 key-w5（尚未推送给前端）
  alertReply = {
    ...alertReply,
    paused_agents: [
      ...alertReply.paused_agents,
      { key: 'key-w5', project: 'acme-web', channel: channels[0].id, address: 'w5.ch.local', role: 'worker', reason: 'model_disabled' },
    ],
    count: 2,
  };
  b.act('alert-dismiss');
  await b.until(() => dismissedKeys.has('key-w4') && !dismissedKeys.has('key-w5') && /id="sys-alert"[^]*1 个 Agent 已暂停/.test(b.html()), '顶栏关闭仅忽略可见 key-w4，并发未见的 key-w5 保持可见');
  assert.deepEqual(dismissCalls.at(-1), { keys: ['key-w4'] }, '顶栏关闭按钮应显式传入当前可见的暂停告警 keys');
  b.act('alert-dismiss');
  await b.until(() => dismissedKeys.has('key-w5') && !/id="sys-alert"/.test(b.html()), '再次点击顶栏关闭按钮忽略 key-w5');
  assert.deepEqual(dismissCalls.at(-1), { keys: ['key-w5'] });
  assert.match(b.html(), /data-act="run-status"[^]*已暂停/, '顶栏关闭后频道内暂停状态栏仍保留可见');

  // 5) 新告警到达（latest_at 变新）后重新出现；仅异常场景关闭传入 { at, keys: [] }
  alertReply = {
    ...alertReply,
    count: 1,
    paused_agents: [],
    recent_errors: [{ time: '2026-12-06T06:35:00.000Z', source: 'daemon', message: 'disk full', count: 1 }],
    latest_at: '2026-12-06T06:35:00.000Z',
  };
  b.push({ type: 'system.alert' });
  await b.until(/id="sys-alert"[^]*1 条近期异常/, '新告警到达后重新显示');
  b.act('alert-dismiss');
  await b.until(() => alertReply.dismissed_at === '2026-12-06T06:35:00.000Z' && !/id="sys-alert"/.test(b.html()), '仅异常场景关闭告警条');
  assert.deepEqual(dismissCalls.at(-1), { at: '2026-12-06T06:35:00.000Z', keys: [] }, '仅异常场景应传 at 和空 keys，避免吞掉并发暂停告警');

  // 6) #settings/<tab> 嵌套旧路径回退与目标 tab 路由
  for (const [hash, target] of [
    ['#settings/logs', 'general'],
    ['#settings/about', 'general'],
    ['#settings/account', 'general'],
    ['#settings/security', 'credentials'],
    ['#settings/credentials', 'credentials'],
    ['#settings/tokens', 'tokens'],
    ['#settings/roles', 'roles'],
    ['#settings/unknown', 'general'],
    ['#settings', 'general'],
  ]) {
    b.hash(hash);
    await b.until(new RegExp(`id="setting-tab-${target}"[^>]*aria-current="page"`), `${hash} 应落到 ${target}`);
  }
  assert.deepEqual(b.problems, ['system.alerts_dismiss EXECUTION_FAILED', 'system.alerts_dismiss EXECUTION_FAILED']);
});

test('P1-5：首页或翻页全为隐藏 ui_answer 回执时自动向前有界补页，不出现空白时间线与不可达历史', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { channels } = await other('channel.list', {});
  const ch = channels.find(c => c.project === 'acme-web').id;
  const now = new Date().toISOString();
  const makeHidden = id => ({
    id, channel: ch, kind: 'message', hops: 0, origin: 'user', from: 'user:admin', to: `main.${ch}.local`,
    body: `已选择：动作-${id}`, event_type: 'ui_answer', reply_to: 100, created_at: now,
  });
  const makeVisible = id => ({
    id, channel: ch, kind: 'message', hops: 0, origin: 'main', from: `main.${ch}.local`, to: 'channel',
    body: `可见历史消息-${id}`, created_at: now,
  });
  const readCalls = [];
  const b = boot(base, {
    hash: `#channel/${encodeURIComponent(ch)}`,
    async intercept(name, response, args) {
      if (name !== 'channel.read' || args?.channel !== ch) return response;
      readCalls.push({ before: args.before ?? null, after: args.after ?? null });
      if (args.before === undefined && args.after === undefined) {
        return Response.json({ ok: true, result: {
          name: 'general',
          messages: [makeHidden(201), makeHidden(202), makeHidden(203)],
          has_more: true, next_before: 201, cursor: 203,
        } });
      }
      if (args.before === 201) {
        return Response.json({ ok: true, result: {
          name: 'general',
          messages: [makeVisible(150), makeVisible(151)],
          has_more: true, next_before: 150, cursor: 203,
        } });
      }
      if (args.before === 150) {
        return Response.json({ ok: true, result: {
          name: 'general',
          messages: [makeHidden(120), makeHidden(121)],
          has_more: true, next_before: 120, cursor: 203,
        } });
      }
      if (args.before === 120) {
        return Response.json({ ok: true, result: {
          name: 'general',
          messages: [makeVisible(88)],
          has_more: false, next_before: null, cursor: 203,
        } });
      }
      return Response.json({ ok: true, result: { name: 'general', messages: [], has_more: false, next_before: null, next_after: null, cursor: 203 } });
    },
  });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  // 首屏全为隐藏 ui_answer，应自动补拉 before=201 渲染可见消息 150/151
  await b.until(/可见历史消息-151/, '首屏自动补页后应显示可见消息');
  assert.match(b.html(), /可见历史消息-150/);
  assert.doesNotMatch(b.html(), /已选择：动作-201/);
  assert.ok(readCalls.some(c => c.before === 201), '首屏应自动补拉 before=201');

  // 向上滚动触发 loadOlder：before=150 全为隐藏 ui_answer，应继续自动补拉 before=120 展示可见消息 88
  b.scroll({ id: 'tl-scroll', dataset: { ch }, scrollTop: 0, scrollHeight: 2000, clientHeight: 500 });
  await b.until(/可见历史消息-88/, 'loadOlder 自动跨过纯隐藏页加载到更早可见消息');
  assert.ok(readCalls.some(c => c.before === 150));
  assert.ok(readCalls.some(c => c.before === 120));
  assert.deepEqual(b.problems, []);
});


test('系统告警弹窗在 en 与 ja 下翻译暂停原因与 daemon 错误模板，并保留 translate="no" 与动态参数', { timeout: 20000 }, async t => {
  const { base, other } = await startDaemon(t, { seedApprovals: false });
  const { channels } = await other('channel.list', {});
  const internalCh = channels.find(c => c.project === 'octopus' && c.name === 'default');
  assert.ok(internalCh, '存在内部 octopus #default 频道');
  const payload = {
    count: 3,
    paused_agents: [
      {
        key: 'k-sweep',
        project: 'acme-web',
        channel: channels[0].id,
        address: 'w2.ch.local',
        role: 'worker',
        reason: '工作区清理未完成，请重试清理',
        stopped_at: '2026-12-06T06:30:00.000Z',
        sweep_failed_at: '2026-12-06T06:30:05.000Z',
      },
    ],
    recent_errors: [
      { time: '2026-12-06T06:30:00.000Z', source: 'http-connector', message: '应用 shop 执行 shop.get：对方返回 504', count: 1 },
      { time: '2026-12-06T06:31:00.000Z', source: 'managed-connectors', message: '官方连接器 git 清理容器 octopus-managed-connector-abc-git 失败：permission denied', count: 1 },
    ],
    latest_at: '2026-12-06T06:31:00.000Z',
    dismissed_at: null,
    internal_channel: internalCh.id,
  };

  for (const [lang, expected] of [
    ['en', [
      /<div class="alert-msg" translate="no">Workspace cleanup incomplete\. Please retry cleanup\.<\/div>/,
      /<div class="alert-msg" translate="no">App shop running shop\.get: upstream returned 504<\/div>/,
      /<div class="alert-msg" translate="no">Official connector git failed to remove container octopus-managed-connector-abc-git: permission denied<\/div>/,
    ]],
    ['ja', [
      /<div class="alert-msg" translate="no">ワークスペースのクリーンアップが未完了です。再試行してください。<\/div>/,
      /<div class="alert-msg" translate="no">アプリ shop の shop\.get 実行：相手先が 504 を返しました<\/div>/,
      /<div class="alert-msg" translate="no">公式コネクタ git のコンテナ octopus-managed-connector-abc-git の削除に失敗しました：permission denied<\/div>/,
    ]],
  ]) {
    const b = boot(base, {
      lang,
      async intercept(name, response) {
        if (name === 'system.alerts') return new Response(JSON.stringify({ ok: true, result: payload }), { status: 200, headers: { 'content-type': 'application/json' } });
        return response;
      },
    });
    await b.until(/id="login-user"/, `${lang} 登录页`);
    b.fields['#login-pass'] = PASSWORD;
    b.act('login');
    await b.until(/id="sys-alert-open"/, `${lang} 显示系统告警条`);
    b.act('alert-open');
    for (const re of expected) {
      await b.until(re, `${lang} 告警弹窗应展示翻译后的文本: ${re}`);
    }
    assert.doesNotMatch(b.html(), /工作区清理未完成|官方连接器 git 清理容器|对方返回 504/, `${lang} 不应残留未翻译中文告警`);
  }
});

test('系统异常弹窗：重试清理失败时去重单行高亮具体原因，网络等不同错误并列展示且支持 en 翻译', { timeout: 20000 }, async t => {
  const { base, other } = await startDaemon(t, { seedApprovals: false });
  const { channels } = await other('channel.list', {});
  const missingImg = '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理';
  const payload = {
    count: 1,
    paused_agents: [
      {
        key: 'k-img',
        project: 'acme-web',
        channel: channels[0].id,
        address: 'w1.ch.local',
        role: 'worker',
        reason: missingImg,
        stopped_at: '2026-12-28T06:00:00.000Z',
        sweep_failed_at: '2026-12-28T06:00:05.000Z',
      },
    ],
    recent_errors: [],
    latest_at: '2026-12-28T06:00:05.000Z',
    dismissed_at: null,
  };
  let stopMode = 'same';
  const b = boot(base, {
    lang: 'zh',
    async intercept(name, response) {
      if (name === 'system.alerts') {
        return new Response(JSON.stringify({ ok: true, result: payload }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (name === 'worker.stop') {
        if (stopMode === 'same') {
          return new Response(JSON.stringify({
            error: {
              code: 'EXECUTION_FAILED',
              message: `w1.ch.local 已停止，但删除 desktop没有完成（${missingImg}）；再调用一次 worker.stop 继续`,
            },
          }), { status: 500, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          error: { code: 'FORBIDDEN', message: 'forbidden' },
        }), { status: 403, headers: { 'content-type': 'application/json' } });
      }
      return response;
    },
  });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="sys-alert-open"/, '显示系统告警条');
  b.act('alert-open');
  await b.until(/<div class="alert-msg" translate="no">缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理<\/div>/, '初始态展示具体缺镜像原因');
  assert.doesNotMatch(b.html(), /class="field-err"/);

  // 点击「重试清理」返回相同缺镜像原因：合并为单行标红，不重复出现第二条错误
  b.act('worker-stop-retry', { addr: 'w1.ch.local', ch: channels[0].id });
  await b.until(/<div class="alert-msg is-err" role="alert" translate="no">缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理<\/div>/, '重试同错时单行标红');
  assert.equal((b.html().match(/缺少工作区镜像 octopus-desktop:1/g) ?? []).length, 1, '不应重复展示相同清理失败文案');
  assert.doesNotMatch(b.html(), /class="field-err"/);

  // 点击「重试清理」返回权限错误等不同原因：保留原清理原因并列展示新错误
  stopMode = 'forbidden';
  b.act('worker-stop-retry', { addr: 'w1.ch.local', ch: channels[0].id });
  await b.until(/<p class="field-err" role="alert" translate="no">没有权限停止该 worker<\/p>/, '不同错误并列展示');
  assert.match(b.html(), /<div class="alert-msg" translate="no">缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理<\/div>/);
});

test('Batch 3A：固定画布、一键请 Agent 修复、资源画布分类、消息跳转运行记录与 uncertain 展示', { timeout: 30000 }, async t => {
  const { base, other, dir } = await startDaemon(t, { seedApprovals: false });
  const store = openStore(join(dir, 'octopus.sqlite'));
  const acme = store.listChannels('acme-web')[0];
  const canvas = store.createCanvas({
    project: acme.project,
    channel: acme.id,
    title: '灰度发布看板',
    kind: 'html',
    summary: '跟踪节点发布进度',
    html: '<!doctype html><html><body><div>ok</div></body></html>',
    createdBy: `chat.${acme.id}.local`,
  });
  const userMsg = store.insert({
    project: acme.project, channel: acme.id, from: 'user:admin', to: `chat.${acme.id}.local`,
    kind: 'message', body: '请执行灰度健康检查', status: 'done',
    request_id: null, chain_id: 'chain-b3', hops: 0,
    created_at: new Date(Date.now() - 120_000).toISOString(), origin: 'user',
  });
  const uncertainCall = store.insert({
    project: acme.project, channel: acme.id, from: `w1.${acme.id}.local`, to: 'daemon',
    kind: 'call', cmd: 'shell.exec', body: JSON.stringify({ arguments: { cmd: 'check.sh' } }),
    status: 'done', outcome: 'uncertain',
    request_id: 'req-b3-unc', chain_id: 'chain-b3', reply_to: userMsg.id, hops: 1,
    created_at: new Date(Date.now() - 60_000).toISOString(), origin: 'worker',
  });
  for (let index = 0; index < 21; index++) {
    store.insert({
      project: acme.project, channel: acme.id, from: `w1.${acme.id}.local`, to: 'daemon',
      kind: 'message', body: `后续运行记录 ${index}`, status: 'done', request_id: null,
      chain_id: 'chain-b3-after', reply_to: index === 20 ? uncertainCall.id : null, hops: 1,
      created_at: new Date(Date.now() - 30_000 + index).toISOString(), origin: 'worker',
    });
  }
  store.close();

  let recordRefreshes = 0;
  const historyGets = [];
  const b = boot(base, { width: 390, intercept(name, response, args) {
    if (name === 'history.get') historyGets.push(args.id);
    if (name === 'history.search' && args.view === 'activity' && args.reply_to == null) recordRefreshes++;
    return response;
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/请执行灰度健康检查/, '频道时间线');
  b.socket().onopen();

  // 1. 初始未固定时，侧栏不出现「固定画布」分组
  assert.doesNotMatch(b.html(), /固定画布/);

  // 2. 右侧「资源」页签包含独立「画布」分类，展示画布项与右侧下载按钮
  b.act('panel');
  b.act('activity-tab', { tab: 'assets' });
  await b.until(/data-act="activity-kind" data-kind="canvas"[^>]*>画布/, '资源页签画布分类');
  b.act('activity-kind', { kind: 'canvas' });
  await b.until(/class="resource-row is-canvas"[^]*灰度发布看板[^]*data-act="canvas-download"/, '画布资源项与下载按钮');
  b.act('activity-kind', { kind: 'file' });
  await b.until(/没有符合条件的资源/, '切到文件分类不含画布');
  const activityBody = b.html().split('id="activity-body"')[1] || '';
  assert.doesNotMatch(activityBody, new RegExp(canvas.id));

  // 3. 切回「画布」点击打开全屏画布 -> 固定 -> 侧栏出现「固定画布」
  b.act('activity-kind', { kind: 'canvas' });
  await b.until(new RegExp(`data-act="canvas-open" data-canvas-id="${canvas.id}"`), '画布打开入口');
  b.act('canvas-open', { canvasId: canvas.id, canvasVersion: '1' });
  await b.until(/id="canvas-stage"[^]*data-act="canvas-pin"[^]*data-act="canvas-fix"/, '全屏画布顶栏固定与修复按钮');

  assert.doesNotMatch(b.html(), /id="activity-body"/);

  b.act('canvas-pin', { canvasId: canvas.id, pinned: '0' });
  await b.until(new RegExp(`固定画布[^]*data-act="pinned-canvas-open" data-canvas-id="${canvas.id}"`), '固定后侧栏展示固定画布');
  assert.equal((await other('canvas.get', { canvas_id: canvas.id })).canvas.pinned, true);

  // 4. 点击「请 Agent 修复」发送结构化修复消息到频道
  b.act('canvas-fix', { canvasId: canvas.id, canvasVersion: '1' });
  await b.until(/已发送修复请求/, '发送修复请求提示');
  const msgs = (await other('channel.read', { channel: acme.id, view: 'chat', limit: 20 })).messages;
  assert.ok(msgs.some(m => String(m.body || '').includes('[画布修复请求]') && String(m.body || '').includes(canvas.id)));

  // 取消固定后侧栏隐藏「固定画布」
  b.act('canvas-pin', { canvasId: canvas.id, pinned: '1' });
  await b.until(/^(?![^]*固定画布)/, '取消固定后侧栏隐藏固定画布');
  assert.equal((await other('canvas.get', { canvas_id: canvas.id })).canvas.pinned, false);
  b.act('open', { id: acme.id });
  await b.until(/请执行灰度健康检查/, '点击当前频道退出画布');
  assert.doesNotMatch(b.html(), /id="canvas-stage"/);

  // 精确引用不在首页的旧记录，再刷新首页，仍保留高亮记录。
  const highlighted = new RegExp(`class="rec is-highlighted" data-id="${uncertainCall.id}"`);
  b.act('jump-record', { recordId: String(uncertainCall.id), msgId: String(uncertainCall.id) });
  await b.until(highlighted, '高亮旧运行记录');
  assert.ok(historyGets.includes(uncertainCall.id));
  assert.match(b.html(), /class="pill s-uncertain">结果未知/);
  assert.match(b.html(), /class="rec-err is-uncertain">结果未知，不会自动重试/);
  assert.match(b.html(), new RegExp(`data-record-id="${userMsg.id}" data-msg-id="${userMsg.id}"`));
  const seenRefreshes = recordRefreshes;
  b.act('panel');
  b.act('panel');
  await b.until(() => recordRefreshes > seenRefreshes, '重新打开面板时刷新最新记录');
  await b.quiet();
  assert.match(b.html(), highlighted);

  b.act('jump-record', { recordId: String(userMsg.id), msgId: String(userMsg.id) });
  await b.until(highlighted, '引用对话消息时定位关联运行记录');
  assert.ok(historyGets.includes(userMsg.id));

  b.act('jump-record', { msgId: '999999' });
  await b.until(/未找到关联的运行记录/, '缺失记录中性提示');
  assert.deepEqual(b.problems.splice(0), []);
});


test('Batch 3B：删除频道和项目须确认，默认资源受保护，成功后清理标签、画布与目录', { timeout: 30000 }, async t => {
  const { base, other, dir } = await startDaemon(t, { seedApprovals: false });
  const store = openStore(join(dir, 'octopus.sqlite'));
  const acme = store.listChannels('acme-web')[0];
  const octopus = store.listChannels('octopus')[0];
  const created_at = new Date().toISOString();
  const deploy = { id: 'ch-delete-deploy', project: acme.project, name: 'deploy-delete', created_at };
  const review = { ...deploy, id: 'ch-delete-review', name: 'review-delete' };
  store.addChannel(deploy);
  store.addChannel(review);
  const canvas = store.createCanvas({ project: acme.project, channel: deploy.id, title: '即将删除的画布', kind: 'html',
    html: '<p>Checking release</p>', summary: '发布验证', createdBy: `chat.${deploy.id}.local` });
  store.close();

  const deletes = [];
  let finishDelete;
  const b = boot(base, { hash: `#channel/${acme.id}`, width: 390, async intercept(name, response, args, path) {
    if (!path.startsWith('/api/channels/') && !path.startsWith('/api/projects/')) return response;
    deletes.push(path);
    if (path.endsWith(deploy.id)) await new Promise(resolve => { finishDelete = resolve; });
    return response;
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="composer"/, '默认频道');
  b.act('run-model');
  assert.doesNotMatch(b.html(), /id="channel-delete"/);
  b.act('scope-delete', { scope: 'channel', id: acme.id });
  assert.doesNotMatch(b.html(), /scope-delete-ok/);
  b.escape();
  b.hash('#project-settings/octopus/app');
  assert.doesNotMatch(b.html(), /id="project-delete"/);
  b.act('scope-delete', { scope: 'project', id: octopus.project });
  assert.doesNotMatch(b.html(), /scope-delete-ok/);
  for (const path of [`/api/channels/${encodeURIComponent(acme.id)}`, '/api/projects/octopus']) {
    const response = await fetch(base + path, { method: 'DELETE', headers: { cookie: b.cookie } });
    assert.equal(response.status, 403);
  }

  const missingProj = { id: 'proj-already-gone', name: 'proj-already-gone', kind: 'user', auto_run: false, created_at };
  b.push({ type: 'project', project: missingProj });
  b.act('scope-delete', { scope: 'project', id: missingProj.id });
  b.act('scope-delete-ok');
  await b.until(/role="alert">无法删除，请重试。/, '友好的删除失败提示');
  assert.doesNotMatch(b.html(), /INVALID_ARGUMENTS|项目不存在/);
  b.escape();

  b.act('open', { id: review.id });
  b.act('open', { id: deploy.id });
  await b.until(/data-act="canvas-menu"/, '加载频道的画布');
  b.act('canvas-open', { canvasId: canvas.id });
  await b.until(/id="canvas-stage"/, '打开画布');
  b.act('run-model');
  assert.doesNotMatch(b.html(), /id="channel-delete"/, '非默认频道设置弹窗也不再提供删除频道按钮');
  b.act('scope-delete', { scope: 'channel', id: deploy.id });
  assert.doesNotMatch(b.html(), /scope-delete-ok/, 'UI 禁止触发频道删除弹窗');
  b.escape();

  b.hash('#project-settings/acme-web/app');
  b.act('scope-delete', { scope: 'project', id: acme.project });
  assert.match(b.html(), /项目中的所有频道、画布、产物和绑定将永久删除。/);
  b.act('scope-delete-ok');
  await b.until(() => b.location.hash === `#channel/${octopus.id}`, '删除项目后回到 octopus 默认频道');
  assert.doesNotMatch(b.html(), /ch-delete-review|acme-web/);
  assert.equal((await other('project.list')).projects.some(p => p.id === acme.project), false);
  assert.deepEqual(b.problems, ['Scope deletion failed 400']);
});

test('Batch 3B：旧目录快照不覆盖在途新增、删除和回退频道的已读更新', { timeout: 30000 }, async t => {
  const { base, other, dir } = await startDaemon(t, { seedApprovals: false });
  const fallback = (await other('channel.list')).channels.find(c => c.project === 'acme-web');
  const doomed = await other('channel.create', { project: fallback.project, name: 'snapshot-deleted' });
  const missed = await other('channel.create', { project: fallback.project, name: 'snapshot-missed' });
  const deletedProject = await other('project.create', { name: 'snapshot-project-deleted' });
  const store = openStore(join(dir, 'octopus.sqlite'));
  const message = store.insert({ project: fallback.project, channel: fallback.id, from: `chat.${fallback.id}.local`, to: 'channel',
    kind: 'message', hops: 0, body: '回退后读到的消息', origin: 'chat', status: 'done', created_at: new Date().toISOString() });
  store.close();
  const gate = Promise.withResolvers();
  t.after(gate.resolve);
  let holding = false, snapshots = 0, synced = false;
  const b = boot(base, { hash: `#channel/${doomed.id}`,
    tlScroll: html => html.includes(`data-ch="${fallback.id}"`) && html.includes(`data-mark="${message.id}"`) ? {
      dataset: { ch: fallback.id }, scrollTop: 0, scrollHeight: 400, clientHeight: 400,
      querySelector: () => null, querySelectorAll: () => [{ dataset: { mark: String(message.id) }, getBoundingClientRect: () => ({ bottom: 100 }) }],
      getBoundingClientRect: () => ({ bottom: 400 }),
    } : null,
    async intercept(name, response) {
      if (holding && ['project.list', 'channel.list'].includes(name)) { snapshots++; await gate.promise; }
      if (holding && name === 'ui.version_list') synced = true;
      return response;
    },
  });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(() => b.socket() && b.html().includes('snapshot-deleted'), '旧频道和连接');
  const fallbackButton = () => b.html().match(new RegExp(`data-act="open" data-id="${fallback.id}"[^]*?<\\/button>`))?.[0] ?? '';
  assert.match(fallbackButton(), /条未读/);
  const setup = openStore(join(dir, 'octopus.sqlite'));
  setup.deleteChannel(missed.id);
  setup.close();
  holding = true;
  await b.reconnect();
  await b.until(() => snapshots === 2, '两份旧目录响应在途');
  const freshProject = await other('project.create', { name: 'snapshot-project-new' });
  const freshChannel = await other('channel.create', { project: fallback.project, name: 'snapshot-channel-new' });
  const changes = openStore(join(dir, 'octopus.sqlite'));
  changes.deleteProject(deletedProject.id);
  changes.deleteChannel(doomed.id);
  changes.close();
  b.push({ type: 'project', project: freshProject });
  b.push({ type: 'channel', channel: freshChannel });
  b.push({ type: 'project.deleted', id: deletedProject.id });
  b.push({ type: 'channel.deleted', id: doomed.id, project: fallback.project });
  await b.until(() => b.location.hash === `#channel/${fallback.id}` && fallbackButton() && !fallbackButton().includes('条未读'), '回退后完成可视已读');
  gate.resolve();
  await b.until(() => synced, '旧目录合并完成');
  assert.match(b.html(), /snapshot-channel-new/);
  assert.doesNotMatch(b.html(), /snapshot-deleted|snapshot-missed/);
  assert.doesNotMatch(fallbackButton(), /条未读/);
  b.act('proj-panel');
  assert.match(b.html(), /snapshot-project-new/);
  assert.doesNotMatch(b.html(), /snapshot-project-deleted/);
  assert.equal(snapshots, 2);
});

test('Batch 3B：后台删除关闭所属弹窗、剪掉失效返回栈并保留无关页面', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t, { seedApprovals: false });
  const psvc = await other('project.create', { name: 'delete-psvc' });
  const auto = await other('project.create', { name: 'delete-auto' });
  const newch = await other('project.create', { name: 'delete-newch' });
  const ch = await other('channel.create', { project: 'acme-web', name: 'delete-back-stack' });
  const planned = await other('channel.create', { project: 'acme-web', name: 'delete-plan-channel' });
  const { schedule } = await other('schedule.create', { project_id: planned.project, channel_id: planned.id,
    name: '频道清理计划', trigger_kind: 'cron', cron_expr: '0 9 * * 1-5', prompt: '检查发布进度' });
  const b = boot(base, { hash: `#channel/${ch.id}` });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(() => b.socket() && b.html().includes('id="composer"'), '频道已打开');
  b.act('run-model');
  b.act('scope-delete', { scope: 'project', id: psvc.id });
  assert.match(b.html(), /删除 delete-psvc？/);
  b.push({ type: 'channel.deleted', id: ch.id, project: ch.project });
  assert.match(b.html(), /删除 delete-psvc？/);
  b.escape();
  assert.doesNotMatch(b.html(), /id="m-title"/);

  b.hash(`#project-settings/${psvc.id}/app`);
  b.act('psvc-add');
  assert.match(b.html(), /id="m-title">添加应用/);
  b.hash('#project-settings/billing/app');
  b.push({ type: 'project.deleted', id: psvc.id });
  assert.equal(b.location.hash, '#project-settings/billing/app');
  assert.doesNotMatch(b.html(), /id="m-title"/);

  b.hash(`#project-settings/${auto.id}/app`);
  b.act('auto-toggle');
  assert.match(b.html(), /启用自动执行？/);
  b.push({ type: 'project.deleted', id: auto.id });
  assert.match(b.location.hash, /^#channel\//);
  assert.doesNotMatch(b.html(), /id="m-title"/);

  b.act('proj', { id: newch.id });
  b.act('newch');
  assert.match(b.html(), /新建频道/);
  b.hash('#general');
  b.push({ type: 'project.deleted', id: newch.id });
  assert.equal(b.location.hash, '#general');
  assert.doesNotMatch(b.html(), /id="m-title"/);

  b.hash('#schedules/acme-web');
  await b.until(/频道清理计划[^]*data-act="schedule-delete"/, '加载计划及删除入口');
  b.act('schedule-delete', { id: schedule.id });
  assert.match(b.html(), /删除 频道清理计划？/);
  b.push({ type: 'channel.deleted', id: planned.id, project: planned.project });
  assert.equal(b.location.hash, '#schedules/acme-web');
  assert.doesNotMatch(b.html(), /id="m-title"/);
  assert.deepEqual(b.problems, []);
});

test('Batch 3B：后台删除在全局审批页清理节点审批、归属规则和详情抽屉', { timeout: 30000 }, async t => {
  const { base, ids, dir } = await startDaemon(t, { seedApprovals: false, nodeApproval: true });
  const store = openStore(join(dir, 'octopus.sqlite'));
  for (const [scope, project, cmd] of [['project', 'acme-web', 'project-only'], ['all', null, 'global-rule']]) {
    store.addRule({ scope, project, cmd, target_id: null, created_from: ids[0], created_at: new Date().toISOString() });
  }
  store.close();
  const b = boot(base, { hash: '#approvals', width: 390 });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(new RegExp(`id="appr-i-${ids[0]}"`), '项目级节点审批');
  b.act('appr-tab', { v: 'rules' });
  await b.until(/project-only[^]*global-rule|global-rule[^]*project-only/, '项目和全局规则已加载');
  b.act('appr-tab', { v: 'pending' });
  b.act('sheet', { id: ids[0] });
  assert.match(b.html(), /class="modal sheet"/);
  b.push({ type: 'project.deleted', id: 'acme-web' });
  assert.equal(b.location.hash, '#approvals');
  assert.match(b.html(), /没有待确认的请求/);
  assert.doesNotMatch(b.html(), /class="modal sheet"/);
  b.act('appr-tab', { v: 'rules' });
  assert.match(b.html(), /global-rule/);
  assert.doesNotMatch(b.html(), /project-only/);
  assert.deepEqual(b.problems, []);
});

test('Batch 3B：记录展开时按执行链去重读取轮次与用量，刷新重查，缺失用量不填零', { timeout: 30000 }, async t => {
  const { base, other, dir } = await startDaemon(t, { seedApprovals: false });
  const { channels } = await other('channel.list');
  const ch = channels.find(c => c.project === 'acme-web');
  const store = openStore(join(dir, 'octopus.sqlite'));
  const at = new Date(Date.now() - 60_000).toISOString();
  const insert = (cmd, chain_id, name) => store.insert({ project: ch.project, channel: ch.id,
    from: `${name}.${ch.id}.local`, to: 'daemon', kind: 'call', cmd, body: '{"arguments":{}}', status: 'done',
    outcome: 'succeeded', request_id: null, chain_id, hops: 1, created_at: at, origin: 'worker' });
  const first = insert('test.build', 'with-usage', 'w1');
  const second = insert('test.verify', 'with-usage', 'w2');
  const third = insert('test.cleanup', 'without-usage', 'w3');
  const turn = (row, usage) => {
    const t = store.addTurn({ address: row.from, message_ids: [row.id], started_at: at });
    store.finishTurn(t.id, { finished_at: at, outcome: 'completed', usage: usage && JSON.stringify({ usage }), error: null });
  };
  turn(first, { input_tokens: 1200, output_tokens: 480 });
  turn(second, { outputTokens: 0 });
  turn(third, null);
  t.after(() => store.close());
  const requests = [];
  let release;
  const b = boot(base, { width: 390, async intercept(name, response, args) {
    if (name !== 'history.chain_stats') return response;
    requests.push(args.chain_id);
    if (requests.length === 1) await new Promise(resolve => { release = resolve; });
    return response;
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="composer"/, '频道');
  b.act('panel');
  b.act('activity-tab', { tab: 'records' });
  await b.until(/test\.cleanup/, '记录列表');
  assert.deepEqual(requests, []);
  const row = id => b.html().split(`data-id="${id}"><div class="rec-line">`)[1]?.split(/<div class="rec(?: |")/)[0];
  b.act('act-toggle', { id: first.id });
  b.act('act-toggle', { id: second.id });
  await b.until(() => release, '统计请求在途');
  assert.deepEqual(requests, ['with-usage']);
  release();
  await b.until(/输入 1\.2k<\/span><span>输出 480/, '汇总显示输入和输出');
  assert.match(row(first.id), /2 轮[^]*rec-chain-agents[^]*w1\.[^]*w2\./);
  assert.match(row(second.id), /2 轮/);
  b.act('act-toggle', { id: third.id });
  await b.until(() => /rec-chain-agents/.test(row(third.id)), '无用量的分项展开');
  assert.match(row(third.id), /1 轮/);
  assert.doesNotMatch(row(third.id), /输入|输出/);
  assert.deepEqual(requests, ['with-usage', 'without-usage']);
  turn(first, { input_tokens: 100 });
  b.push({ type: 'record', project: ch.project, channel: ch.id });
  await b.until(/输入 1\.3k/, '记录刷新后新的执行用量');
  assert.equal(requests.filter(id => id === 'with-usage').length, 2);
  assert.deepEqual(b.problems, []);
});

test('Batch 3B：执行链统计失败保留记录，重新展开和重试按钮均可恢复', { timeout: 30000 }, async t => {
  const { base, other, dir } = await startDaemon(t, { seedApprovals: false });
  const ch = (await other('channel.list')).channels.find(c => c.project === 'acme-web');
  const store = openStore(join(dir, 'octopus.sqlite'));
  const at = new Date(Date.now() - 60_000).toISOString();
  const chainId = 'retry-chain';
  const row = store.insert({ project: ch.project, channel: ch.id, from: `w1.${ch.id}.local`, to: 'daemon', kind: 'call', cmd: 'test.retry',
    body: '{"arguments":{}}', status: 'done', outcome: 'succeeded', chain_id: chainId, hops: 1, created_at: at, origin: 'worker' });
  const turn = store.addTurn({ address: row.from, message_ids: [row.id], started_at: at });
  store.finishTurn(turn.id, { finished_at: at, outcome: 'completed', usage: null, error: null });
  store.close();
  let requests = 0;
  const b = boot(base, { hash: `#channel/${ch.id}`, width: 390, intercept(name, response) {
    if (name !== 'history.chain_stats' || ++requests > 2) return response;
    return Response.json({ error: { code: 'INTERNAL', message: 'private error detail' } }, { status: 500 });
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="composer"/, '频道');
  b.act('panel');
  b.act('activity-tab', { tab: 'records' });
  await b.until(/test\.retry/, '记录列表');
  const ds = { id: row.id, chainId }, failed = /role="alert">无法读取执行统计/;
  b.act('act-toggle', ds);
  await b.until(failed, '第一次失败后显示重试');
  assert.match(b.html(), /test\.retry[^]*data-act="act-chain-retry"/);
  assert.doesNotMatch(b.html(), /INTERNAL|private error detail/);
  b.act('act-toggle', ds);
  assert.doesNotMatch(b.html(), failed);
  b.act('act-toggle', ds);
  await b.until(failed, '重新展开会再发请求');
  assert.equal(requests, 2);
  b.act('act-chain-retry', ds);
  await b.until(/1 轮[^]*rec-chain-agents/, '重试后显示统计');
  assert.doesNotMatch(b.html(), failed);
  assert.equal(requests, 3);
  assert.deepEqual(b.problems, ['Chain statistics load failed', 'Chain statistics load failed']);
});

test('线 3A：确认卡片首屏展示脱敏执行内容、具体原因与来源标记，并严格脱敏凭据', { timeout: 30000 }, async t => {
  const { base, other, dir } = await startDaemon(t, { seedApprovals: false });
  const ch = (await other('channel.list')).channels.find(c => c.project === 'acme-web');
  const store = openStore(join(dir, 'octopus.sqlite'));
  const at = new Date().toISOString();
  const row = store.insert({
    project: ch.project, channel: ch.id, from: `w1.${ch.id}.local`, to: 'daemon', kind: 'call', cmd: 'ssh.exec',
    target: 'prod-web', state: 'waiting', status: 'done', request_id: 'req-ux-3a', chain_id: null, hops: 1, created_at: at,
    body: JSON.stringify({
      arguments: {
        host: 'prod-web',
        command: 'curl -H "Authorization: Bearer raw-jwt-token" https://deploy:raw-db-pass@api.example.com/release?token=raw-qs-tok',
        api_key: 'sk-raw-approval-secret',
      },
      approval: { risk: 'external', reason: '会在生产主机执行命令', cause_id: null },
    }),
  });
  store.close();

  const b = boot(base, { hash: `#channel/${ch.id}` });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  // 聊天流内联确认卡片精简布局：展示脱敏执行内容、具体原因与详情，不在频道内重复贴来源标签
  await b.until(/<pre class="exec" translate="no">[^]*https:\/\/\[REDACTED\]@api\.example\.com\/release/, '频道首屏展示脱敏执行内容');
  const tlHtml = b.html();
  assert.doesNotMatch(tlHtml, /class="tag appr-source"/, '频道内联审批卡不重复展示项目与频道来源标签');
  assert.match(tlHtml, /class="appr-reason"><span translate="no">会在生产主机执行命令<\/span><\/p>/);
  assert.match(tlHtml, /<details class="args"><summary>详情<\/summary>/);
  for (const secret of ['raw-jwt-token', 'raw-db-pass', 'raw-qs-tok', 'sk-raw-approval-secret']) {
    assert.ok(!tlHtml.includes(secret), `timeline approval leaked secret: ${secret}`);
  }

  // 切到审批页，首屏同样清晰呈现执行内容、原因与来源标记且无泄漏，单次同意闭环生效
  b.act('go', { view: 'approvals' });
  await b.until(/id="appr-detail"[^]*https:\/\/\[REDACTED\]@api\.example\.com\/release[^]*会在生产主机执行命令/, '审批页首屏展示执行内容与原因');
  const pageHtml = b.html();
  assert.match(pageHtml, /class="tag appr-source" translate="no">acme-web · #/);
  for (const secret of ['raw-jwt-token', 'raw-db-pass', 'raw-qs-tok', 'sk-raw-approval-secret']) {
    assert.ok(!pageHtml.includes(secret), `approvals page leaked secret: ${secret}`);
  }
  b.act('appr-once', { id: row.id });
  await b.until(/已同意这次/, '单次同意闭环生效');
  assert.deepEqual(b.problems, []);
});

test('线 3B：添加 AI 提供商先探测模型再勾选启用，探测失败时中性提示并支持手填兜底', { timeout: 30000 }, async t => {
  const upstream = createServer((req, res) => {
    if (req.url === '/ok/v1/models' && req.headers['x-api-key'] === 'sk-probe-ok') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'model-z' }, { id: 'model-a' }, { id: 'model-z' }] }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'models endpoint unsupported' }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const mockBase = `http://127.0.0.1:${upstream.address().port}`;

  const { base, other } = await startDaemon(t, { seedApprovals: false });
  const b = boot(base, { hash: '#config' });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="prov-add" data-act="prov-add">添加<\/button>/, 'AI 提供商页');

  // 1) 探测成功 → 取消勾选 model-z → 保存，确认仅启用 model-a 且无明文密钥
  b.act('prov-add');
  assert.match(b.html(), /id="prov-read"[^>]*>探测模型</);
  b.input({ field: 'name' }, 'Probe OK');
  b.input({ field: 'url' }, `${mockBase}/ok`);
  b.input({ field: 'key' }, 'sk-probe-ok');
  b.act('prov-read');
  await b.until(/model-a<\/code>[^]*model-z<\/code>/, '探测到去重排序模型列表');
  b.input({ pmOn: '1' }, false);
  b.act('prov-save');
  await b.until(/^(?![\s\S]*id="m-title")/, '保存探测提供商后关闭弹窗');
  const savedOk = (await other('account.list', {})).find(p => p.id === 'probe-ok');
  assert.deepEqual(savedOk?.models, ['model-a', 'model-z']);
  assert.deepEqual(savedOk?.disabled_models, ['model-z']);
  assert.doesNotMatch(b.html(), /sk-probe-ok/);

  // 2) 探测失败（404）→ 展示中性降级提示 → 手动添加模型并保存成功
  b.act('prov-add');
  b.input({ field: 'name' }, 'Probe Fallback');
  b.input({ field: 'url' }, `${mockBase}/unsupported`);
  b.input({ field: 'key' }, 'sk-probe-fallback');
  b.act('prov-read');
  await b.until(/id="e-models"[^>]*>读取模型失败（HTTP 404），可手动添加模型/, '探测失败展示降级提示');
  b.act('pm-add');
  b.input({ field: 'model0' }, 'custom-claude-model');
  b.act('prov-save');
  await b.until(/^(?![\s\S]*id="m-title")/, '手动兜底保存成功');
  const savedFallback = (await other('account.list', {})).find(p => p.id === 'probe-fallback');
  assert.deepEqual(savedFallback?.models, ['custom-claude-model']);
  assert.doesNotMatch(b.html(), /sk-probe-fallback/);
  assert.deepEqual(b.problems, []);
});

test('批 2 回归：项目设置经 go 返回已激活频道自动补拉 stale 画布与 Agent，动态面板状态页签刷新频道 Agent', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t, { seedApprovals: false });
  const ch = (await other('channel.list')).channels.find(c => c.project === 'acme-web');
  const calls = [];
  const b = boot(base, { hash: `#channel/${ch.id}`, width: 1280, intercept(name, response, args) {
    if (name === 'agent.list' || name === 'canvas.list') calls.push({ name, args });
    return response;
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="composer"/, '频道页已加载');
  await b.quiet();

  // 切去项目设置页，期间收到频道画布变更事件（仅标 stale，不立刻拉取）
  b.act('go', { view: 'project-settings', pid: ch.project });
  await b.until(/acme-web<\/span> · 管理/, '进入项目管理页');
  await b.quiet();
  const beforePush = calls.length;
  b.push({ type: 'canvas.updated', canvas_id: 'cv-stale-1', channel: ch.id });
  await b.quiet();
  assert.equal(
    calls.slice(beforePush).filter(c => c.name === 'canvas.list' && c.args?.channel === ch.id).length,
    0,
    '非频道视图收到 canvas.updated 时不应立即拉取频道画布',
  );

  // 通过 go({ view: 'channel' }) 返回已激活频道：应自动补拉 stale 频道画布与频道 Agent（未标 stale 的固定画布不重复拉）
  const beforeBack = calls.length;
  b.act('go', { view: 'channel' });
  await b.until(/id="composer"/, '返回频道页');
  await b.quiet();
  const backCalls = calls.slice(beforeBack);
  assert.equal(
    backCalls.filter(c => c.name === 'canvas.list' && c.args?.channel === ch.id).length,
    1,
    '返回频道时应自动补拉被标 stale 的频道画布',
  );
  assert.equal(
    backCalls.filter(c => c.name === 'canvas.list' && c.args?.pinned_only === true).length,
    0,
    '未标 stale 的项目固定画布应直接短路零请求',
  );
  assert.equal(
    backCalls.filter(c => c.name === 'agent.list' && c.args?.channel === ch.id).length,
    1,
    '返回频道时应刷新频道 Agent',
  );

  // 打开动态面板（默认状态页签）应刷新频道 Agent
  const beforeOpenPanel = calls.length;
  b.act('panel');
  await b.until(/id="activity-tab-status"[^>]*aria-selected="true"/, '打开动态面板默认状态页签');
  await b.quiet();
  assert.equal(
    calls.slice(beforeOpenPanel).filter(c => c.name === 'agent.list' && c.args?.channel === ch.id).length,
    1,
    '打开动态面板状态页签应刷新频道 Agent',
  );

  // 切到记录页签后再切回状态页签，应再次刷新频道 Agent
  b.act('activity-tab', { tab: 'records' });
  await b.until(/id="activity-tab-records"[^>]*aria-selected="true"/, '切到记录页签');
  await b.quiet();
  const beforeSwitchStatus = calls.length;
  b.act('activity-tab', { tab: 'status' });
  await b.until(/id="activity-tab-status"[^>]*aria-selected="true"/, '切回状态页签');
  await b.quiet();
  assert.equal(
    calls.slice(beforeSwitchStatus).filter(c => c.name === 'agent.list' && c.args?.channel === ch.id).length,
    1,
    '动态面板切到状态页签应刷新频道 Agent',
  );
  assert.deepEqual(b.problems, []);
});

test('官方托管连接器：单列表未启动/内置状态、详情启停交互与隐藏底层地址', { timeout: 30000 }, async t => {
  const { base } = await startDaemon(t, { seedApprovals: false });
  let gitRunning = false;
  let failStart = false;
  const actions = [];
  const fakeRunningGit = {
    name: 'git',
    builtin: true,
    managed: true,
    state: 'running',
    protocol: 'http',
    version: '1.0.0',
    description: '在工作区操作 Git 仓库',
    capabilities: ['status', 'clone', 'commit', 'push'],
    options_schema: { auth: { mode: 'optional', types: ['token', 'password', 'key'] }, fields: [{ name: 'repos', label: '允许仓库', type: 'list' }] },
    cmds: [{ name: 'git.status', op: 'GET /status', description: '查看工作区状态', summary: '查看工作区状态', input_schema: { type: 'object', properties: {} }, supported: true, read_only: true }],
    used_by: [],
    read_at: '2026-12-07T00:00:00.000Z',
  };

  const b = boot(base, {
    hash: '#connectors',
    async mock(name, args) {
      if (name === 'connector.start') {
        actions.push(['start', args?.name]);
        if (failStart) return new Response(JSON.stringify({ error: { code: 'EXECUTION_FAILED', message: typeof failStart === 'string' ? failStart : '容器不可用' } }), { status: 500, headers: { 'content-type': 'application/json' } });
        gitRunning = true;
        return new Response(JSON.stringify({ result: fakeRunningGit }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (name === 'connector.stop') {
        actions.push(['stop', args?.name]);
        gitRunning = false;
        return new Response(JSON.stringify({ result: { name: 'git', state: 'stopped' } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return undefined;
    },
    async intercept(name, response) {
      if (name === 'connector.list' && gitRunning) {
        const data = await response.json();
        data.result.connectors = data.result.connectors.map(c => (c.name === 'git' ? fakeRunningGit : c));
        return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return response;
    },
  });

  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/data-act="pg-sel" data-v="git"/, '连接器页列出官方连接器');

  // 未启动态：列表行降对比度（.is-off）且仅显示「未启动」标签
  assert.match(b.html(), /class="grp-item conn-item is-off" data-act="pg-sel" data-v="git"[^>]*><code translate="no">git<\/code><span class="tag">未启动<\/span>/);
  assert.match(b.html(), /class="grp-item conn-item is-off" data-act="pg-sel" data-v="ssh"[^>]*><code translate="no">ssh<\/code><span class="tag">未启动<\/span>/);

  // 未启动态选中 git：展示简介、能力概要与右上角「启动」，隐藏更新/卸载/端口/socket
  b.act('pg-sel', { v: 'git' });
  assert.match(b.html(), /id="pg-start"[^>]*>启动<\/button>/);
  assert.match(b.html(), /能力概要/);
  assert.doesNotMatch(b.html(), /id="pg-edit"|id="pg-del"|127\.0\.0\.1:8789|\.sock|unix:git/);

  // 启动失败展示中性可读错误提示（区分通用失败、镜像构建失败、运行环境不可用）
  failStart = true;
  b.act('pg-start', { v: 'git' });
  await b.until(/无法启动连接器，请检查容器运行环境后重试。/, '启动失败错误提示');
  failStart = '官方连接器 git 镜像构建失败';
  b.act('pg-start', { v: 'git' });
  await b.until(/连接器镜像构建失败，请检查容器环境或网络后重试。/, '镜像构建失败错误提示');
  failStart = '容器运行环境不可用：Docker 未安装或未运行';
  b.act('pg-start', { v: 'git' });
  await b.until(/容器运行环境不可用，请确认 Docker 已启动后重试。/, '容器运行环境不可用错误提示');
  failStart = false;

  // 启动成功：切换为已启动态（右侧「内置」标签、正常亮度、右上角「停止」、完整选项/功能/事件）
  b.act('pg-start', { v: 'git' });
  await b.until(/id="pg-stop"[^>]*>停止<\/button>/, '启动后显示停止按钮');
  assert.match(b.html(), /class="grp-item conn-item" data-act="pg-sel" data-v="git"[^>]*><code translate="no">git<\/code><span class="tag">内置<\/span>/);
  assert.match(b.html(), /去添加应用/);
  assert.doesNotMatch(b.html(), /id="pg-edit"|id="pg-del"|127\.0\.0\.1:8789|\.sock|unix:git|连接器地址/);

  // 停止：回到未启动态
  b.act('pg-stop', { v: 'git' });
  await b.until(/id="pg-start"[^>]*>启动<\/button>/, '停止后恢复启动按钮');
  assert.match(b.html(), /class="grp-item conn-item is-off" data-act="pg-sel" data-v="git"[^>]*><code translate="no">git<\/code><span class="tag">未启动<\/span>/);
  assert.deepEqual(actions, [['start', 'git'], ['start', 'git'], ['start', 'git'], ['start', 'git'], ['stop', 'git']]);
});

test('官方托管连接器：starting 态渲染、禁用启动按钮、WS 实时状态切换与 last_error 展示', { timeout: 30000 }, async t => {
  const { base } = await startDaemon(t, { seedApprovals: false });
  const startCalls = [];
  const baseGit = {
    name: 'git',
    builtin: true,
    managed: true,
    protocol: 'http',
    description: '在工作区操作 Git 仓库',
    capabilities: ['status', 'clone', 'commit', 'push'],
    cmds: [],
    used_by: [],
  };
  let currentGit = { ...baseGit, state: 'starting' };
  const runningGit = {
    ...baseGit,
    state: 'running',
    version: '1.0.0',
    options_schema: { auth: { mode: 'optional', types: ['token', 'password', 'key'] }, fields: [{ name: 'repos', label: '允许仓库', type: 'list' }] },
    cmds: [{ name: 'git.status', op: 'GET /status', description: '查看工作区状态', summary: '查看工作区状态', input_schema: { type: 'object', properties: {} }, supported: true, read_only: true }],
    read_at: '2026-12-07T00:00:00.000Z',
  };

  let failStop = false;
  const b = boot(base, {
    hash: '#connectors',
    async mock(name, args) {
      if (name === 'connector.start') {
        startCalls.push(args?.name);
        return new Response(JSON.stringify({ result: runningGit }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (name === 'connector.stop' && failStop) {
        return new Response(JSON.stringify({ error: { code: 'EXECUTION_FAILED', message: 'stop failed' } }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
      return undefined;
    },
    async intercept(name, response) {
      if (name === 'connector.list') {
        const data = await response.json();
        data.result.connectors = data.result.connectors.map(c => (c.name === 'git' ? currentGit : c));
        return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return response;
    },
  });

  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/data-act="pg-sel" data-v="git"/, '连接器页加载完成');

  // 1) starting 态：列表行显示「启动中」胶囊且不降对比度；详情显示「启动中」与禁用按钮「启动中…」
  assert.match(b.html(), /class="grp-item conn-item" data-act="pg-sel" data-v="git"[^>]*><code translate="no">git<\/code><span class="pill s-running">启动中<\/span>/);
  b.act('pg-sel', { v: 'git' });
  assert.match(b.html(), /id="pg-start"[^>]*disabled[^>]*>启动中…<\/button>/);
  assert.match(b.html(), /<dt>状态<\/dt><dd><span class="pill s-running">启动中<\/span><\/dd>/);

  // starting 态点击启动按钮不得触发重复 connector.start
  b.act('pg-start', { v: 'git' });
  assert.deepEqual(startCalls, []);

  // 2) WS 推送 connector.status -> running：无需手动刷新即自动切换为运行中
  currentGit = runningGit;
  b.push({ type: 'connector.status', connector: runningGit });
  await b.until(/id="pg-stop"[^>]*>停止<\/button>/, 'WS 推送后自动切到运行态');
  assert.match(b.html(), /class="grp-item conn-item" data-act="pg-sel" data-v="git"[^>]*><code translate="no">git<\/code><span class="tag">内置<\/span>/);

  // 2.5) running 态下 connector.stop 失败时保留错误提示；后续 WS 状态切换后自动清除旧错误
  failStop = true;
  b.act('pg-stop', { v: 'git' });
  await b.until(/class="field-err" role="alert">无法停止连接器，请重试。<\/p>/, 'running 态停止失败必须展示错误提示');
  failStop = false;
  currentGit = { ...baseGit, state: 'stopped' };
  b.push({ type: 'connector.status', connector: currentGit });
  await b.until(/id="pg-start"[^>]*>启动<\/button>/, 'WS 切到 stopped');
  assert.doesNotMatch(b.html(), /无法停止连接器，请重试。/, '状态切换后应清除旧的停止错误');

  // 3) WS 推送 connector.status -> stopped + last_error（Docker 不可用映射到多语言友好文案）
  currentGit = { ...baseGit, state: 'stopped', last_error: '容器运行环境不可用：Docker 未安装或未运行' };
  b.push({ type: 'connector.status', connector: currentGit });
  await b.until(/容器运行环境不可用，请确认 Docker 已启动后重试。/, '展示映射后的 Docker 不可用错误');
  assert.match(b.html(), /id="pg-start"[^>]*>启动<\/button>/);
  assert.doesNotMatch(b.html(), /id="pg-start"[^>]*disabled/);

  // 4) WS 推送自定义脱敏 last_error：转义并带 translate="no" 展示
  currentGit = { ...baseGit, state: 'stopped', last_error: '官方连接器 git 启动超时 <raw>' };
  b.push({ type: 'connector.status', connector: currentGit });
  await b.until(/官方连接器 git 启动超时 &lt;raw&gt;/, '展示并转义自定义 last_error');
  assert.match(b.html(), /class="field-err" role="alert" translate="no">官方连接器 git 启动超时 &lt;raw&gt;<\/p>/);
});

test('Batch 5 全视口壳：真实宿主导航与确认、受限状态流、故障回退保留草稿', { timeout: 30000 }, async t => {
  const { base, other, ids } = await startDaemon(t);
  const { channels } = await other('channel.list');
  const channel = channels.find(c => c.project === 'acme-web');
  let host;
  const app = { inert: false };
  const calls = [];
  const createElement = tag => {
    if (tag !== 'div') return null;
    const posted = [], listeners = {};
    const frame = { isConnected: false, dataset: {}, contentWindow: { postMessage: msg => posted.push(msg) },
      addEventListener: (event, fn) => { listeners[event] = fn; }, removeEventListener: event => { delete listeners[event]; },
      set src(url) { this.url = url; listeners.load?.(); },
    };
    const stage = {
      set innerHTML(html) {
        const attrs = Object.fromEntries([...html.matchAll(/data-sandbox-(url|owner|sources)="([^"]*)"/g)].map(([, key, value]) => [key, value]));
        frame.isConnected = Boolean(attrs.url);
        frame.dataset = { sandboxUrl: attrs.url, sandboxOwner: attrs.owner, sandboxSources: attrs.sources };
        this.html = html;
      },
      querySelectorAll: sel => sel === 'iframe.cview-sandbox-frame' && frame.isConnected ? [frame] : [],
    };
    return { frame, posted, stage, dataset: {}, setAttribute() {}, addEventListener() {}, querySelector: sel => sel === '.gen-shell-stage' ? stage : null,
      querySelectorAll: () => [], remove() { this.removed = true; frame.isConnected = false; } };
  };
  const b = boot(base, {
    width: 390, hash: `#channel/${channel.id}`, makeElement: createElement,
    bodyAppendChild(el) { if (el.id === 'gen-shell-host') host = el; },
    querySelector(sel) { return sel === '#root > .app' ? app : null; },
    intercept(name, response) { if (name) calls.push(name); return response; },
  });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="composer"/, '原生对话');
  b.socket().onopen();
  const socket = b.socket();
  const draftText = '保留这条输入草稿';
  b.inputId('composer', draftText, { cid: channel.id });
  const kinds = ['projects', 'channels', 'approvals', 'schedules', 'apps', 'peers', 'records'];
  const { state } = await other('ui.draft_save', {
    title: 'Batch 5', summary: '全视口替换',
    spec: {
      theme: { mode: 'dark', accent: '#1288ff', tokens: { '--surface': '#102030' }, custom_css: 'body { opacity: 0; }' },
      shell: { mode: 'replace', view_id: 'workspace' },
      views: [{
        id: 'workspace', title: '工作空间', data_sources: kinds.map(kind => ({ id: kind, kind })),
        blocks: [{ type: 'sandbox_html', id: 'main', html: '<canvas></canvas>', height: 'viewport', sources: kinds }],
      }],
    },
  });
  b.push({ type: 'ui.version.updated', state });
  await b.until(() => host?.frame.url, '替换壳 iframe 注册');
  assert.equal(app.inert, true);
  assert.doesNotMatch(host.innerHTML, /gen-shell-escape|data-ui-escape/, '替换壳不再渲染顶部独立逃生胶囊');
  assert.equal(b.win.document.documentElement.dataset.theme, 'dark', '替换壳下小窗所在 documentElement 同步跟随主题 mode');
  assert.equal(b.win.document.documentElement.style.getPropertyValue('--surface'), '#102030', '替换壳下保留主题 tokens 供 #copilot-dock 继承');
  assert.equal(b.win.document.documentElement.style.getPropertyValue('--accent'), '#1288ff', '替换壳下保留强调色 token');
  assert.match(host.stage.html, /cview-sandbox is-viewport/);
  assert.match(host.stage.html, /sandbox="allow-scripts"/);
  const firstHost = host;
  const { frame, posted } = host;
  const token = frame.url.split('#')[1];
  const send = data => b.frameMessage(frame.contentWindow, data);
  send({ type: 'ui.ready', token });
  await b.until(() => posted.some(m => m.sources?.approvals?.length), '经过脱敏的全部声明来源');
  const stateMessages = () => posted.filter(m => ['ui.snapshot', 'ui.patch'].includes(m.type));
  const snapshots = stateMessages();
  const full = Object.assign({}, ...snapshots.map(m => m.sources));
  assert.deepEqual(Object.keys(full).sort(), [...kinds].sort());
  assert.equal(snapshots[0].type, 'ui.snapshot');
  assert.equal(snapshots[0].owner, 'view:workspace');
  assert.equal(snapshots[0].spec_version, state.draft.id);
  assert.equal(full.approvals.find(a => a.id === ids[0]).capabilities.requires_human_confirm, true);
  assert.equal(full.channels.find(c => c.id === channel.id).capabilities.can_act, false);
  assert.doesNotMatch(JSON.stringify(full), /"(?:arguments|config|credential|preview)":/);
  const intent = overrides => ({ type: 'ui.intent', kind: 'navigate', owner: 'view:workspace', spec_version: state.draft.id, request_id: 'nav', route: '#approvals', ...overrides });
  const replies = () => posted.filter(m => m.type === 'ui.intent_result');
  const startHash = b.location.hash;
  b.frameMessage({}, intent({ request_id: 'forged' }));
  assert.equal(replies().length, 0);
  for (const [i, route] of ['https://example.invalid', 'javascript:void(0)', '#channel/missing', '#project-settings/missing', '#view/missing'].entries()) {
    send(intent({ request_id: `bad-${i}`, route }));
    assert.equal(replies().at(-1).ok, false);
    assert.equal(b.location.hash, startHash);
  }
  send(intent({ request_id: 'stale', spec_version: 'old' }));
  assert.equal(replies().at(-1).error_code, 'STALE_VERSION');
  send(intent({ request_id: 'owner', owner: 'view:other' }));
  assert.equal(replies().at(-1).error_code, 'INVALID_OWNER');
  send(intent({}));
  assert.equal(replies().at(-1).ok, true);
  await b.until(() => b.location.hash === '#approvals', '宿主真实导航');
  send(intent({ route: '#apps' }));
  assert.equal(replies().at(-1).error_code, 'DUPLICATE_REQUEST');
  assert.equal(b.location.hash, '#approvals');
  // 五条 bad-* 与 nav 已进入 FIFO。第 257 个新请求仍放行，最近的重复请求仍拒绝。
  for (let i = 7; i <= 257; i++) {
    send(intent({ request_id: `fifo-${i}` }));
    assert.equal(replies().at(-1).ok, true, `第 ${i} 个新请求`);
  }
  send(intent({ request_id: 'fifo-257' }));
  assert.equal(replies().at(-1).error_code, 'DUPLICATE_REQUEST');
  send(intent({ request_id: 'bad-0' }));
  assert.equal(replies().at(-1).ok, true, '最旧的请求 ID 已淘汰');

  send(intent({ kind: 'open_modal', route: undefined, request_id: 'deny-delete', modal: 'delete_channel', params: { id: channel.id } }));
  assert.equal(replies().at(-1).error_code, 'INVALID_MODAL');
  send(intent({ kind: 'open_modal', route: undefined, request_id: 'approval', modal: 'approval', params: { id: ids[0] } }));
  assert.equal(replies().at(-1).ok, true);
  await b.until(/class="modal sheet"/, '原生确认浮层');
  assert.equal(host.inert, true);
  assert.equal(calls.includes('approval.decide'), false);
  assert.equal(calls.includes('channel.post'), false);
  b.act('sheet-close');
  const lastRevision = stateMessages().at(-1).data_revision;
  await other('approval.decide', { id: ids[0], decision: 'reject' });
  b.push({ type: 'approval', approval: { project: channel.project, channel: channel.id, state: 'denied' } });
  await b.until(() => stateMessages().some(m => m.data_revision > lastRevision && m.sources.approvals && !m.sources.approvals.some(x => x.id === ids[0])), '审批变更增量');
  assert.equal(host, firstHost);
  assert.ok(stateMessages().some(m => m.type === 'ui.patch'));
  const revisionBeforeDisconnect = stateMessages().at(-1).data_revision;
  await b.reconnect();
  assert.ok(stateMessages().some(m => m.data_revision > revisionBeforeDisconnect && m.type === 'ui.snapshot' && Object.keys(m.sources).length === 0));
  await b.until(() => stateMessages().some(m => m.data_revision > revisionBeforeDisconnect && m.sources.projects?.length), '断线撤销后重连最新快照');
  assert.notEqual(b.socket(), socket);
  const socketAfterReconnect = b.socket();
  send({ type: 'ui.webgl_context_lost' });
  await b.until(/已恢复默认界面/, 'WebGL 丢失回退');
  assert.doesNotMatch(b.html(), /copilot-escape-bar/, '降级不渲染独立顶部安全区横幅');
  assert.equal(app.inert, false);
  assert.equal(firstHost.removed, true);
  assert.equal(b.socket(), socketAfterReconnect);
  b.hash(`#channel/${channel.id}`);
  await b.until(new RegExp(draftText), '回退保留原生草稿');
  b.act('ui-degrade-retry');
  await b.until(() => host !== firstHost && host.frame.url, '重新尝试替换壳');
  b.frameMessage(host.frame.contentWindow, { type: 'ui.runtime_error', token: host.frame.url.split('#')[1] });
  await b.until(/已恢复默认界面/, '沙盒运行异常回退');
  assert.doesNotMatch(b.html(), /copilot-escape-bar/);
  assert.equal(b.socket(), socketAfterReconnect);
});


test('Gen UI：普通版本回滚、撤回和重置解除临时安全模式，并保留显式 URL 逃生', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  const plain = { views: [{ id: 'ordinary', title: '普通视图', blocks: [{ type: 'hero', title: '普通视图' }] }] };
  const replacement = { ...plain, shell: { mode: 'replace', view_id: 'ordinary' } };
  async function save(spec) {
    return (await other('ui.draft_save', { title: '版本', summary: '安全模式回归', spec })).draft;
  }
  const first = await save(plain);
  const { state: v1 } = await other('ui.version_publish', { draft_id: first.id });
  const second = await save(replacement);
  const { state: v2 } = await other('ui.version_publish', { draft_id: second.id });
  const stage = { innerHTML: '', querySelectorAll: () => [] };
  let dockEl = null;
  const b = boot(base, {
    hash: '#accounts',
    bodyAppendChild(el) { if (el.id === 'copilot-dock') dockEl = el; },
    makeElement: tag => tag === 'div' ? {
      dataset: {}, setAttribute() {}, addEventListener() {}, querySelector: () => stage, querySelectorAll: () => [], remove() {},
    } : null,
  });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(() => dockEl?._listeners?.click, '小章鱼挂载');
  const exitShellToAccounts = () => {
    const expandBtn = { dataset: { dockAct: 'expand' }, closest: s => (s.includes('data-dock-act') ? expandBtn : null) };
    dockEl._listeners.click({ isTrusted: true, target: expandBtn });
    b.hash('#general');
  };
  const rollback = version => b.act('ui-version-rollback', { versionId: version });
  const escaped = /<span class="pill s-sleeping">安全模式<\/span>/;
  const active = /<span class="pill s-ok" translate="no">v1<\/span>/;
  const ready = /<span class="pill s-idle">系统默认<\/span>/;
  exitShellToAccounts();
  await b.until(escaped, '临时逃生');
  assert.doesNotMatch(b.html(), /copilot-escape-bar/, '不再渲染顶部安全区横幅');
  rollback(v1.active.id);
  await b.until(active, '回滚到普通版本退出安全模式');
  rollback(v2.active.id);
  await b.until(/<span class="pill s-ok" translate="no">v2<\/span>/, '回滚到替换壳直接切换生效，不再强制安全模式');
  await save(replacement);
  b.push({ type: 'ui.version.updated', state: await other('ui.version_list') });
  await b.until(/data-act="ui-version-discard"/, '替换草稿可撤回');
  exitShellToAccounts();
  await b.until(escaped, '草稿临时逃生');
  b.act('ui-version-discard');
  await b.until(/<span class="pill s-ok" translate="no">v2<\/span>/, '撤回草稿退出安全模式');
  exitShellToAccounts();
  await b.until(escaped, '重置前临时逃生');
  b.act('ui-version-reset');
  await b.until(ready, '重置恢复系统默认');
  const explicit = boot(base, { hash: '#accounts', search: '?ui=default', cookie: b.cookie });
  await explicit.until(escaped, 'URL 显式逃生');
  assert.doesNotMatch(explicit.html(), /copilot-escape-bar/, '?ui=default 零界面兜底不弹出顶部安全区横幅');
  explicit.push({ type: 'ui.version.updated', action: 'rollback', state: v1 });
  await explicit.quiet();
  assert.match(explicit.html(), escaped);
});


// 只模拟测试所需的连通状态与 iframe 投递，页面布局和真实 browsing context 另由 Chrome 验收。
function sandboxSmokeDom() {
  const selector = 'iframe.cview-sandbox-frame';
  const makeFrame = (tag, html) => {
    const data = name => new RegExp(`data-sandbox-${name}="([^"]*)"`).exec(tag)[1];
    const posted = [], events = {};
    return {
      nodeName: 'IFRAME', html, posted, isConnected: false,
      dataset: { sandboxOwner: data('owner'), sandboxId: data('id'), sandboxUrl: data('url'), sandboxSources: data('sources') },
      contentWindow: { postMessage: msg => posted.push(msg) },
      addEventListener: (event, fn) => { events[event] = fn; }, removeEventListener: event => { delete events[event]; },
      set src(url) { this.url = url; events.load?.(); },
      matches: sel => sel === selector, contains(node) { return node === this; },
      remove() { this.isConnected = false; root.frame = null; },
    };
  };
  function parse(html) {
    const tag = /<iframe class="cview-sandbox-frame"[^>]*>/.exec(html)?.[0];
    const content = { nodeName: '#comment', html, contains: () => false, remove() {} };
    return [content, ...(tag ? [makeFrame(tag, html)] : [])];
  }
  const root = {
    on: {}, addEventListener(k, fn) { this.on[k] = fn; },
    get childNodes() { return this.frame ? [this.frame] : []; },
    set innerHTML(html) { this.frame?.remove(); for (const node of parse(html)) this.insertBefore(node); },
    get innerHTML() { return this.html ?? ''; },
    insertBefore(node) {
      this.html = node.html;
      if (node.nodeName === 'IFRAME') { this.frame = node; node.isConnected = true; }
    },
    querySelectorAll(sel) { return sel === selector && this.frame ? [this.frame] : []; },
  };
  return { root, makeRoot: () => root, makeElement: tag => tag === 'template' ? {
    set innerHTML(html) { this.content = { childNodes: parse(html) }; },
  } : null };
}

for (const owner of ['view', 'widget']) test(`Gen UI：${owner} 沙盒在原生确认和慢速 F3 刷新期间保持实例并收到增量`, { timeout: 30000 }, async t => {
  const { base, other, ids } = await startDaemon(t);
  const { channels } = await other('channel.list');
  const channel = channels.find(c => c.project === 'acme-web');
  let release, reading = false;
  const dom = sandboxSmokeDom();
  const hash = owner === 'view' ? '#view/review' : `#channel/${channel.id}`;
  const b = boot(base, { hash, ...dom, async intercept(name, response) {
    if (name === 'approval.list' && release) {
      reading = true;
      await release.promise;
    }
    return response;
  } });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(() => b.socket(), 'WebSocket');
  b.socket().onopen();
  const content = { id: 'review', title: '审批沙盒', data_sources: [{ id: 'pending', kind: 'approvals' }],
    blocks: [{ type: 'sandbox_html', id: 'frame', html: '<p>审批</p>', height: 140, sources: ['pending'] }] };
  const { state } = await other('ui.draft_save', { title: '审批沙盒', summary: '保活回归',
    spec: owner === 'view' ? { views: [content] } : { widgets: [{ ...content, slot: 'channel.top' }] } });
  b.push({ type: 'ui.version.updated', state });
  if (owner === 'view') b.hash(hash);
  await b.until(() => dom.root.frame?.url, '注册沙盒');
  const frame = dom.root.frame;
  const send = data => b.frameMessage(frame.contentWindow, data);
  send({ type: 'ui.ready', token: frame.url.split('#')[1] });
  await b.until(() => frame.posted.some(m => m.sources?.pending?.some(a => a.id === ids[0])), '首批审批数据');
  send({ type: 'ui.intent', kind: 'open_modal', owner: `${owner}:review`, spec_version: state.draft.id,
    request_id: 'approval', modal: 'approval', params: { id: ids[0] } });
  await b.until(/class="modal sheet"/, '原生确认');
  assert.equal(dom.root.frame, frame);
  b.act('sheet-close');
  await b.until(() => !b.html().includes('class="modal sheet"'), '关闭原生确认');
  assert.equal(dom.root.frame, frame);
  await other('approval.decide', { id: ids[0], decision: 'reject' });
  release = Promise.withResolvers();
  try {
    b.push({ type: 'approval', approval: { project: channel.project, channel: channel.id, state: 'denied' } });
    await b.until(() => reading, '后台来源正在重读');
    b.act('sheet', { id: ids[1] });
    await b.until(/class="modal sheet"/, '刷新未返回时再次重绘');
    assert.equal(dom.root.frame, frame, '刷新不能将已挂载沙盒换成骨架');
  } finally { release.resolve(); release = null; }
  await b.until(() => frame.posted.some(m => m.type === 'ui.patch' && m.sources.pending && !m.sources.pending.some(a => a.id === ids[0])), '原实例收到审批增量');
  assert.equal(dom.root.frame, frame);
  assert.deepEqual(b.problems, []);
});

test('小章鱼常驻最小化、顶栏纯图标重置主题与未选频道项目/频道列表进入对话', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { projects } = await other('project.list');
  const { channels } = await other('channel.list');
  const acmeCh = channels.find(c => c.project === 'acme-web');
  assert.ok(projects.length >= 2 && acmeCh);
  await other('channel.post', { channel: acmeCh.id, body: 'dock picker hello' });
  await other('ui.draft_save', { title: '临时主题草稿', summary: '测试重置主题', spec: { theme: { density: 'compact' } } });
  const { state: activeState } = await other('ui.version_publish', { draft_id: (await other('ui.version_list')).draft.id });
  assert.ok(activeState.active);

  const head = { innerHTML: '', contains: () => false, querySelector: () => null, querySelectorAll: () => [] };
  const draftBox = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const bodyBox = { innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 200, children: [], addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] };
  const attBox = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const runbarBox = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const footBox = { hidden: false, inert: false, querySelector: () => null, querySelectorAll: () => [] };
  const collapsible = { inert: false, setAttribute() {}, removeAttribute() {}, contains: () => false };
  const fabBadgeCls = new Set(['is-hidden']);
  const fabBadge = { textContent: '', classList: { add: c => fabBadgeCls.add(c), remove: c => fabBadgeCls.delete(c), contains: c => fabBadgeCls.has(c) } };
  const fabBtn = { hidden: false, tabIndex: 0, setAttribute() {}, removeAttribute() {}, focus() {}, querySelector: s => (s === '.copilot-fab-badge' ? fabBadge : null) };
  let dockEl = null;
  let resetCalls = 0;

  const b = boot(base, {
    hash: '#general',
    search: '?ui=default',
    makeElement(tag) {
      if (tag !== 'aside') return null;
      const listeners = {};
      const el = {
        id: '', className: '', innerHTML: '', isConnected: true, dataset: {}, _listeners: listeners,
        style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
        setAttribute() {}, removeAttribute() {},
        addEventListener(type, fn) { listeners[type] = fn; },
        getBoundingClientRect: () => ({ left: 1000, top: 600, width: 360, height: 460 }),
        querySelector: s => ({
          '.copilot-dock-head': head,
          '.copilot-dock-draft': draftBox,
          '.copilot-dock-body': bodyBox,
          '.copilot-dock-attachments': attBox,
          '.copilot-dock-runbar': runbarBox,
          '.copilot-dock-foot': footBox,
          '.copilot-dock-collapsible': collapsible,
          '.copilot-fab': fabBtn,
        })[s] || null,
      };
      return el;
    },
    bodyAppendChild(el) { if (el.id === 'copilot-dock') dockEl = el; },
    intercept(name, response) {
      if (name === 'ui.version_reset') resetCalls += 1;
      return response;
    },
  });

  // 1) 登录页不显示小章鱼
  await b.until(/id="login-user"/, '登录页');
  assert.ok(!dockEl || /\bis-hidden\b/.test(dockEl.className), '登录页不得显示最小化章鱼图标');

  // 2) 登录后默认常驻最小化章鱼图标
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(() => dockEl && /\bis-minimized\b/.test(dockEl.className) && !/\bis-hidden\b/.test(dockEl.className), '登录后默认常驻最小化章鱼图标');

  // 3) 点击章鱼图标展开，未选频道时显示项目列表与频道列表
  const restoreTarget = { dataset: { dockAct: 'restore' }, closest: s => (s.includes('data-dock-act') ? restoreTarget : null) };
  dockEl._listeners.click({ isTrusted: true, target: restoreTarget });
  await b.until(() => /\bis-picker\b/.test(dockEl.className) && /class="copilot-picker-projects"/.test(bodyBox.innerHTML), '展开后未选频道显示项目与频道列表');
  assert.match(head.innerHTML, /data-dock-act="reset-theme"[^>]*aria-label="重置主题"/);
  assert.doesNotMatch(head.innerHTML, /data-dock-act="pause"/);
  assert.equal(footBox.hidden, true);
  assert.match(bodyBox.innerHTML, new RegExp(`data-channel="${acmeCh.id}"`));

  // 4) 点击项目筛选，再点击从未打开过主标签的频道进入小窗对话（后台仍保持常规设置页，且可直接添加附件不抛错）
  const projTarget = { dataset: { dockAct: 'pick-project', project: 'acme-web' }, closest: s => (s.includes('data-dock-act') ? projTarget : null) };
  dockEl._listeners.click({ isTrusted: true, target: projTarget });
  await b.until(() => /data-project="acme-web" aria-pressed="true"/.test(bodyBox.innerHTML), '点击项目筛选频道');
  const chTarget = { dataset: { dockAct: 'pick-channel', channel: acmeCh.id }, closest: s => (s.includes('data-dock-act') ? chTarget : null) };
  dockEl._listeners.click({ isTrusted: true, target: chTarget });
  await b.until(() => !/\bis-picker\b/.test(dockEl.className) && /dock picker hello/.test(bodyBox.innerHTML), '点击频道在小窗内加载消息进入聊天');
  assert.match(head.innerHTML, /data-dock-act="channels"[^>]*aria-label="频道列表"/);
  assert.equal(footBox.hidden, false);
  const attachPicker = { files: [new File(['png'], 'dock.png', { type: 'image/png' })], value: 'x', classList: { contains: c => c === 'copilot-attach-picker' } };
  dockEl._listeners.change({ target: attachPicker });
  await b.until(() => /dock\.png/.test(attBox.innerHTML), '未开过主标签的频道在小窗直接添加附件不抛错');
  assert.equal(b.location.hash, '#general', '小窗选频道和添附件不切换后台路由');

  // 5) 点击重置主题纯图标按钮：重置主题偏好、清除 ?ui=default 并调用 ui.version_reset
  b.act('theme', { v: 'dark' });
  const resetTarget = { dataset: { dockAct: 'reset-theme' }, closest: s => (s.includes('data-dock-act') ? resetTarget : null) };
  dockEl._listeners.click({ isTrusted: true, target: resetTarget });
  await b.until(() => resetCalls === 1, '调用真实 ui.version_reset');
  const afterReset = await other('ui.version_list');
  assert.equal(afterReset.active, null, 'ui.version_reset 后应清除生效版本');
  assert.equal(afterReset.draft, null, 'ui.version_reset 后应清除草稿');

  // 6) 点击返回列表回到选择器，点击全屏收起回常驻最小化态（非 hidden）
  const backTarget = { dataset: { dockAct: 'channels' }, closest: s => (s.includes('data-dock-act') ? backTarget : null) };
  dockEl._listeners.click({ isTrusted: true, target: backTarget });
  await b.until(() => /\bis-picker\b/.test(dockEl.className), '点击返回列表回到项目/频道选择器');
  const expandTarget = { dataset: { dockAct: 'expand' }, closest: s => (s.includes('data-dock-act') ? expandTarget : null) };
  dockEl._listeners.click({ isTrusted: true, target: expandTarget });
  await b.until(() => /\bis-minimized\b/.test(dockEl.className) && !/\bis-hidden\b/.test(dockEl.className), '点全屏后回到常驻最小化章鱼图标态');

  // 7) 退出登录后隐藏小章鱼
  b.hash('#general');
  await b.until(/data-act="logout"/, '常规页显示退出登录');
  b.act('logout');
  await b.until(/id="login-user"/, '退出登录回登录页');
  assert.match(dockEl.className, /\bis-hidden\b/, '退出登录后隐藏小章鱼');
  assert.deepEqual(b.problems, []);
});

test('小窗未选频道时，未指定 channel 的 messages 数据源仍回退默认频道调用 channel.read', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  const { channels } = await other('channel.list');
  const firstCh = channels[0];
  assert.ok(firstCh);
  await other('channel.post', { channel: firstCh.id, body: 'fallback datasource msg' });
  const draft = await other('ui.draft_save', {
    title: '消息数据源回归',
    summary: '未指定 channel 回退默认频道',
    spec: {
      views: [{
        id: 'feed',
        title: '消息流',
        data_sources: [{ id: 'recent', kind: 'messages', limit: 10 }],
        blocks: [{ type: 'table', title: '最近消息', source: 'recent', columns: [{ key: 'body', label: '内容' }] }],
      }],
    },
  });
  await other('ui.version_publish', { draft_id: draft.draft.id });
  const readChannels = [];
  const b = boot(base, {
    hash: '#view/feed',
    intercept(name, response, args) {
      if (name === 'channel.read' && args?.channel) readChannels.push(args.channel);
      return response;
    },
  });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/fallback datasource msg/, '未选小窗频道时 messages 数据源应回退默认频道并渲染消息');
  assert.ok(readChannels.includes(firstCh.id), '应对默认频道调用 channel.read');
  assert.deepEqual(b.problems, []);
});

test('项目管理「管理」重命名、5 标签顺序、频道改名固定归档恢复、侧栏/浮窗过滤与项目级资源汇总', { timeout: 30000 }, async t => {
  const { base, other, dir } = await startDaemon(t, { seedApprovals: false });
  const { channels } = await other('channel.list');
  const defCh = channels.find(c => c.project === 'acme-web');
  const opsCh = await other('channel.create', { project: 'acme-web', name: 'ops-ch' });

  // 在两个频道各放一类资源以验证项目级资源汇总
  const store = openStore(join(dir, 'octopus.sqlite'));
  store.createCanvas({
    project: 'acme-web', channel: defCh.id, title: '主频道画布', kind: 'html', summary: '总览',
    html: '<p>main</p>', createdBy: `main.${defCh.id}.local`,
  });
  store.close();
  await other('channel.post', { channel: opsCh.id, body: '查看 https://example.com/ops-guide' });

  const b = boot(base, { hash: `#channel/${defCh.id}`, width: 1280 });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="composer"/, '频道页已加载');

  // 1) 侧栏入口为「管理」，频道行带固定按钮
  assert.match(b.html(), /data-ai-id="nav\.project-settings"[^>]*>.*管理<\/button>/);
  assert.match(b.html(), new RegExp(`data-act="ch-pin" data-id="${opsCh.id}"`));

  // 2) 侧栏直接固定 ops-ch：固定后排在默认频道之前
  b.act('ch-pin', { id: opsCh.id });
  await b.until(new RegExp(`class="nav-ch-row is-pinned"[^>]*>[^]*data-id="${opsCh.id}"`), '侧栏频道已固定');
  const sideHtml = b.html().split('<div class="side-scroll">')[1].split('<div class="side-foot">')[0];
  assert.ok(sideHtml.indexOf(opsCh.id) < sideHtml.indexOf(defCh.id), '固定频道应排在未固定频道前面');

  // 3) 进入「管理」页：标题与 6 个标签页严格按「频道、应用、技能、资源、角色、动态」排序，无「删除频道」
  b.act('go', { view: 'project-settings', pid: 'acme-web' });
  await b.until(/acme-web<\/span> · 管理/, '进入管理页');
  assert.equal(b.win.document.title, 'Octopus · 管理');
  const tabLabelsFound = [...b.html().matchAll(/data-act="ps-tab" data-v="([^"]+)"[^>]*>([^<]+)<\/button>/g)].map(m => `${m[1]}:${m[2]}`);
  assert.deepEqual(tabLabelsFound, ['ch:频道', 'app:应用', 'skill:技能', 'res:资源', 'role:角色', 'rec:动态']);
  assert.doesNotMatch(b.html(), /删除频道/);

  // 4) 「管理 → 频道」改名默认频道（允许）与重名拦截
  b.act('ch-rename', { id: defCh.id });
  await b.until(/id="pm-rename-input"/, '进入行内改名');
  b.input({ pmRename: defCh.id }, 'ops-ch');
  b.act('ch-rename-save', { id: defCh.id });
  await b.until(/已有同名频道/, '同项目重名拦截');
  b.input({ pmRename: defCh.id }, 'general-home');
  b.act('ch-rename-save', { id: defCh.id });
  await b.until(/#general-home/, '默认频道改名成功');
  assert.doesNotMatch(b.html(), new RegExp(`data-act="ch-archive-ask" data-id="${defCh.id}"`), '改名后的默认频道仍不可归档');

  // 5) 归档 ops-ch：侧栏与浮窗频道选择器均隐藏已归档频道，管理页移入「已归档频道」分组
  b.act('ch-archive-ask', { id: opsCh.id });
  await b.until(/确认归档/, '归档就地确认');
  b.act('ch-archive', { id: opsCh.id });
  await b.until(/已归档频道/, '移入已归档频道分组');
  const sideAfterArchive = b.html().split('<div class="side-scroll">')[1].split('<div class="side-foot">')[0];
  assert.doesNotMatch(sideAfterArchive, new RegExp(`data-id="${opsCh.id}"`), '侧栏隐藏已归档频道');

  // 浮窗频道选择器同样隐藏已归档频道
  b.win.document.getElementById('copilot-dock');
  const dockEl = b.win.document.getElementById('copilot-dock');
  assert.doesNotMatch(dockEl?.innerHTML ?? '', new RegExp(`data-channel="${opsCh.id}"`), '浮窗选择器隐藏已归档频道');

  // 点击已归档频道可只读打开，不显示可发送输入框，但提供恢复按钮
  b.act('open', { id: opsCh.id });
  await b.until(/此频道已归档，仅可只读查看。/, '归档频道只读提示');
  assert.doesNotMatch(b.html(), /id="composer"/, '归档频道不渲染输入框');

  // 6) 「管理 → 资源」跨频道汇总（含已归档频道链接 + 主频道画布）
  b.act('go', { view: 'project-settings', pid: 'acme-web' });
  b.act('ps-tab', { v: 'res' });
  await b.until(/主频道画布/, '项目级资源显示主频道画布');
  await b.until(/https:\/\/example\.com\/ops-guide/, '项目级资源显示其他频道链接');
  assert.match(b.html(), /#general-home/);
  assert.match(b.html(), /#ops-ch/);
  b.act('pm-res-kind', { kind: 'canvas' });
  await b.until(() => b.html().includes('主频道画布') && !b.html().includes('ops-guide'), '按画布类型筛选项目资源');

  // 7) 恢复已归档频道：回到侧栏并可恢复正常发消息
  b.act('ps-tab', { v: 'ch' });
  b.act('ch-unarchive', { id: opsCh.id });
  await b.until(() => !b.html().includes('已归档频道'), '恢复频道后已归档分组消失');
  const sideAfterRestore = b.html().split('<div class="side-scroll">')[1].split('<div class="side-foot">')[0];
  assert.match(sideAfterRestore, new RegExp(`data-id="${opsCh.id}"`), '恢复后侧栏重新显示');
  assert.deepEqual(b.problems, []);
});

test('动态面板「记录」页签：计划类记录默认折叠并支持点击「展开详情」查看明细', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t, { seedApprovals: false });
  const { channels } = await other('channel.list');
  const ch = channels.find(c => c.project === 'acme-web');
  await other('schedule.create', {
    project_id: 'acme-web',
    channel_id: ch.id,
    name: '早报巡检',
    enabled: true,
    trigger_kind: 'cron',
    cron_expr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    prompt: '汇总昨日指标',
  });

  const b = boot(base, { hash: `#channel/${ch.id}`, width: 1280 });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="composer"/, '频道页已加载');
  b.act('panel');
  b.act('activity-tab', { tab: 'records' });
  await b.until(/创建计划/, '动态面板记录页签显示计划动作');
  assert.match(b.html(), /aria-expanded="false">展开详情<\/button>/, '计划类记录默认折叠');
  assert.doesNotMatch(b.html(), /<dl class="kv">/, '折叠态不渲染 kv 明细');

  const match = /data-act="act-toggle" data-id="(\d+)" aria-expanded="false">展开详情/.exec(b.html());
  assert.ok(match, '找到展开详情按钮');
  b.act('act-toggle', { id: match[1] });
  await b.until(/aria-expanded="true">收起详情<\/button>/, '点击后展开详情');
  assert.match(b.html(), /<dl class="kv">[^]*汇总昨日指标/, '展开后显示计划字段明细');
  assert.deepEqual(b.problems, []);
});

test('P1 #4 & #5：已归档频道画布仅只读展示；项目管理 A->B->A 切项目后资源筛选参数与选中态保持同步', { timeout: 30000 }, async t => {
  const { base, other, dir } = await startDaemon(t, { seedApprovals: false });
  const { channels } = await other('channel.list');
  const defCh = channels.find(c => c.project === 'acme-web');
  const archCh = await other('channel.create', { project: 'acme-web', name: 'arch-cv' });
  const store = openStore(join(dir, 'octopus.sqlite'));
  const cv = store.createCanvas({
    project: 'acme-web', channel: archCh.id, title: '归档画布', kind: 'html', summary: 'v1',
    html: '<p>v1</p>', createdBy: `main.${archCh.id}.local`,
  });
  store.updateCanvas({
    canvasId: cv.id, project: 'acme-web', channel: archCh.id, summary: 'v2',
    html: '<p>v2</p>', createdBy: `main.${archCh.id}.local`,
  });
  store.close();
  await other('channel.post', { channel: defCh.id, body: '链接 https://example.com/p1-link' });
  await other('channel.archive', { id: archCh.id });

  const assetCalls = [];
  const b = boot(base, {
    hash: `#project-settings/acme-web/res`,
    width: 1280,
    intercept(name, response, args) {
      if (name === 'asset.list' && args?.project) assetCalls.push(args);
      return response;
    },
  });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/归档画布/, '项目资源页加载完成');

  // P1 #4：打开已归档频道画布（切到历史版本 v1），只读隐藏恢复/固定/修复/授权，保留版本切换与下载
  b.act('canvas-open', { canvasId: cv.id, channel: archCh.id, canvasVersion: '1' });
  await b.until(/data-act="canvas-version-select"/, '打开归档频道画布并加载完成');
  assert.match(b.html(), /data-act="canvas-download"/, '保留下载');
  assert.doesNotMatch(b.html(), /data-act="canvas-restore"|data-act="canvas-pin"|data-act="canvas-fix"|data-act="canvas-grants-toggle"/, '已归档频道画布隐藏写操作按钮');
  b.act('canvas-close');

  // P1 #5：A 选画布 -> 切 B (octopus) -> 回 A 选链接，断言请求参数为 kind=link 且 UI 选中态一致
  b.act('go', { view: 'project-settings', pid: 'acme-web' });
  b.act('ps-tab', { v: 'res' });
  await b.until(/归档画布/, '进入 A 资源页');
  b.act('pm-res-kind', { kind: 'canvas' });
  await b.until(() => assetCalls.some(a => a.project === 'acme-web' && a.kind === 'canvas'), 'A 筛选画布');

  b.act('go', { view: 'project-settings', pid: 'billing' });
  await b.until(/billing<\/span> · 管理/, '切到项目 B');

  b.act('go', { view: 'project-settings', pid: 'acme-web' });
  b.act('ps-tab', { v: 'res' });
  await b.until(/归档画布/, '回到项目 A 资源页');
  const beforeLink = assetCalls.length;
  b.act('pm-res-kind', { kind: 'link' });
  await b.until(() => assetCalls.slice(beforeLink).some(a => a.project === 'acme-web' && a.kind === 'link'), '回 A 选链接应发出 kind=link 请求');
  assert.equal(assetCalls.slice(beforeLink).some(a => a.kind === 'canvas'), false, '不得再发出旧的 kind=canvas 参数');
  assert.match(b.html(), /data-act="pm-res-kind" data-kind="link"[^>]* aria-pressed="true"/);
  assert.match(b.html(), /https:\/\/example\.com\/p1-link/);
  assert.deepEqual(b.problems, []);
});

test('界面版本预览与删除、关于卡片上移及登录页缓存主题与本地纯图标重置', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  const d1 = await other('ui.draft_save', {
    title: '暖光主题',
    summary: 'v1',
    spec: { theme: { mode: 'light', accent: '#d97706', tokens: { '--bg': '#fffbeb' } } },
  });
  const v1 = await other('ui.version_publish', { draft_id: d1.draft.id });
  const d2 = await other('ui.draft_save', {
    title: '深蓝主题',
    summary: 'v2',
    spec: { theme: { mode: 'dark', accent: '#2563eb', tokens: { '--bg': '#0b1020' } } },
  });
  await other('ui.version_publish', { draft_id: d2.draft.id });

  let dockEl = null;
  const draftBox = { innerHTML: '' };
  const cmdCalls = [];
  const b = boot(base, {
    hash: '#general',
    makeElement(tag) {
      if (tag !== 'aside') return null;
      const styles = new Map();
      const listeners = {};
      return {
        id: '', className: '', innerHTML: '', dataset: {}, _listeners: listeners,
        style: { setProperty: (k, v) => styles.set(k, String(v)), removeProperty: k => styles.delete(k), getPropertyValue: k => styles.get(k) || '' },
        setAttribute() {},
        addEventListener(type, fn) { listeners[type] = fn; },
        querySelector: s => (s === '.copilot-dock-draft' ? draftBox : null),
      };
    },
    bodyAppendChild(el) { if (el.id === 'copilot-dock') dockEl = el; },
    intercept(name, response) {
      cmdCalls.push(name);
      return response;
    },
  });
  await b.until(/id="login-user"/, '进入登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/<h2>关于<\/h2>/, '常规页加载完成');

  // 1. 关于卡片位于界面版本上方，系统默认在首行且无独立顶栏恢复默认按钮
  const html = b.html();
  assert.ok(html.indexOf('<h2>关于</h2>') < html.indexOf('<h2>界面版本</h2>'), '关于应在界面版本上方');
  assert.doesNotMatch(html, /恢复系统默认/);
  assert.match(html, /uiver-default[\s\S]*系统默认/);

  // 2. 本地预览 v1：不落库、应用 v1 主题、自动展开小章鱼并展示预览条
  const beforePreviewCalls = cmdCalls.length;
  b.act('ui-version-preview', { versionId: v1.version.id });
  await b.until(/data-act="ui-version-preview-exit"/, '进入 v1 本地预览');
  assert.equal(cmdCalls.length, beforePreviewCalls, '本地预览不得调用后端写命令');
  assert.equal(b.win.document.documentElement.style.getPropertyValue('--accent'), '#d97706', '预览时立即应用 v1 主题色');
  assert.ok(dockEl && !dockEl.className.includes('is-minimized') && !dockEl.className.includes('is-hidden'), '预览时自动展开小章鱼小窗');
  assert.match(draftBox.innerHTML, /正在预览 v1/);
  assert.match(draftBox.innerHTML, /启用此版本/);
  assert.match(draftBox.innerHTML, /退出预览/);

  // 3. 删除正在预览的非生效版本 v1（按不可变 id）：先确认再删除，自动退出预览并恢复生效的 v2
  b.act('ui-version-delete', { versionId: v1.version.id });
  await b.until(/data-act="ui-version-delete-ok"/, '显示行内删除确认');
  b.act('ui-version-delete-ok', { versionId: v1.version.id });
  await b.until(() => !b.html().includes('暖光主题'), 'v1 已删除');
  assert.equal(b.win.document.documentElement.style.getPropertyValue('--accent'), '#2563eb', '删除预览中版本后恢复生效 v2 主题');

  // 4. 退出登录回登录页：应用缓存的安全视觉主题且深色 data-theme 不被 render() 清掉；点击登录页纯图标重置主题仅清本地缓存，不调后端
  assert.ok(b.win.localStorage.getItem('octopus.loginTheme'), '生效主题应写入本地安全登录主题缓存');
  b.act('logout');
  await b.until(/id="login-user"/, '退出回到登录页');
  assert.equal(b.win.document.documentElement.dataset.theme, 'dark', '个人外观=自动时登录页应保留缓存的深色 data-theme');
  assert.equal(b.win.document.documentElement.style.getPropertyValue('--accent'), '#2563eb', '登录页应应用缓存的视觉主题');
  assert.match(b.html(), /data-act="login-reset-theme"/, '登录页渲染纯图标重置主题按钮');

  const callsBeforeLoginReset = cmdCalls.length;
  b.act('login-reset-theme');
  assert.equal(cmdCalls.length, callsBeforeLoginReset, '登录页重置主题绝不调用后端接口');
  assert.equal(b.win.localStorage.getItem('octopus.loginTheme'), null, '本地登录主题缓存已清空');
  assert.equal(b.win.localStorage.getItem('octopus.theme'), 'auto', '本地外观偏好已重置为自动');
  assert.equal(b.win.document.documentElement.dataset.theme, undefined, '重置后恢复自动外观');
  assert.equal(b.win.document.documentElement.style.getPropertyValue('--accent'), '', '默认登录样式已立即恢复');

  // 5. ?ui=default 下退出预览仍保持安全模式，不重新挂载替换壳
  const escBoot = boot(base, { hash: '#general', search: '?ui=default' });
  await escBoot.until(/id="login-user"/, '?ui=default 登录页');
  escBoot.fields['#login-pass'] = PASSWORD;
  escBoot.act('login');
  await escBoot.until(/<span class="pill s-sleeping">安全模式<\/span>/, '?ui=default 进入安全模式');
  escBoot.act('ui-version-preview', { versionId: 'default' });
  await escBoot.until(/data-act="ui-version-preview-exit"/, '安全模式下可本地预览');
  escBoot.act('ui-version-preview-exit');
  await escBoot.until(/<span class="pill s-sleeping">安全模式<\/span>/, '退出预览后恢复 ?ui=default 安全模式');
  assert.deepEqual(escBoot.problems, []);
  assert.deepEqual(b.problems, []);
});

test('分阶段 Gen UI 实时预览：主题原地更新零 iframe 重载，壳层内容更新触发 URL 变更，发布后清理生成光标', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t);
  let host = null;
  let layerEl = null;
  const stage = {
    _html: '',
    firstElementChild: null,
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = String(v); },
    querySelectorAll: () => [],
  };
  const b = boot(base, {
    hash: '#general',
    makeElement(tag) {
      if (tag === 'div') {
        const children = [];
        const el = {
          id: '', className: '', _html: '', dataset: {}, children,
          get innerHTML() { return this._html; },
          set innerHTML(v) { this._html = String(v); },
          setAttribute() {},
          addEventListener() {},
          remove() { if (el === host) host = null; },
          appendChild(child) { children.push(child); return child; },
          querySelector: sel => (sel === '.gen-shell-stage' ? stage : null),
          querySelectorAll: () => [],
        };
        return el;
      }
      return null;
    },
    bodyAppendChild(el) {
      if (el.id === 'gen-shell-host') host = el;
      if (el.id === 'copilot-layer') layerEl = el;
    },
  });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/data-ui-host-safe="true"[^]*界面版本/, '进入常规页');
  await b.until(() => b.sockets.length > 0, 'WS 已连接');

  // 1. 阶段 1：保存主题草稿，推送 ui.presence(generating) 与 ui.version.updated，CSS 变量即时生效
  const s1 = await other('ui.draft_save', {
    title: '渐进工作台',
    summary: '阶段 1 主题',
    stage: 'theme',
    target: 'theme',
    spec: { version: 1, theme: { mode: 'dark', accent: '#38bdf8', tokens: { '--accent': '#38bdf8' } } },
  });
  b.push({ type: 'ui.presence', agent: 'main.ch1.local', role: 'main', channel_id: 'ch1', state: 'generating', phase: 'generating', target: 'theme', label: '配置主题配色' });
  b.push({ type: 'ui.version.updated', user_id: 'user:admin', state: s1.state, draft_rev: s1.draft.rev, updated_at: s1.draft.updated_at });
  await b.until(() => b.win.document.documentElement.style.getPropertyValue('--accent') === '#38bdf8', '阶段 1 主题变量即时生效');
  assert.ok(layerEl, '生成期协作光标层应已挂载');

  // 2. 阶段 2：merge=true 原地合入替换壳 v1，同一 draft_id 挂载 Gen Shell
  const s2 = await other('ui.draft_save', {
    title: '渐进工作台',
    summary: '阶段 2 替换壳',
    merge: true,
    stage: 'shell',
    target: 'shell',
    spec: {
      version: 1,
      views: [{
        id: 'live-shell',
        title: '实时壳',
        blocks: [{ type: 'sandbox_html', id: 'sb-main', height: 'viewport', html: '<div id="v1">hello</div>', sources: [] }],
      }],
      shell: { mode: 'replace', view_id: 'live-shell' },
    },
  });
  assert.equal(s2.draft.id, s1.draft.id, 'merge=true 复用同一 draft_id');
  assert.equal(s2.draft.rev, 2);
  b.push({ type: 'ui.version.updated', user_id: 'user:admin', state: s2.state, draft_rev: s2.draft.rev, updated_at: s2.draft.updated_at });
  await b.until(() => Boolean(host) && /data-sandbox-url="([^"]+)"/.test(stage.innerHTML), '阶段 2 挂载替换壳');
  const urlV1 = stage.innerHTML.match(/data-sandbox-url="([^"]+)"/)?.[1];
  assert.ok(urlV1 && urlV1.includes(`v=${s1.draft.id}`), '阶段 2 沙盒 URL 携带草稿 ID 与内容哈希');

  // 3. 阶段 3：merge=true 仅改主题（rev=3，sandbox_html 不变）-> CSS 变量即时生效且沙盒 URL 保持不变（零 iframe 重载）
  const s3 = await other('ui.draft_save', {
    title: '渐进工作台',
    summary: '阶段 3 调整强调色',
    merge: true,
    stage: 'theme',
    target: 'theme',
    spec: { version: 1, theme: { accent: '#a855f7', tokens: { '--accent': '#a855f7' } } },
  });
  assert.equal(s3.draft.id, s1.draft.id);
  assert.equal(s3.draft.rev, 3);
  b.push({ type: 'ui.version.updated', user_id: 'user:admin', state: s3.state, draft_rev: s3.draft.rev, updated_at: s3.draft.updated_at });
  await b.until(() => b.win.document.documentElement.style.getPropertyValue('--accent') === '#a855f7', '阶段 3 主题变量即时更新');
  const urlAfterTheme = stage.innerHTML.match(/data-sandbox-url="([^"]+)"/)?.[1];
  assert.equal(urlAfterTheme, urlV1, '仅改主题时沙盒 URL 不变，零 iframe 重载');

  // 4. 阶段 4：merge=true 更新 sandbox_html 内容（rev=4）-> 替换壳保持挂载（不闪退 hideGenShell）
  const s4 = await other('ui.draft_save', {
    title: '渐进工作台',
    summary: '阶段 4 更新壳内容',
    merge: true,
    stage: 'shell',
    target: 'shell',
    spec: {
      version: 1,
      views: [{
        id: 'live-shell',
        title: '实时壳',
        blocks: [{ type: 'sandbox_html', id: 'sb-main', height: 'viewport', html: '<div id="v2">updated</div>', sources: [] }],
      }],
      shell: { mode: 'replace', view_id: 'live-shell' },
    },
  });
  assert.equal(s4.draft.id, s1.draft.id);
  assert.equal(s4.draft.rev, 4);
  b.push({ type: 'ui.version.updated', user_id: 'user:admin', state: s4.state, draft_rev: s4.draft.rev, updated_at: s4.draft.updated_at });
  assert.ok(host, '阶段 4 更新期间替换壳宿主持续保持挂载');

  // 5. 发布草稿固化 v1 并清理生成期光标
  const pub = await other('ui.version_publish', { draft_id: s1.draft.id });
  assert.equal(pub.version.version, 1);
  b.push({ type: 'ui.version.updated', user_id: 'user:admin', state: pub.state });
  assert.deepEqual(b.problems, []);
});

test('Stage 2 端到端：peer 频道小窗隔离、作用域过滤、source_kind 投影、统一目标路由与 ui.preset_apply 零发消息切换', { timeout: 30000 }, async t => {
  const { base, other, dir } = await startDaemon(t, { seedApprovals: false });
  const { channels: initChannels } = await other('channel.list');
  const acmeNormal = initChannels.find(c => c.project === 'acme-web');
  assert.ok(acmeNormal);

  // 在 acme-web 下注入一个跨节点协作频道（source.kind = 'peer'），并新建只含协作频道的隔离项目 p-peer-only
  const peerChId = 'ch-peer-collab';
  const peerOnlyChId = 'ch-peer-isolated';
  const db = openStore(join(dir, 'octopus.sqlite'));
  db.addChannel({
    id: peerChId,
    project: 'acme-web',
    name: 'ops(mini)',
    created_at: '2026-12-11T01:00:00.000Z',
    is_default: false,
    source: { kind: 'peer', peer: 'mini', channel: 'remote-ops' },
  });
  db.addProject({ id: 'p-peer-only', name: 'p-peer-only', kind: 'user', created_at: '2026-12-11T01:00:00.000Z' });
  db.addChannel({
    id: peerOnlyChId,
    project: 'p-peer-only',
    name: 'remote(mini)',
    created_at: '2026-12-11T01:00:00.000Z',
    is_default: false,
    source: { kind: 'peer', peer: 'mini', channel: 'remote-2' },
  });
  db.close();

  const draft = await other('ui.draft_save', {
    title: 'Stage 2 完整 spec',
    summary: '作用域、预设与动作路由',
    spec: {
      version: 1,
      theme: { mode: 'light', accent: '#1d4ed8', tokens: { '--surface': '#ffffff' } },
      presets: [
        {
          id: 'night',
          label: '夜间模式',
          theme: { mode: 'dark', accent: '#38bdf8', tokens: { '--surface': '#0f172a' } },
          layout: { sidebar_collapsed: true },
        },
      ],
      views: [
        {
          id: 'acme-board',
          title: 'Acme 看板',
          scope: { projects: ['acme-web'] },
          data_sources: [{ id: 'chs', kind: 'channels' }],
          blocks: [
            {
              type: 'actions',
              items: [
                { id: 'act-night', label: '切换夜间', action_type: 'apply_preset', preset_id: 'night' },
                { id: 'act-base', label: '恢复基础', action_type: 'apply_preset', preset_id: null },
                { id: 'act-copilot', label: '发往小窗助手', target: 'ui_copilot' },
              ],
            },
            { type: 'sandbox_html', id: 'sb-board', html: '<div>board</div>', height: 220, sources: ['chs'] },
          ],
        },
        {
          id: 'global-board',
          title: '全局看板',
          blocks: [{
            type: 'actions',
            items: [{ id: 'act-global-copilot', label: '全局提问', target: 'ui_copilot' }],
          }],
        },
      ],
      widgets: [
        { id: 'w-legacy-top', slot: 'channel.top', blocks: [{ type: 'text', content: 'LEGACY_CHANNEL_WIDGET' }] },
        { id: 'w-peer-top', slot: 'channel.top', scope: { channel_kinds: ['peer'] }, blocks: [{ type: 'text', content: 'PEER_ONLY_WIDGET' }] },
      ],
    },
  });
  await other('ui.version_publish', { draft_id: draft.draft.id });

  const postedMessages = [];
  const presetCalls = [];
  const head = { innerHTML: '', contains: () => false, querySelector: () => null, querySelectorAll: () => [] };
  const draftBox = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const bodyBox = { innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 200, children: [], addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] };
  const attBox = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const runbarBox = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const footBox = { hidden: false, inert: false, querySelector: () => null, querySelectorAll: () => [] };
  const collapsible = { inert: false, setAttribute() {}, removeAttribute() {}, contains: () => false };
  const fabBadgeCls = new Set(['is-hidden']);
  const fabBadge = { textContent: '', classList: { add: c => fabBadgeCls.add(c), remove: c => fabBadgeCls.delete(c), contains: c => fabBadgeCls.has(c) } };
  const fabBtn = { hidden: false, tabIndex: 0, setAttribute() {}, removeAttribute() {}, focus() {}, querySelector: s => (s === '.copilot-fab-badge' ? fabBadge : null) };
  let dockEl = null;
  const dom = sandboxSmokeDom();

  const b = boot(base, {
    hash: `#channel/${acmeNormal.id}`,
    width: 1280,
    ...dom,
    makeElement(tag) {
      if (tag === 'aside') {
        const listeners = {};
        return {
          id: '', className: '', innerHTML: '', isConnected: true, dataset: {}, _listeners: listeners,
          style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
          setAttribute() {}, removeAttribute() {},
          addEventListener(type, fn) { listeners[type] = fn; },
          getBoundingClientRect: () => ({ left: 1000, top: 600, width: 360, height: 460 }),
          querySelector: s => ({
            '.copilot-dock-head': head,
            '.copilot-dock-draft': draftBox,
            '.copilot-dock-body': bodyBox,
            '.copilot-dock-attachments': attBox,
            '.copilot-dock-runbar': runbarBox,
            '.copilot-dock-foot': footBox,
            '.copilot-dock-collapsible': collapsible,
            '.copilot-fab': fabBtn,
          })[s] || null,
        };
      }
      return dom.makeElement?.(tag) ?? null;
    },
    bodyAppendChild(el) {
      if (el.id === 'copilot-dock') dockEl = el;
      dom.bodyAppendChild?.(el);
    },
    intercept(name, response, args) {
      if (name === 'channel.post') postedMessages.push(args);
      if (name === 'ui.preset_apply') presetCalls.push(args);
      return response;
    },
  });

  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/LEGACY_CHANNEL_WIDGET/, '普通频道挂载默认 channel.top 挂件');
  assert.doesNotMatch(b.html(), /PEER_ONLY_WIDGET/, '普通频道不挂载 peer 专用挂件');
  assert.match(b.html(), /Acme 看板/, 'acme-web 侧栏可见 scope.projects=["acme-web"] 的视图');
  assert.match(b.html(), /全局看板/, '无 scope 视图始终可见');

  // 1. 切到 peer 协作频道：默认挂件被排除，仅 peer 专用挂件挂载
  b.act('open', { id: peerChId });
  await b.until(/PEER_ONLY_WIDGET/, 'peer 协作频道挂载显式声明 channel_kinds:["peer"] 的挂件');
  assert.doesNotMatch(b.html(), /LEGACY_CHANNEL_WIDGET/, 'peer 协作频道默认排除无 channel_kinds 的 channel.top 挂件');

  // 2. 小窗隔离：ui.presence 与 chat-compact 绝不将 dockChannelId 绑定到 peer 频道，小窗频道选择器也不含 peer 频道
  b.push({ type: 'ui.presence', agent: `main.${peerChId}.local`, role: 'main', channel_id: peerChId, state: 'navigating', label: '测试' });
  b.act('chat-compact');
  await b.until(() => Boolean(dockEl) && bodyBox.innerHTML.includes(acmeNormal.id), '小窗打开频道选择器并列出普通频道');
  assert.doesNotMatch(bodyBox.innerHTML, new RegExp(`data-channel="${peerChId}"`), '小窗频道选择器不得列出 peer 协作频道');
  assert.doesNotMatch(head.innerHTML, /ops\(mini\)/, '小窗标题不得绑定 peer 协作频道');

  // 3. 切换到自定义视图 #view/acme-board：点击声明式 apply_preset 按钮直接调用 ui.preset_apply，零发消息且立即生效
  b.hash('#view/acme-board');
  await b.until(/data-action-id="act-night"/, '进入 Acme 看板视图');
  const msgsBeforePreset = postedMessages.length;
  b.act('cview-action', { actionId: 'act-night', actionType: 'apply_preset', presetId: 'night', actionLabel: '切换夜间', actionValue: 'act-night' });
  await b.until(() => presetCalls.length === 1 && b.win.document.documentElement.dataset.theme === 'dark', '声明式预设按钮立即切换到夜间主题');
  assert.equal(presetCalls[0].preset_id, 'night');
  assert.equal(postedMessages.length, msgsBeforePreset, '应用预设绝不向任何频道发聊天消息');
  assert.equal(b.win.document.documentElement.style.getPropertyValue('--accent'), '#38bdf8');
  assert.match(b.html(), /data-action-id="act-night"[^>]*aria-pressed="true"/, '激活预设按钮反映 aria-pressed="true"');

  // 恢复基础预设 (preset_id: null)
  b.act('cview-action', { actionId: 'act-base', actionType: 'apply_preset', presetReset: 'true', actionLabel: '恢复基础', actionValue: 'act-base' });
  await b.until(() => presetCalls.length === 2 && b.win.document.documentElement.dataset.theme === 'light', '传 null 恢复基础主题');
  assert.equal(presetCalls[1].preset_id, null);
  assert.equal(postedMessages.length, msgsBeforePreset, '恢复基础预设仍零发消息');

  // 4. 在 peer 频道激活状态下触发 target: 'ui_copilot' -> 路由到当前项目默认普通频道，绝不发往 peer 频道
  b.act('cview-action', { actionId: 'act-copilot', actionTarget: 'ui_copilot', actionLabel: '发往小窗助手', actionValue: 'hello' });
  await b.until(() => postedMessages.length === 1, 'ui_copilot 动作发送到项目默认普通频道');
  assert.equal(postedMessages[0].channel, acmeNormal.id);
  assert.notEqual(postedMessages[0].channel, peerChId);

  // 5. 切到仅含 peer 频道的项目 p-peer-only：
  //    (a) scope.projects=['acme-web'] 的视图从侧栏消失；
  //    (b) 清空小窗已选频道后触发 target: 'ui_copilot' 显式提示错误，绝不回退到 peer 频道或其它项目的频道！
  b.act('proj', { id: 'p-peer-only' });
  await b.until(() => !b.html().includes('Acme 看板'), '切到 p-peer-only 后 acme-web 专属视图从侧栏隐藏');
  assert.match(b.html(), /全局看板/, '无 scope 视图在 p-peer-only 仍可见');
  b.hash('#view/global-board');
  await b.until(/data-action-id="act-global-copilot"/, '进入全局看板');
  const backTarget = { dataset: { dockAct: 'channels' }, closest: s => (s.includes('data-dock-act') ? backTarget : null) };
  dockEl._listeners.click?.({ isTrusted: true, target: backTarget });
  const countBeforeFail = postedMessages.length;
  b.act('cview-action', { actionId: 'act-global-copilot', actionTarget: 'ui_copilot', actionLabel: '全局提问', actionValue: 'q' });
  await b.until(/没有可用的普通对话频道/, '无可用普通频道时显式提示用户错误');
  assert.equal(postedMessages.length, countBeforeFail, '无可用普通频道时绝不回退到 peer 频道或任意首频道');

  // 6. 回到 acme-web 验证沙盒内 channels 数据源含 source_kind、ui.intent v2 apply_preset、legacy octopus:intent apply_preset 与 delete_channel 拒绝
  b.act('proj', { id: 'acme-web' });
  b.hash('#view/acme-board');
  await b.until(() => Boolean(dom.root.frame?.url), '回到 acme-board 挂载沙盒');
  const frame = dom.root.frame;
  const token = frame.url.split('#')[1];
  b.frameMessage(frame.contentWindow, { type: 'ui.ready', token });
  await b.until(() => frame.posted.some(m => Array.isArray(m.sources?.chs) && m.sources.chs.length > 0), '收到 channels 数据源快照');
  const chRows = frame.posted.find(m => Array.isArray(m.sources?.chs) && m.sources.chs.length > 0).sources.chs;
  assert.equal(chRows.find(c => c.id === acmeNormal.id)?.source_kind, 'normal');
  assert.equal(chRows.find(c => c.id === peerChId)?.source_kind, 'peer');

  // 通过 ui.intent v2 触发 apply_preset（零发消息）
  const postsBeforeIntent = postedMessages.length;
  b.frameMessage(frame.contentWindow, {
    type: 'ui.intent',
    owner: 'view:acme-board',
    spec_version: draft.draft.id,
    request_id: 'preset-v2-1',
    kind: 'apply_preset',
    preset_id: 'night',
  });
  await b.until(() => frame.posted.some(m => m.type === 'ui.intent_result' && m.request_id === 'preset-v2-1' && m.ok === true), 'ui.intent v2 apply_preset 成功');
  assert.equal(postedMessages.length, postsBeforeIntent, 'ui.intent v2 apply_preset 绝不发消息');
  assert.equal(b.win.document.documentElement.dataset.theme, 'dark');

  // 通过 legacy octopus:intent 触发 apply_preset（恢复基础）
  b.frameMessage(frame.contentWindow, { type: 'octopus:intent', kind: 'apply_preset', preset_id: null });
  await b.until(() => presetCalls.length === 4 && presetCalls[3].preset_id === null, 'legacy octopus:intent apply_preset 成功');
  assert.equal(postedMessages.length, postsBeforeIntent, 'legacy octopus:intent apply_preset 绝不发消息');
  assert.equal(b.win.document.documentElement.dataset.theme, 'light');

  // delete_channel 与 ui.manifest 一致，返回 INVALID_MODAL
  b.frameMessage(frame.contentWindow, {
    type: 'ui.intent',
    owner: 'view:acme-board',
    spec_version: draft.draft.id,
    request_id: 'del-ch-denied',
    kind: 'open_modal',
    modal: 'delete_channel',
    params: { id: acmeNormal.id },
  });
  assert.equal(frame.posted.find(m => m.request_id === 'del-ch-denied')?.error_code, 'INVALID_MODAL');

  // 7. 历史版本只读预览不误套当前版本 active_preset_id，且在历史预览内切换预设只本地生效不调 ui.preset_apply
  const v2Draft = await other('ui.draft_save', {
    title: 'v2 新草稿',
    summary: '新版本主题',
    spec: {
      version: 1,
      theme: { mode: 'light', accent: '#10b981' },
      presets: [
        { id: 'night', label: 'v2 夜间', theme: { mode: 'dark', accent: '#f43f5e' } },
      ],
      views: [
        {
          id: 'acme-board',
          title: 'Acme 看板 v2',
          scope: { projects: ['acme-web'] },
          blocks: [{ type: 'actions', items: [{ id: 'act-v2-night', label: 'v2 夜间', action_type: 'apply_preset', preset_id: 'night' }] }],
        },
      ],
    },
  });
  const afterV2 = await other('ui.preset_apply', { preset_id: 'night' });
  b.push({ type: 'ui.version.updated', action: 'draft', state: afterV2.state, active_preset_id: 'night' });
  await b.until(() => b.win.document.documentElement.style.getPropertyValue('--accent') === '#f43f5e', '当前草稿已应用 v2 夜间预设');

  const presetCallsBeforePreview = presetCalls.length;
  b.act('ui-version-preview', { versionId: draft.draft.id });
  await b.until(() => b.win.document.documentElement.dataset.theme === 'light' && b.win.document.documentElement.style.getPropertyValue('--accent') === '#1d4ed8', '进入 v1 历史预览时不误套 v2 的同名 active_preset_id');

  b.act('cview-action', { actionId: 'act-night', actionType: 'apply_preset', presetId: 'night', actionLabel: '切换夜间', actionValue: 'act-night' });
  await b.until(() => b.win.document.documentElement.dataset.theme === 'dark' && b.win.document.documentElement.style.getPropertyValue('--accent') === '#38bdf8', '历史预览内点击预设按钮仅本地切换 v1 预设');
  assert.equal(presetCalls.length, presetCallsBeforePreview, '历史预览内切换预设绝不调用后端 ui.preset_apply 修改持久化状态');

  b.act('ui-version-preview-exit');
  await b.until(() => b.win.document.documentElement.style.getPropertyValue('--accent') === '#f43f5e', '退出历史预览后完整恢复当前草稿的持久化预设');
  assert.equal(v2Draft.draft.id !== draft.draft.id, true);
  assert.deepEqual(b.problems, []);
});

test('凭证：令牌自动刷新（OAuth2 / 账号密码登录、验真失败停留、详情四行、立即刷新清缓存、失败提示条、仅改名与关联规则警告）', { timeout: 30000 }, async t => {
  let oauthSeq = 0;
  let oauthFailMode = null; // null | 'invalid_grant' | '503'
  const oauthHits = [];
  const loginHits = [];
  const upstream = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/oauth2/token') {
        const params = Object.fromEntries(new URLSearchParams(raw));
        oauthHits.push(params);
        if (oauthFailMode === 'invalid_grant') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Refresh token revoked' }));
          return;
        }
        if (oauthFailMode === '503') {
          res.writeHead(503, { 'content-type': 'text/plain' });
          res.end('service unavailable');
          return;
        }
        if (params.client_secret !== 'good-secret') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_client', error_description: 'Bad client secret' }));
          return;
        }
        oauthSeq += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: `tok_oauth_${oauthSeq}`, expires_in: 7200 }));
        return;
      }
      if (req.url === '/auth/login') {
        const body = JSON.parse(raw);
        loginHits.push(body);
        if (body.user !== 'ops' || body.pwd !== 'pass-123') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'invalid credentials' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { jwt: 'tok_login_1', ttl: 3600 } }));
        return;
      }
      if (req.url === '/spec.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          openapi: '3.0.3',
          info: { title: 'Auto API', version: '1.0.0' },
          components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
          security: [{ bearer: [] }],
          paths: { '/ping': { get: { operationId: 'ping', summary: 'Ping', responses: { 200: { description: 'ok' } } } } },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const upstreamBase = `http://127.0.0.1:${upstream.address().port}`;

  const { base, other } = await startDaemon(t);
  const cmdCalls = [];
  const b = boot(base, {
    hash: '#settings/credentials',
    intercept(name, response, args) {
      if (name) cmdCalls.push([name, args]);
      return response;
    },
  });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/还没有凭证/, '进入凭证空态');

  const listCreds = async () => (await other('credential.list', {})).credentials;

  // 1. 静态令牌：自动刷新开关默认关闭，列表标签为「令牌」，无「立即刷新」
  b.act('cred-add');
  assert.match(b.html(), /id="f-auto-refresh"/);
  assert.doesNotMatch(b.html(), /id="f-auto-refresh"[^>]*checked/);
  b.input({ field: 'name' }, 'static-tok');
  b.input({ field: 'secret' }, 'static-secret-val');
  b.act('cred-save');
  await b.until(/<code translate="no">static-tok<\/code><span class="tag">令牌<\/span>/, '静态令牌已创建');
  assert.doesNotMatch(b.html(), /id="cred-refresh"|立即刷新/);

  // 2. 自动刷新 OAuth2：保存验真失败留在弹窗并展示行内错误，不落库
  b.act('cred-add');
  b.check({ autoRefresh: '1' }, true, 'f-auto-refresh');
  assert.match(b.html(), /id="cred-mode-oauth2"[^>]*aria-pressed="true"/);
  assert.match(b.html(), /id="cred-adv-toggle"[^>]*aria-expanded="false"/);
  b.input({ field: 'name' }, 'oauth-api');
  b.input({ field: 'refreshUrl' }, `${upstreamBase}/oauth2/token`);
  b.input({ field: 'clientId' }, 'cid-1');
  b.input({ field: 'clientSecret' }, 'wrong-secret');
  b.act('cred-save');
  await b.until(/class="modal-err" role="alert"/, '保存验真失败行内提示');
  assert.match(b.html(), /id="m-title">添加凭证<\/h2>/);
  assert.equal((await listCreds()).some(c => c.name === 'oauth-api'), false);
  assert.deepEqual(b.problems.splice(0), ['credential.add EXECUTION_FAILED']);

  // 3. 修正密文并填写 Refresh Token 与高级选项 Scope，保存成功
  b.input({ field: 'clientSecret' }, 'good-secret');
  b.input({ field: 'refreshToken' }, 'rt-initial');
  b.act('cred-adv-toggle');
  assert.match(b.html(), /id="cred-adv-toggle"[^>]*aria-expanded="true"[^]*id="f-scope"/);
  b.input({ field: 'scope' }, 'read write');
  b.act('cred-save');
  await b.until(/<code translate="no">oauth-api<\/code><span class="tag">自动刷新<\/span>/, 'OAuth2 自动刷新凭证已创建');
  assert.doesNotMatch(b.html(), /class="dot-bad"|class="pill s-bad"|class="cred-alert"/);
  // 详情卡 1：4 行（类型、刷新方式、当前令牌+有效期、最近使用）与立即刷新按钮
  assert.match(b.html(), /id="cred-refresh"[^>]*>[^]*立即刷新/);
  assert.match(b.html(), /<dt>类型<\/dt><dd>令牌 · 自动刷新<\/dd>/);
  assert.match(b.html(), new RegExp(`<dt>刷新方式<\\/dt><dd>[^]*OAuth2[^]*${upstreamBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/oauth2/token`));
  assert.match(b.html(), /<dt>当前令牌<\/dt>[^]*cred-secret-val" translate="no">••••••••<\/code>[^]*id="cred-reveal"[^]*class="cred-expiry">剩余 /);
  assert.match(b.html(), /<dt>最近使用<\/dt>/);

  const oauthCred = (await listCreds()).find(c => c.name === 'oauth-api');
  assert.equal(oauthCred.version, 1);
  assert.equal(oauthHits.at(-1).grant_type, 'refresh_token');
  assert.equal(oauthHits.at(-1).scope, 'read write');

  // 4. 详情眼睛查看当前令牌，再点「立即刷新」：调用 credential.refresh、不升版本、清空已揭示明文，重查见新令牌
  b.act('cred-reveal', { id: oauthCred.id });
  await b.until(/cred-secret-val" translate="no">tok_oauth_1<\/code>/, '查看当前 OAuth2 访问令牌');
  b.act('cred-refresh', { id: oauthCred.id });
  await b.until(() => cmdCalls.some(([n]) => n === 'credential.refresh'), '触发 credential.refresh');
  await b.until(/cred-secret-val" translate="no">••••••••<\/code>/, '立即刷新后清除已揭示令牌');
  assert.doesNotMatch(b.html(), /tok_oauth_1/);
  assert.equal((await listCreds()).find(c => c.id === oauthCred.id).version, 1);
  b.act('cred-reveal', { id: oauthCred.id });
  await b.until(/cred-secret-val" translate="no">tok_oauth_2<\/code>/, '刷新后再点眼睛显示新令牌');

  // 5. 刷新失败状态：瞬时错展示行内「重试」且不触发熔断红点；认证错落库失败并展示红点、「刷新失败」标签与「编辑更新」
  oauthFailMode = '503';
  b.act('cred-refresh', { id: oauthCred.id });
  await b.until(/class="cred-alert" role="alert"[^]*id="cred-alert-retry"[^>]*>重试<\/button>/, '服务异常展示重试');
  assert.doesNotMatch(b.html(), /class="pill s-bad"|class="dot-bad"/);

  oauthFailMode = 'invalid_grant';
  b.act('cred-refresh', { id: oauthCred.id });
  await b.until(/class="pill s-bad">刷新失败<\/span>[^]*class="cred-alert" role="alert"[^]*id="cred-alert-edit"[^>]*>编辑更新<\/button>/, '认证失败展示编辑更新');
  assert.match(b.html(), /<code translate="no">oauth-api<\/code><span class="dot-bad"/);

  oauthFailMode = null;
  b.act('cred-refresh', { id: oauthCred.id });
  await b.until(/^(?![^]*class="pill s-bad")/, '重试恢复后隐藏失败标记');
  assert.doesNotMatch(b.html(), /class="dot-bad"|class="cred-alert"/);

  // 6. 账号密码登录模式 + 高级选项（自定义请求头、请求体模板、令牌路径、有效期路径）
  b.act('cred-add');
  b.check({ autoRefresh: '1' }, true, 'f-auto-refresh');
  b.act('cred-refresh-mode', { mode: 'login' });
  assert.match(b.html(), /id="cred-mode-login"[^>]*aria-pressed="true"/);
  b.input({ field: 'name' }, 'login-api');
  b.input({ field: 'refreshUrl' }, `${upstreamBase}/auth/login`);
  b.input({ field: 'loginUsername' }, 'ops');
  b.input({ field: 'loginPassword' }, 'pass-123');
  b.act('cred-adv-toggle');
  b.change('f-inject-mode', 'header');
  assert.match(b.html(), /id="f-headerName"/);
  b.input({ field: 'headerName' }, 'Token');
  b.input({ field: 'bodyTemplate' }, '{"user":"{{username}}","pwd":"{{password}}"}');
  b.input({ field: 'tokenPath' }, 'data.jwt');
  b.input({ field: 'expiresInPath' }, 'data.ttl');
  b.act('cred-save');
  await b.until(/<code translate="no">login-api<\/code><span class="tag">自动刷新<\/span>/, '账号密码登录自动刷新凭证已创建');
  assert.match(b.html(), /账号密码登录<\/span><span class="tag">Token 头<\/span>/);
  assert.deepEqual(loginHits[0], { user: 'ops', pwd: 'pass-123' });
  const loginCred = (await listCreds()).find(c => c.name === 'login-api');
  b.act('cred-reveal', { id: loginCred.id });
  await b.until(/cred-secret-val" translate="no">tok_login_1<\/code>/, '查看登录模式换取的令牌');

  // 7. 绑定应用后：仅改名只发 { id, name } 且无长期规则警告；清除 Refresh Token 展示警告并切为 client_credentials
  await other('connector.install', { name: 'auto_api_conn', spec: `${upstreamBase}/spec.json` });
  await other('app.add', {
    name: 'auto_api_app', connector: 'auto_api_conn', credential: oauthCred.id,
    config: { base_url: upstreamBase },
  });
  b.act('cred-sel', { id: oauthCred.id });
  b.act('go', { view: 'settings', set: 'credentials' });
  await b.until(/data-act="svc-open" data-v="auto_api_app"/, '刷新凭证关联应用');

  cmdCalls.length = 0;
  b.act('cred-edit', { id: oauthCred.id });
  assert.match(b.html(), /id="cred-root-notice"[^>]*hidden>修改刷新凭据将重置关联应用的长期规则/);
  b.input({ field: 'name' }, 'oauth-renamed');
  b.act('cred-save');
  await b.until(/<code translate="no">oauth-renamed<\/code>/, '仅改名保存成功');
  const renameCall = cmdCalls.find(([n]) => n === 'credential.update');
  assert.deepEqual(renameCall[1], { id: oauthCred.id, name: 'oauth-renamed' });
  assert.equal((await listCreds()).find(c => c.id === oauthCred.id).version, 1);

  cmdCalls.length = 0;
  b.act('cred-edit', { id: oauthCred.id });
  assert.match(b.html(), /id="cred-clear-rt"[^>]*>清除<\/button>/);
  b.act('cred-clear-rt');
  assert.doesNotMatch(b.html(), /id="cred-root-notice"[^>]*hidden/);
  assert.match(b.html(), /id="cred-root-notice"[^>]*>修改刷新凭据将重置关联应用的长期规则/);
  b.act('cred-save');
  await b.until(/^(?![^]*id="m-title")/, '清除 Refresh Token 保存成功');
  const clearCall = cmdCalls.find(([n]) => n === 'credential.update');
  assert.deepEqual(clearCall[1], { id: oauthCred.id, refresh_secrets: { refresh_token: null } });
  assert.equal(oauthHits.at(-1).grant_type, 'client_credentials');
  const afterClear = (await listCreds()).find(c => c.id === oauthCred.id);
  assert.equal(afterClear.version, 2);
  assert.deepEqual(afterClear.refresh_secret_keys, ['client_secret']);

  assert.deepEqual(b.problems, []);
});

test('Gen UI Live Control 端到端：氛围光/胶囊四源更新、不误弹小窗、接管/交还/停止协议与草稿发布/放弃', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t, { seedApprovals: false });
  const { channels } = await other('channel.list');
  const ch = channels[0];
  assert.ok(ch);

  const elementsById = new Map();
  let dockEl = null;
  let layerEl = null;
  const cmdCalls = [];

  function makeLiveNode(tag) {
    const classes = new Set();
    const attrs = new Map();
    const styles = new Map();
    const listeners = new Map();
    const children = [];
    const node = {
      tagName: tag.toUpperCase(),
      id: '',
      dataset: {},
      children,
      parentNode: null,
      isConnected: true,
      inert: false,
      disabled: false,
      textContent: '',
      _innerHTML: '',
      get firstChild() { return children[0] || null; },
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(c => classes.add(c)); },
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        contains: c => classes.has(c),
        toggle: (c, f) => { const on = f === undefined ? !classes.has(c) : Boolean(f); if (on) classes.add(c); else classes.delete(c); return on; },
      },
      style: {
        setProperty: (k, v) => { styles.set(k, String(v)); },
        removeProperty: k => { styles.delete(k); },
        getPropertyValue: k => styles.get(k) || '',
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k.startsWith('data-')) {
          const dk = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          node.dataset[dk] = String(v);
        }
      },
      getAttribute: k => attrs.get(k) ?? null,
      removeAttribute: k => { attrs.delete(k); },
      appendChild(c) {
        c.parentNode = node;
        c.isConnected = true;
        children.push(c);
        if (c.id) elementsById.set(c.id, c);
        return c;
      },
      insertBefore(c, r) {
        c.parentNode = node;
        c.isConnected = true;
        const i = children.indexOf(r);
        if (i >= 0) children.splice(i, 0, c);
        else children.push(c);
        if (c.id) elementsById.set(c.id, c);
        return c;
      },
      remove() {
        node.isConnected = false;
        if (node.parentNode) {
          const i = node.parentNode.children.indexOf(node);
          if (i >= 0) node.parentNode.children.splice(i, 1);
          node.parentNode = null;
        }
      },
      addEventListener(type, fn) {
        const l = listeners.get(type) || [];
        l.push(fn);
        listeners.set(type, l);
      },
      dispatch(type, ev = {}) {
        for (const fn of [...(listeners.get(type) || [])]) fn(ev);
      },
      getBoundingClientRect: () => ({ left: 360, top: 720, width: 520, height: 52 }),
      get innerHTML() { return node._innerHTML; },
      set innerHTML(html) {
        node._innerHTML = String(html);
        if (node.id === 'copilot-live-pill') {
          const mk = (t, a, v) => { const n = makeLiveNode(t); n.setAttribute(a, v); return n; };
          node._refs = {
            '[data-live-pill-grip]': mk('button', 'data-live-pill-grip', 'true'),
            '[data-pill-role="title"]': mk('span', 'data-pill-role', 'title'),
            '[data-pill-role="chip"]': mk('span', 'data-pill-role', 'chip'),
            '[data-pill-role="timer"]': mk('span', 'data-pill-role', 'timer'),
            '[data-pill-role="ticker"]': mk('div', 'data-pill-role', 'ticker'),
            '[data-pill-role="ticker-text"]': mk('span', 'data-pill-role', 'ticker-text'),
            '[data-pill-role="badge"]': mk('span', 'data-pill-role', 'badge'),
            '[data-pill-act="take-over"]': mk('button', 'data-pill-act', 'take-over'),
            '[data-pill-act="stop"]': mk('button', 'data-pill-act', 'stop'),
            '[data-pill-act="hand-back"]': mk('button', 'data-pill-act', 'hand-back'),
            '[data-pill-act="minimize"]': mk('button', 'data-pill-act', 'minimize'),
            '[data-pill-act="expand"]': mk('button', 'data-pill-act', 'expand'),
            '[data-pill-act="draft-publish"]': mk('button', 'data-pill-act', 'draft-publish'),
            '[data-pill-act="draft-discard"]': mk('button', 'data-pill-act', 'draft-discard'),
            'button[data-pill-act="dock"]': mk('button', 'data-pill-act', 'dock'),
          };
        } else if (node._innerHTML.includes('copilot-cursor-tag')) {
          node._tagEl = makeLiveNode('span');
          node._labelEl = makeLiveNode('span');
        }
      },
      querySelector(sel) {
        if (node._refs && sel in node._refs) return node._refs[sel];
        if (sel === '.copilot-cursor-tag') return node._tagEl || null;
        if (sel === '.copilot-cursor-label') return node._labelEl || null;
        return null;
      },
    };
    return node;
  }

  const b = boot(base, {
    hash: '#channel',
    makeElement(tag) {
      if (tag === 'aside') {
        const el = makeLiveNode('aside');
        el.querySelector = () => null;
        return el;
      }
      if (tag === 'div' || tag === 'span') return makeLiveNode(tag);
      return null;
    },
    bodyAppendChild(el) {
      if (el.id) elementsById.set(el.id, el);
      if (el.id === 'copilot-dock') dockEl = el;
      if (el.id === 'copilot-layer') layerEl = el;
    },
    intercept(name, response, args) {
      cmdCalls.push([name, args]);
      return response;
    },
  });
  const origGetById = b.win.document.getElementById;
  b.win.document.getElementById = id => elementsById.get(id) ?? origGetById(id);

  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(() => b.sockets.length > 0 && Boolean(dockEl), '登录并连接 WS');
  const ws = b.sockets.at(-1);
  ws.sent.splice(0);

  // 1. navigating / acting 不强弹 #copilot-dock，但激活氛围光与底部实时胶囊
  assert.match(dockEl.className, /\bis-minimized\b/, '初始态小窗保持最小化');
  b.push({ type: 'ui.presence', agent: `main.${ch.id}.local`, role: 'main', channel_id: ch.id, state: 'navigating', action: 'navigate', label: '正在切换页面…' });
  await b.until(() => elementsById.has('copilot-aura') && elementsById.has('copilot-live-pill'), '挂载氛围光与实时控制胶囊');
  const auraEl = elementsById.get('copilot-aura');
  const pillEl = elementsById.get('copilot-live-pill');
  assert.equal(auraEl.classList.contains('is-navigating'), true);
  assert.match(dockEl.className, /\bis-minimized\b/, 'navigating 不应强弹 #copilot-dock 遮挡工作区');

  b.push({ type: 'ui.presence', agent: `main.${ch.id}.local`, role: 'main', channel_id: ch.id, state: 'acting', action: 'click', label: '点击按钮' });
  assert.equal(auraEl.classList.contains('is-acting'), true);
  assert.match(dockEl.className, /\bis-minimized\b/, 'acting 同样不强弹 #copilot-dock');

  // 2. agent.activity 与 canvas.updated 驱动实时播报条（无 DOM 重建）
  const tickerNode = pillEl._refs['[data-pill-role="ticker-text"]'];
  b.push({ type: 'agent.activity', channel: ch.id, address: `w1.${ch.id}.local`, role: 'worker', kind: 'tool', summary: 'canvas.update', at: new Date().toISOString() });
  assert.match(tickerNode.textContent, /canvas\.update/);
  b.push({ type: 'canvas.updated', project: ch.project, channel: ch.id, canvas_id: 'cv-1', version: 3, action: 'updated', title: '销售总览', summary: '新增折线图', pinned: false });
  assert.equal(pillEl._refs['[data-pill-role="badge"]'].textContent, 'v3');
  assert.match(tickerNode.textContent, /销售总览/);
  assert.equal(pillEl._refs['[data-pill-role="ticker-text"]'], tickerNode, '播报条应原地更新不重建 DOM');

  // 3. 点击「接管」发 ui.control(owner:'user')，立即收起氛围光与光标并抑制后续 presence
  const clickPill = act => {
    const target = { dataset: { pillAct: act }, closest: s => (s === '[data-pill-act]' ? target : null) };
    pillEl.dispatch('click', { isTrusted: true, target });
  };
  clickPill('take-over');
  const takeMsg = ws.sent.map(s => JSON.parse(s)).find(m => m.type === 'ui.control' && m.owner === 'user');
  assert.ok(takeMsg, '点击接管应通过 WS 发送 ui.control(owner: user)');
  assert.equal(takeMsg.channel_id, ch.id);
  assert.equal(auraEl.classList.contains('is-taken-over'), true, '接管后氛围光立即收起');
  assert.equal(layerEl.children.filter(c => c.classList?.contains('copilot-cursor')).length, 0, '接管后立即清除活跃光标');

  b.push({ type: 'ui.presence', agent: `main.${ch.id}.local`, role: 'main', channel_id: ch.id, state: 'acting', label: '被抑制的操作' });
  assert.equal(layerEl.children.filter(c => c.classList?.contains('copilot-cursor')).length, 0, '接管期间应抑制新光标');
  assert.equal(auraEl.classList.contains('is-taken-over'), true, '接管期间氛围光保持关闭');

  // 4. 点击「交还」发 ui.control(owner:'agent') 并恢复正常 presence，且 confirming 仍自动展开 #copilot-dock
  clickPill('hand-back');
  const backMsg = ws.sent.map(s => JSON.parse(s)).find(m => m.type === 'ui.control' && m.owner === 'agent');
  assert.ok(backMsg, '点击交还应通过 WS 发送 ui.control(owner: agent)');
  b.push({ type: 'ui.presence', agent: `main.${ch.id}.local`, role: 'main', channel_id: ch.id, state: 'confirming', label: '请确认发布' });
  assert.equal(auraEl.classList.contains('is-confirming'), true);
  assert.doesNotMatch(dockEl.className, /\bis-minimized\b/, 'confirming 应自动展开 #copilot-dock 呈现确认卡');

  // 5. 服务端广播 ui.control.updated 跨标签同步接管与交还态
  b.push({ type: 'ui.control.updated', owner: 'user', session_id: 'other-tab', channel_id: ch.id, at: new Date().toISOString() });
  assert.equal(auraEl.classList.contains('is-taken-over'), true);
  assert.equal(pillEl.classList.contains('is-taken-over'), true);
  b.push({ type: 'ui.control.updated', owner: 'agent', session_id: 'other-tab', channel_id: ch.id, at: new Date().toISOString() });
  assert.equal(pillEl.classList.contains('is-taken-over'), false);

  // 6. 点击「停止」调用 agent.interrupt(mode: main) 并立即清场
  b.push({ type: 'ui.presence', agent: `main.${ch.id}.local`, role: 'main', channel_id: ch.id, state: 'generating', phase: 'generating', label: '生成布局' });
  assert.equal(auraEl.classList.contains('is-generating'), true);
  cmdCalls.length = 0;
  clickPill('stop');
  await b.until(() => cmdCalls.some(([n]) => n === 'agent.interrupt'), '点击停止调用 agent.interrupt');
  assert.deepEqual(cmdCalls.find(([n]) => n === 'agent.interrupt'), ['agent.interrupt', { channel: ch.id, mode: 'main' }]);
  assert.equal(auraEl.classList.contains('is-idle'), true, '点击停止应立即清除氛围光');
  assert.equal(layerEl.children.filter(c => c.classList?.contains('copilot-cursor')).length, 0);

  // 7. 草稿就绪自动变形为底部草稿操作条并可直接发布 / 放弃
  const draft1 = await other('ui.draft_save', { title: '极光蓝', summary: '第一版草稿', spec: { version: 1, theme: { accent: '#38bdf8' } } });
  b.push({ type: 'ui.version.updated', user_id: 'user:admin', state: draft1.state, draft_rev: draft1.draft.rev, updated_at: draft1.draft.updated_at });
  assert.equal(pillEl.classList.contains('is-draft'), true);
  assert.equal(pillEl._refs['[data-pill-act="draft-publish"]'].classList.contains('is-hidden'), false);
  assert.equal(pillEl._refs['[data-pill-act="draft-discard"]'].classList.contains('is-hidden'), false);
  cmdCalls.length = 0;
  clickPill('draft-discard');
  await b.until(() => cmdCalls.some(([n]) => n === 'ui.version_discard'), '草稿胶囊放弃按钮触发 ui.version_discard');

  const draft2 = await other('ui.draft_save', { title: '极光紫', summary: '第二版草稿', spec: { version: 1, theme: { accent: '#8b5cf6' } } });
  b.push({ type: 'ui.version.updated', user_id: 'user:admin', state: draft2.state, draft_rev: draft2.draft.rev, updated_at: draft2.draft.updated_at });
  assert.equal(pillEl.classList.contains('is-draft'), true);
  cmdCalls.length = 0;
  clickPill('draft-publish');
  await b.until(() => cmdCalls.some(([n]) => n === 'ui.version_publish'), '草稿胶囊发布按钮触发 ui.version_publish');
  assert.equal(pillEl.classList.contains('is-hidden'), true, '发布完成无草稿且无活跃 Agent 时胶囊自动隐藏');

  assert.deepEqual(b.problems, []);
});

test('常规设置单文件上传上限：环境变量同步、越界校验、实时保存生效并同步到前端附件校验', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t, { seedApprovals: false, extraEnv: { OCTOPUS_MAX_UPLOAD_MB: '64' } });
  const initialHealth = await other('system.health');
  assert.equal(initialHealth.max_upload_bytes, 64 * 1024 * 1024);

  const b = boot(base, { hash: '#general' });
  await b.until(/id="login-user"/, '登录页');
  b.fields['#login-pass'] = PASSWORD;
  b.act('login');
  await b.until(/id="sys-upload-limit"[^>]*value="64"/, '常规页展示环境变量指定的 64 MiB 上传上限');

  // 非法值拦截
  b.fields['#sys-upload-limit'] = '2000';
  b.act('sys-upload-save');
  await b.until(/请输入 1 到 1024 之间的整数/, '超范围值应显示校验错误');

  // 修改为 25 MiB 并保存，立即落库并同步前端上限
  b.fields['#sys-upload-limit'] = '25';
  b.act('sys-upload-save');
  await b.until(/id="sys-upload-limit"[^>]*value="25"/, '保存后展示新上限 25 MiB');
  const updatedHealth = await other('system.health');
  assert.equal(updatedHealth.max_upload_bytes, 25 * 1024 * 1024);

  // 切到频道页校验前端附件拦截已实时生效为 25 MiB
  const { channels } = await other('channel.list');
  const ch = channels.find(c => c.project === 'acme-web');
  b.act('open', { id: ch.id });
  await b.until(/id="composer"/, '切入频道页');
  let capturedOpts = null;
  const origShot = b.win.OCTO_CAPTURE.screenshot;
  b.win.OCTO_CAPTURE.screenshot = opts => { capturedOpts = opts; };
  b.act('run-shot');
  assert.equal(capturedOpts?.maxBytes, 25 * 1024 * 1024);
  capturedOpts.onFile({ name: 'over25.bin', size: 25 * 1024 * 1024 + 1, type: 'application/octet-stream' });
  assert.match(b.html(), /role="alert">单个附件不能超过 25 MiB</);
  b.win.OCTO_CAPTURE.screenshot = origShot;
  assert.deepEqual(b.problems, []);
});

test('全局用户、多人群聊与统一预授权/审批端到端烟测', { timeout: 60000 }, async t => {
  const { base, other } = await startDaemon(t, { seedApprovals: false });

  // 1. owner 登录 -> 进入「设置 · 用户」开通普通成员 alice 并预授权 fetch *:read
  const ownerCmds = [];
  const ownerUi = boot(base, {
    hash: '#users',
    intercept(name, response, args) {
      if (name) ownerCmds.push([name, args, response.status]);
      return response;
    },
  });
  await ownerUi.until(/id="login-user"/, 'owner 登录页');
  ownerUi.fields['#login-pass'] = PASSWORD;
  ownerUi.act('login');
  await ownerUi.until(/id="user-add-btn"[^>]*>开通账号<\/button>/, 'owner 进入用户页');
  assert.match(ownerUi.html(), /id="setting-tab-users"[^>]*aria-current="page"/);

  ownerUi.act('user-add');
  await ownerUi.until(/id="f-uAccount"/, '开通账号弹窗');
  ownerUi.input({ field: 'uAccount' }, 'alice');
  ownerUi.input({ field: 'uDisplayName' }, '爱丽丝');
  ownerUi.input({ field: 'uPassword' }, 'alice-pass-123');
  ownerUi.act('ucpg-toggle');
  await ownerUi.until(/id="ucpg-app-fetch"[^>]*data-pg-app="fetch"/, '展开自定义单项权限');
  assert.match(ownerUi.html(), /id="ucpg-preset-approval"[^>]*aria-checked="true"/);
  assert.doesNotMatch(ownerUi.html(), /未授权|自选命令|特殊能力/);
  ownerUi.inputId('ucpg-app-fetch', 'read', { pgSelect: 'ucpg', pgApp: 'fetch' });
  ownerUi.act('user-create-ok');
  await ownerUi.until(/data-user-id="alice"[^]*爱丽丝[^]*@alice[^]*1 条授权/, 'alice 创建成功并带 1 条预授权');

  // 2. owner 打开 acme-web 默认频道设置 -> 成员页签添加 alice -> 进入 alice 项目权限子视图授权并撤销 -> 全员已在频道时仍可进入新建账号子视图并添加
  const { channels } = await other('channel.list');
  const acmeCh = channels.find(c => c.project === 'acme-web');
  ownerUi.act('open', { id: acmeCh.id });
  await ownerUi.until(/id="composer"/, 'owner 打开 acme-web 频道');
  ownerUi.act('run-model', { cid: acmeCh.id, tab: 'members' });
  await ownerUi.until(/id="cs-member-pick"[^]*爱丽丝/, '频道设置成员页签加载候选成员');
  assert.doesNotMatch(ownerUi.html(), /id="cs-trigger-mode"|触发模式/);
  assert.match(ownerUi.html(), /<h3 class="sub-h">当前成员<\/h3>/);
  assert.match(ownerUi.html(), /<h3 class="sub-h">添加成员<\/h3>/);
  assert.match(ownerUi.html(), /id="cs-member-new"[^>]*>\+ 新建账号<\/button>/);
  assert.match(ownerUi.html(), /data-act="modal-close"[^>]*>关闭<\/button>/);
  assert.doesNotMatch(ownerUi.html(), /data-act="cs-save"/);
  ownerUi.act('cs-member-add');
  await ownerUi.until(/data-act="cs-member-remove" data-uid="alice"/, 'alice 已加入频道');
  // 进入 alice 项目权限子视图（方案 A 单一真源）：授予 channel.create（本项目）保存并自动返回成员列表
  ownerUi.act('cs-member-grants', { uid: 'alice' });
  await ownerUi.until(/id="csmgpg-preset-approval"[^>]*aria-checked="true"/, '进入 alice 项目权限子视图');
  assert.doesNotMatch(ownerUi.html(), /当前已生效的本项目授权|新增 \/ 调整本项目预授权|<code[^>]*>channel\.create<\/code>|└/);
  ownerUi.act('csmgpg-toggle');
  await ownerUi.until(/id="csmgpg-special-channel-create"/, '展开项目权限微调区');
  ownerUi.inputId('csmgpg-special-channel-create', 'on', { pgSelect: 'csmgpg', pgSpecial: 'channel.create' });
  ownerUi.act('cs-grant-save');
  await ownerUi.until(/class="tag pg-member-tag">自定义<\/span>/, '保存权限后返回成员列表并展示权限标签');
  // 此时所有已有账号均在频道内（candidates=0），仍展示「暂无其他已有账号」与「+ 新建账号并添加」
  await ownerUi.until(/暂无其他已有账号[^]*id="cs-member-new"[^>]*>\+ 新建账号并添加<\/button>/, '无候选已有账号时仍可新建账号并添加');
  ownerUi.act('cs-member-new');
  await ownerUi.until(/id="f-qcAccount"/, '进入新建账号并添加子视图');
  ownerUi.input({ field: 'qcAccount' }, 'bob');
  ownerUi.input({ field: 'qcDisplayName' }, '鲍勃');
  ownerUi.input({ field: 'qcPassword' }, 'bob-pass-123');
  ownerUi.act('cs-qc-submit');
  await ownerUi.until(/data-act="cs-member-remove" data-uid="bob"/, 'bob 新建并立即加入频道');
  ownerUi.act('cs-member-remove', { uid: 'bob' });
  await ownerUi.until(/^(?![^]*data-uid="bob")/, '移除临时成员 bob 以保持后续 2 人群聊断言');
  ownerUi.act('modal-close');
  // 后端 trigger_mode 保留（默认 normal；服务端切 muted 时界面仍展示静音提示，恢复 normal 后不显示群聊提示条且无固定 @机器人 按钮）
  const mutedCh = await other('channel.update', { id: acmeCh.id, trigger_mode: 'muted' });
  ownerUi.push({ type: 'channel.updated', channel: mutedCh });
  await ownerUi.until(/助手已静音（人工接管中）/, '频道切换静音并显示提示');
  const normalCh = await other('channel.update', { id: acmeCh.id, trigger_mode: 'normal' });
  ownerUi.push({ type: 'channel.updated', channel: normalCh });
  await ownerUi.until(/^(?![^]*助手已静音（人工接管中）)/, '恢复正常群聊模式');
  assert.doesNotMatch(ownerUi.html(), /composer-group-bar|直接发送仅成员可见|composer-mention|data-act="mention-bot"/, '正常群聊不显示提示行且已移除固定 @机器人 按钮');
  assert.doesNotMatch(ownerUi.html(), /class="ch-badge"[^>]*>\d+人<\/span>/, '侧栏频道不再显示人数胶囊');
  assert.match(ownerUi.html(), new RegExp(`data-id="${acmeCh.id}"[^>]*>\\s*<span class="hash is-shared" role="img" aria-label="多人频道（2人）" title="多人频道（2人）">#<\\/span>`), '多人频道侧栏前缀显示 #');

  // 右侧抽屉「成员」页签：多人频道排首位并展示机器人/成员/管理按钮；单人频道不渲染成员页签并回退状态
  ownerUi.act('panel');
  await ownerUi.until(/id="activity-tab-members"[^>]*data-pl>成员<\/button>[^]*id="activity-tab-status"/, '多人频道右侧抽屉首位显示成员页签');
  ownerUi.act('activity-tab', { tab: 'members' });
  await ownerUi.until(/<h3 class="group-h">成员（2）<\/h3>[^]*data-act="run-model" data-cid="[^"]+" data-tab="members">管理<\/button>[^]*class="member-row is-bot"[^]*assets\/logo-small\.png[^]*translate="no">Bot<\/span>[^]*助手[^]*Admin[^]*所有者[^]*我[^]*爱丽丝[^]*@alice/, 'owner 抽屉成员页签展示 Bot、成员与管理按钮');
  ownerUi.act('panel');

  // 单人频道 billing：无成员页签，发消息时 owner 自己的气泡也展示发送者名称
  const billingCh = channels.find(c => c.project === 'billing');
  await other('channel.post', { channel: billingCh.id, body: '单人频道自发消息' });
  ownerUi.act('open', { id: billingCh.id });
  await ownerUi.until(/class="msg me"[^]*class="msg-sender"[^>]*>Admin<\/strong>[^]*单人频道自发消息/, '单人频道自己消息同样显示发送者名称');
  assert.doesNotMatch(ownerUi.html(), /class="ch-badge"[^>]*>\d+人<\/span>/, '单人频道侧栏不显示人数胶囊');
  assert.match(ownerUi.html(), new RegExp(`data-id="${billingCh.id}"[^>]*>\\s*<span class="hash is-private" role="img" aria-label="单人频道" title="单人频道"><svg\\b`), '单人频道侧栏前缀显示锁图标');
  ownerUi.act('panel');
  await ownerUi.until(/id="activity-tab-status"[^>]*aria-selected="true"/, '单人频道抽屉默认状态页签');
  assert.doesNotMatch(ownerUi.html(), /id="activity-tab-members"/, '单人频道不显示成员页签');
  ownerUi.act('panel');
  ownerUi.act('open', { id: acmeCh.id });
  await ownerUi.until(/id="composer" data-cid="[^"]*"/, '切回 acme-web 多人频道');

  // owner 在群里先发一条消息，供 alice 视角验证 .msg.other，同时注入一条机器人回复验证左侧 logo 头像且无文字名
  const welcomePost = await other('channel.post', { channel: acmeCh.id, body: '欢迎加入群聊' });
  const botMsgId = Math.max(1, welcomePost.id - 1);

  // 3. 普通成员 alice 登录 -> 验证受限设置导航、账号卡片、我的授权、仅见已加入频道、抽屉成员页签、多人气泡与实时 @ 提及补全浮层
  const sentPosts = [];
  const mentionPopEl = {
    hidden: true,
    innerHTML: '',
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const composerMock = {
    id: 'composer',
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    dataset: { cid: acmeCh.id },
    attrs: {},
    style: { height: '' },
    scrollHeight: 34,
    focus() {},
    setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; },
    setAttribute(k, v) { this.attrs[k] = v; },
    removeAttribute(k) { delete this.attrs[k]; },
    closest: sel => (sel === '.composer-box' ? {} : null),
  };
  const memberUi = boot(base, {
    querySelector(sel) {
      if (sel === '#mention-pop') return mentionPopEl;
      if (sel === '#composer') return composerMock;
      return null;
    },
    intercept(name, response, args) {
      if (name === 'channel.post') sentPosts.push(args);
      return response;
    },
  });
  await memberUi.until(/id="login-user"/, 'member 登录页');
  memberUi.fields['#login-user'] = 'alice';
  memberUi.fields['#login-pass'] = 'alice-pass-123';
  memberUi.act('login');
  await memberUi.until(/id="composer"/, 'member 进入默认已加入频道');
  assert.doesNotMatch(memberUi.html(), /composer-mention|data-act="mention-bot"/, 'member 视图同样无固定 @机器人 按钮');
  // 仅见已加入的 acme-web，看不到 billing 或 octopus
  assert.doesNotMatch(memberUi.html(), /translate="no">billing<|translate="no">octopus</);
  // 多人时间线：admin 消息渲染为 .msg.other + 左侧首字母头像 + 所有者标签；机器人回复渲染 .msg.bot + logo 头像且无 msg-sender
  await memberUi.until(/class="msg other"[^]*class="msg-other-av"[^>]*>A<\/span>[^]*class="msg-sender"[^>]*>Admin<\/strong><span class="tag msg-role">所有者<\/span>[^]*欢迎加入群聊/, 'member 看到 admin 消息为左侧带首字母头像的 other 气泡');
  memberUi.push({
    type: 'message',
    message: { id: botMsgId, project: 'acme-web', channel: acmeCh.id, from: `main.${acmeCh.id}.local`, to: 'channel', kind: 'message', hops: 0, body: '机器人已就位', origin: 'main', created_at: new Date().toISOString() },
  });
  await memberUi.until(new RegExp(`class="msg bot" data-mark="${botMsgId}"[^>]*><span class="msg-bot-av"[^>]*><img src="assets\\/logo-small\\.png"[^]*机器人已就位`), '机器人消息渲染左侧章鱼头像');
  const botMsgChunk = memberUi.html().match(new RegExp(`<div class="msg bot" data-mark="${botMsgId}"[^>]*>[\\s\\S]*?机器人已就位[\\s\\S]*?<\\/div><\\/div><\\/div>`))?.[0] ?? '';
  assert.ok(botMsgChunk.includes('机器人已就位'), '定位机器人消息块');
  assert.doesNotMatch(botMsgChunk, /msg-sender/, '机器人消息不渲染文字名称');
  assert.doesNotMatch(memberUi.html(), /composer-group-bar|直接发送仅成员可见/, 'member 正常群聊同样不显示提示行');

  // member 打开抽屉成员页签：看到机器人与成员列表，看不到「管理」按钮，且「我」标签落在爱丽丝身上
  memberUi.act('panel');
  memberUi.act('activity-tab', { tab: 'members' });
  await memberUi.until(/<h3 class="group-h">成员（2）<\/h3>[^]*爱丽丝<\/span><span class="tag">我<\/span>/, 'member 抽屉成员页签渲染正确');
  assert.doesNotMatch(memberUi.html(), /data-act="run-model"[^>]*>管理<\/button>/, '非 owner 不显示管理按钮');

  // 实时 @ 提及补全浮层：邮箱不触发；输入 @ 命令式打开（不整页重绘），顺序为 所有人 (1) -> 机器人 -> Admin
  const typeComposer = (val, caret = val.length) => {
    composerMock.value = val;
    composerMock.selectionStart = caret;
    composerMock.selectionEnd = caret;
    memberUi.root.on.input({ target: composerMock, isComposing: false });
  };
  typeComposer('foo@gmail.com');
  assert.equal(mentionPopEl.hidden, true, '无匹配成员的邮箱 foo@gmail.com 不显示 @ 浮层');
  const htmlBeforeAt = memberUi.html();
  typeComposer('能挂定时器不，@');
  assert.equal(memberUi.html(), htmlBeforeAt, '句中标点后输入 @ 仅命令式更新浮层，不触发整页 render');
  assert.equal(mentionPopEl.hidden, false, '句中标点后输入 @ 打开提及补全浮层');
  assert.match(mentionPopEl.innerHTML, /data-mention-idx="0"[^]*class="mention-all-av"[^>]*>@<\/span>[^]*所有人 \(1\)[^]*data-mention-idx="1"[^]*assets\/logo-small\.png[^]*translate="no">Bot<\/span>[^]*data-mention-idx="2"[^]*Admin[^]*@admin[^]*所有者/);
  assert.doesNotMatch(mentionPopEl.innerHTML, /@alice/, '提及浮层排除当前用户自身');

  // 选中 Bot 插入 @Bot 并保留前面的中文与逗号
  memberUi.root.on.keydown({ target: composerMock, key: 'ArrowDown', preventDefault() {} });
  memberUi.root.on.keydown({ target: composerMock, key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.equal(composerMock.value, '能挂定时器不，@Bot ', '句中选中 Bot 只替换 @ 片段并保留前缀');
  assert.equal(mentionPopEl.hidden, true);

  typeComposer('@');
  assert.equal(mentionPopEl.hidden, false, '句首输入 @ 打开提及补全浮层');

  // 输入 @机 仍能检索命中 Bot
  typeComposer('@机');
  assert.equal(mentionPopEl.hidden, false, '输入 @机 仍可检索命中 Bot');
  assert.match(mentionPopEl.innerHTML, /data-mention-idx="0"[^]*translate="no">Bot<\/span>/);

  // Escape 只关浮层，不关右侧抽屉
  let escPrevented = false;
  memberUi.root.on.keydown({ target: composerMock, key: 'Escape', preventDefault() { escPrevented = true; }, stopPropagation() {} });
  assert.equal(escPrevented, true);
  assert.equal(mentionPopEl.hidden, true, 'Escape 关闭提及浮层');
  assert.match(memberUi.html(), /id="activity-body"/, 'Escape 关闭浮层时不应关闭右侧抽屉');

  // 重新输入 @，按 ArrowDown 选到「Bot」再按 Enter 插入 @Bot （不提交消息）
  typeComposer('@');
  assert.equal(mentionPopEl.hidden, false);
  memberUi.root.on.keydown({ target: composerMock, key: 'ArrowDown', preventDefault() {} });
  let enterPrevented = false;
  memberUi.root.on.keydown({ target: composerMock, key: 'Enter', preventDefault() { enterPrevented = true; } });
  assert.equal(enterPrevented, true);
  assert.equal(composerMock.value, '@Bot ');
  assert.equal(composerMock.selectionStart, '@Bot '.length);
  assert.equal(mentionPopEl.hidden, true);
  assert.equal(sentPosts.length, 0, '选定 @ 补全项不应直接发送消息');

  // 发送 @所有人 广播消息：mentions 仅含 ['all']，不含 'main'
  typeComposer('@');
  memberUi.root.on.keydown({ target: composerMock, key: 'Enter', preventDefault() {} });
  assert.equal(composerMock.value, '@所有人 ');
  typeComposer('@所有人 同步一下进展');
  memberUi.act('send');
  await memberUi.until(/class="msg me"[^]*class="msg-sender"[^>]*>爱丽丝<\/strong>[^]*@所有人 同步一下进展/, 'member 自己的消息在右侧显示爱丽丝');
  assert.deepEqual(sentPosts.at(-1)?.mentions, ['all']);

  // 发送 @Bot @Admin 组合提及：mentions 同时包含 ['main', 'admin']
  typeComposer('@Bot @Admin 帮我看下进展');
  memberUi.act('send');
  await memberUi.until(/class="msg me"[^]*@Bot @Admin 帮我看下进展/, '组合提及消息发送成功');
  assert.deepEqual(sentPosts.at(-1)?.mentions, ['main', 'admin']);
  memberUi.act('panel');

  // member 打开设置页：仅见「常规」，不显示 owner 专属页签与上传上限，显示「我的授权」与真实显示名
  memberUi.act('go', { view: 'settings', set: 'general' });
  await memberUi.until(/id="my-grants-card"[^]*我的授权/, 'member 常规页显示我的授权卡片');
  assert.match(memberUi.html(), /translate="no">爱丽丝<\/span> <code class="muted small" translate="no">@alice<\/code> <span class="tag">成员<\/span>/);
  assert.doesNotMatch(memberUi.html(), /id="setting-tab-(users|projects|providers|roles|apps|connectors|credentials|tokens)"|id="sys-upload-limit"/);

  // 4. member 无建项目权限时点新建项目 -> 弹出按需申请弹窗 -> 提交 approval.request_grant -> 显示确认横幅
  memberUi.act('newproj');
  await memberUi.until(/id="m-title">申请创建项目<\/h2>/, '无建项目权限弹出按需申请弹窗');
  memberUi.input({ field: 'grantReason' }, '需要建立新协作项目');
  memberUi.act('request-grant-ok');
  await memberUi.until(/已提交申请，等待所有者审批/, '提交按需申请后显示确认提示');

  // member 查看待审批页：待审批卡片只读，无审批/拒绝按钮
  memberUi.act('go', { view: 'approvals' });
  await memberUi.until(/等待所有者审批/, 'member 审批卡片为只读状态');
  assert.doesNotMatch(memberUi.html(), /data-act="appr-(once|grant-user|grant-channel|deny)"/);

  // 5. owner 打开待审批页 -> 看到爱丽丝的申请与「允许该成员」（无「仅这次」）-> 批准 -> 在规则页看到并撤销
  ownerUi.act('go', { view: 'approvals' });
  await ownerUi.until(/爱丽丝 申请创建项目权限/, 'owner 看到爱丽丝的建项目申请');
  assert.match(ownerUi.html(), /需要建立新协作项目/);
  assert.match(ownerUi.html(), /data-act="appr-grant-user"[^>]*>允许该成员<\/button>/);
  assert.doesNotMatch(ownerUi.html(), /data-act="appr-once"/);
  const reqIdMatch = /data-act="appr-grant-user" data-id="(\d+)"/.exec(ownerUi.html());
  assert.ok(reqIdMatch, '找到申请 ID');
  ownerUi.act('appr-grant-user', { id: reqIdMatch[1] });
  await ownerUi.until(/刚处理的[^]*已始终同意/, 'owner 批准并移入刚处理的列表');
  ownerUi.act('appr-sel', { id: reqIdMatch[1] });
  await ownerUi.until(/已授予对应权限[^]*处理人：/, '详情卡展示已授予对应权限与处理人');
  ownerUi.act('appr-tab', { v: 'rules' });
  await ownerUi.until(/<span class="r-cmd"><span>创建项目<\/span><\/span>[^]*用户：<\/span><span translate="no">爱丽丝<\/span>/, '规则列表展示可读指令名与用户归属');
  assert.doesNotMatch(ownerUi.html(), /最近使用 还没用过/);
  const ruleIdMatch = /id="rule-revoke-(\d+)"/.exec(ownerUi.html());
  assert.ok(ruleIdMatch, '找到规则撤销按钮');
  ownerUi.act('rule-revoke', { id: ruleIdMatch[1] });
  ownerUi.act('rule-revoke-ok', { id: ruleIdMatch[1] });
  await ownerUi.until(() => !ownerUi.html().includes(`id="rule-revoke-${ruleIdMatch[1]}"`), 'owner 成功撤销规则');

  // 6. 再次提交申请并由 owner 带理由拒绝
  memberUi.act('newproj');
  await memberUi.until(/id="m-title">申请创建项目<\/h2>/, '再次弹出申请弹窗');
  memberUi.act('request-grant-ok');
  await memberUi.until(/^(?![^]*id="m-title")[^]*已提交申请，等待所有者审批/, '提交第二条申请');
  ownerUi.act('go', { view: 'approvals', tab: 'pending' });
  await ownerUi.until(() => {
    const ids = [...ownerUi.html().matchAll(/id="appr-i-(\d+)"/g)].map(m => m[1]);
    return ids.some(id => id !== reqIdMatch[1]);
  }, 'owner 收到第二条申请');
  const denyId = [...ownerUi.html().matchAll(/id="appr-i-(\d+)"/g)].map(m => m[1]).find(id => id !== reqIdMatch[1]);
  ownerUi.act('appr-sel', { id: denyId });
  await ownerUi.until(new RegExp(`data-act="appr-deny" data-id="${denyId}"`), '选中第二条待审批请求');
  ownerUi.act('appr-deny', { id: denyId });
  ownerUi.input({ deny: denyId }, '暂不需要新建项目');
  ownerUi.act('deny-ok', { id: denyId });
  await ownerUi.until(new RegExp(`id="appr-i-${denyId}"[^]*已拒绝`), 'owner 拒绝并移入刚处理的列表');
  ownerUi.act('appr-sel', { id: denyId });
  await ownerUi.until(/拒绝原因[^]*暂不需要新建项目/, '详情卡展示拒绝原因');

  assert.deepEqual(ownerUi.problems, []);
  assert.deepEqual(memberUi.problems, []);
});

test('Batch B 端到端回归：预授权过滤、退登清 hash、member 路由拦截、实时解锁新建项目零 app.list 与移出频道防复活', { timeout: 60000 }, async t => {
  const { base, other } = await startDaemon(t, { seedApprovals: false });

  // 准备：开通 alice，拉入 acme-web 与 billing 两个项目的默认频道
  await other('user.create', { account: 'alice', display_name: '爱丽丝', role: 'member', password: 'alice-pass-123' });
  const { channels } = await other('channel.list');
  const acmeCh = channels.find(c => c.project === 'acme-web');
  const billingCh = channels.find(c => c.project === 'billing');
  await other('channel.member_add', { channel: acmeCh.id, user_id: 'alice' });
  await other('channel.member_add', { channel: billingCh.id, user_id: 'alice' });

  // 1. owner 在 #users 检查真实 app.list 预授权选择器排除 daemon / schedules，随后在 #project-settings 登出确认 hash 清空
  const ownerUi = boot(base, { hash: '#users' });
  await ownerUi.until(/id="login-user"/, 'owner 登录页');
  ownerUi.fields['#login-pass'] = PASSWORD;
  ownerUi.act('login');
  await ownerUi.until(/id="user-add-btn"/, 'owner 进入用户页');
  ownerUi.act('user-add');
  await ownerUi.until(/id="ucpg-toggle"/, '开通账号弹窗');
  ownerUi.act('ucpg-toggle');
  await ownerUi.until(/id="ucpg-app-fetch"[^>]*data-pg-app="fetch"/, '预授权列表加载真实 app.list');
  assert.match(ownerUi.html(), /id="ucpg-app-shell"[^>]*><option value="off" selected>需审批<\/option><option value="all"\s*>全部<\/option><\/select>/, '真实 app.list 下 shell 为纯写应用');
  assert.match(ownerUi.html(), /id="ucpg-app-fs"[^>]*><option value="off" selected>需审批<\/option><option value="read"\s*>仅查看<\/option><option value="all"\s*>全部<\/option><\/select>/, '真实 app.list 下 fs 支持三态');
  assert.match(ownerUi.html(), /data-pg-app="schedules"/, '预授权选择器应包含定时任务');
  assert.match(ownerUi.html(), /data-pg-app="desktop"/, '预授权选择器应包含工作区环境');
  assert.match(ownerUi.html(), /data-pg-app="event"/, '预授权选择器应包含项目事件');
  assert.match(ownerUi.html(), /data-pg-app="log"/, '预授权选择器应包含运行日志');
  assert.match(ownerUi.html(), /data-pg-app="peer"/, '预授权选择器应包含跨节点委托');
  assert.match(ownerUi.html(), /data-pg-app="browsers"/, '预授权选择器应包含宿主机浏览器');
  assert.doesNotMatch(ownerUi.html(), /data-pg-app="(daemon|credential|user|rule|approval|system|account|provider|token|role)"/, '真实 app.list 预授权选择器必须排除系统/凭据/账号管理应用');
  ownerUi.act('modal-close');
  ownerUi.hash('#project-settings/acme-web');
  await ownerUi.until(/data-act="ps-tab"/, 'owner 进入项目设置');
  assert.match(ownerUi.location.hash, /^#project-settings\//);
  ownerUi.act('logout');
  await ownerUi.until(/id="login-user"/, 'owner 登出回到登录页');
  assert.equal(ownerUi.location.hash, '', '登出必须清空 location.hash');

  // 2. member 访问 #project-settings 仅落入只读项目技能页（零 owner-only 调用）；访问 #browsers、#apps/browser 重定向回可见频道，且侧栏隐藏计划与频道固定按钮
  const memberCmds = [];
  const memberUi = boot(base, {
    hash: '#project-settings/acme-web',
    intercept(name, response, args) {
      if (name) memberCmds.push([name, args, response.status]);
      return response;
    },
  });
  await memberUi.until(/id="login-user"/, 'member 登录页');
  memberUi.fields['#login-user'] = 'alice';
  memberUi.fields['#login-pass'] = 'alice-pass-123';
  memberUi.act('login');
  await memberUi.until(/acme-web<\/span> · 技能/, 'member 进入只读项目技能页');
  assert.equal(memberUi.location.hash, '#project-settings/acme-web/skill');
  assert.doesNotMatch(memberUi.html(), /data-act="ps-skill-toggle"/, '普通成员项目技能页只读，无启用开关');
  assert.doesNotMatch(memberUi.html(), /data-ai-id="nav\.schedules"|class="icon ch-pin-btn"/, '普通成员侧栏隐藏计划入口与固定频道按钮');
  assert.equal(memberCmds.some(([n]) => n === 'project.skills_list'), true, 'member 项目技能页应调用 project.skills_list');
  assert.equal(memberCmds.some(([n]) => n === 'skill.list' || n === 'app.list' || n === 'resource.list'), false, 'member 项目技能页不得触发任何 owner-only 查询');
  memberUi.hash('#browsers');
  await memberUi.until(/id="composer"/, 'member 访问 #browsers 被拦截回频道');
  memberUi.hash('#apps/browser');
  await memberUi.until(/id="composer"/, 'member 访问 #apps/browser 被拦截回频道');
  assert.equal(memberCmds.some(([n]) => n === 'app.list'), false, 'member 路由拦截期间不得触发 app.list');

  // 3. member 申请 project.create -> owner 批准 -> WS approval 推送即时解锁 #newproj-btn，且打开新建项目零 app.list 调用
  await memberUi.until(() => memberUi.socket(), 'member WS 连接');
  memberUi.socket().onopen();
  await memberUi.quiet();
  memberUi.act('newproj');
  await memberUi.until(/id="m-title">申请创建项目<\/h2>/, '未授权时弹出申请创建项目');
  memberUi.act('request-grant-ok');
  await memberUi.until(/已提交申请，等待所有者审批/, '提交建项目申请');
  const { approvals } = await other('approval.list');
  const req = approvals.find(a => a.cmd === 'project.create' && a.requested_by === 'alice');
  assert.ok(req, 'approval.list 包含 alice 的 project.create 申请');
  assert.equal(req.requested_by_role, 'member', 'approval.list 必须返回 requested_by_role');
  await other('approval.decide', { id: req.id, decision: 'all' });
  memberUi.push({ type: 'approval', approval: { id: req.id, state: 'approved', project: null, channel: null } });
  await memberUi.until(() => memberCmds.filter(([n]) => n === 'rule.list').length >= 2 && memberCmds.filter(([n]) => n === 'user.me').length >= 2, 'approvalFrame 刷新规则与 user.me');
  await memberUi.quiet();
  memberUi.act('newproj');
  await memberUi.until(/id="m-title">新建项目<\/h2>/, '审批通过后实时解锁新建项目弹窗');
  assert.equal(memberCmds.some(([n]) => n === 'app.list'), false, '获批 member 打开新建项目不得调用 ownerOnly 的 app.list');
  memberUi.act('modal-close');

  // 4. member 在 acme-web 频道被移出后立即回退到剩余可见的 billing 频道（非 octopus），且后续 channel.updated 不复活已移出频道
  memberUi.act('open', { id: acmeCh.id });
  await memberUi.until(() => memberUi.location.hash === `#channel/${encodeURIComponent(acmeCh.id)}`, 'member 切到 acme-web 频道');
  await other('channel.member_remove', { channel: acmeCh.id, user_id: 'alice' });
  memberUi.push({ type: 'channel.members_updated', channel: acmeCh.id, member_count: 1, members: [{ user_id: 'admin' }] });
  await memberUi.until(() => memberUi.location.hash === `#channel/${encodeURIComponent(billingCh.id)}`, '被移出频道后自动回退到剩余可见频道 billing');
  assert.doesNotMatch(memberUi.html(), /translate="no">acme-web</, '已移出频道所属项目不再显示');
  memberUi.push({ type: 'channel.updated', channel: { id: acmeCh.id, project: 'acme-web', name: acmeCh.name, member_count: 1 } });
  await memberUi.quiet();
  assert.equal(memberUi.location.hash, `#channel/${encodeURIComponent(billingCh.id)}`, 'channel.updated 不得复活已移出频道');
  assert.doesNotMatch(memberUi.html(), new RegExp(`data-act="open" data-id="${acmeCh.id}"`), '侧栏不得复活已移出频道');

  assert.deepEqual(ownerUi.problems, []);
  assert.deepEqual(memberUi.problems, []);
});

test('消息撤回与重新编辑端到端烟测：自撤回/重新编辑/防重复/追加草稿/附件恢复/owner代撤与WS同步', { timeout: 30000 }, async t => {
  const { base, other } = await startDaemon(t, { seedApprovals: false });
  const { channels } = await other('channel.list');
  const ch = channels.find(c => c.project === 'acme-web');
  await other('user.create', { account: 'alice', display_name: '爱丽丝', password: 'alice-pass-123', role: 'member' });
  await other('channel.member_add', { channel: ch.id, user_id: 'alice' });

  const aliceCmds = [];
  const aliceUi = boot(base, {
    intercept(name, response, args) {
      if (name) aliceCmds.push([name, args, response.status]);
      return response;
    },
  });
  await aliceUi.until(/id="login-user"/, 'alice 登录页');
  aliceUi.fields['#login-user'] = 'alice';
  aliceUi.fields['#login-pass'] = 'alice-pass-123';
  aliceUi.act('login');
  await aliceUi.until(new RegExp(`id="composer" data-cid="${ch.id}"`), 'alice 进入多人频道');
  await aliceUi.until(() => aliceUi.socket(), 'alice WS 就绪');
  aliceUi.socket().onopen();

  // 1. alice 发送带附件消息 -> 悬停图标操作条只显示回复和更多图标，点击 ... 展开复制/回复/撤回菜单（不含转发）
  const sampleFile = new File(['hello-recall'], 'note.txt', { type: 'text/plain' });
  aliceUi.root.on.change({ target: { id: 'attachment-picker', files: [sampleFile] } });
  await aliceUi.until(/class="attachment-draft"[^]*note\.txt[^]*data-act="send">/, 'alice 上传附件草稿完成');
  aliceUi.fields['#composer'] = '发错群的测试内容';
  aliceUi.act('send');
  await aliceUi.until(/<div class="bubble"><div class="md" translate="no"><p>发错群的测试内容<\/p><\/div>/, 'alice 消息上屏');
  assert.doesNotMatch(aliceUi.html(), /class="msg-recall-btn"/, '不再在时间旁渲染文字版撤回按钮');
  const aliceMoreMatch = aliceUi.html().match(/data-act="msg-menu" data-id="(\d+)" data-cid="([^"]+)"/);
  assert.ok(aliceMoreMatch, 'alice 自己的消息应显示 ... 更多图标按钮');
  const [, msgId, msgCid] = aliceMoreMatch;
  assert.equal(msgCid, ch.id);
  assert.match(aliceUi.html(), new RegExp(`data-act="reply-msg" data-id="${msgId}" data-cid="${ch.id}" aria-label="回复"`), '悬停条包含纯图标回复按钮');
  assert.doesNotMatch(aliceUi.html(), /id="msg-menu"/, '未点击 ... 时不渲染浮层菜单');

  // 点击 ... 展开菜单：包含复制、回复、撤回，且不含转发
  aliceUi.act('msg-menu', { id: msgId, cid: msgCid });
  assert.match(aliceUi.html(), /id="msg-menu"[^>]*role="menu"/, '点击 ... 展开消息浮层菜单');
  assert.match(aliceUi.html(), new RegExp(`data-act="copy-msg" data-id="${msgId}"[^>]*>.*<span>复制<\/span>`), '菜单包含复制');
  assert.match(aliceUi.html(), new RegExp(`data-act="reply-msg" data-id="${msgId}"[^>]*>.*<span>回复<\/span>`), '菜单包含回复');
  assert.match(aliceUi.html(), new RegExp(`data-act="recall-msg" data-id="${msgId}"[^>]*>.*<span>撤回<\/span>`), '菜单包含撤回');
  assert.doesNotMatch(aliceUi.html(), /转发/, '菜单不包含转发');

  // 点击复制 -> 写入剪贴板并展示「已复制」提示，同时关闭菜单
  aliceUi.act('copy-msg', { id: msgId, cid: msgCid });
  await aliceUi.until(/class="toast-banner"[^>]*><span>已复制<\/span>/, '复制成功提示');
  assert.equal(aliceUi.copied.at(-1), '发错群的测试内容', '复制写入消息纯文本');
  assert.doesNotMatch(aliceUi.html(), /id="msg-menu"/, '执行复制后关闭菜单');
  aliceUi.act('toast-dismiss');

  // 再次打开菜单并点击撤回 -> 渲染「你撤回了一条消息」+「重新编辑」
  aliceUi.act('msg-menu', { id: msgId, cid: msgCid });
  aliceUi.act('recall-msg', { id: msgId, cid: msgCid });
  await aliceUi.until(/class="notice msg-recalled"[^>]*><span>你撤回了一条消息<\/span><button[^>]*class="msg-reedit-btn"[^>]*data-act="reedit-msg"[^>]*>重新编辑<\/button>/, '撤回后显示占位与重新编辑按钮');
  assert.ok(aliceCmds.some(([n, a]) => n === 'channel.recall' && a.channel === ch.id && a.id === Number(msgId)), '调用了真实 channel.recall');
  assert.doesNotMatch(aliceUi.html(), /发错群的测试内容/, '已撤回消息正文不再出现在时间线');

  // 2. 点击重新编辑 -> 填充 #composer、聚焦输入框、启用发送按钮、恢复附件；重复点击不重复拼接
  aliceUi.act('reedit-msg', { id: msgId, cid: msgCid });
  assert.match(aliceUi.html(), /<textarea id="composer"[^>]*>发错群的测试内容<\/textarea>/, '重新编辑回填原文');
  assert.match(aliceUi.html(), /class="attachment-draft"[^]*note\.txt/, '重新编辑恢复附件草稿');
  assert.match(aliceUi.html(), /<button class="btn primary sm" data-act="send">发送<\/button>/, '重新编辑启用发送按钮');
  assert.equal(aliceUi.seen.focused, '#composer', '重新编辑聚焦输入框');

  aliceUi.act('reedit-msg', { id: msgId, cid: msgCid });
  assert.match(aliceUi.html(), /<textarea id="composer"[^>]*>发错群的测试内容<\/textarea>/, '连续点击重新编辑不重复拼接正文');
  assert.equal((aliceUi.html().match(/note\.txt/g) ?? []).length, 1, '连续点击重新编辑不重复追加附件');

  // 3. 输入框已有其他草稿时，重新编辑以换行追加
  aliceUi.root.on.input({ target: { id: 'composer', dataset: { cid: ch.id }, value: '补充说明' }, isComposing: false });
  aliceUi.act('reedit-msg', { id: msgId, cid: msgCid });
  assert.match(aliceUi.html(), /<textarea id="composer"[^>]*>补充说明\n发错群的测试内容<\/textarea>/, '已有草稿时换行追加撤回原文');

  // 4. alice 再发一条消息，owner (admin) 在另一会话中先回复该消息再代撤回 -> 验证引用条、reply_to 提交、气泡引用块与原消息撤回实时联动
  aliceUi.fields['#composer'] = '待管理员撤回的消息';
  aliceUi.act('send');
  await aliceUi.until(/待管理员撤回的消息/, 'alice 第二条消息上屏');
  const aliceMoreIds = [...aliceUi.html().matchAll(/data-act="msg-menu" data-id="(\d+)"/g)].map(m => Number(m[1]));
  const aliceSecondId = aliceMoreIds.at(-1);
  assert.ok(aliceSecondId > Number(msgId));

  const ownerCmds = [];
  const ownerUi = boot(base, {
    intercept(name, response, args) {
      if (name) ownerCmds.push([name, args, response.status]);
      return response;
    },
  });
  await ownerUi.until(/id="login-user"/, 'owner 登录页');
  ownerUi.fields['#login-user'] = 'admin';
  ownerUi.fields['#login-pass'] = PASSWORD;
  ownerUi.act('login');
  await ownerUi.until(new RegExp(`id="composer" data-cid="${ch.id}"`), 'owner 进入多人频道');
  await ownerUi.until(/待管理员撤回的消息/, 'owner 看到 alice 消息');

  // owner 点击快捷回复图标 -> 展示输入框上方引用预览条 -> 可取消 -> 再次点回复并发送携带 reply_to
  ownerUi.act('reply-msg', { id: String(aliceSecondId), cid: ch.id });
  assert.match(ownerUi.html(), new RegExp(`class="composer-reply" data-reply-id="${aliceSecondId}"`), '输入框上方展示引用预览条');
  assert.match(ownerUi.html(), /class="composer-reply-sender"[^>]*>爱丽丝<\/strong>[^]*待管理员撤回的消息/, '引用条显示原发送者与摘要');
  assert.equal(ownerUi.seen.focused, '#composer', '点击回复聚焦输入框');
  ownerUi.act('cancel-reply', { cid: ch.id });
  assert.doesNotMatch(ownerUi.html(), /class="composer-reply"/, '点击关闭取消引用条');

  ownerUi.act('reply-msg', { id: String(aliceSecondId), cid: ch.id });
  ownerUi.fields['#composer'] = '收到，马上处理';
  ownerUi.act('send');
  await ownerUi.until(/收到，马上处理/, 'owner 回复消息上屏');
  assert.doesNotMatch(ownerUi.html(), /class="composer-reply"/, '发送成功后清除引用预览条');
  assert.ok(ownerCmds.some(([n, a]) => n === 'channel.post' && a.reply_to === aliceSecondId && a.body === '收到，马上处理'), 'channel.post 携带 reply_to');
  assert.match(ownerUi.html(), new RegExp(`class="msg-quote" data-act="jump-msg" data-id="${aliceSecondId}"[^>]*>.*待管理员撤回的消息`), '气泡内渲染可点击引用块');

  // owner 打开 ... 菜单并代撤回 alice 消息 -> 菜单含撤回，撤回后引用块自动更新为「原消息已撤回」
  ownerUi.act('msg-menu', { id: String(aliceSecondId), cid: ch.id });
  assert.match(ownerUi.html(), new RegExp(`data-act="recall-msg" data-id="${aliceSecondId}"`), 'owner 菜单可撤回其他成员消息');
  ownerUi.act('recall-msg', { id: String(aliceSecondId), cid: ch.id });
  await ownerUi.until(/class="notice msg-recalled"[^>]*><span>你撤回了 爱丽丝 的一条消息<\/span><\/div>/, 'owner 代撤回渲染提示且不含重新编辑');
  assert.doesNotMatch(ownerUi.html(), /data-act="reedit-msg"/, 'owner 代撤回他人消息不显示重新编辑');
  assert.match(ownerUi.html(), /class="msg-quote is-recalled"><span class="msg-quote-text">原消息已撤回<\/span>/, '被引用原消息撤回后引用块更新为原消息已撤回');
  assert.doesNotMatch(ownerUi.html(), /待管理员撤回的消息/, '撤回后引用块不再残留原正文');

  // 模拟 WS 推送 owner 代撤回更新到 alice 端
  const { messages: afterOwnerRecall } = await other('channel.read', { channel: ch.id, view: 'chat' });
  const ownerRecalledRow = afterOwnerRecall.find(m => m.id === aliceSecondId);
  assert.ok(ownerRecalledRow?.recalled_at);
  aliceUi.push({ type: 'message.update', message: ownerRecalledRow });
  await aliceUi.until(/class="notice msg-recalled"[^>]*><span>Admin 撤回了 爱丽丝 的一条消息<\/span><\/div>/, 'alice 收到 WS 更新显示管理员代撤回且无重新编辑');

  // 5. owner 发送并撤回自己的消息 -> 普通成员打开他人消息的 ... 菜单只有复制和回复、没有撤回
  const adminSent = await other('channel.post', { channel: ch.id, body: '管理员自发消息' });
  aliceUi.push({ type: 'message', message: adminSent });
  await aliceUi.until(/管理员自发消息/, 'alice 看到管理员消息');
  aliceUi.act('msg-menu', { id: String(adminSent.id), cid: ch.id });
  assert.match(aliceUi.html(), new RegExp(`data-act="copy-msg" data-id="${adminSent.id}"`), '普通成员可复制他人消息');
  assert.match(aliceUi.html(), new RegExp(`data-act="reply-msg" data-id="${adminSent.id}"`), '普通成员可回复他人消息');
  assert.doesNotMatch(aliceUi.html(), new RegExp(`data-act="recall-msg" data-id="${adminSent.id}"`), '普通成员不得看到他人消息的撤回菜单项');
  aliceUi.escape();
  assert.doesNotMatch(aliceUi.html(), /id="msg-menu"/, '按 Esc 关闭消息菜单');
  const adminRecallRes = await other('channel.recall', { channel: ch.id, id: adminSent.id });
  aliceUi.push({ type: 'message.update', message: adminRecallRes.message });
  await aliceUi.until(/class="notice msg-recalled"[^>]*><span>Admin 撤回了一条消息<\/span><\/div>/, '其他成员收到 WS 显示发送者撤回且无重新编辑');

  // 6. 回复机器人消息：输入框引用条与气泡引用块均显示 Bot（translate="no"，绝不暴露 main），并清理 Markdown 语法
  const botMsgId = 900101;
  ownerUi.push({
    type: 'message',
    message: {
      id: botMsgId,
      project: 'acme-web',
      channel: ch.id,
      from: `main.${ch.id}.local`,
      to: 'channel',
      kind: 'message',
      hops: 0,
      origin: 'main',
      body: '**频道成员**：Admin、`爱丽丝`',
      created_at: new Date().toISOString(),
    },
  });
  await ownerUi.until(new RegExp(`data-mark="${botMsgId}"`), '机器人消息上屏');
  ownerUi.act('reply-msg', { id: String(botMsgId), cid: ch.id });
  assert.match(ownerUi.html(), /class="composer-reply-sender" translate="no">Bot<\/strong>[^]*频道成员：Admin、爱丽丝/, '回复机器人消息在输入引用条显示 Bot 且清理 Markdown');
  assert.doesNotMatch(ownerUi.html(), /class="composer-reply-sender"[^>]*>main<\/strong>/, '输入引用条不得暴露 main');
  ownerUi.act('cancel-reply', { cid: ch.id });

  // 气泡引用块：覆盖时间线命中与跨窗口 reply_preview 回退两种路径
  ownerUi.push({
    type: 'message',
    message: {
      id: botMsgId + 1,
      project: 'acme-web',
      channel: ch.id,
      from: 'user:admin',
      to: 'channel',
      kind: 'message',
      hops: 0,
      origin: 'user',
      sender_name: 'Admin',
      body: '收到成员名单',
      reply_to: botMsgId,
      created_at: new Date().toISOString(),
    },
  });
  await ownerUi.until(new RegExp(`data-mark="${botMsgId + 1}"[^]*class="msg-quote-sender" translate="no">Bot</span>[^]*频道成员：Admin、爱丽丝`), '气泡引用块（时间线命中）显示 Bot');

  const outOfWindowBotId = 900001;
  ownerUi.push({
    type: 'message',
    message: {
      id: botMsgId + 2,
      project: 'acme-web',
      channel: ch.id,
      from: 'user:admin',
      to: 'channel',
      kind: 'message',
      hops: 0,
      origin: 'user',
      sender_name: 'Admin',
      body: '补充确认历史结论',
      reply_to: outOfWindowBotId,
      reply_preview: {
        id: outOfWindowBotId,
        sender_name: 'main',
        origin: 'main',
        body: '**总结**：已完成核对',
        recalled_at: null,
      },
      created_at: new Date().toISOString(),
    },
  });
  await ownerUi.until(new RegExp(`data-mark="${botMsgId + 2}"[^]*class="msg-quote-sender" translate="no">Bot</span>[^]*总结：已完成核对`), '气泡引用块（reply_preview 回退）显示 Bot 且不暴露 main');
  assert.doesNotMatch(ownerUi.html(), /class="msg-quote-sender"[^>]*>main<\/span>/, '气泡引用块不得暴露 main');

  assert.deepEqual(aliceUi.problems, []);
  assert.deepEqual(ownerUi.problems, []);
});

test('成员申请权限、被拒审批卡重新申请、审批生效与动态按钮切换端到端烟测', { timeout: 45000 }, async t => {
  const { base, other } = await startDaemon(t, { seedApprovals: false });
  const { channels } = await other('channel.list');
  const ch = channels.find(c => c.project === 'acme-web');
  await other('user.create', { account: 'alice', display_name: '爱丽丝', password: 'alice-pass-123', role: 'member' });
  await other('channel.member_add', { channel: ch.id, user_id: 'alice' });

  const aliceCmds = [];
  const aliceUi = boot(base, {
    intercept(name, response, args) {
      if (name) aliceCmds.push([name, args, response.status]);
      return response;
    },
  });
  await aliceUi.until(/id="login-user"/, 'alice 登录页');
  aliceUi.fields['#login-user'] = 'alice';
  aliceUi.fields['#login-pass'] = 'alice-pass-123';
  aliceUi.act('login');
  await aliceUi.until(new RegExp(`id="composer" data-cid="${ch.id}"`), 'alice 进入频道');
  await aliceUi.until(() => aliceUi.socket(), 'alice WS 就绪');
  aliceUi.socket().onopen();

  // 1) 右上角动态按钮具备动画 SVG 结构且可切换 aria-pressed 与右侧抽屉
  assert.match(aliceUi.html(), /class="btn sm panel-toggle" id="panel-btn"[^>]*aria-pressed="false"/, '动态按钮默认未按下');
  assert.match(aliceUi.html(), /class="panel-ico-pane"/, '动态按钮包含可动效 SVG 分层');
  aliceUi.act('panel');
  await aliceUi.until(/id="panel-btn"[^>]*aria-pressed="true"/, '点击动态按钮切换为展开态');
  aliceUi.act('panel');
  await aliceUi.until(/id="panel-btn"[^>]*aria-pressed="false"/, '再次点击动态按钮收起抽屉');

  // 2) 在频道设置 -> 成员里点「申请权限」提交定时任务授权申请（零 app.list 调用）
  aliceUi.act('run-model');
  await aliceUi.until(/data-act="cs-member-request-grant"/, '普通成员在频道设置成员页看到申请权限入口');
  aliceUi.act('cs-member-request-grant');
  await aliceUi.until(/id="cs-rg-target"/, '进入申请权限子视图');
  assert.match(aliceUi.html(), /value="app:schedules"/, '可申请列表含定时任务');
  assert.match(aliceUi.html(), /value="app:desktop"/, '可申请列表含工作区环境');
  assert.match(aliceUi.html(), /value="app:browsers"/, '可申请列表含宿主机浏览器');
  assert.doesNotMatch(aliceUi.html(), /value="app:(credential|account|provider|user|daemon)"/, '可申请列表严禁含凭据/账号/提供商');
  assert.equal(aliceCmds.some(([n]) => n === 'app.list'), false, '成员打开申请权限不得调用 ownerOnly 的 app.list');

  aliceUi.change('cs-rg-target', 'app:schedules');
  aliceUi.change('cs-rg-level', '*');
  aliceUi.input({ field: 'rgReason' }, '需要定时发送日报');
  aliceUi.act('cs-rg-submit');
  await aliceUi.until(/已提交申请，等待所有者审批/, '提交定时任务权限申请成功');
  aliceUi.act('modal-close');

  const firstList = await other('approval.list');
  const firstReq = firstList.approvals.find(a => a.requested_by === 'alice' && a.app === 'schedules');
  assert.ok(firstReq, 'daemon 存在 alice 的定时任务权限申请');

  // 3) WS 推送进入待审批，随后 owner 拒绝 -> 频道时间线与审批页均展示已拒绝卡片及「重新申请」按钮
  aliceUi.push({ type: 'approval', approval: { id: firstReq.id, state: 'waiting', project: 'acme-web', channel: ch.id } });
  await aliceUi.until(new RegExp(`data-mark="${firstReq.id}"`), '频道时间线展示待审批卡片');
  await other('approval.decide', { id: firstReq.id, decision: 'reject', note: '先确认日报频率' });
  aliceUi.push({ type: 'approval', approval: { id: firstReq.id, state: 'rejected', project: 'acme-web', channel: ch.id } });
  await aliceUi.until(new RegExp(`data-act="appr-rerequest"[^>]*data-app="schedules"`), '频道时间线被拒审批卡展示重新申请按钮');
  aliceUi.act('appr-rerequest', { cmd: firstReq.cmd, app: 'schedules', project: 'acme-web', channel: ch.id });
  await aliceUi.until(/id="m-title">重新申请权限<\/h2>/, '打开重新申请权限弹窗');
  aliceUi.input({ field: 'grantReason' }, '已确认每日 9 点发送');
  aliceUi.act('request-grant-ok');
  await aliceUi.until(/已提交申请，等待所有者审批/, '重新申请提交成功');

  const secondList = await other('approval.list');
  const secondReq = secondList.approvals.find(a => a.requested_by === 'alice' && a.app === 'schedules' && a.id !== firstReq.id);
  assert.ok(secondReq, '重新申请生成了新的待审批记录');

  // 4) owner 批准新申请后，alice 立即获得定时任务授权
  await other('approval.decide', { id: secondReq.id, decision: 'project' });
  const rulesRes = await other('rule.list', { grantee_type: 'user', grantee_id: 'alice' });
  assert.ok(rulesRes.rules.some(r => r.app === 'schedules' && r.cmd === '*'), '批准后已保存 schedules 通配规则');

  assert.deepEqual(aliceUi.problems, []);
});

test('成员频道设置「应用」页：只读拉取 channel.apps_status、行内申请与 rule.updated 实时刷新', { timeout: 45000 }, async t => {
  const { base, other } = await startDaemon(t, { seedApprovals: false });
  const { channels } = await other('channel.list');
  const ch = channels.find(c => c.project === 'acme-web');
  await other('user.create', { account: 'alice', display_name: '爱丽丝', password: 'alice-pass-123', role: 'member' });
  await other('channel.member_add', { channel: ch.id, user_id: 'alice' });
  await other('rule.grant', { grantee_type: 'channel', grantee_id: ch.id, scope: 'project', project: 'acme-web', cmd: '*', app: 'schedules' });
  await other('rule.grant', { grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'acme-web', cmd: '*:read', app: 'log' });

  const aliceCmds = [];
  const aliceUi = boot(base, {
    intercept(name, response, args) {
      if (name) aliceCmds.push([name, args, response.status]);
      return response;
    },
  });
  await aliceUi.until(/id="login-user"/, 'alice 登录页');
  aliceUi.fields['#login-user'] = 'alice';
  aliceUi.fields['#login-pass'] = 'alice-pass-123';
  aliceUi.act('login');
  await aliceUi.until(new RegExp(`id="composer" data-cid="${ch.id}"`), 'alice 进入频道');
  await aliceUi.until(() => aliceUi.socket(), 'alice WS 就绪');
  aliceUi.socket().onopen();

  // 1) 打开频道设置并切到「应用」tab：走 channel.apps_status 且零 app.list 调用
  aliceUi.act('run-model');
  await aliceUi.until(/data-act="cs-tab" data-v="app"[^>]*>应用<\/button>/, '普通成员看到应用 tab');
  assert.doesNotMatch(aliceUi.html(), /data-act="cs-tab" data-v="role"/, '普通成员不可见角色 tab');
  aliceUi.act('cs-tab', { v: 'app' });
  await aliceUi.until(/class="cs-apps-pane"/, '成员应用页渲染完成');
  assert.ok(aliceCmds.some(([n, a]) => n === 'channel.apps_status' && a?.channel === ch.id), '应调用 channel.apps_status');
  assert.equal(aliceCmds.some(([n]) => n === 'app.list'), false, '普通成员不得调用 ownerOnly 的 app.list');
  assert.match(aliceUi.html(), /class="pill s-ok">已授权 · 本频道<\/span>/, 'schedules 显示本频道已授权');
  assert.match(aliceUi.html(), /class="pill s-running">仅查看 · 个人<\/span>/, 'log 显示个人仅查看');
  assert.doesNotMatch(aliceUi.html(), /data-act="cs-app-request-grant" data-app="schedules"/, '已全部授权项不显示申请按钮');
  assert.match(aliceUi.html(), /data-act="cs-app-request-grant" data-app="desktop"/, '未授权项显示行内申请按钮');

  // 2) 点行内「申请权限」预选 desktop，再返回应用列表
  aliceUi.act('cs-app-request-grant', { app: 'desktop' });
  await aliceUi.until(/id="cs-rg-target"[\s\S]*value="app:desktop" selected/, '行内申请预选 desktop');
  assert.match(aliceUi.html(), /← 返回应用列表/);
  assert.match(aliceUi.html(), /value="app:schedules" disabled>/, '已授权能力在下拉中置灰');
  aliceUi.act('cs-members-back');
  await aliceUi.until(/class="cs-apps-pane"/, '返回成员应用列表');

  // 3) owner 授予 desktop 权限并推送脱敏 rule.updated -> 成员应用页自动刷新为「已授权 · 个人」
  await other('rule.grant', { grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'acme-web', cmd: '*', app: 'desktop' });
  aliceUi.push({ type: 'rule.updated' });
  await aliceUi.until(/class="pill s-ok">已授权 · 个人<\/span>/, '收到脱敏 rule.updated 后立即刷新权限状态');
  assert.doesNotMatch(aliceUi.html(), /data-act="cs-app-request-grant" data-app="desktop"/, '授权后隐藏 desktop 的申请按钮');

  // 4) owner 在项目停用 fetch 并推送 channel.apps_updated -> 成员应用页自动刷新为停用态
  await other('project.update', { id: 'acme-web', disabled_apps: ['fetch'] });
  aliceUi.push({ type: 'channel.apps_updated' });
  await aliceUi.until(/class="cs-app-row is-off"[\s\S]*class="tag cs-app-off-tag">已停用<\/span>/, '收到 channel.apps_updated 后立即刷新停用状态');
  assert.doesNotMatch(aliceUi.html(), /data-act="cs-app-request-grant" data-app="fetch"/, '停用后隐藏 fetch 的申请按钮');

  assert.deepEqual(aliceUi.problems, []);
});
