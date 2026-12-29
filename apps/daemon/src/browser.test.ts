import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { registerArtifactCmds } from './artifact.ts';
import { createAuth, openPasswords } from './auth.ts';
import { checkBrowserUrl, createBrowser, type BrowserEngineEvent } from './browser.ts';
import { BROWSER_CHROME_IMAGE, BROWSER_FIREFOX_IMAGE, BrowserRpcError, BrowserRpcLost, type BrowserContainers } from './browser-container.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { registerManageCmds } from './manage.ts';
import { createConnectors } from './connector.ts';
import { createTurns } from './runner.ts';
import { createApps } from './apps.ts';
import { openStore } from './store.ts';
import { enlistAgent } from './worker.ts';
import { failed, ok } from './testing.ts';
import type { BinarySocket } from './ws.ts';

const USER = 'user:admin';
const W1 = 'w1.ch1.local';
const W2 = 'w2.ch1.local';
const AT = '2026-11-26T10:00:00.000Z';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
const page = z.strictObject({ page_id: z.string(), url: z.string(), title: z.string(), snapshot: z.string() });
const shot = z.strictObject({ page_id: z.string(), mime: z.literal('image/png'), ref: z.string(), project: z.string(), channel: z.string(), name: z.string(), size: z.number(), saved_by: z.string(), saved_at: z.string() });
const pageInfo = z.strictObject({ page_id: z.string(), title: z.string(), url: z.string(), active: z.boolean() });
const serviceItem = z.strictObject({ name: z.string(), label: z.string(), engine: z.string(), vnc_id: z.string(), status: z.string(), expires_at: z.iso.datetime().nullable(), pages: z.array(pageInfo) });
const engineView = z.strictObject({ id: z.string(), kind: z.string(), browser: z.string(), label: z.string(), target: z.string().nullable(),
  supported: z.literal(true), installed: z.boolean(), enabled: z.boolean(), status: z.string(), install: z.object({ state: z.string(), percent: z.number(), error: z.string().optional() }).optional() });

// 假的容器层：按容器名记运行状态，RPC 按桥的协议模拟页面；fault 让某次调用失败。
function fakeContainers() {
  const running = new Set<string>();
  const images = new Map<string, string>();
  const defaultImage = (name: string) => name === 'svc-firefox' ? BROWSER_FIREFOX_IMAGE : BROWSER_CHROME_IMAGE;
  const calls: string[] = [];
  const pages = new Map<string, Set<string>>();
  let seq = 0;
  const fake = {
    installed: true, dockerUp: true, calls, running, pages, images,
    build: async (_signal?: AbortSignal) => {},
    pageInfos: new Map<string, { page_id: string; title: string; url: string; active: boolean }[]>(),
    ensureFault: undefined as Error | undefined,
    stopFault: undefined as (() => void) | undefined,
    volumes: new Set<string>(),
    fault: undefined as ((method: string) => Error | undefined) | undefined,
    urlOverride: undefined as ((method: string, params: Record<string, unknown>) => string | undefined) | undefined,
    png: PNG,
    restart(name: string) { running.delete(`svc-${name}`); pages.delete(`svc-${name}`); },
  };
  const container: BrowserContainers = {
    serviceName: name => `svc-${name}`,
    dockerAvailable: async () => fake.dockerUp,
    async buildImage(_engine, progress, signal) {
      calls.push('build');
      progress({ step: 1, total: 2, percent: 25, message: '安装浏览器' });
      await fake.build(signal);
      fake.installed = true;
    },
    imageInstalled: async () => fake.installed,
    async ensureApp(name, _engine, onStarted) {
      const c = `svc-${name}`;
      const started = !running.has(c);
      if (started) {
        calls.push(`start ${name}`);
        images.set(c, defaultImage(c));
        running.add(c);
        onStarted?.();
      }
      if (fake.ensureFault) throw fake.ensureFault;
      return { name: c, started };
    },
    async stopApp(name) { calls.push(`stop ${name}`); fake.stopFault?.(); fake.restart(name); images.delete(`svc-${name}`); },
    async clearAppState(name) { calls.push(`clear ${name}`); fake.restart(name); },
    isRunning: async (name, image) => running.has(name) && (image === undefined || image === (images.get(name) ?? defaultImage(name))),
    listOwned: async () => [...new Set([...running, ...images.keys()])].map(name => ({
      name, running: running.has(name), service: name.startsWith('svc-') ? name.slice(4) : null,
      window: null, persistent: true, image: images.get(name) ?? defaultImage(name),
    })),
    cleanupStaleWindows: async () => { calls.push('cleanup'); },
    async rpc(name, method, params) {
      calls.push(`rpc ${name} ${method}`);
      const failure = fake.fault?.(method);
      if (failure) throw failure;
      const own = pages.get(name) ?? new Set<string>();
      pages.set(name, own);
      if (method === 'new_page') {
        const page_id = `T${++seq}`;
        own.add(page_id);
        return { page_id, url: fake.urlOverride?.(method, params) ?? params.url, title: 'Example', snapshot: 'heading "Example"' };
      }
      if (!own.has(String(params.page_id))) throw new BrowserRpcError('NOT_FOUND', 'unknown page_id');
      if (method === 'activate_page') return { activated: true };
      if (method === 'screenshot') return { page_id: params.page_id, png_base64: fake.png.toString('base64') };
      if (method === 'snapshot') return { page_id: params.page_id, url: fake.urlOverride?.(method, params) ?? 'https://example.com', title: 'Example', snapshot: 'button "OK"' };
      if (method === 'scroll') return { page_id: params.page_id, scroll_x: 0, scroll_y: 400 };
      if (method === 'wait_for') return { page_id: params.page_id, matched: true };
      if (method === 'press') return { page_id: params.page_id, url: fake.urlOverride?.(method, params) ?? 'https://example.com', title: 'Example' };
      if (method === 'navigate') return { page_id: params.page_id, url: fake.urlOverride?.(method, params) ?? 'https://example.com/nav', title: 'Nav', snapshot: 'heading "Nav"' };
      if (method === 'click') return { page_id: params.page_id, url: fake.urlOverride?.(method, params) ?? 'https://example.com/next', title: 'Next' };
      if (method === 'type') return { page_id: params.page_id };
      own.delete(String(params.page_id));
      return { closed: true };
    },
    async listPages(name) { calls.push(`list-pages ${name}`); return fake.pageInfos.get(name) ?? []; },
    closeAllRpc() { calls.push('close-rpc'); },
    attachVnc(name) { calls.push(`vnc ${name}`); },
  };
  return { fake, container };
}

function world(t: TestContext, o: { maxBytes?: number; now?: () => Date; approved?: readonly string[] } = {}) {
  const { approved = [], ...options } = o;
  const dir = mkdtempSync(join(tmpdir(), 'octopus-browser-'));
  const store = openStore(join(dir, 'octopus.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  t.mock.method(console, 'error', () => {});
  for (const [id, project] of [['ch1', 'p1'], ['ch2', 'p1']]) store.addChannel({ id, project, name: id, created_at: AT });
  enlistAgent(store, W1, { grants: ['browser'], targets: [] });
  enlistAgent(store, W2, { grants: ['browser'], targets: [] });
  for (const cmd of approved) store.addRule({ scope: 'all', project: null, cmd, target_id: 'browser:chrome', created_from: null, created_at: AT });
  const { fake, container } = fakeContainers();
  const artifacts = join(dir, 'artifacts');
  const events: BrowserEngineEvent[] = [];
  const logs: string[] = [];
  const browser = createBrowser({ store, artifacts, container, log: { write(level, source, message) { logs.push(`${level} ${source} ${message}`); } }, now: () => new Date(AT), emit: event => {
    events.push(event);
    daemon.emitBrowserEngine(event);
  }, ...options });
  t.after(() => browser.stopAll());
  const apps = createApps({ store, connectors: createConnectors([]), cmds: () => daemon.cmds(), browserEngineStatus: browser.engineStatus });
  const mailbox = createMailbox({ store, turns: createTurns(store), readOnly: apps.readOnly, resolveTarget: apps.resolveTarget });
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox, assets: { store, root: artifacts }, enabled: apps.enabled, disabledReason: apps.disabledReason, visible: apps.visible, version: apps.version });
  registerManageCmds(daemon.register, store, { list: async () => [] }, { model: () => undefined, createProjectRoles: () => () => {} }, daemon.sockets, { apps, mailbox });
  registerArtifactCmds(daemon.register, store, artifacts, { readFile: async () => Buffer.alloc(0) });
  apps.register(daemon.register, mailbox);
  browser.register(daemon.register, { apps });
  const exec = (caller: string, name: string, args: unknown, request_id?: string) => daemon.catalog.execute({ name, arguments: args, request_id }, caller);
  const user = (name: string, args: unknown) => exec(USER, name, args);
  // 等确认中的一次调用：返回它的执行记录 id 和结果
  async function waiting(caller: string, name: string, args: unknown, request_id: string) {
    const result = exec(caller, name, args, request_id);
    await new Promise(resolve => setImmediate(resolve));
    const row = store.waitingCalls().find(r => r.from === caller && r.request_id === request_id);
    assert.ok(row, '应在等确认');
    return { id: row.id, result };
  }
  return { dir, store, fake, container, browser, apps, mailbox, daemon, exec, user, waiting, artifacts, events, logs };
}

test('引擎：只注册两个容器引擎，停用时关闭对应容器，并使待确认请求失效', async t => {
  const w = world(t, { approved: ['browser.new_page'] });
  w.fake.installed = false;
  await w.browser.startup();
  const engines = z.object({ engines: z.array(engineView) }).parse(ok(await w.user('browsers.engines', {}))).engines;
  assert.deepEqual(engines.map(e => [e.id, e.kind, e.browser, e.supported, e.status]), [
    ['container:chrome', 'container', 'chrome', true, 'not_installed'], ['container:firefox', 'container', 'firefox', true, 'not_installed'],
  ]);
  assert.equal(engineView.parse(ok(await w.user('browsers.engine_install', { id: 'container:chrome' }))).status, 'installing');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.events.at(-1)?.engine.status, 'ready');
  const url = 'https://example.com';
  ok(await w.exec(W1, 'browser.new_page', { host: 'chrome', url }));
  for (const rule of w.store.listRules()) w.store.deleteRule(rule.id);
  const click = await w.waiting(W1, 'browser.click', { host: 'chrome', page_id: 'T1', selector: 'a' }, 'c1');
  const open = await w.waiting(W2, 'browser.new_page', { host: 'chrome', url }, 'p1');
  const off = engineView.parse(ok(await w.user('browsers.engine_update', { id: 'container:chrome', enabled: false })));
  assert.deepEqual([off.enabled, off.status], [false, 'disabled']);
  for (const request of [click, open]) assert.match(failed(await request.result).message, /已停用/);
  assert.ok(w.fake.calls.includes('stop chrome'));
  assert.ok(!w.fake.calls.some(call => /^(delete|clear) /.test(call)));
  const listed = z.object({ apps: z.array(serviceItem) });
  assert.deepEqual(listed.parse(ok(await w.user('browsers.list', {}))).apps.map(s => s.name), ['firefox']);
  assert.equal(failed(await w.exec(W1, 'browser.new_page', { host: 'chrome', url })).code, 'CMD_DISABLED');
  ok(await w.user('browsers.engine_update', { id: 'container:firefox', enabled: false }));
  assert.deepEqual(ok(await w.user('browsers.list', {})), { apps: [] });
  assert.equal(failed(await w.exec(W1, 'browser.new_page', { host: 'chrome', url })).code, 'CMD_DISABLED');
  ok(await w.user('browsers.engine_update', { id: 'container:chrome', enabled: true }));
  w.store.addRule({ scope: 'all', project: null, cmd: 'browser.new_page', target_id: 'browser:chrome', created_from: null, created_at: AT });
  ok(await w.exec(W1, 'browser.new_page', { host: 'chrome', url }));
});

test('browser.*：带 host；停着时自动启动；页面只给打开它的 worker；截图存成产物（8 MiB 上限）；点击、输入、关闭；worker 停止时只关它的页面', async t => {
  const w = world(t, { approved: ['browser.new_page', 'browser.click', 'browser.type'] });
  await w.browser.startup();
  ok(await w.user('project.update', { id: 'p1', auto_run: true }));
  assert.match(failed(await w.exec(W1, 'browser.new_page', { host: 'nope', url: 'https://example.com' })).message, /没有这个浏览器：nope/);
  assert.equal(failed(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'file:///etc/passwd' })).code, 'INVALID_ARGUMENTS');

  const opened = page.parse(ok(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://example.com' })));
  assert.deepEqual(opened, { page_id: 'T1', url: 'https://example.com', title: 'Example', snapshot: 'heading "Example"' });
  assert.ok(w.fake.calls.includes('start chrome'));
  const other = page.parse(ok(await w.exec(W2, 'browser.new_page', { host: 'chrome', url: 'https://example.org' })));

  // 别的 worker 的页面和不存在的一样
  assert.match(failed(await w.exec(W2, 'browser.screenshot', { host: 'chrome', page_id: 'T1' })).message, /页面不存在或已关闭/);
  const saved = shot.parse(ok(await w.exec(W1, 'browser.screenshot', { host: 'chrome', page_id: 'T1', full_page: true })));
  assert.deepEqual([saved.page_id, saved.project, saved.channel, saved.name, saved.size, saved.saved_by], ['T1', 'p1', 'ch1', 'screenshot.png', PNG.length, W1]);
  assert.deepEqual(readFileSync(join(w.artifacts, saved.ref.split('/')[1])), PNG);
  const resources = z.object({ items: z.array(z.object({ ref: z.string(), mime: z.string(), source: z.string() })) }).parse(ok(await w.user('asset.list', { channel: 'ch1', kind: 'image' })));
  assert.deepEqual(resources.items, [{ ref: saved.ref, mime: 'image/png', source: 'agent' }]);

  assert.deepEqual(ok(await w.exec(W1, 'browser.click', { host: 'chrome', page_id: 'T1', selector: 'a' })), { page_id: 'T1', url: 'https://example.com/next', title: 'Next' });
  assert.deepEqual(ok(await w.exec(W1, 'browser.type', { host: 'chrome', page_id: 'T1', selector: 'input', text: 'hi' })), { page_id: 'T1' });
  // 执行记录里点击只留 page_id 和网址
  const clicked = w.store.search({ project: 'p1' }, { kind: 'call' }, { limit: 100, offset: 0, order: 'asc' }).rows.find(r => r.cmd === 'browser.click')!;
  assert.deepEqual(JSON.parse(clicked.body).result, { page_id: 'T1', url: 'https://example.com/next' });

  assert.deepEqual(ok(await w.exec(W1, 'browser.close', { host: 'chrome', page_id: 'T1' })), { closed: true });
  assert.match(failed(await w.exec(W1, 'browser.click', { host: 'chrome', page_id: 'T1', selector: 'a' })).message, /页面不存在或已关闭/);

  const second = page.parse(ok(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://example.com' })));
  w.fake.calls.length = 0;
  await w.browser.closeFor(W1);
  assert.deepEqual(w.fake.calls, ['rpc svc-chrome close_page']);
  assert.ok(w.fake.pages.get('svc-chrome')?.has(other.page_id));
  assert.ok(!w.fake.pages.get('svc-chrome')?.has(second.page_id));

  const big = world(t, { maxBytes: 4, approved: ['browser.new_page'] });
  await big.browser.startup();
  const p = page.parse(ok(await big.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://example.com' })));
  assert.match(failed(await big.exec(W1, 'browser.screenshot', { host: 'chrome', page_id: p.page_id })).message, /截图超过/);
});

test('browser.*：连接中断时会改动页面的按结果不明、截图是普通失败；浏览器重启或容器重新启动后之前的页面都不在了', async t => {
  const w = world(t, { approved: ['browser.new_page', 'browser.click', 'browser.type'] });
  await w.browser.startup();
  ok(await w.user('project.update', { id: 'p1', auto_run: true }));
  const opened = page.parse(ok(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://example.com' })));
  w.fake.fault = () => new BrowserRpcLost('x');
  const lost = failed(await w.exec(W1, 'browser.click', { host: 'chrome', page_id: opened.page_id, selector: 'a' }));
  assert.deepEqual([lost.code, lost.uncertain], ['EXECUTION_FAILED', true]);
  const shotLost = failed(await w.exec(W1, 'browser.screenshot', { host: 'chrome', page_id: opened.page_id }));
  assert.equal(shotLost.uncertain, undefined);
  w.fake.fault = method => method === 'click' ? new BrowserRpcError('NAVIGATION_FAILED', 'net::ERR_NAME_NOT_RESOLVED') : undefined;
  assert.match(failed(await w.exec(W1, 'browser.click', { host: 'chrome', page_id: opened.page_id, selector: 'a' })).message, /ERR_NAME_NOT_RESOLVED/);
  w.fake.fault = () => new BrowserRpcError('BROWSER_RESTARTED', 'browser exited');
  assert.match(failed(await w.exec(W1, 'browser.type', { host: 'chrome', page_id: opened.page_id, selector: 'a', text: 'x' })).message, /浏览器重启了/);
  w.fake.fault = undefined;
  assert.match(failed(await w.exec(W1, 'browser.screenshot', { host: 'chrome', page_id: opened.page_id })).message, /页面不存在或已关闭/);

  const again = page.parse(ok(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://example.com' })));
  w.fake.restart('chrome');
  assert.match(failed(await w.exec(W1, 'browser.screenshot', { host: 'chrome', page_id: again.page_id })).message, /页面不存在或已关闭/);
});

test('browsers.list、start、stop、clear_profile 和 VNC 使用内置目标', async t => {
  const w = world(t);
  await w.browser.startup();
  const listed = async () => z.object({ apps: z.array(serviceItem) }).parse(ok(await w.user('browsers.list', {})));
  assert.deepEqual((await listed()).apps.map(s => [s.name, s.label, s.status]), [
    ['chrome', 'Chrome', 'stopped'], ['firefox', 'Firefox', 'stopped'],
  ]);
  assert.equal(await w.browser.vnc('svc:chrome'), null);
  assert.equal(await w.browser.vnc('svc:chrome_personal'), null);
  const start = serviceItem.parse(ok(await w.user('browsers.start', { name: 'chrome' })));
  assert.equal(start.status, 'running');
  const publicUrl = 'https://example.com/search?q=octopus#results';
  const publicPage = { page_id: 'public', title: '搜索结果', url: publicUrl, active: true };
  const loopbackPages = ['localhost', '127.0.0.1', '[::1]'].map(host => {
    const url = `http://${host}:3000/path?secret=value#fragment`;
    return { page_id: host, title: url, url, active: false };
  });
  w.fake.pageInfos.set('svc-chrome', [publicPage, ...loopbackPages]);
  assert.deepEqual((await listed()).apps.find(service => service.name === start.name)?.pages, [
    publicPage,
    ...loopbackPages.map(page => ({ ...page, title: '', url: `http://${page.page_id}:3000/path` })),
  ]);
  const attach = await w.browser.vnc(start.vnc_id);
  assert.ok(attach);
  const ws: BinarySocket = { sendBinary: () => true, onData() {}, onDrain() {}, onClose() {}, close() {}, closed: false };
  attach(ws);
  assert.ok(w.fake.calls.includes('vnc svc-chrome'));
  assert.equal(serviceItem.parse(ok(await w.user('browsers.stop', { name: start.name }))).status, 'stopped');
  assert.equal(serviceItem.parse(ok(await w.user('browsers.clear_profile', { name: start.name }))).status, 'stopped');
  assert.ok(w.fake.calls.includes('clear chrome'));
  assert.equal(failed(await w.exec(W1, 'browsers.list', {})).code, 'NOT_FOUND');
});

test('接管可切换和关闭手动弹窗；关闭 Agent 页面立即清除归属', async t => {
  const w = world(t, { approved: ['browser.new_page'] });
  const popup = { target: 'chrome', page_id: 'manual-popup' };
  for (const cmd of ['browsers.activate_page', 'browsers.close_page']) {
    assert.match(failed(await w.user(cmd, popup)).message, /浏览器未启动/);
    assert.match(failed(await w.user(cmd, { ...popup, target: 'bad' })).message, /没有这个浏览器/);
    for (const invalid of [{ ...popup, page_id: ' ' }, { ...popup, extra: 1 }]) {
      assert.equal(failed(await w.user(cmd, invalid)).code, 'INVALID_ARGUMENTS');
    }
    assert.equal(failed(await w.exec(W1, cmd, popup)).code, 'NOT_FOUND');
  }
  assert.deepEqual(w.fake.calls, []);
  await w.browser.startup();
  const opened = page.parse(ok(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://example.com' })));
  w.fake.pages.get('svc-chrome')?.add(popup.page_id);
  w.fake.calls.length = 0;
  assert.deepEqual(ok(await w.user('browsers.activate_page', popup)), { activated: true });
  assert.deepEqual(ok(await w.user('browsers.close_page', popup)), { closed: true });
  assert.deepEqual(w.fake.calls, ['rpc svc-chrome activate_page', 'rpc svc-chrome close_page']);
  assert.equal(w.fake.pages.get('svc-chrome')?.has(popup.page_id), false);
  assert.equal(failed(await w.user('browsers.activate_page', popup)).code, 'INVALID_ARGUMENTS');
  assert.deepEqual(ok(await w.user('browsers.close_page', { target: 'chrome', page_id: opened.page_id })), { closed: true });
  w.fake.calls.length = 0;
  await w.browser.closeFor(W1);
  assert.equal(failed(await w.exec(W1, 'browser.screenshot', { host: 'chrome', page_id: opened.page_id })).code, 'INVALID_ARGUMENTS');
  assert.deepEqual(w.fake.calls, []);
});

test('已下线的浏览器命令不可调用', async t => {
  const w = world(t);
  for (const cmd of ['browsers.renew', 'browsers.new_tab', 'browsers.new_page', 'browsers.clear_state']) {
    assert.equal(failed(await w.user(cmd, { name: 'chrome' })).code, 'NOT_FOUND');
  }
  assert.equal(failed(await w.user('browser.renew', { host: 'chrome' })).code, 'NOT_FOUND');
});

const HOUR = 3_600_000;
function leaseWorld(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse(AT) });
  const w = world(t, { now: () => new Date(), approved: ['browser.new_page'] });
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const list = async () => z.object({ apps: z.array(serviceItem) }).parse(ok(await w.user('browsers.list', {}))).apps;
  return { ...w, advance, list };
}

test('手动启动后空闲一小时仅删除容器，轮询不续期，下次开页按需启动', async t => {
  const w = leaseWorld(t);
  w.fake.volumes.add('chrome');
  const started = serviceItem.parse(ok(await w.user('browsers.start', { name: 'chrome' })));
  assert.equal(started.expires_at, new Date(Date.now() + HOUR).toISOString());
  await w.advance(HOUR - 1);
  assert.equal((await w.list())[0].expires_at, started.expires_at);
  await w.advance(1);
  assert.equal((await w.list())[0].expires_at, null);
  assert.deepEqual(w.fake.calls.filter(c => /^(stop|clear) /.test(c)), ['stop chrome']);
  assert.ok(w.fake.volumes.has('chrome'));
  ok(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://example.com' }));
  assert.equal(w.fake.calls.filter(c => c === 'start chrome').length, 2);
});

test('桥未就绪也会回收已启动的容器，停止失败记错并在下个空闲周期重试', async t => {
  const w = leaseWorld(t);
  w.fake.ensureFault = new Error('桥未就绪');
  failed(await w.user('browsers.start', { name: 'chrome' }));
  w.fake.stopFault = () => { throw new Error('private error'); };
  await w.advance(HOUR);
  assert.ok(w.fake.running.has('svc-chrome'));
  assert.match(w.logs[0], /^error browser .*chrome/);
  assert.doesNotMatch(w.logs[0], /private error/);
  w.fake.stopFault = undefined;
  await w.advance(HOUR);
  assert.equal(w.fake.running.size, 0);
  assert.match(w.logs[1], /^info browser .*chrome/);
});

test('启动接管和后续发现的实例独立计时，工具调用顺延，过期清除页面归属', async t => {
  const w = leaseWorld(t);
  w.fake.running.add('svc-firefox');
  await w.browser.startup();
  await w.advance(HOUR / 2);
  w.fake.running.add('svc-chrome');
  const [chrome, firefox] = await w.list();
  assert.equal(firefox.expires_at, new Date(Date.parse(AT) + HOUR).toISOString());
  assert.equal(chrome.expires_at, new Date(Date.now() + HOUR).toISOString());
  const { page_id } = page.parse(ok(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://example.com' })));
  await w.advance(HOUR / 2);
  assert.deepEqual([...w.fake.running], ['svc-chrome']);
  const snapshot = () => w.exec(W1, 'browser.snapshot', { host: 'chrome', page_id });
  ok(await snapshot());
  await w.advance(HOUR - 1);
  assert.ok(w.fake.running.has('svc-chrome'));
  await w.advance(1);
  assert.equal(failed(await snapshot()).code, 'INVALID_ARGUMENTS');
  assert.equal(w.fake.running.size, 0);
});

test('browser.renew 只延长当前租期，默认一小时，校验分钟数，停止时不拉起', async t => {
  const w = leaseWorld(t);
  await w.browser.startup();
  const renew = (minutes?: number) => w.exec(W1, 'browser.renew', { host: 'firefox', ...(minutes === undefined ? {} : { minutes }) });
  assert.deepEqual(ok(await renew()), { ok: true, running: false, expires_at: null, remaining_sec: 0 });
  assert.equal(w.fake.running.size, 0);
  ok(await w.user('browsers.start', { name: 'firefox' }));
  await w.advance(HOUR / 2);
  assert.deepEqual(ok(await renew()), { ok: true, running: true, expires_at: new Date(Date.now() + HOUR).toISOString(), remaining_sec: 3600 });
  const extended = { ok: true, running: true, expires_at: new Date(Date.now() + 3 * HOUR).toISOString(), remaining_sec: 10800 };
  assert.deepEqual(ok(await renew(180)), extended);
  assert.deepEqual(ok(await renew(1)), extended);
  for (const minutes of [0, -1, 1.5, 181, NaN]) assert.equal(failed(await renew(minutes)).code, 'INVALID_ARGUMENTS');
  await w.advance(HOUR);
  ok(await w.user('browsers.start', { name: 'firefox' }));
  assert.equal((await w.list())[1].expires_at, extended.expires_at);
  await w.advance(2 * HOUR);
  assert.equal(w.fake.running.size, 0);
});

test('在途操作不被回收，完成后重新计时', async t => {
  const w = leaseWorld(t);
  await w.browser.startup();
  const entered = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const rpc = w.container.rpc;
  w.container.rpc = async (...args) => {
    entered.resolve();
    await done.promise;
    return rpc(...args);
  };
  const call = w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://example.com' });
  await entered.promise;
  await w.advance(2 * HOUR);
  assert.ok(w.fake.running.has('svc-chrome'));
  done.resolve();
  ok(await call);
  await w.advance(HOUR - 1);
  assert.ok(w.fake.running.has('svc-chrome'));
  await w.advance(1);
  assert.equal(w.fake.running.size, 0);
});

test('noVNC 最后一人断开后才开始计算空闲时间', async t => {
  const w = leaseWorld(t);
  ok(await w.user('browsers.start', { name: 'chrome' }));
  const attach = await w.browser.vnc('svc:chrome');
  assert.ok(attach);
  const disconnect: (() => void)[] = [];
  for (let i = 0; i < 2; i++) {
    attach({ sendBinary: () => true, onData() {}, onDrain() {}, onClose(fn) { disconnect.push(fn); }, close() {}, closed: false });
  }
  disconnect[0]();
  await w.advance(2 * HOUR);
  assert.equal((await w.list())[0].expires_at, new Date(Date.now() + HOUR).toISOString());
  disconnect[1]();
  await w.advance(HOUR - 1);
  assert.ok(w.fake.running.has('svc-chrome'));
  await w.advance(1);
  assert.equal(w.fake.running.size, 0);
});

test('P1-4 noVNC 接入与空闲到期串行防竞态：容器检查期间到期定时器触发不误停，握手取消或异常自动释放并重新计时', async t => {
  const w = leaseWorld(t);
  ok(await w.user('browsers.start', { name: 'chrome' }));
  await w.advance(HOUR - 10);

  // 复现竞态：vnc() 已进入串行门禁并正在检查容器存活，此时 1 小时空闲定时器恰好到期触发。
  const origIsRunning = w.container.isRunning;
  const enteredInspect = Promise.withResolvers<void>();
  const finishInspect = Promise.withResolvers<void>();
  w.container.isRunning = async (...args) => {
    enteredInspect.resolve();
    await finishInspect.promise;
    return origIsRunning(...args);
  };

  const pendingAttach = w.browser.vnc('svc:chrome');
  await enteredInspect.promise;
  // 推进时钟跨过原定到期点，使空闲回收回调排队在 vnc() 门禁之后。
  await w.advance(20);
  w.container.isRunning = origIsRunning;
  finishInspect.resolve();

  const attach = await pendingAttach;
  assert.ok(attach);
  // 握手完成（attach(ws) 调用）前即使再推进 1 小时，预占的 viewer 租期也必须阻止回收。
  await w.advance(HOUR);
  assert.ok(w.fake.running.has('svc-chrome'));

  let onWsClose: (() => void) | undefined;
  const makeWs = (): BinarySocket => ({
    sendBinary: () => true,
    onData() {},
    onDrain() {},
    onClose(fn) { onWsClose = fn; },
    close() {},
    closed: false,
  });
  attach(makeWs());
  await w.advance(2 * HOUR);
  assert.ok(w.fake.running.has('svc-chrome'));

  // 断开连接后重新按 1 小时空闲计时回收。
  assert.ok(onWsClose);
  onWsClose();
  await w.advance(HOUR - 1);
  assert.ok(w.fake.running.has('svc-chrome'));
  await w.advance(1);
  assert.equal(w.fake.running.size, 0);

  // 握手阶段失败或连接提前中断（调用 attach.cancel()）须立即释放预占租期并重新安排空闲回收。
  ok(await w.user('browsers.start', { name: 'chrome' }));
  const canceledAttach = await w.browser.vnc('svc:chrome');
  assert.ok(canceledAttach);
  canceledAttach.cancel?.();
  await w.advance(HOUR - 1);
  assert.ok(w.fake.running.has('svc-chrome'));
  await w.advance(1);
  assert.equal(w.fake.running.size, 0);

  // attachVnc 同步抛错时也必须释放租期，不得泄漏 viewers 计数导致永久不回收。
  ok(await w.user('browsers.start', { name: 'chrome' }));
  const origAttachVnc = w.container.attachVnc;
  w.container.attachVnc = () => { throw new Error('exec attach failed'); };
  const throwingAttach = await w.browser.vnc('svc:chrome');
  assert.ok(throwingAttach);
  assert.throws(() => throwingAttach(makeWs()), /exec attach failed/);
  w.container.attachVnc = origAttachVnc;
  await w.advance(HOUR - 1);
  assert.ok(w.fake.running.has('svc-chrome'));
  await w.advance(1);
  assert.equal(w.fake.running.size, 0);
});

test('daemon 退出取消回收，保留容器供下次接管', async t => {
  const w = leaseWorld(t);
  w.fake.running.add('svc-firefox');
  await w.browser.startup();
  const clear = t.mock.method(globalThis, 'clearTimeout');
  await w.browser.stopAll();
  assert.ok(clear.mock.calls.some(call => call.arguments[0] !== undefined));
  await w.advance(2 * HOUR);
  assert.deepEqual(w.fake.calls, ['cleanup', 'close-rpc']);
  assert.ok(w.fake.running.has('svc-firefox'));
});

test('启动恢复清理旧镜像，不动新镜像或持久化登录态，重新启动使用新镜像', async t => {
  const w = world(t);
  w.fake.running.add('svc-chrome');
  w.fake.running.add('svc-firefox');
  w.fake.images.set('svc-chrome', 'octopus-browser-chrome:1');
  w.fake.volumes.add('chrome');
  await w.browser.startup();
  assert.deepEqual(w.fake.calls, ['cleanup', 'stop chrome']);
  assert.deepEqual([...w.fake.running], ['svc-firefox']);
  assert.equal(await w.browser.vnc('svc:chrome'), null);
  assert.equal(serviceItem.parse(ok(await w.user('browsers.start', { name: 'chrome' }))).status, 'running');
  assert.equal(w.fake.images.get('svc-chrome'), BROWSER_CHROME_IMAGE);
  assert.ok(w.fake.volumes.has('chrome'));
});

test('新镜像安装成功后先清理对应的旧容器，再启用引擎，保留登录态卷', async t => {
  const w = world(t);
  await w.browser.startup();
  w.fake.images.set('svc-firefox', 'octopus-browser-firefox:1');
  w.fake.running.add('svc-chrome');
  w.fake.volumes.add('firefox');
  w.fake.installed = false;
  const build = Promise.withResolvers<void>();
  w.fake.build = () => build.promise;
  const id = 'container:firefox';
  assert.equal(engineView.parse(ok(await w.user('browsers.engine_install', { id }))).status, 'installing');
  assert.equal(w.fake.images.get('svc-firefox'), 'octopus-browser-firefox:1');
  build.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.fake.images.has('svc-firefox'), false);
  assert.deepEqual(w.fake.calls, ['cleanup', 'build', 'stop firefox']);
  assert.equal(w.events.at(-1)?.engine.status, 'ready');
  assert.equal(serviceItem.parse(ok(await w.user('browsers.start', { name: 'firefox' }))).status, 'running');
  assert.equal(w.fake.images.get('svc-firefox'), BROWSER_FIREFOX_IMAGE);
  assert.ok(w.fake.volumes.has('firefox'));
});

test('后台安装合并并发请求，广播进度，失败可重试并自动启用', async t => {
  const w = world(t);
  w.fake.installed = false;
  const id = 'container:firefox';
  const wire = t.mock.method(w.daemon.sockets, 'push', (_message: string) => {});
  const attempt = Promise.withResolvers<void>();
  w.fake.build = () => attempt.promise;
  w.store.setBrowserEngineEnabled(id, false);
  const requested = await Promise.all([w.user('browsers.engine_install', { id }), w.user('browsers.engine_install', { id })]);
  for (const reply of requested) {
    const engine = engineView.parse(ok(reply));
    assert.deepEqual([engine.status, engine.installed, engine.enabled], ['installing', false, false]);
  }
  assert.equal(w.fake.calls.filter(call => call === 'build').length, 1);
  assert.deepEqual(w.events.map(event => event.engine.install?.percent), [0, 25]);
  assert.deepEqual(wire.mock.calls.map(call => JSON.parse(call.arguments[0])), w.events);
  attempt.reject(new Error('private build output'));
  await new Promise(resolve => setImmediate(resolve));
  const failedInstall = w.events.at(-1)?.engine;
  assert.equal(failedInstall?.status, 'not_installed');
  assert.equal(failedInstall?.install?.error, '安装失败，请检查 Docker 与网络后重试。');
  w.fake.build = async () => {};
  assert.equal(engineView.parse(ok(await w.user('browsers.engine_install', { id }))).status, 'installing');
  await new Promise(resolve => setImmediate(resolve));
  const ready = w.events.at(-1)?.engine;
  assert.deepEqual([ready?.status, ready?.installed, ready?.enabled, ready?.install], ['ready', true, true, undefined]);
  w.fake.dockerUp = false;
  const listed = z.object({ engines: z.array(engineView) }).parse(ok(await w.user('browsers.engines', {})));
  assert.equal(listed.engines[1].status, 'unavailable');
  assert.match(failed(await w.user('browsers.engine_install', { id })).message, /Docker 未运行/);
  assert.match(failed(await w.user('browsers.engine_update', { id, enabled: true })).message, /Docker 未运行/);
});

test('安装期间拒绝停用，关停等待安装退出且不再写入状态或发送事件', async t => {
  const w = world(t);
  const id = 'container:firefox';
  const exited = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  w.fake.build = async signal => {
    signal?.addEventListener('abort', () => aborted.resolve(), { once: true });
    await exited.promise;
  };
  await w.browser.startup();
  w.store.setBrowserEngineEnabled(id, false);
  const writes = t.mock.method(w.store, 'setBrowserEngineEnabled');
  const installing = ok(await w.user('browsers.engine_install', { id }));
  assert.equal(engineView.parse(installing).status, 'installing');
  assert.equal(engineView.parse(ok(await w.user('browsers.engine_update', { id, enabled: true }))).status, 'installing');
  const disabled = failed(await w.user('browsers.engine_update', { id, enabled: false }));
  assert.equal(disabled.message, '引擎正在安装中，请等待安装完成后再操作');
  const count = w.events.length;
  let stopped = false;
  const stopping = w.browser.stopAll().then(() => { stopped = true; });
  await aborted.promise;
  assert.equal(stopped, false);
  exited.resolve();
  await stopping;
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(w.store.isBrowserEngineDisabled(id), true);
  assert.equal(w.events.length, count);
});


test('持久化浏览器开页、点击和输入始终先检查确认，自动执行不能放行', async t => {
  const w = world(t);
  await w.browser.startup();
  const host = 'chrome';
  const args = { host, url: 'https://example.com' };
  const request = (id: string, caller = W1) => w.waiting(caller, 'browser.new_page', args, id);
  const decide = (id: number, decision: string) => w.user('approval.decide', { id, decision });
  const first = await request('reject');
  const list = z.object({ approvals: z.array(z.object({ id: z.number(), browser: z.string(), risk: z.string(), reason: z.string() })) });
  assert.deepEqual(list.parse(ok(await w.user('approval.list', {}))).approvals, [{ id: first.id, browser: host, risk: 'external', reason: '使用浏览器（含已保存的登录态）' }]);
  ok(await w.user('project.update', { id: 'p1', auto_run: true }));
  assert.equal(w.store.get(first.id)?.state, 'waiting');
  assert.ok(!w.fake.running.has('svc-chrome'));
  ok(await decide(first.id, 'reject'));
  assert.equal(failed(await first.result).code, 'FORBIDDEN');
  assert.ok(!w.fake.calls.some(call => call.startsWith('start ')));

  const once = await request('once');
  ok(await decide(once.id, 'once'));
  const { page_id } = page.parse(ok(await once.result));
  assert.equal(w.store.get(once.id)?.authorization, 'once');
  assert.deepEqual(w.store.listRules(), []);
  for (const cmd of ['browser.click', 'browser.type']) {
    const action = await w.waiting(W1, cmd, { host, page_id, selector: 'input', ...(cmd === 'browser.type' ? { text: '你好' } : {}) }, cmd);
    const release = w.mailbox.releaseAuto('p1');
    assert.deepEqual(release.released, []);
    release.after();
    ok(await decide(action.id, 'once'));
    ok(await action.result);
  }
  for (const scope of ['project', 'all']) {
    const pending = await request(scope);
    const covered = await request(`${scope}-covered`, W2);
    ok(await decide(pending.id, scope));
    ok(await pending.result);
    ok(await covered.result);
    assert.equal(w.store.get(covered.id)?.authorization, 'rule');
    const [rule] = w.store.listRules();
    assert.deepEqual([rule.scope, rule.cmd, rule.target_id], [scope, 'browser.new_page', 'browser:chrome']);
    ok(await w.exec(W1, 'browser.new_page', args));
    ok(await w.user('rule.revoke', { id: rule.id }));
  }
  const revoked = await request('revoked');
  ok(await decide(revoked.id, 'reject'));
  assert.equal(failed(await revoked.result).code, 'FORBIDDEN');
});


test('内置 browser 固定列出，指令可开关且停用时使待确认请求失效', async t => {
  const w = world(t, { approved: ['browser.new_page'] });
  await w.browser.startup();
  const view = z.object({ name: z.string(), kind: z.literal('builtin'), builtin: z.literal(true),
    cmds: z.array(z.object({ name: z.string(), enabled: z.boolean() })) });
  const list = z.object({ apps: z.array(z.looseObject({ name: z.string() })) });
  const browser = view.parse(list.parse(ok(await w.user('app.list', {}))).apps.find(s => s.name === 'browser'));
  const cmds = browser.cmds.map(c => c.name).sort();
  assert.deepEqual(cmds, [
    'browser.click', 'browser.close', 'browser.navigate', 'browser.new_page',
    'browser.press', 'browser.renew', 'browser.screenshot', 'browser.scroll', 'browser.snapshot',
    'browser.type', 'browser.wait_for',
  ]);
  assert.ok(browser.cmds.every(c => c.enabled));
  assert.equal(failed(await w.user('app.remove', { name: 'browser' })).code, 'INVALID_ARGUMENTS');
  const page = z.object({ page_id: z.string() }).parse(ok(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://example.com' })));
  const click = { host: 'chrome', page_id: page.page_id, selector: 'a' };
  const pending = await w.waiting(W1, 'browser.click', click, 'browser-off');
  w.store.addRule({ scope: 'all', project: null, cmd: 'browser.click', target_id: 'browser:chrome', created_from: null, created_at: AT });
  const stopped = ok(await w.user('app.update', { name: 'browser', cmds: [] }));
  assert.ok(view.parse(stopped).cmds.every(c => !c.enabled));
  assert.deepEqual(z.object({ rules_removed: z.number(), expired_requests: z.array(z.number()) }).parse(stopped), { rules_removed: 2, expired_requests: [pending.id] });
  assert.match(failed(await pending.result).message, /浏览器指令已停用/);
  assert.equal(failed(await w.exec(W1, 'browser.click', click)).code, 'CMD_DISABLED');
  const restarted = view.parse(ok(await w.user('app.update', { name: 'browser', cmds })));
  assert.ok(restarted.cmds.every(c => c.enabled));
  const next = await w.waiting(W1, 'browser.click', click, 'browser-on');
  ok(await w.user('app.update', { name: 'browser', cmds: [] }));
  assert.match(failed(await next.result).message, /浏览器指令已停用/);
});

test('项目默认启用 browser，项目和频道开关控制目标可见性和调用', async t => {
  const w = world(t, { approved: ['browser.new_page'] });
  await w.browser.startup();
  const other = 'w1.ch2.local';
  enlistAgent(w.store, other, { grants: ['browser'], targets: [] });
  const targets = z.object({ targets: z.array(z.object({ type: z.string() })) });
  const visible = async (caller: string) => targets.parse(ok(await w.exec(caller, 'target.list', {}))).targets.some(x => x.type === 'browser');
  const summary = async () => {
    const main = 'main.ch1.local';
    const project = ok(await w.exec(main, 'project.get', {}));
    assert.deepEqual(ok(await w.exec(main, 'project.get', { summary: false })), project);
    const view = ok(await w.exec(main, 'project.get', { summary: true }));
    const aggregate = z.object({ workers: z.array(z.object({ address: z.string() })), desktops: z.array(z.unknown()), targets: z.array(z.unknown()) }).parse(view);
    assert.deepEqual(aggregate.workers.map(worker => worker.address), [W1, W2]);
    assert.deepEqual(aggregate.desktops, []);
    assert.deepEqual(aggregate.targets, targets.extend({ targets: z.array(z.unknown()) }).parse(ok(await w.exec(main, 'target.list', {}))).targets);
    assert.equal(failed(await w.exec(main, 'project.get', { id: 'elsewhere', summary: true })).code, 'INVALID_ARGUMENTS');
    assert.deepEqual(targets.parse(ok(await w.user('project.get', { id: 'p1', summary: true }))).targets, []);
    return targets.parse(view).targets.some(x => x.type === 'browser');
  };
  const open = (caller: string) => w.exec(caller, 'browser.new_page', { host: 'chrome', url: 'https://example.com' });
  assert.equal(await visible(W1), true);
  assert.equal(await summary(), true);
  const { page_id } = z.object({ page_id: z.string() }).parse(ok(await open(W1)));
  const pending = await w.waiting(W1, 'browser.click', { host: 'chrome', page_id, selector: 'a' }, 'project-off');
  ok(await w.user('project.update', { id: 'p1', disabled_apps: ['browser'] }));
  assert.match(failed(await pending.result).message, /browser 在项目 p1 中禁用了/);
  assert.equal(await visible(W1), false);
  assert.equal(await summary(), false);
  assert.equal(failed(await open(W1)).code, 'CMD_DISABLED');
  ok(await w.user('channel.update', { id: 'ch1', apps: { browser: true } }));
  assert.equal(await visible(W1), true);
  assert.equal(await summary(), true);
  assert.equal(await visible(other), false);
  ok(await open(W1));
  ok(await w.user('project.update', { id: 'p1', disabled_apps: [] }));
  assert.equal(await visible(other), true);
  ok(await w.user('channel.update', { id: 'ch1', apps: { browser: false } }));
  assert.equal(await visible(W1), false);
  assert.equal(await summary(), false);
  assert.equal(failed(await open(W1)).code, 'CMD_DISABLED');
  ok(await open(other));
  ok(await w.user('channel.update', { id: 'ch1', apps: {} }));
  assert.equal(await visible(W1), true);
  assert.equal(await summary(), true);
  ok(await open(W1));
});

test('browser 新增能力：snapshot、scroll、wait_for、press、navigate', async t => {
  const w = world(t, { approved: ['browser.new_page', 'browser.press', 'browser.navigate'] });
  await w.browser.startup();
  const { page_id } = z.object({ page_id: z.string() }).parse(ok(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://example.com' })));

  const snap = z.object({ page_id: z.string(), url: z.string(), title: z.string(), snapshot: z.string() })
    .parse(ok(await w.exec(W1, 'browser.snapshot', { host: 'chrome', page_id })));
  assert.deepEqual(snap, { page_id, url: 'https://example.com', title: 'Example', snapshot: 'button "OK"' });

  const scrolled = z.object({ page_id: z.string(), scroll_x: z.number(), scroll_y: z.number() })
    .parse(ok(await w.exec(W1, 'browser.scroll', { host: 'chrome', page_id, direction: 'down', amount: 400 })));
  assert.equal(scrolled.scroll_y, 400);

  const waited = z.object({ page_id: z.string(), matched: z.literal(true) })
    .parse(ok(await w.exec(W1, 'browser.wait_for', { host: 'chrome', page_id, selector: '#ready', timeout_ms: 2000 })));
  assert.equal(waited.matched, true);

  const pressed = z.object({ page_id: z.string(), url: z.string(), title: z.string() })
    .parse(ok(await w.exec(W1, 'browser.press', { host: 'chrome', page_id, key: 'Enter' })));
  assert.equal(pressed.url, 'https://example.com');

  const nav = z.object({ page_id: z.string(), url: z.string(), title: z.string() })
    .parse(ok(await w.exec(W1, 'browser.navigate', { host: 'chrome', page_id, action: 'reload' })));
  assert.equal(nav.url, 'https://example.com/nav');

  // 别的 worker 不能操作该页面
  assert.equal(failed(await w.exec(W2, 'browser.snapshot', { host: 'chrome', page_id })).code, 'INVALID_ARGUMENTS');
});

test('browser 域名白名单/黑名单：拦非法协议与非白名单域名，auto_run 放行白名单只读开页但不放行写操作', async t => {
  const w = world(t);
  await w.browser.startup();
  ok(await w.user('app.update', {
    name: 'browser',
    config: { allow_domains: ['docs.example.com', '*.allowed.test'], deny_domains: ['secret.allowed.test'] },
  }));
  ok(await w.user('project.update', { id: 'p1', auto_run: true }));

  // 白名单域名在 auto_run 下免确认直接打开
  const opened = z.object({ page_id: z.string() })
    .parse(ok(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://docs.example.com/guide' })));
  // 子域名通配符匹配
  ok(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://api.allowed.test/v1' }));

  // 黑名单优先于白名单
  const denied = failed(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://secret.allowed.test/admin' }));
  assert.equal(denied.code, 'FORBIDDEN');
  // 非白名单域名被拒
  const blocked = failed(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://evil.org/' }));
  assert.equal(blocked.code, 'FORBIDDEN');
  // 非法协议被拒
  const badScheme = failed(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'file:///etc/passwd' }));
  assert.equal(badScheme.code, 'INVALID_ARGUMENTS');

  // 白名单只放行只读开页；press / navigate / click 仍须审批
  for (const [cmd, args] of [
    ['browser.click', { host: 'chrome', page_id: opened.page_id, selector: 'a' }],
    ['browser.press', { host: 'chrome', page_id: opened.page_id, key: 'Enter' }],
    ['browser.navigate', { host: 'chrome', page_id: opened.page_id, action: 'back' }],
  ] as const) {
    const pending = await w.waiting(W1, cmd, args, `wl-${cmd}`);
    ok(await w.user('approval.decide', { id: pending.id, decision: 'reject' }));
    assert.equal(failed(await pending.result).code, 'FORBIDDEN');
  }
});

test('P0-1 browser 域名防绕过：IPv4 映射 IPv6、多重点号拦截，以及重定向至违禁域名时自动关页且不返回快照/不存截图', async t => {
  // IPv4-mapped IPv6 与多重点号拦截
  assert.throws(() => checkBrowserUrl('http://[::ffff:127.0.0.1]/admin', [], ['127.0.0.1']), /被禁止访问/);
  assert.throws(() => checkBrowserUrl('http://[::ffff:7f00:1]/admin', [], ['127.0.0.1']), /被禁止访问/);
  assert.throws(() => checkBrowserUrl('http://127.0.0.1/admin', [], ['::ffff:127.0.0.1']), /被禁止访问/);
  assert.throws(() => checkBrowserUrl('https://evil.com../path', [], ['evil.com']), /被禁止访问/);
  assert.throws(() => checkBrowserUrl('https://sub.evil.com.../path', [], ['*.evil.com']), /被禁止访问/);
  assert.ok(checkBrowserUrl('http://[::ffff:127.0.0.1]/ok', ['127.0.0.1'], []));
  assert.ok(checkBrowserUrl('https://docs.example.com../guide', ['docs.example.com'], []));

  const w = world(t, { approved: ['browser.new_page', 'browser.click', 'browser.press', 'browser.navigate'] });
  await w.browser.startup();
  ok(await w.user('app.update', {
    name: 'browser',
    config: { allow_domains: ['docs.example.com'], deny_domains: ['127.0.0.1'] },
  }));

  // new_page 重定向至违禁域名 -> 自动 close_page 并抛 FORBIDDEN
  w.fake.urlOverride = m => m === 'new_page' ? 'http://[::ffff:127.0.0.1]/secret' : undefined;
  const redirNew = failed(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://docs.example.com/start' }));
  assert.equal(redirNew.code, 'FORBIDDEN');
  assert.ok(w.fake.calls.includes('rpc svc-chrome close_page'));
  assert.equal(w.fake.pages.get('svc-chrome')?.size ?? 0, 0);

  // click 跳转至非白名单域名 -> 自动关页并移除归属
  w.fake.urlOverride = m => m === 'click' ? 'https://evil.org/leak' : undefined;
  const p1 = page.parse(ok(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://docs.example.com/a' })));
  w.fake.calls.length = 0;
  assert.equal(failed(await w.exec(W1, 'browser.click', { host: 'chrome', page_id: p1.page_id, selector: 'a' })).code, 'FORBIDDEN');
  assert.ok(w.fake.calls.includes('rpc svc-chrome close_page'));
  assert.equal(failed(await w.exec(W1, 'browser.snapshot', { host: 'chrome', page_id: p1.page_id })).code, 'INVALID_ARGUMENTS');

  // screenshot 截图前检测到页面已跳转到违禁域名 -> 自动关页、不保存任何截图产物
  w.fake.urlOverride = undefined;
  const p2 = page.parse(ok(await w.exec(W1, 'browser.new_page', { host: 'chrome', url: 'https://docs.example.com/b' })));
  w.fake.pageInfos.set('svc-chrome', [{ page_id: p2.page_id, title: 'Leak', url: 'https://evil.org/secret', active: true }]);
  w.fake.calls.length = 0;
  assert.equal(failed(await w.exec(W1, 'browser.screenshot', { host: 'chrome', page_id: p2.page_id })).code, 'FORBIDDEN');
  assert.ok(w.fake.calls.includes('rpc svc-chrome close_page'));
  assert.ok(!w.fake.calls.includes('rpc svc-chrome screenshot'));
  assert.equal(w.store.listArtifacts('p1', { limit: 10, offset: 0 }).total, 0);
});
