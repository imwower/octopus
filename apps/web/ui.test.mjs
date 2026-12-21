// apps/web/ui.js：设置各页共用的字段、服务凭证规则和模型选项。
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { browsersPages } from './pages/browsers.js';
import { activityPanel } from './pages/activity.js';
import { credentialPages } from './pages/credentials.js';
import { approvalPages } from './pages/approvals.js';
import { accountPages } from './pages/accounts.js';
import assert from 'node:assert/strict';
import { esc, dutyHtml, field, appFieldLabel, acceptsAppCredential, opHtml, modelOptions, modelLabel, modelChecks, toggleModel, managedConnectorTag } from './ui.js';

test('字段：值转义后写进 HTML，密码和凭证内容不写，错误挂在字段上', () => {
  const m = { form: { name: '<b>', secret: 'fake-secret-value' }, errs: { name: '已有同名凭证' } };
  const html = field('name', '名称', { req: true }, m);
  assert.match(html, /value="&lt;b&gt;"/);
  assert.match(html, /aria-invalid="true" aria-describedby="e-name"/);
  assert.match(html, /<span class="field-err" id="e-name">已有同名凭证<\/span>/);
  const secret = field('secret', '令牌', { type: 'password', secret: true }, m) + field('secret', '密钥', { secret: true, multi: true }, m);
  assert.doesNotMatch(secret, /fake-secret-value/);
  assert.equal((secret.match(/data-secret="1"/g) ?? []).length, 2);
  assert.equal(esc('a"b\'c&'), 'a&quot;b&#39;c&amp;');
});

test('服务凭证：按认证模式和纯凭证类型筛选', () => {
  const auth = { mode: 'optional', types: ['token', 'password', 'headers'] };
  for (const type of auth.types) assert.equal(acceptsAppCredential(auth, { type }), true);
  assert.equal(acceptsAppCredential(auth, { type: 'key' }), false);
  assert.equal(acceptsAppCredential(auth, null), false);
  assert.equal(acceptsAppCredential({ mode: 'none' }, { type: 'token' }), false);
  assert.equal(acceptsAppCredential({ mode: 'required', types: ['token'] }, { type: 'password' }), false);
});

test('模型选项：引用是 提供商 id/模型，显示为“模型 · 提供商”；不能做 Agent 的不列', () => {
  const providers = [{ id: 'zhipu', name: 'Zhipu', models: ['glm-4.6', 'embed-1'], model_capabilities: { 'glm-4.6': { agent: null }, 'embed-1': { agent: false } } }];
  assert.deepEqual(modelOptions(providers), [{ ref: 'zhipu/glm-4.6', label: 'glm-4.6 · Zhipu' }]);
  assert.equal(modelLabel('zhipu/glm-4.6', providers), 'glm-4.6 · Zhipu');
  assert.equal(modelLabel('gone/model-x', providers), 'gone/model-x');
});

test('请求：HTTP 方法单独标出，其余照原样', () => {
  assert.equal(opHtml('POST /orders/{id}'), '<span class="method">POST</span> <code>/orders/{id}</code>');
  assert.equal(opHtml('search_docs'), '<code>search_docs</code>');
});

test('职责正文：内置的按行放出来给 i18n 翻译，自定义的不翻译', () => {
  assert.equal(dutyHtml({ source: 'builtin', effective: '第一行\n<第二行>' }), '<p class="prompt">第一行<br>&lt;第二行&gt;</p>');
  assert.equal(dutyHtml({ source: 'project', effective: '我写的\n职责' }), '<p class="prompt" translate="no">我写的\n职责</p>');
});

test('worker 可用模型的勾选：按候选顺序；只剩一个时不能取消；只剩失效引用时勾上能用的就换掉它', () => {
  const providers = [{ id: 'z', name: 'Zhipu', models: ['a', 'b'] }];
  assert.deepEqual(toggleModel(providers, ['z/b'], 'z/a', true), ['z/a', 'z/b']);
  assert.deepEqual(toggleModel(providers, ['z/a', 'z/b'], 'z/a', false), ['z/b']);
  assert.deepEqual(toggleModel(providers, ['gone/x'], 'z/a', true), ['z/a']);
  const html = modelChecks(providers, ['z/b', 'gone/x'], 'data-pick');
  assert.match(html, /data-pick="z\/b" checked><span class="pool-model"><code translate="no">b · Zhipu<\/code><\/span>/);
  assert.match(html, /data-pick="gone\/x" checked>/);
  assert.match(modelChecks(providers, ['z/b'], 'data-pick'), /data-pick="z\/b" checked disabled/);
});


test('画布抽屉和信息抽屉分别记住拖拽宽度', t => {
  const state = {}, tab = { panel: true }, props = new Map(), capture = [];
  const app = {
    getBoundingClientRect: () => ({ right: 1440 }),
    style: { setProperty: (key, value) => props.set(key, value) },
    setAttribute: (key, value) => props.set(key, value),
    removeAttribute: key => props.delete(key),
  };
  const previousWindow = globalThis.window, previousDocument = globalThis.document;
  globalThis.window = { innerWidth: 1440 };
  globalThis.document = { querySelector: () => app };
  t.after(() => {
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
  });
  const activity = activityPanel({
    P: { active: 'c1' }, S: {}, tabOf: () => tab,
    state: (key, init) => state[key] ??= init(),
  }, { browser: { wide: true, select() {}, unmount() {}, focusWindow: () => false, overlayOpen: () => false } });
  const event = {
    pointerId: 7, button: 0, target: { closest: () => true },
    currentTarget: { setPointerCapture: id => capture.push(id) }, preventDefault() {},
  };
  const drag = width => {
    activity.resize({ ...event, type: 'pointerdown' });
    assert.equal(props.get('data-drawer-resizing'), '');
    activity.resize({ ...event, type: 'pointermove', clientX: 1440 - width });
    assert.equal(props.get('--drawer-custom'), `${width}px`);
    activity.resize({ ...event, type: 'pointerup' });
    assert.equal(props.has('data-drawer-resizing'), false);
  };
  drag(475);
  assert.match(activity.layout('c1'), /--drawer-custom:475px/);
  activity.openTool('browser');
  assert.match(activity.layout('c1'), /data-drawer-wide/);
  assert.doesNotMatch(activity.layout('c1'), /--drawer-custom/);
  drag(750);
  activity.acts['activity-tab']({ dataset: { tab: 'records' } });
  assert.match(activity.layout('c1'), /--drawer-custom:475px/);
  activity.openTool('browser');
  assert.match(activity.layout('c1'), /--drawer-custom:750px/);
  window.innerWidth = 1000;
  activity.resize({ ...event, type: 'pointerdown' });
  assert.deepEqual(capture, [7, 7]);
});


test('悬浮窗拖出阈值、八方向缩放、异常释放和视口钳制', t => {
  const previous = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage };
  t.after(() => Object.assign(globalThis, previous));
  const saved = new Map(), classes = new Set(), rules = new Map();
  const win = { classList: { add: k => classes.add(k), remove: (...keys) => keys.forEach(k => classes.delete(k)) },
    style: { setProperty: (key, value) => rules.set(key, value) } };
  globalThis.window = { innerWidth: 1400, innerHeight: 900 };
  const zone = { classList: { toggle: (key, active) => active ? classes.add(key) : classes.delete(key) } };
  globalThis.document = { querySelector: selector => ({ '.br-window': win, '.br-dock-zone': zone })[selector] };
  globalThis.localStorage = { getItem: k => saved.get(k), setItem: (k, v) => saved.set(k, v) };
  let state, floated = 0, docked, released = 0;
  const browser = browsersPages({ P: { busy: {} }, S: {}, data: () => ({ value: { services: [] } }),
    need: () => ({}), state: (_key, init) => state ??= init(), refresh() {}, render() {},
    channelOf: () => true, openTab() {}, openDrawerTool(id, name) { docked = [id, name]; },
    floatDrawerBrowser() { floated++; browser.open('chrome', false, 'ch'); } });
  const root = { setPointerCapture() {}, hasPointerCapture: () => true, releasePointerCapture() { released++; } };
  const gesture = kind => {
    const handle = { dataset: { brHandle: kind }, setPointerCapture() {}, closest: s => s === '[data-br-handle]' ? handle : null };
    return (type, clientX, clientY, target = handle) => browser.pointer({ type, target, clientX, clientY, pointerId: 3, button: 0, currentTarget: root, preventDefault() {} });
  };
  const tab = gesture('tab');
  tab('pointerdown', 100, 100); tab('pointermove', 135, 100); tab('pointerup', 135, 100);
  assert.equal(floated, 0);
  tab('pointerdown', 100, 100); tab('pointermove', 137, 100); tab('pointerup', 137, 100);
  assert.equal(floated, 1);
  assert.equal(classes.size, 0);
  assert.equal(JSON.parse(saved.get('octopus-browser-window')).x, 57);
  for (const direction of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']) {
    browser.open('chrome');
    const before = { ...state.g }, resize = gesture(direction);
    resize('pointerdown', 100, 100); resize('pointermove', 120, 115);
    assert.equal(state.g.w, before.w + (direction.includes('e') ? 20 : direction.includes('w') ? -20 : 0));
    assert.equal(state.g.h, before.h + (direction.includes('s') ? 15 : direction.includes('n') ? -15 : 0));
    assert.ok(classes.has('is-resizing'));
    resize('lostpointercapture', 120, 115, root);
    assert.equal(classes.size, 0);
  }
  const move = gesture('move');
  move('pointerdown', 100, 100); move('pointermove', -2000, 2000); move('pointercancel', -2000, 2000);
  assert.equal(state.g.x, 8);
  assert.equal(state.g.y, 740);
  move('pointerdown', 100, 100); move('pointermove', 2000, -2000); move('pointerup', 2000, -2000);
  assert.equal(state.g.x + state.g.w, 1392);
  assert.equal(state.g.y, 8);
  browser.close();
  tab('pointerdown', 1350, 100); tab('pointermove', 1390, 100); tab('pointerup', 1390, 100);
  assert.equal(state.g.x + state.g.w, 1392);
  assert.equal(classes.size, 0);
  const geometry = { ...state.g };
  move('pointerdown', 1370, 100); move('pointermove', 1373, 100); move('pointerup', 1373, 100);
  assert.equal(browser.overlayOpen(), true);
  move('pointerdown', 1000, 100); move('pointermove', 1370, 100);
  assert.ok(classes.has('is-active'));
  move('pointermove', 1000, 100); move('pointerup', 1000, 100);
  assert.equal(classes.size, 0);
  assert.equal(browser.overlayOpen(), true);
  move('pointerdown', 1000, 100); move('pointermove', 1370, 100); move('pointerup', 1370, 100);
  assert.equal(browser.overlayOpen(), false);
  assert.deepEqual(docked, ['browser', 'chrome']);
  browser.open('chrome', false, 'ch');
  move('pointerdown', 900, 100); move('pointermove', 800, 150);
  const beforeRelease = released;
  window.innerWidth = 390; window.innerHeight = 844;
  browser.resizeWindow();
  assert.equal(released, beforeRelease + 1);
  assert.equal(classes.size, 0);
  assert.equal(browser.overlayOpen(), false);
  assert.deepEqual(docked, ['browser', 'chrome']);
  window.innerWidth = 1400; window.innerHeight = 900;
  browser.open('chrome');
  assert.deepEqual(state.g, geometry);
  window.innerWidth = 390;
  browser.resizeWindow();
  assert.equal(browser.overlayOpen(), true);
  assert.equal(browser.desktop(), false);
});

test('内置应用配置字段可翻译，外部字段名称转义后原样显示', () => {
  assert.equal(appFieldLabel({ name: 'allow_domains', label: '允许域名' }), '<span>允许域名</span>');
  assert.equal(appFieldLabel({ name: 'tenant', label: '<Tenant>' }), '<span translate="no">&lt;Tenant&gt;</span>');
});

test('私钥文件载入：读取中禁保存、过期回调不覆盖、校验失败保留已载入值、提交中拦截变更', () => {
  const readers = [], inputs = [], submits = [];
  const prevDoc = globalThis.document, prevReader = globalThis.FileReader;
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'input');
      const listeners = {};
      const el = {
        type: '', value: '', files: [], clicked: false,
        addEventListener(ev, fn) { listeners[ev] = fn; },
        click() { this.clicked = true; },
        fireChange(file) { this.files = file ? [file] : []; listeners.change?.(); },
      };
      inputs.push(el);
      return el;
    },
  };
  globalThis.FileReader = class {
    readAsText(file) { this.file = file; readers.push(this); }
  };
  try {
    const P = { modal: null };
    const S = { focus: null };
    const ctx = {
      P, S,
      state: (_k, init) => init(),
      data: () => ({ value: [] }),
      openModal(m) { P.modal = { errs: {}, form: {}, ...m }; },
      readModal() {},
      failModal(errs) { Object.assign(P.modal, { errs, busy: false }); },
      render() {},
      submit(...args) { submits.push(args); },
      refresh() {}, refreshRules() {}, refreshApprovals() {},
    };
    const mod = credentialPages(ctx);
    mod.acts['cred-add']();
    mod.onChange({ target: { id: 'f-cred-type', value: 'key' } });
    P.modal.form.name = 'ssh-key';

    // 1. 独立 input 触发读取；读取中禁保存且 cred-save 被拦截。
    mod.acts['cred-key-pick']();
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].clicked, true);
    inputs[0].fireChange({ name: 'first.pem', size: 32 });
    assert.equal(P.modal.keyReading, true);
    assert.match(mod.modals.cred(P.modal).actions, /data-act="cred-save" disabled/);
    mod.acts['cred-save']();
    assert.equal(submits.length, 0);

    // 2. 连续选择第二个文件：第一个过期回调到达时不得覆盖第二个文件。
    mod.acts['cred-key-pick']();
    inputs[1].fireChange({ name: 'second.pem', size: 40 });
    assert.equal(readers.length, 2);
    readers[1].result = 'SECOND-KEY';
    readers[1].onload();
    assert.equal(P.modal.keyReading, false);
    assert.equal(P.modal.keyFile, 'second.pem');
    assert.equal(P.modal.form.secret, 'SECOND-KEY');

    readers[0].result = 'STALE-FIRST-KEY';
    readers[0].onload();
    assert.equal(P.modal.keyFile, 'second.pem');
    assert.equal(P.modal.form.secret, 'SECOND-KEY');

    // 3. 后续文件校验失败（超大、含空字节、读取出错）保留已载入文件名与密文。
    mod.onDrop({ dataTransfer: { files: [{ name: 'huge.pem', size: 65 * 1024 }] } });
    assert.equal(P.modal.errs.secret, '私钥文件过大（上限 64 KB）');
    assert.equal(P.modal.keyFile, 'second.pem');
    assert.equal(P.modal.form.secret, 'SECOND-KEY');

    mod.onDrop({ dataTransfer: { files: [{ name: 'bin.key', size: 16 }] } });
    readers[2].result = 'abc\0def';
    readers[2].onload();
    assert.equal(P.modal.errs.secret, '请选择文本格式的私钥文件');
    assert.equal(P.modal.keyFile, 'second.pem');
    assert.equal(P.modal.form.secret, 'SECOND-KEY');

    // 4. 提交中（busy）拦截文件选择、拖拽与清除。
    P.modal.busy = true;
    mod.acts['cred-key-pick']();
    assert.equal(inputs.length, 2);
    mod.onDrop({ dataTransfer: { files: [{ name: 'ignored.pem', size: 16 }] } });
    assert.equal(readers.length, 3);
    mod.acts['cred-key-clear']();
    assert.equal(P.modal.keyFile, 'second.pem');
    assert.equal(P.modal.form.secret, 'SECOND-KEY');
  } finally {
    globalThis.document = prevDoc;
    globalThis.FileReader = prevReader;
  }
});

test('应用配置 repos 仅按换行拆分以保留 URL 中的逗号，域名列表仍支持逗号拆分', async () => {
  const { appPages } = await import('./pages/apps.js');
  const submitted = [];
  const state = {};
  const gitApp = {
    name: 'git_main', connector: 'git', builtin: false, kind: 'connector',
    credential: null, config: { base_url: 'http://127.0.0.1:8789' },
    options_schema: {
      auth: { mode: 'optional', types: ['token', 'password', 'key'] },
      fields: [
        { name: 'base_url', label: '服务地址', type: 'url', required: true },
        { name: 'repos', label: '允许仓库', type: 'list' },
      ],
    },
    cmds: [], projects: [],
  };
  const P = { modal: null, busy: {} };
  const ctx = {
    S: { focus: null },
    P,
    state: (k, init) => (state[k] ??= init()),
    data: k => ({ value: k === 'apps' ? [gitApp] : [] }),
    openModal: m => { P.modal = { errs: {}, ...m }; },
    readModal: () => {},
    failModal: (errs) => { P.modal.errs = errs; },
    closeModal: () => { P.modal = null; },
    render: () => {},
    submit: async (_m, _key, cmd, args) => { submitted.push({ cmd, args }); },
    refresh: async () => {},
    refreshRules: () => {},
    refreshApprovals: () => {},
    gone: () => false,
  };
  const mod = appPages(ctx);
  mod.acts['svc-edit']({ dataset: { v: 'git_main' } });
  P.modal.form['config:repos'] = 'https://example.com/org/team,archive.git\nhttps://example.com/org/other.git';
  mod.acts['svc-save']();
  await Promise.resolve();
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0].args.config.repos, [
    'https://example.com/org/team,archive.git',
    'https://example.com/org/other.git',
  ]);
});

test('提供商编辑：P1-2 改地址须重填密钥，P1-8 局域网旧 HTTP 仅改禁用模型不传 base_url，P1-9 过期删除不关其他弹窗', async () => {
  const { configPages } = await import('./pages/config.js');
  const submitted = [];
  const cmdCalls = [];
  const state = {};
  const lanProv = {
    id: 'lan-ollama', name: 'LAN Ollama', auth: 'api_key', runtime: 'claude', api: 'anthropic',
    base_url: 'http://192.168.1.50:11434/anthropic', key_set: true,
    models: ['qwen-a', 'qwen-b'], disabled_models: [], status: 'available',
  };
  const otherProv = {
    id: 'other-p', name: 'Other', auth: 'api_key', runtime: 'claude', api: 'anthropic',
    base_url: 'https://other.example', key_set: true,
    models: ['m1'], disabled_models: [], status: 'available',
  };
  const P = { modal: null, busy: {} };
  let closeCount = 0;
  let pendingDeleteDone = null;
  const ctx = {
    S: { focus: null },
    P,
    state: (k, init) => (state[k] ??= init()),
    data: k => ({ value: k === 'providers' ? [lanProv, otherProv] : [] }),
    openModal: m => { P.modal = { errs: {}, form: {}, ...m }; },
    readModal: () => {},
    failModal: (errs) => { P.modal.errs = errs; },
    closeModal: () => { closeCount++; P.modal = P.modal?.back ?? null; },
    render: () => {},
    cmd: async (name, args) => { cmdCalls.push({ name, args }); return { models: ['m-new'] }; },
    submit: async (m, _key, cmd, args, opts) => {
      submitted.push({ cmd, args });
      if (cmd === 'account.delete') {
        await new Promise(resolve => { pendingDeleteDone = () => { opts.done?.(); resolve(); }; });
      } else {
        opts.done?.();
      }
    },
    refresh: async () => {},
    refreshRoles: () => {},
    refreshRules: () => {},
    refreshApprovals: () => {},
    gone: () => false,
  };
  const mod = configPages(ctx);

  // P1-8：编辑局域网旧 HTTP 提供商，仅切换 disabled_models，不发送 base_url/name/models
  mod.acts['prov-edit']({ dataset: { id: 'lan-ollama' } });
  P.modal.models[1].on = false;
  mod.acts['prov-save']();
  await Promise.resolve();
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].cmd, 'account.update');
  assert.deepEqual(submitted[0].args, { id: 'lan-ollama', disabled_models: ['qwen-b'] });
  assert.equal('base_url' in submitted[0].args, false);

  // P1-2：修改 base_url 且未填新 key，prov-read 与 prov-save 均拦截并提示密钥错误
  mod.acts['prov-edit']({ dataset: { id: 'lan-ollama' } });
  P.modal.form.url = 'https://new-host.example/anthropic';
  P.modal.form.key = '';
  mod.acts['prov-read']();
  await Promise.resolve();
  assert.equal(cmdCalls.length, 0);
  assert.match(P.modal.errs.key ?? '', /API 密钥/);

  P.modal.errs = {};
  mod.acts['prov-save']();
  await Promise.resolve();
  assert.equal(submitted.length, 1);
  assert.match(P.modal.errs.key ?? '', /API 密钥/);

  // P1-9：发起删除 lan-ollama 后切换到编辑 other-p，过期删除回调不得关闭 other-p 的弹窗
  mod.acts['prov-edit']({ dataset: { id: 'lan-ollama' } });
  mod.acts['prov-del']({ dataset: { id: 'lan-ollama' } });
  const delPromise = mod.acts['prov-del-ok']();
  assert.ok(pendingDeleteDone);
  // 模拟用户关闭弹窗并打开另一个提供商的编辑弹窗
  mod.acts['prov-edit']({ dataset: { id: 'other-p' } });
  const prevCloseCount = closeCount;
  pendingDeleteDone();
  await delPromise;
  assert.equal(closeCount, prevCloseCount);
  assert.equal(P.modal?.kind, 'prov');
  assert.equal(P.modal?.id, 'other-p');
});

test('P1-5：提供商探测状态绑定到弹窗实例 m，探测中禁用输入且跨弹窗不串扰', async () => {
  const { configPages } = await import('./pages/config.js');
  const state = {};
  const P = { modal: null, busy: {} };
  const resolvers = [];
  const ctx = {
    S: { focus: null },
    P,
    state: (k, init) => (state[k] ??= init()),
    data: () => ({ value: [] }),
    openModal: m => { P.modal = { errs: {}, form: {}, ...m }; },
    readModal: () => {},
    failModal: (errs, focus) => { P.modal.errs = errs; ctx.S.focus = focus; },
    closeModal: () => { P.modal = null; },
    render: () => {},
    cmd: () => new Promise(resolve => { resolvers.push(resolve); }),
    submit: async () => {},
    refresh: async () => {},
    refreshRoles: () => {},
    refreshRules: () => {},
    refreshApprovals: () => {},
    gone: () => false,
  };
  const mod = configPages(ctx);

  // 打开弹窗 A 并发起探测
  mod.acts['prov-add']({});
  const modalA = P.modal;
  modalA.form = { name: 'Prov A', url: 'https://a.example', key: 'sk-a' };
  modalA.models = [{ name: 'existing-m', on: true }];
  mod.acts['prov-read']();
  assert.equal(modalA.readingModels, true);
  assert.equal(modalA.probeSeq, 1);

  // 探测中禁用名称/地址/密钥输入及模型勾选/删除/全选按钮
  const htmlA = mod.modals.prov(modalA).body;
  assert.match(htmlA, /id="f-name"[^>]*disabled/);
  assert.match(htmlA, /id="f-url"[^>]*disabled/);
  assert.match(htmlA, /id="f-key"[^>]*disabled/);
  assert.match(htmlA, /id="prov-select-all"[^>]*disabled/);
  assert.match(htmlA, /id="prov-select-none"[^>]*disabled/);
  assert.match(htmlA, /data-pm-on="0"[^>]*disabled/);
  assert.match(htmlA, /data-act="pm-del"[^>]*disabled/);

  // 关闭弹窗 A 并立刻打开弹窗 B：B 不受 A 的 readingModels 污染
  ctx.closeModal();
  mod.acts['prov-add']({});
  const modalB = P.modal;
  assert.notEqual(modalB, modalA);
  assert.equal(Boolean(modalB.readingModels), false);
  const htmlB = mod.modals.prov(modalB).body;
  assert.doesNotMatch(htmlB, /探测中…/);
  assert.doesNotMatch(htmlB, /id="f-name"[^>]*disabled/);

  // 弹窗 A 的迟到响应到达时不得写入弹窗 B 或抢焦点
  ctx.S.focus = null;
  resolvers[0]({ models: ['stale-from-a'] });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(modalB.models, []);
  assert.equal(ctx.S.focus, null);
  assert.equal(modalA.readingModels, false);
});

test('窄屏聊天流确认卡片：CSS 不再折叠隐藏 .appr-full，首屏直接展示三要素', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('./app.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /\.tl-appr\.has-compact\s+\.appr-full\s*\{\s*display:\s*none/);
  assert.match(css, /\.appr\s+\.kv\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
});

test('模型页：简化右上角添加按钮、6 列启用开关、禁用态渲染与超时提示及候选过滤', async t => {
  const prevCSS = globalThis.CSS;
  globalThis.CSS = { escape: s => s };
  t.after(() => { globalThis.CSS = prevCSS; });
  const { configPages } = await import('./pages/config.js');
  const { enabledModels, modelOptions, groupedModelOptions, modelChecks, modelDisabled } = await import('./ui.js');
  const providers = [
    {
      id: 'agy', name: 'Antigravity', runtime: 'agy', auth: 'google', api: 'cloud_code',
      enabled: true, models: ['g-1', 'g-2', 'g-3'], disabled_models: ['g-3'], default_model: 'g-1',
      status: 'unavailable', cli_version: '1.5.28', error: 'probe_timeout', checked_at: null,
    },
    {
      id: 'deepseek', name: 'DeepSeek', runtime: 'claude', auth: 'api_key', api: 'anthropic',
      base_url: 'https://api.deepseek.com', enabled: false,
      models: ['ds-chat', 'ds-reasoner'], disabled_models: ['ds-reasoner'], default_model: 'ds-chat',
      status: 'unavailable', error: 'bad gateway', quota_reset_at: new Date(Date.now() + 60_000).toISOString(), checked_at: null,
    },
    {
      id: 'claude', name: 'Claude', runtime: 'claude', auth: 'oauth', api: 'anthropic',
      enabled: true, models: ['sonnet'], disabled_models: [], default_model: 'sonnet',
      status: 'available', cli_version: '2.1.0', error: null, checked_at: null,
    },
  ];

  // ui.js 过滤已禁用提供商但保留 enabledModels 计数，并标出历史引用已禁用
  assert.deepEqual(enabledModels(providers[1]), ['ds-chat']);
  assert.deepEqual(modelOptions(providers).map(o => o.ref), ['agy/g-1', 'agy/g-2', 'claude/sonnet']);
  assert.equal(modelDisabled(providers, 'deepseek/ds-chat'), true);
  assert.equal(modelDisabled(providers, null), false);
  const grouped = groupedModelOptions(providers, 'deepseek/ds-chat', null);
  assert.match(grouped, /value="deepseek\/ds-chat" selected>ds-chat · 已禁用<\/option>/);
  assert.doesNotMatch(grouped, /<optgroup label="DeepSeek"/);
  const checks = modelChecks(providers, ['deepseek/ds-chat', 'claude/sonnet'], 'data-pool-pick');
  assert.match(checks, /data-pool-pick="deepseek\/ds-chat" checked>[^]*<span class="tag warn">已禁用<\/span>/);

  // configPages 渲染与 prov-toggle 交互（含提交中禁用、成功刷新与失败回滚报错）
  const state = {};
  const P = { modal: null, busy: {}, set: 'providers' };
  const writes = [];
  let refreshes = 0;
  let roleRefreshes = 0;
  let pendingWrite = null;
  let shouldFail = false;
  const ctx = {
    S: { focus: null },
    P,
    state: (k, init) => (state[k] ??= init()),
    need: () => ({ values: [providers] }),
    data: () => ({ value: providers }),
    render: () => {},
    write: (_key, cmd, args) => {
      writes.push({ cmd, args });
      return new Promise((resolve, reject) => {
        pendingWrite = { resolve, reject, args };
      });
    },
    refresh: async () => { refreshes++; },
    refreshRoles: async () => { roleRefreshes++; },
    gone: () => false,
  };
  const mod = configPages(ctx);
  const html = mod.views.providers();

  // 1) 右上角按钮简化为“添加”，表头 6 列含“启用”
  assert.match(html, /id="prov-add" data-act="prov-add">添加<\/button>/);
  assert.match(html, /role="columnheader">名称<\/span><span role="columnheader">接入方式<\/span><span role="columnheader">模型<\/span><span role="columnheader">状态<\/span><span role="columnheader">启用<\/span><span role="columnheader">操作<\/span>/);

  // 2) agy 超时展示“检查超时，请重试。”
  assert.match(html, /不可用<\/span><span class="muted small">检查超时，请重试。<\/span>/);

  // 3) 禁用的 deepseek：灰色已禁用状态（无错误/冷却）、保留模型标签与数量、检测按钮禁用、编辑保持可用、开关未勾选
  const dsRow = html.slice(html.indexOf('DeepSeek'), html.indexOf('</li>', html.indexOf('DeepSeek')));
  assert.match(dsRow, /<code class="tag" translate="no">ds-chat<\/code><span class="tag">已启用 1 \/ 2<\/span>/);
  assert.match(dsRow, /<div class="prov-status" role="cell"><span class="pill s-idle">已禁用<\/span><\/div>/);
  assert.doesNotMatch(dsRow, /额度受限|无法检查|检查超时/);
  assert.match(dsRow, /id="prov-enable-deepseek" data-act="prov-toggle" data-id="deepseek" aria-label="启用 DeepSeek">/);
  assert.doesNotMatch(dsRow, /id="prov-enable-deepseek"[^>]*checked/);
  assert.match(dsRow, /id="prov-check-deepseek"[^>]*disabled>检测<\/button>/);
  assert.match(dsRow, /id="prov-edit-deepseek" data-act="prov-edit" data-id="deepseek">编辑<\/button>/);

  // 4) 切换开关：提交中禁用 -> 失败时恢复并报错提示 -> 成功时刷新 providers + roles 并保焦点
  mod.acts['prov-toggle']({ dataset: { id: 'agy' } });
  assert.deepEqual(writes, [{ cmd: 'account.update', args: { id: 'agy', enabled: false } }]);
  assert.match(mod.views.providers(), /id="prov-enable-agy"[^>]*checked disabled>/);
  shouldFail = true;
  if (shouldFail) pendingWrite.reject(new Error('network down'));
  await new Promise(resolve => setTimeout(resolve, 0));
  const afterFail = mod.views.providers();
  assert.match(afterFail, /role="alert">无法保存，请重试。<\/p>/);
  assert.match(afterFail, /id="prov-enable-agy"[^>]*checked>/);
  assert.equal(ctx.S.focus, '#prov-enable-agy');

  mod.acts['prov-toggle']({ dataset: { id: 'agy' } });
  providers[0].enabled = false;
  pendingWrite.resolve({ ...providers[0] });
  await new Promise(resolve => setTimeout(resolve, 0));
  const afterOk = mod.views.providers();
  assert.doesNotMatch(afterOk, /无法保存，请重试。/);
  assert.match(afterOk, /id="prov-discover-agy"[^>]*disabled>刷新<\/button>/);
  assert.equal(refreshes, 1);
  assert.equal(roleRefreshes, 1);
  assert.equal(ctx.S.focus, '#prov-enable-agy');
});

test('令牌自动刷新编辑：改配置实时切换关联规则提示且不重绘，关自动刷新须填静态令牌', async () => {
  const { credentialPages } = await import('./pages/credentials.js');
  const prevDoc = globalThis.document;
  const noticeEl = { hidden: true };
  globalThis.document = { getElementById: id => (id === 'cred-root-notice' ? noticeEl : null) };
  try {
    const cred = {
      id: 'c_auto', name: 'api-oauth', type: 'token',
      fields: { refresh: { mode: 'oauth2', url: 'https://auth.example.test/token', client_id: 'cid-1' } },
      has_secret: true, header_names: [], version: 1, status: 'ok',
      refresh_status: 'ok', refresh_error: null, token_expires_at: null, refreshed_at: '2026-12-15T00:00:00.000Z',
      refresh_secret_keys: ['client_secret'], last_used_at: null, used_by: ['shop_api'],
    };
    const P = { modal: null };
    const submits = [];
    let renders = 0;
    const ctx = {
      P, S: { focus: null },
      state: (_k, init) => init(),
      data: () => ({ value: [cred] }),
      openModal(m) { P.modal = { errs: {}, form: {}, ...m }; },
      readModal() {},
      failModal(errs) { Object.assign(P.modal, { errs, busy: false }); },
      render() { renders += 1; },
      submit(_m, _k, cmd, args) { submits.push({ cmd, args }); },
      refresh() {}, refreshRules() {}, refreshApprovals() {},
    };
    const mod = credentialPages(ctx);
    mod.acts['cred-edit']({ dataset: { id: 'c_auto' } });
    // 初始未改动根配置时提示隐藏
    assert.match(mod.modals.cred(P.modal).foot, /id="cred-root-notice"[^>]*hidden>修改刷新凭据将重置关联应用的长期规则/);
    // 输入新刷新地址：实时显示提示且 onInput 返回 false（不触发整页重绘）
    P.modal.form.refreshUrl = 'https://auth2.example.test/token';
    assert.equal(mod.onInput({ target: { id: 'f-refreshUrl', dataset: { field: 'refreshUrl' }, value: P.modal.form.refreshUrl } }), false);
    assert.equal(noticeEl.hidden, false);
    assert.equal(renders, 0);
    // 改回原地址：提示恢复隐藏
    P.modal.form.refreshUrl = 'https://auth.example.test/token';
    mod.onInput({ target: { id: 'f-refreshUrl', dataset: { field: 'refreshUrl' }, value: P.modal.form.refreshUrl } });
    assert.equal(noticeEl.hidden, true);
    // 关闭自动刷新：必须填写新静态令牌，保存时传 fields: {} + secret
    assert.equal(mod.onChange({ target: { id: 'f-auto-refresh', checked: false } }), true);
    assert.doesNotMatch(mod.modals.cred(P.modal).foot, /id="cred-root-notice"[^>]*hidden/);
    mod.acts['cred-save']();
    assert.equal(P.modal.errs.secret, '请填写令牌');
    assert.equal(submits.length, 0);
    P.modal.form.secret = 'static-tok-new';
    mod.acts['cred-save']();
    assert.equal(submits.length, 1);
    assert.deepEqual(submits[0], { cmd: 'credential.update', args: { id: 'c_auto', fields: {}, secret: 'static-tok-new' } });
  } finally {
    globalThis.document = prevDoc;
  }
});

test('自动刷新失败提示条：后端 OAuth2 与登录认证拒绝文案均展示编辑更新，服务异常展示重试', async () => {
  const { credentialPages } = await import('./pages/credentials.js');
  const renderWithError = refresh_error => {
    const cred = {
      id: 'c_err', name: 'api-auth', type: 'token',
      fields: { refresh: { mode: 'login', url: 'https://auth.example.test/login', username: 'ops' } },
      has_secret: true, header_names: [], version: 1, status: 'ok',
      refresh_status: 'failed', refresh_error, token_expires_at: null, refreshed_at: '2026-12-15T00:00:00.000Z',
      refresh_secret_keys: ['password'], last_used_at: null, used_by: [],
    };
    const stateMap = new Map();
    const ctx = {
      P: { modal: null }, S: { focus: null },
      state: (k, init) => { if (!stateMap.has(k)) stateMap.set(k, init()); return stateMap.get(k); },
      need: () => ({ block: '', values: [[cred]] }),
      data: () => ({ value: [cred] }),
      time: t => t,
    };
    return credentialPages(ctx).views.credentials();
  };

  for (const authMsg of [
    '登录凭据无效，请编辑更新。',
    '刷新认证失败，请检查凭据后编辑更新（bad_client）。',
    '刷新令牌已失效，请编辑更新。',
  ]) {
    const html = renderWithError(authMsg);
    assert.match(html, /id="cred-alert-edit"[^>]*>编辑更新<\/button>/, authMsg);
    assert.doesNotMatch(html, /id="cred-alert-retry"/, authMsg);
  }
  const transientHtml = renderWithError('刷新失败（状态码 503）');
  assert.match(transientHtml, /id="cred-alert-retry"[^>]*>重试<\/button>/);
  assert.doesNotMatch(transientHtml, /id="cred-alert-edit"/);
});

test('编辑凭证查看密文后切换自动刷新开关：未改动密文自动清空，不误触发变更警告或重发密文', async () => {
  const { credentialPages } = await import('./pages/credentials.js');

  // 1. 自动刷新凭证：查看 Client Secret 后关再开自动刷新，不误判密文已改、不显长期规则警告、仅改名提交不含 refresh_secrets
  {
    const cred = {
      id: 'c_auto_toggle', name: 'api-oauth', type: 'token',
      fields: { refresh: { mode: 'oauth2', url: 'https://auth.example.test/token', client_id: 'cid-1' } },
      has_secret: true, header_names: [], version: 1, status: 'ok',
      refresh_status: 'ok', refresh_error: null, token_expires_at: null, refreshed_at: '2026-12-15T00:00:00.000Z',
      refresh_secret_keys: ['client_secret'], last_used_at: null, used_by: ['shop_api'],
    };
    const P = { modal: null };
    const submits = [];
    const ctx = {
      P, S: { focus: null },
      state: (_k, init) => init(),
      data: () => ({ value: [cred] }),
      openModal(m) { P.modal = { errs: {}, form: {}, ...m }; },
      readModal() {},
      failModal(errs) { Object.assign(P.modal, { errs, busy: false }); },
      render() {},
      submit(_m, _k, cmd, args) { submits.push({ cmd, args }); },
      revealCredential: async () => ({ refresh_secrets: { client_secret: 'old-client-sec' } }),
      refresh() {}, refreshRules() {}, refreshApprovals() {},
    };
    const mod = credentialPages(ctx);
    mod.acts['cred-edit']({ dataset: { id: 'c_auto_toggle' } });
    mod.acts['cred-rsec-toggle']({ dataset: { k: 'clientSecret' } });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(P.modal.rsecVisible.clientSecret, true);
    assert.equal(P.modal.form.clientSecret, 'old-client-sec');

    assert.equal(mod.onChange({ target: { id: 'f-auto-refresh', checked: false } }), true);
    assert.equal(P.modal.form.clientSecret, '');
    assert.equal(mod.onChange({ target: { id: 'f-auto-refresh', checked: true } }), true);
    assert.equal(P.modal.form.clientSecret, '');
    assert.match(mod.modals.cred(P.modal).foot, /id="cred-root-notice"[^>]*hidden>修改刷新凭据将重置关联应用的长期规则/);

    P.modal.form.name = 'api-oauth-2';
    mod.acts['cred-save']();
    assert.equal(submits.length, 1);
    assert.deepEqual(submits[0], { cmd: 'credential.update', args: { id: 'c_auto_toggle', name: 'api-oauth-2' } });
  }

  // 2. 静态令牌凭证：查看令牌后开再关自动刷新，不误判令牌已改、仅改名提交不含 secret
  {
    const cred = {
      id: 'c_static_toggle', name: 'api-static', type: 'token',
      fields: {},
      has_secret: true, header_names: [], version: 1, status: 'ok',
      refresh_status: null, refresh_error: null, token_expires_at: null, refreshed_at: null,
      refresh_secret_keys: [], last_used_at: null, used_by: ['shop_api'],
    };
    const P = { modal: null };
    const submits = [];
    const ctx = {
      P, S: { focus: null },
      state: (_k, init) => init(),
      data: () => ({ value: [cred] }),
      openModal(m) { P.modal = { errs: {}, form: {}, ...m }; },
      readModal() {},
      failModal(errs) { Object.assign(P.modal, { errs, busy: false }); },
      render() {},
      submit(_m, _k, cmd, args) { submits.push({ cmd, args }); },
      revealCredential: async () => ({ secret: 'old-static-tok' }),
      refresh() {}, refreshRules() {}, refreshApprovals() {},
    };
    const mod = credentialPages(ctx);
    mod.acts['cred-edit']({ dataset: { id: 'c_static_toggle' } });
    mod.acts['cred-secret-toggle']();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(P.modal.secretVisible, true);
    assert.equal(P.modal.form.secret, 'old-static-tok');

    assert.equal(mod.onChange({ target: { id: 'f-auto-refresh', checked: true } }), true);
    assert.equal(P.modal.form.secret, '');
    assert.equal(mod.onChange({ target: { id: 'f-auto-refresh', checked: false } }), true);
    assert.equal(P.modal.form.secret, '');

    P.modal.form.name = 'api-static-2';
    mod.acts['cred-save']();
    assert.equal(submits.length, 1);
    assert.deepEqual(submits[0], { cmd: 'credential.update', args: { id: 'c_static_toggle', name: 'api-static-2' } });
  }
});

test('CLI 编辑弹窗：刷新与保存保留用户勾选增量，合并服务端最新 disabled_models，且跨临时消失不丢失', async () => {
  const { configPages } = await import('./pages/config.js');
  const state = {};
  const P = { modal: null, busy: {} };
  const submitted = [];
  let serverProvider = {
    id: 'codex', name: 'Codex', runtime: 'codex', api: 'responses', auth: 'chatgpt',
    enabled: true, status: 'available', cli_version: '0.119.0',
    models: ['model-a', 'model-b', 'model-c'],
    disabled_models: [],
  };
  let nextServerProvider = serverProvider;
  const ctx = {
    S: { focus: null },
    P,
    state: (k, init) => (state[k] ??= init()),
    data: k => (k === 'providers' ? { value: [serverProvider] } : { value: null }),
    openModal: m => { P.modal = { errs: {}, form: {}, ...m }; },
    readModal: () => {},
    failModal: (errs, focus) => { P.modal.errs = errs; ctx.S.focus = focus; },
    closeModal: () => { P.modal = null; },
    render: () => {},
    cmd: async name => {
      assert.equal(name, 'account.discover');
      return [nextServerProvider];
    },
    submit: async (_m, _key, cmd, args, opts) => {
      submitted.push({ cmd, args });
      opts.done?.();
    },
    refresh: async k => {
      if (k === 'providers') serverProvider = nextServerProvider;
    },
    refreshRoles: () => {},
    gone: () => false,
  };
  const mod = configPages(ctx);

  // 打开 Codex 编辑弹窗并取消勾选 model-a
  mod.acts['prov-edit']({ dataset: { id: 'codex' } });
  mod.onInput({ target: { id: 'pm-on-0', dataset: { pmOn: '0' }, checked: false } });
  assert.equal(P.modal.models[0].on, false);
  assert.equal(P.modal.toggledOverrides.get('model-a'), false);

  // 刷新 1：model-a 临时消失，且另一窗口在服务端禁用了 model-b
  nextServerProvider = {
    ...serverProvider,
    cli_version: '0.120.0',
    models: ['model-b', 'model-c'],
    disabled_models: ['model-b'],
  };
  mod.acts['prov-cli-refresh']();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(P.modal.models, [
    { name: 'model-b', on: false },
    { name: 'model-c', on: true },
  ]);

  // 刷新 2：model-a 重新出现，仍保持用户取消勾选；model-b 仍保持服务端禁用
  nextServerProvider = {
    ...serverProvider,
    models: ['model-a', 'model-b', 'model-c'],
    disabled_models: ['model-b'],
  };
  mod.acts['prov-cli-refresh']();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(P.modal.models, [
    { name: 'model-a', on: false },
    { name: 'model-b', on: false },
    { name: 'model-c', on: true },
  ]);

  // 保存时合并服务端 disabled_models 与本地增量：model-b 与 model-a 均保留禁用
  mod.acts['prov-save']();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].cmd, 'account.update');
  assert.deepEqual(new Set(submitted[0].args.disabled_models), new Set(['model-a', 'model-b']));

  // 全选/全不选也写入 toggledOverrides，即使 model-a 临时消失后保存仍生效
  serverProvider = {
    ...serverProvider,
    models: ['model-a', 'model-b'],
    disabled_models: ['model-b'],
  };
  mod.acts['prov-edit']({ dataset: { id: 'codex' } });
  mod.acts['prov-select-none']();
  assert.equal(P.modal.toggledOverrides.get('model-a'), false);
  assert.equal(P.modal.toggledOverrides.get('model-b'), false);
  nextServerProvider = {
    ...serverProvider,
    models: ['model-b', 'model-d'],
    disabled_models: ['model-c'],
  };
  mod.acts['prov-cli-refresh']();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(P.modal.models, [
    { name: 'model-b', on: false },
    { name: 'model-d', on: true },
  ]);
  mod.acts['prov-save']();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(new Set(submitted[1].args.disabled_models), new Set(['model-a', 'model-b', 'model-c']));

  // 全选可显式重新启用服务端先前禁用的模型
  serverProvider = {
    ...serverProvider,
    models: ['model-a', 'model-b'],
    disabled_models: ['model-a', 'model-b'],
  };
  mod.acts['prov-edit']({ dataset: { id: 'codex' } });
  mod.acts['prov-select-all']();
  mod.acts['prov-save']();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(submitted[2].args.disabled_models, []);
});

test('实时控制胶囊拖拽与视口边界钳制（桌面 / 640px / 300px）及画布热更新闪烁标记', () => {
  const winListeners = new Map();
  let pillRect = { left: 400, top: 720, width: 480, height: 52 };
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    dispatch(type, ev) {
      for (const fn of [...(winListeners.get(type) || [])]) fn(ev);
    },
  };
  function mkEl(tag) {
    const cls = new Set();
    const attrs = new Map();
    const styles = new Map();
    const listeners = new Map();
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      dataset: {},
      children,
      parentNode: null,
      isConnected: true,
      inert: false,
      textContent: '',
      innerHTML: '',
      get firstChild() { return children[0] || null; },
      classList: {
        add: (...cs) => cs.forEach(c => cls.add(c)),
        remove: (...cs) => cs.forEach(c => cls.delete(c)),
        contains: c => cls.has(c),
        toggle: (c, f) => { const on = f === undefined ? !cls.has(c) : Boolean(f); if (on) cls.add(c); else cls.delete(c); return on; },
      },
      style: {
        setProperty: (k, v) => { styles.set(k, String(v)); },
        getPropertyValue: k => styles.get(k) || '',
      },
      setAttribute: (k, v) => { attrs.set(k, String(v)); },
      getAttribute: k => attrs.get(k) ?? null,
      removeAttribute: k => { attrs.delete(k); },
      appendChild(c) { c.parentNode = el; children.push(c); return c; },
      insertBefore(c, r) { c.parentNode = el; const i = children.indexOf(r); if (i >= 0) children.splice(i, 0, c); else children.push(c); return c; },
      addEventListener(t, fn) { const l = listeners.get(t) || []; l.push(fn); listeners.set(t, l); },
      dispatch(t, ev) { for (const fn of [...(listeners.get(t) || [])]) fn(ev); },
      getBoundingClientRect: () => pillRect,
      querySelector: () => null,
    };
    return el;
  }
  const body = mkEl('body');
  const doc = {
    body,
    documentElement: { lang: 'zh-CN' },
    createElement: mkEl,
    getElementById(id) {
      for (const c of body.children) {
        if (c.id === id) return c;
        for (const s of c.children) if (s.id === id) return s;
      }
      return null;
    },
  };
  const ctx = vm.createContext({ window: win, document: doc, setTimeout, clearTimeout });
  vm.runInContext(readFileSync(new URL('./copilot.js', import.meta.url), 'utf8'), ctx);
  vm.runInContext(readFileSync(new URL('./canvas.js', import.meta.url), 'utf8'), ctx);
  const live = ctx.window.OCTO_COPILOT.createLiveControl({ doc, win });
  live.onPresence({ agent: 'main.ch1', role: 'main', channel_id: 'ch1', state: 'acting', label: '拖拽测试' });
  const pill = doc.getElementById('copilot-live-pill');
  const gripTarget = { closest: s => (s === '[data-live-pill-grip]' ? gripTarget : null) };

  // 1. 桌面拖出极右极上边缘应钳制在视口安全边界内
  pill.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 600, clientY: 740, target: gripTarget, preventDefault() {} });
  win.dispatch('pointermove', { pointerId: 1, clientX: 4000, clientY: -2000 });
  win.dispatch('pointerup', { pointerId: 1 });
  assert.equal(pill.style.getPropertyValue('--pill-dx'), '392px', '水平偏移应钳制在 (1280 - 480)/2 - 8');
  assert.equal(pill.style.getPropertyValue('--pill-dy'), '-720px', '垂直偏移应钳制在 -(800 - 20 - 52 - 8)');

  // 2. 视口缩小到 640px 和 300px 窄屏时自动重新钳制，不跑出屏幕
  win.innerWidth = 640;
  win.innerHeight = 700;
  pillRect = { left: 8, top: 600, width: 624, height: 84 };
  win.dispatch('resize', {});
  assert.equal(pill.style.getPropertyValue('--pill-dx'), '0px', '640px 窄屏满宽胶囊水平偏移应回正为 0px');
  assert.ok(Number.parseFloat(pill.style.getPropertyValue('--pill-dy')) >= -(700 - 12 - 84 - 8));

  win.innerWidth = 300;
  win.innerHeight = 560;
  pillRect = { left: 8, top: 460, width: 284, height: 88 };
  win.dispatch('resize', {});
  assert.equal(pill.style.getPropertyValue('--pill-dx'), '0px', '300px 极窄屏水平偏移应钳制为 0px');
  assert.ok(Number.parseFloat(pill.style.getPropertyValue('--pill-dy')) >= -(560 - 12 - 88 - 8));

  // 3. 画布热更新 stage 渲染 is-live-flash 与 live 版本徽标且无内联 style
  const stageHtml = ctx.window.OCTO_CANVAS.renderCanvasStage(
    { id: 'cv-live', title: '实时看板', kind: 'html', current_version: 2, version: 2, versions: [{ version: 2, title: '实时看板', summary: 'v2' }] },
    { viewingVersion: 2, sandboxUrl: '/canvas/sandbox?id=cv-live&v=2&mode=full', liveFlash: true },
  );
  assert.match(stageHtml, /id="canvas-stage" class="canvas-stage is-live-flash"/);
  assert.match(stageHtml, /class="tag canvas-live-ver" translate="no">v2<\/span>/);
  assert.doesNotMatch(stageHtml, /\bstyle=/i);
});

test('Site-Wide Motion Polish：sheet/overlay/br-menu 入场标记与折叠面板 inert 状态闭环', () => {
  const prevWin = globalThis.window;
  const prevCss = globalThis.CSS;
  globalThis.window = { innerWidth: 1280, innerHeight: 800, OCTO_I18N: { tr: t => t } };
  globalThis.CSS = { escape: s => s };
  try {
    // 1. APPR.sheet(entering) 仅在 entering=true 时挂 .is-entering
    const apprItem = { id: 42, cmd: 'exec', target: 'echo hi', from: 'main.c1.local', project: 'p1', channel: 'c1', created_at: Date.now() };
    const apprP = {
      sheet: 42, projects: [{ id: 'p1', name: 'Demo' }], channels: [{ id: 'c1', name: 'general', project: 'p1' }],
      decided: new Map(), apprErr: {}, busy: {}, scope: {}, deny: {}, approvals: [apprItem], recent: [],
    };
    const appr = approvalPages({
      P: apprP, S: { focus: null, lang: 'zh' },
      render() {}, write: async () => ({}), time: () => '刚刚', failBlock: () => '', skeleton: () => '',
      projectOf: id => apprP.projects.find(p => p.id === id),
      channelOf: id => apprP.channels.find(c => c.id === id),
      curProject: () => apprP.projects[0],
      pendingList: () => apprP.approvals,
      pendingOf: id => apprP.approvals.find(a => a.id === id),
      needCall: () => null, refreshRules() {}, refreshApprovals() {},
    });
    const sheetIn = appr.sheet(true);
    const sheetSteady = appr.sheet(false);
    assert.match(sheetIn, /class="scrim sheet-scrim is-entering"/);
    assert.doesNotMatch(sheetSteady, /is-entering/);
    assert.doesNotMatch(sheetIn, /\bstyle=/i);

    // 2. BROWSERS.overlay(entering) 仅在 entering=true 时挂 .is-entering
    const brP = {
      st: {}, busy: {}, modal: null, active: null,
      data: { browsers: { value: { apps: [{ name: 'chrome', label: 'Chrome', status: 'running', vnc_id: 'svc:chrome', pages: [] }] } } },
    };
    const br = browsersPages({
      P: brP, S: { focus: null },
      state: (k, init) => (brP.st[k] ??= init()),
      data: k => brP.data[k] ?? { value: undefined },
      need: k => ({ values: [brP.data[k].value] }),
      render() {}, refresh() {}, write: async () => ({}), submit: async () => ({}),
      openModal() {}, failModal() {}, gone: () => false,
      channelOf: () => null, openTab() {}, openDrawerTool() {},
    });
    br.open('chrome');
    assert.match(br.overlay(true), /class="br-window card is-entering"/);
    assert.doesNotMatch(br.overlay(false), /is-entering/);

    // 3. ACTIVITY.panel：.br-menu 入场标记、toolMenuOpen 与 .role-sub 折叠容器 inert 闭环
    const actP = {
      st: {}, active: 'c1', tabs: [{ id: 'c1', panel: true }],
      agents: new Map([['main.c1', { address: 'main.c1', channel: 'c1', role: 'main', model: 'gpt', inbox: 0, paused_report: '等待审批', pause_code: 'manual', pause_message: '等待审批' }]]),
      agentsFailed: {}, stoppingWorkers: new Set(), workerStopErr: {}, confirm: null,
    };
    const act = activityPanel({
      P: actP, S: { focus: null, lang: 'zh' },
      state: (k, init) => (actP.st[k] ??= init()),
      data: () => ({ value: [] }),
      channelOf: () => ({ id: 'c1', name: 'general', project: 'p1' }),
      projectOf: () => ({ id: 'p1', name: 'Demo' }),
      tabOf: () => actP.tabs[0],
      pendingList: () => [],
      needCall: () => null,
      skeleton: () => '<div class="skeleton"><span></span></div>',
      failBlock: () => '',
      time: () => '刚刚', fmtTime: () => '12:00',
      cmd: async () => ({}), render() {}, queueRender() {}, refresh() {}, refreshAgents() {}, gone: () => false,
    }, { browser: { id: 'browser', icon: '', label: () => 'Chrome', options: () => [{ name: 'chrome', label: 'Chrome' }], selected: () => 'chrome', desktop: () => true, overlayOpen: () => false, render: () => '', unmount() {}, select() {} } });

    // .role-sub 折叠态应使用 .octo-collapse 且携带 aria-hidden="true" inert，展开态去掉 inert
    const collapsedPanel = act.panel('c1');
    assert.match(collapsedPanel, /class="octo-collapse" data-collapse-key="role:main\.c1" aria-hidden="true" inert/);
    assert.doesNotMatch(collapsedPanel, /class="role-sub"/);
    act.acts['activity-role']({ dataset: { v: 'main.c1' }, id: 'activity-role-main.c1' });
    const expandedPanel = act.panel('c1');
    assert.match(expandedPanel, /class="octo-collapse is-open" data-collapse-key="role:main\.c1"><div class="octo-collapse-inner"><div class="role-sub"/);

    // .br-menu 开关状态与 .is-entering 标记
    assert.equal(act.toolMenuOpen('c1'), false);
    act.acts['drawer-tool-menu']();
    assert.equal(act.toolMenuOpen('c1'), true);
    assert.match(act.panel('c1', { toolMenuEntering: true }), /class="br-menu is-entering"/);
    assert.doesNotMatch(act.panel('c1', { toolMenuEntering: false }), /class="br-menu is-entering"/);
    act.dismissMenu();
    assert.equal(act.toolMenuOpen('c1'), false);

    // 4. 令牌范围与凭证高级选项折叠容器 inert 闭环
    const accP = {
      st: {}, confirm: null,
      data: {
        nodeAccess: { value: { enabled: true } },
        tokens: { value: [{ id: 'tok1', label: 'nas', projects: ['*'], approval_policy: 'local', created_at: Date.now(), revoked_at: null }] },
      },
    };
    const acc = accountPages({
      P: accP, S: { focus: null },
      state: (k, init) => (accP.st[k] ??= init()),
      data: k => accP.data[k],
      need: k => ({ values: [accP.data[k].value] }),
      projectOf: () => null, time: () => '刚刚',
      render() {}, write: async () => ({}), refresh() {}, openModal() {}, failModal() {}, gone: () => false,
    });
    const tokClosed = acc.views.tokens();
    assert.match(tokClosed, /class="octo-collapse" data-collapse-key="tok-scope:tok1" aria-hidden="true" inert/);
    acc.acts['tok-scope']({ dataset: { id: 'tok1' } });
    const tokOpen = acc.views.tokens();
    assert.match(tokOpen, /class="octo-collapse is-open" data-collapse-key="tok-scope:tok1"><div class="octo-collapse-inner"><dl class="kv token-scope"/);
  } finally {
    globalThis.window = prevWin;
    globalThis.CSS = prevCss;
  }
});

test('Live Control 回归：胶囊拖拽指针捕获与 lostpointercapture/blur 收尾、最小化隐藏 chip、300px 光标防左裁切与 gen-frame 随 resize 重算', () => {
  const winListeners = new Map();
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    addEventListener(t, fn) { (winListeners.get(t) ?? winListeners.set(t, new Set()).get(t)).add(fn); },
    removeEventListener(t, fn) { winListeners.get(t)?.delete(fn); },
    dispatch(t, e) { for (const fn of [...(winListeners.get(t) ?? [])]) fn(e); },
  };
  let genTargetRect = { left: 260, top: 60, width: 960, height: 680 };
  const genTarget = {
    getBoundingClientRect: () => genTargetRect,
    classList: { add() {}, remove() {}, contains: () => false },
    setAttribute() {},
    removeAttribute() {},
  };
  const captured = [];
  const released = [];
  const mkEl = tag => {
    const cls = new Set();
    const attrs = new Map();
    const props = new Map();
    const listeners = new Map();
    const children = [];
    const el = {
      tagName: String(tag).toUpperCase(),
      id: '',
      isConnected: true,
      inert: false,
      dataset: {},
      children,
      _html: '',
      _refs: {},
      style: {
        setProperty: (k, v) => props.set(k, String(v)),
        getPropertyValue: k => props.get(k) || '',
      },
      classList: {
        add: (...cs) => cs.forEach(c => cls.add(c)),
        remove: (...cs) => cs.forEach(c => cls.delete(c)),
        toggle: (c, f) => (f ? cls.add(c) : cls.delete(c)),
        contains: c => cls.has(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.get(k) ?? null,
      removeAttribute: k => attrs.delete(k),
      appendChild(c) { children.push(c); return c; },
      insertBefore(c) { children.unshift(c); return c; },
      addEventListener(t, fn) { (listeners.get(t) ?? listeners.set(t, new Set()).get(t)).add(fn); },
      dispatch(t, e) { for (const fn of [...(listeners.get(t) ?? [])]) fn(e); },
      getBoundingClientRect: () => ({ left: 400, top: 720, width: 480, height: 52 }),
      setPointerCapture(pid) { captured.push(pid); },
      releasePointerCapture(pid) { released.push(pid); },
      hasPointerCapture: pid => captured.includes(pid) && !released.includes(pid),
      closest(s) { return s === '[data-live-pill-grip]' && attrs.get('data-live-pill-grip') === 'true' ? el : null; },
      querySelector(sel) {
        if (el.id === 'copilot-live-pill') {
          if (!el._refs[sel]) {
            const r = mkEl('button');
            const m = sel.match(/\[(data-[a-z-]+)(?:="([^"]+)")?\]/);
            if (m) r.setAttribute(m[1], m[2] ?? 'true');
            el._refs[sel] = r;
          }
          return el._refs[sel];
        }
        return null;
      },
      remove() { el.isConnected = false; },
      get className() { return [...cls].join(' '); },
      set className(v) { cls.clear(); String(v).split(/\s+/).filter(Boolean).forEach(c => cls.add(c)); },
      get innerHTML() { return el._html; },
      set innerHTML(v) { el._html = String(v); },
    };
    return el;
  };
  const body = mkEl('body');
  const doc = {
    body,
    documentElement: { lang: 'zh-CN' },
    createElement: mkEl,
    getElementById(id) {
      for (const c of body.children) {
        if (c.id === id) return c;
        for (const s of c.children) if (s.id === id) return s;
      }
      return null;
    },
    querySelector: sel => (sel === '#main' || sel === '.main' ? genTarget : null),
  };

  const ctx = vm.createContext({ window: win, document: doc, setTimeout, clearTimeout });
  vm.runInContext(readFileSync(new URL('./copilot.js', import.meta.url), 'utf8'), ctx);
  const { createLiveControl, createCursorLayer } = ctx.window.OCTO_COPILOT;

  // 1. 拖拽抓手调用 setPointerCapture，lostpointercapture 与 window blur 均释放捕获并结束拖拽态
  const live = createLiveControl({ doc, win });
  live.onPresence({ agent: 'main.ch1', role: 'main', channel_id: 'ch1', state: 'acting', label: '拖拽测试' });
  const pill = doc.getElementById('copilot-live-pill');
  const grip = pill._refs['[data-live-pill-grip]'];

  pill.dispatch('pointerdown', { button: 0, pointerId: 7, clientX: 600, clientY: 740, target: grip, preventDefault() {} });
  assert.equal(pill.classList.contains('is-dragging'), true);
  assert.deepEqual(captured, [7], 'pointerdown 应在抓手上调用 setPointerCapture');
  grip.dispatch('lostpointercapture', { pointerId: 7 });
  assert.equal(pill.classList.contains('is-dragging'), false, 'lostpointercapture 必须结束拖拽');
  assert.deepEqual(released, [7], 'finishDrag 应释放指针捕获');

  pill.dispatch('pointerdown', { button: 0, pointerId: 9, clientX: 600, clientY: 740, target: grip, preventDefault() {} });
  assert.equal(pill.classList.contains('is-dragging'), true);
  win.dispatch('blur', {});
  assert.equal(pill.classList.contains('is-dragging'), false, 'window blur 必须结束拖拽防卡死');
  assert.deepEqual(released, [7, 9]);

  // 2. 接管最小化时隐藏重复的 chip
  live.setControlOwner('user', { channelId: 'ch1' });
  const mkClick = act => ({ dataset: { pillAct: act }, closest: s => (s === '[data-pill-act]' ? { dataset: { pillAct: act } } : null) });
  pill.dispatch('click', { isTrusted: true, target: mkClick('minimize') });
  assert.equal(pill.classList.contains('is-minimized'), true);
  assert.equal(pill._refs['[data-pill-role="chip"]'].classList.contains('is-hidden'), true, '最小化接管胶囊应隐藏重复的 chip');
  pill.dispatch('click', { isTrusted: true, target: mkClick('expand') });
  assert.equal(pill._refs['[data-pill-role="chip"]'].classList.contains('is-hidden'), false, '展开后恢复 chip');

  // 3. 300x600 窄屏光标：x=130 (<= vw/2) 不左翻，x=180 (> vw/2) 左翻且 --cursor-max-w 严格不超可用宽度
  win.innerWidth = 300;
  win.innerHeight = 600;
  const cursors = createCursorLayer({ doc, win, idleMs: 0, leaveMs: 0 });
  const layer = doc.getElementById('copilot-layer');
  cursors.updatePresence({ agent: 'long-worker-name.ch1', role: 'worker', channel_id: 'ch1', state: 'acting', x: 130, y: 120, label: '正在操作很长的标题' });
  const curNode = layer.children.find(c => c.classList.contains('copilot-cursor'));
  assert.ok(curNode);
  assert.equal(curNode.classList.contains('is-flip-x'), false, '300px 窄屏 x=130（右侧空间更大）不应向左翻转导致左裁切');
  assert.ok(Number.parseInt(curNode.style.getPropertyValue('--cursor-max-w'), 10) <= 300 - 130 - 24);

  cursors.updatePresence({ agent: 'long-worker-name.ch1', role: 'worker', channel_id: 'ch1', state: 'acting', x: 180, y: 120, label: '正在操作很长的标题' });
  assert.equal(curNode.classList.contains('is-flip-x'), true, '300px 窄屏 x=180（左侧空间更大）应向左翻转');
  assert.ok(Number.parseInt(curNode.style.getPropertyValue('--cursor-max-w'), 10) <= 180 - 24, '左翻后标签最大宽度不得超出左侧视口边界');

  // 4. .copilot-gen-frame 在 window resize 时自动重算区域坐标，clearAll 后卸载 resize 监听
  win.innerWidth = 1280;
  win.innerHeight = 800;
  genTargetRect = { left: 260, top: 60, width: 960, height: 680 };
  cursors.updatePresence({ agent: 'main.ch1', role: 'main', channel_id: 'ch1', state: 'generating', phase: 'generating', target: 'main', label: '生成布局' });
  const genFrame = layer.children.find(c => c.classList.contains('copilot-gen-frame'));
  assert.ok(genFrame);
  assert.equal(genFrame.getAttribute('data-gx'), '260');
  assert.equal(genFrame.getAttribute('data-gw'), '960');

  win.innerWidth = 375;
  win.innerHeight = 667;
  genTargetRect = { left: 0, top: 48, width: 375, height: 600 };
  win.dispatch('resize', {});
  assert.equal(genFrame.getAttribute('data-gx'), '4', '窄屏满宽时 gen-frame 应随 resize 重算为移动端安全内边距');
  assert.equal(genFrame.getAttribute('data-gw'), '367', 'gen-frame 宽度应随 resize 重算匹配 375px 视口');

  const resizeCountBeforeClear = winListeners.get('resize')?.size ?? 0;
  cursors.clearAll();
  assert.equal(winListeners.get('resize')?.size ?? 0, resizeCountBeforeClear - 1, 'clearAll 后应清理 cursorLayer 的 resize 监听');
});

test('Declarative Effects 前端运行时：applySystemUi 钳制与 CSSOM 应用、clearSystemUi 彻底清理与 live presence fx 临时覆写', () => {
  const mkEl = (tag, id = '') => {
    const attrs = new Map();
    const props = new Map();
    const cls = new Set();
    const node = {
      tagName: tag.toUpperCase(),
      id,
      className: '',
      dataset: {},
      children: [],
      parentNode: null,
      isConnected: true,
      inert: false,
      get firstChild() { return node.children[0] ?? null; },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'id') node.id = String(v);
      },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      style: {
        setProperty(k, v) { props.set(k, String(v)); },
        getPropertyValue(k) { return props.get(k) ?? ''; },
        removeProperty(k) { props.delete(k); },
      },
      classList: {
        add(...cs) { cs.forEach(c => cls.add(c)); },
        remove(...cs) { cs.forEach(c => cls.delete(c)); },
        toggle(c, on) { if (on === undefined) { if (cls.has(c)) cls.delete(c); else cls.add(c); } else if (on) cls.add(c); else cls.delete(c); },
        contains(c) { return cls.has(c); },
      },
      appendChild(child) {
        child.parentNode = node;
        child.isConnected = true;
        node.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentNode = node;
        child.isConnected = true;
        const i = ref ? node.children.indexOf(ref) : -1;
        if (i >= 0) node.children.splice(i, 0, child);
        else node.children.unshift(child);
        return child;
      },
      remove() {
        node.isConnected = false;
        if (node.parentNode) {
          const i = node.parentNode.children.indexOf(node);
          if (i >= 0) node.parentNode.children.splice(i, 1);
        }
      },
      addEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getBoundingClientRect() { return { left: 100, top: 700, width: 420, height: 52 }; },
      _props: props,
      _attrs: attrs,
    };
    return node;
  };

  const root = mkEl('html');
  const body = mkEl('body');
  const head = mkEl('head');
  const findById = (n, id) => {
    if (n.id === id) return n;
    for (const c of n.children) {
      const hit = findById(c, id);
      if (hit) return hit;
    }
    return null;
  };
  const doc = {
    documentElement: root,
    body,
    head,
    createElement: tag => mkEl(tag),
    getElementById: id => findById(body, id) || findById(head, id),
  };
  const win = { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {}, OCTO_I18N: { tr: t => t } };
  const ctx = vm.createContext({ window: win, document: doc, setTimeout, clearTimeout });
  vm.runInContext(readFileSync(new URL('./copilot.js', import.meta.url), 'utf8'), ctx);
  const C = ctx.window.OCTO_COPILOT;

  // 1. applySystemUi 设置全套 --fx-*、data-fx-* 并钳制越界数值、忽略危险色值与 tokens.--fx-* 绕过
  C.applySystemUi({
    version: 1,
    theme: {
      mode: 'dark',
      tokens: { '--fx-glass-opacity': '0.01', '--accent': '#38bdf8' },
      effects: {
        glass_opacity: 0.05, // 应钳制到 0.45
        glass_blur: 99,      // 应钳制到 32px
        scrim_color: '#0f172a',
        scrim_opacity: 0.99, // 应钳制到 0.85
        aura_style: 'neon',
        aura_opacity: 0.01,  // 应钳制到 0.2
        aura_colors: ['#38bdf8', 'url(https://evil.test/x)', '#a855f7'],
        backdrop_effect: 'aurora-mesh',
        backdrop_opacity: 0.95, // 应钳制到 0.65
        motion_intensity: 'vivid',
      },
    },
  }, { doc });

  assert.equal(root.style.getPropertyValue('--fx-glass-opacity'), '0.45');
  assert.equal(root.style.getPropertyValue('--fx-glass-opacity-strong'), '0.53');
  assert.equal(root.style.getPropertyValue('--fx-glass-blur'), '32px');
  assert.equal(root.style.getPropertyValue('--fx-scrim-color'), '#0f172a');
  assert.equal(root.style.getPropertyValue('--fx-scrim-opacity'), '0.85');
  assert.equal(root.style.getPropertyValue('--fx-aura-opacity'), '0.2');
  assert.equal(root.style.getPropertyValue('--fx-aura-c1'), '#38bdf8');
  assert.equal(root.style.getPropertyValue('--fx-aura-c2'), '#a855f7');
  assert.equal(root.style.getPropertyValue('--fx-aura-c3'), '#38bdf8');
  assert.equal(root.style.getPropertyValue('--fx-backdrop-opacity'), '0.65');
  assert.equal(root.getAttribute('data-fx-aura'), 'neon');
  assert.equal(root.getAttribute('data-fx-backdrop'), 'aurora-mesh');
  assert.equal(root.getAttribute('data-fx-motion'), 'vivid');
  assert.ok(doc.getElementById('copilot-backdrop'), '非 none backdrop_effect 应挂载 #copilot-backdrop');

  // 2. createLiveControl 单步 ui.presence.fx 仅临时覆写 #copilot-aura / #copilot-live-pill，idle 与 taken_over 彻底清除且不破坏 :root 持久主题
  const live = C.createLiveControl({ doc, win });
  live.onPresence({
    agent: 'main.ch1',
    role: 'main',
    channel_id: 'ch1',
    state: 'acting',
    label: '执行炫酷特效',
    fx: { aura_style: 'prism', aura_opacity: 1.5, aura_colors: ['#ec4899', '#f59e0b'] },
  });
  const aura = doc.getElementById('copilot-aura');
  const pill = doc.getElementById('copilot-live-pill');
  assert.equal(aura.getAttribute('data-fx-aura'), 'prism');
  assert.equal(aura.style.getPropertyValue('--fx-aura-opacity'), '1', 'live fx aura_opacity 同样钳制到 1');
  assert.equal(aura.style.getPropertyValue('--fx-aura-c1'), '#ec4899');
  assert.equal(aura.style.getPropertyValue('--fx-aura-c2'), '#f59e0b');
  assert.equal(pill.style.getPropertyValue('--fx-aura-c1'), '#ec4899');
  assert.equal(root.getAttribute('data-fx-aura'), 'neon', ':root 持久主题 aura_style 保持不变');

  // idle 清场应移除临时 fx 覆写
  live.onPresence({ agent: 'main.ch1', state: 'idle' });
  assert.equal(aura.getAttribute('data-fx-aura'), null);
  assert.equal(aura.style.getPropertyValue('--fx-aura-opacity'), '');
  assert.equal(aura.style.getPropertyValue('--fx-aura-c1'), '');
  assert.equal(pill.style.getPropertyValue('--fx-aura-c1'), '');
  assert.equal(root.getAttribute('data-fx-aura'), 'neon', 'idle 后 :root 持久主题仍保持完整');

  // taken_over 同样清除临时 fx 覆写
  live.onPresence({
    agent: 'main.ch1',
    role: 'main',
    channel_id: 'ch1',
    state: 'generating',
    fx: { aura_style: 'pulse', aura_colors: ['#22d3ee'] },
  });
  assert.equal(aura.getAttribute('data-fx-aura'), 'pulse');
  live.setControlOwner('user', { channelId: 'ch1' });
  assert.equal(aura.getAttribute('data-fx-aura'), null);
  assert.equal(aura.style.getPropertyValue('--fx-aura-c1'), '');
  assert.equal(pill.style.getPropertyValue('--fx-aura-c1'), '');

  // 3. clearSystemUi 彻底移除全部 --fx-*、data-fx-* 与 #copilot-backdrop
  C.clearSystemUi(doc, 'auto');
  for (const k of [
    '--fx-glass-opacity', '--fx-glass-opacity-strong', '--fx-glass-blur',
    '--fx-scrim-color', '--fx-scrim-opacity', '--fx-aura-opacity',
    '--fx-aura-c1', '--fx-aura-c2', '--fx-aura-c3', '--fx-backdrop-opacity',
  ]) {
    assert.equal(root.style.getPropertyValue(k), '', `clearSystemUi 应移除 ${k}`);
  }
  assert.equal(root.getAttribute('data-fx-aura'), null);
  assert.equal(root.getAttribute('data-fx-backdrop'), null);
  assert.equal(root.getAttribute('data-fx-motion'), null);
  assert.equal(doc.getElementById('copilot-backdrop'), null, 'clearSystemUi 应卸载 #copilot-backdrop');
});

test('官方托管连接器状态标签与多语言文案：starting / stopped / running 三态及 ZH/EN/JA 齐备', () => {
  assert.equal(managedConnectorTag({ managed: true, state: 'starting' }), '<span class="pill s-running">启动中</span>');
  assert.equal(managedConnectorTag({ managed: true, state: 'stopped' }), '<span class="tag">未启动</span>');
  assert.equal(managedConnectorTag({ managed: true, state: 'running' }), '');
  assert.equal(managedConnectorTag({ managed: false, state: 'starting' }), '');

  const i18nSrc = readFileSync(new URL('./i18n.js', import.meta.url), 'utf8');
  const sandbox = { window: {}, document: { documentElement: { lang: 'zh' } }, navigator: { language: 'zh-CN' } };
  vm.runInNewContext(i18nSrc, sandbox);
  const { tr } = sandbox.window.OCTO_I18N;
  assert.equal(tr('启动中', 'en'), 'Starting');
  assert.equal(tr('启动中', 'ja'), '起動中');
  assert.equal(tr('启动中…', 'en'), 'Starting…');
  assert.equal(tr('启动中…', 'ja'), '起動中…');
  assert.equal(tr('未启动', 'en'), 'Not started');
  assert.equal(tr('未启动', 'ja'), '未起動');
});

test('角色配置 UX：继承首项解析、警告标签与项目/频道交互（含三语翻译）', async () => {
  const { inheritModelOption, roleEffortOverrideSelect, modelWarnTag } = await import('./pages/role-editor.js');
  const { projectPages } = await import('./pages/project.js');

  const providers = [
    { id: 'zhipu', name: '智谱', enabled: true, models: ['glm-4.6', 'glm-4.5-air'], disabled_models: [] },
    { id: 'broken', name: 'Broken', enabled: false, models: ['old-m'], disabled_models: [] },
  ];

  // 1. role-editor helpers：继承首项始终显示实际解析后的上层值，且已禁用/失效返回 .tag.warn
  assert.equal(
    inheritModelOption(null, { effective: 'zhipu/glm-4.5-air', source: 'system', error: null }, providers, null),
    '<option value="" selected>继承系统默认（glm-4.5-air · 智谱）</option>',
  );
  assert.equal(
    inheritModelOption('ch1', { effective: 'zhipu/glm-4.6', source: 'project', error: null }, providers, 'zhipu/glm-4.5-air'),
    '<option value="" >继承项目（glm-4.6 · 智谱）</option>',
  );
  assert.equal(
    inheritModelOption('ch1', { effective: 'broken/old-m', source: 'system', error: 'MODEL_DISABLED' }, providers, null),
    '<option value="" selected>继承系统默认（old-m · 已禁用）</option>',
  );
  assert.equal(
    inheritModelOption(null, { effective: null, source: null, error: 'MODEL_NOT_CONFIGURED' }, providers, null),
    '<option value="" selected>继承系统默认（未设置）</option>',
  );
  const effortSel = roleEffortOverrideSelect('ps-effort-main', 'main', 'high', 'data-ps-effort="main"', 'ch1', { effective: 'medium', source: 'project' });
  assert.match(effortSel, /^<select class="sel" id="ps-effort-main"[^>]*><option value="" >继承项目（中）<\/option>/);
  assert.match(effortSel, /<option value="high" selected>高<\/option>/);
  assert.equal(modelWarnTag('MODEL_DISABLED', false), '<span class="tag warn">已禁用</span>');
  assert.equal(modelWarnTag('MODEL_REFERENCE_INVALID', false), '<span class="tag warn">不可用</span>');
  assert.equal(modelWarnTag('MODEL_CAPABILITY_INCOMPATIBLE', false), '<span class="tag warn">不可用</span>');
  assert.equal(modelWarnTag('MODEL_NOT_CONFIGURED', false), '');

  // 2. i18n 三语覆盖（含中文提供商名不触发缺少文案）
  const i18nSrc = readFileSync(new URL('./i18n.js', import.meta.url), 'utf8');
  const sandbox = { window: {}, document: { documentElement: { lang: 'zh' } }, navigator: { language: 'zh-CN' } };
  vm.runInNewContext(i18nSrc, sandbox);
  const { tr } = sandbox.window.OCTO_I18N;
  assert.equal(tr('选择模型', 'en'), 'Select models');
  assert.equal(tr('选择模型', 'ja'), 'モデルを選択');
  assert.equal(tr('继承系统默认（默认）', 'en'), 'Use system default (Default)');
  assert.equal(tr('继承系统默认（默认）', 'ja'), 'システム既定を使う（デフォルト）');
  assert.equal(tr('继承项目（中）', 'en'), 'Use project setting (Medium)');
  assert.equal(tr('继承项目（中）', 'ja'), 'プロジェクトの設定を使う（中）');
  assert.equal(tr('继承系统默认（未设置）', 'en'), 'Use system default (Not set)');
  assert.equal(tr('继承系统默认（old-m · 已禁用）', 'en'), 'Use system default (old-m · Disabled)');
  assert.equal(tr('继承系统默认（old-m · 已禁用）', 'ja'), 'システム既定を使う（old-m · 無効）');
  assert.equal(tr('继承项目（glm-4.6 · 智谱）', 'en'), 'Use project setting (glm-4.6 · 智谱)');
  assert.equal(tr('继承项目（glm-4.6 · 智谱）', 'ja'), 'プロジェクトの設定を使う（glm-4.6 · 智谱）');

  // 3. projectPages 行为：项目设置即时按角色自动保存、提示词默认折叠且一键继承、频道设置无嵌套保存与空提示词校验
  const sysRoles = {
    roles: {
      main: {
        model: { configured: 'zhipu/glm-4.5-air', effective: 'zhipu/glm-4.5-air', source: 'system', error: null },
        effort: { configured: 'low', effective: 'low', source: 'system' },
        prompt: { configured: null, effective: '内置主控职责', builtin: '内置主控职责', source: 'builtin' },
      },
      worker: {
        models: { configured: ['zhipu/glm-4.5-air'], effective: ['zhipu/glm-4.5-air'], source: 'system', error: null, invalid: [] },
        effort: { configured: null, effective: null, source: null },
        prompt: { configured: null, effective: '内置工作职责', builtin: '内置工作职责', source: 'builtin' },
      },
    },
  };
  const projRoles = structuredClone(sysRoles);
  projRoles.roles.main.prompt = { configured: '项目自定义职责', effective: '项目自定义职责', builtin: '内置主控职责', source: 'project' };
  const chRoles = structuredClone(projRoles);

  const state = {};
  const dataMap = {
    providers: { value: providers },
    roles: { value: sysRoles },
    'roles:p1': { value: projRoles },
    'roles:p1:c1': { value: chRoles },
  };
  const P = { view: 'project-settings', psProject: 'p1', projectId: 'p1', modal: null, busy: {}, projects: [{ id: 'p1', name: 'Demo', auto_run: false, apps: [] }] };
  const writes = [];
  let pendingResolve = null;
  const ctx = {
    S: { focus: null, lang: 'zh' },
    P,
    state: (k, init) => (state[k] ??= init()),
    data: k => dataMap[k],
    need: (...keys) => ({ values: keys.map(k => dataMap[k].value) }),
    projectOf: () => P.projects[0],
    channelOf: () => ({ id: 'c1', project: 'p1', name: 'default', apps: {} }),
    channelsOf: () => [{ id: 'c1', project: 'p1', name: 'default', apps: {} }],
    hasProviderPause: () => false,
    render: () => {},
    refresh: () => {},
    refreshRoles: async () => {},
    gone: () => false,
    openModal: m => { P.modal = m; },
    closeModal: () => { P.modal = null; },
    write: (_key, cmd, args) => {
      writes.push({ cmd, args });
      return new Promise(resolve => { pendingResolve = resolve; });
    },
  };

  const pages = projectPages(ctx);
  state.project = undefined;
  pages.acts['ps-tab']({ dataset: { v: 'role' } });

  // 默认态：职责折叠、无冗余“系统默认”标签、存在直接下拉和选择模型按钮、提示词有项目覆盖标记
  const htmlDefault = pages.views['project-settings']();
  assert.match(htmlDefault, /id="ps-prompt-toggle-main"[^>]*aria-expanded="false"/);
  assert.match(htmlDefault, /id="ps-duty-main" hidden>/);
  assert.match(htmlDefault, /id="ps-model-main"[^>]*><option value="" selected>继承系统默认（glm-4\.5-air · 智谱）<\/option>/);
  assert.match(htmlDefault, /id="ps-effort-main"[^>]*><option value="" selected>继承系统默认（低）<\/option>/);
  assert.match(htmlDefault, /id="ps-models-toggle"[^>]*aria-expanded="false"[^>]*>选择模型<\/button>/);
  assert.doesNotMatch(htmlDefault, /<span class="tag">系统默认<\/span>/);
  assert.doesNotMatch(htmlDefault, /data-act="ps-(?:model|effort|models)-save"/);

  // 项目设置修改 main 模型即时自动保存，仅锁定 main，不阻塞 worker
  pages.onInput({ target: { dataset: { psModel: 'main' }, value: 'zhipu/glm-4.6' } });
  assert.deepEqual(writes[0], { cmd: 'role.update', args: { project: 'p1', role: 'main', model: 'zhipu/glm-4.6' } });
  const htmlSaving = pages.views['project-settings']();
  assert.match(htmlSaving, /id="ps-model-main"[^>]*disabled/);
  assert.match(htmlSaving, /id="ps-effort-main"[^>]*disabled/);
  assert.doesNotMatch(htmlSaving, /id="ps-effort-worker"[^>]*disabled/);
  pendingResolve(null);
  await Promise.resolve();

  // 项目设置展开职责后点“继承系统默认”直接发 { prompt: null }，不弹 textarea 也不需二次保存
  pages.acts['ps-prompt-toggle']({ dataset: { role: 'main' } });
  assert.match(pages.views['project-settings'](), /id="ps-duty-main">/);
  pages.acts['ps-unprompt']({ dataset: { role: 'main' } });
  assert.deepEqual(writes[1], { cmd: 'role.update', args: { project: 'p1', role: 'main', prompt: null } });
  assert.doesNotMatch(pages.views['project-settings'](), /id="role-edit"/);
  pendingResolve(null);
  await Promise.resolve();

  // 频道设置弹窗：职责默认折叠、无 默认/自定义 下拉、选择模型与空提示词校验
  pages.acts['run-model']({ dataset: { cid: 'c1', tab: 'role' } });
  const modalHtml = pages.modals['channel-settings'](P.modal).body;
  assert.match(modalHtml, /id="ps-prompt-toggle-main"[^>]*aria-expanded="false"/);
  assert.match(modalHtml, /id="ps-duty-main" hidden>/);
  assert.doesNotMatch(modalHtml, /data-ps-models-mode/);
  assert.match(pages.modals['channel-settings'](P.modal).actions, /data-act="cs-save" disabled>保存/);

  // 频道设置编辑空提示词阻止保存，恢复继承后可保存
  pages.acts['ps-edit']({ dataset: { role: 'main', f: 'prompt' } });
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.window = { OCTO_I18N: { tr: s => s } };
  globalThis.document = { getElementById: () => null, querySelector: () => null };
  try {
    pages.onInput({ target: { dataset: { psPrompt: 'main' }, value: '   ' } });
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
  assert.match(pages.modals['channel-settings'](P.modal).actions, /data-act="cs-save" disabled>保存/);
  pages.acts['ps-edit']({ dataset: { role: 'main', f: 'prompt' } });
  pages.onInput({ target: { dataset: { psModel: 'main' }, value: 'zhipu/glm-4.6' } });
  assert.match(pages.modals['channel-settings'](P.modal).actions, /data-act="cs-save" >保存/);
  assert.match(pages.modals['channel-settings'](P.modal).body, /<span class="tag">频道覆盖<\/span>/);

  // roleEffortOverrideSelect 未知或缺失思考强度兜底转义
  assert.match(roleEffortOverrideSelect('ps-effort-main', 'main', null, '', null, { effective: '<custom>', source: 'system' }), /继承系统默认（&lt;custom&gt;）/);
  assert.match(roleEffortOverrideSelect('ps-effort-main', 'main', null, '', null, null), /继承系统默认（默认）/);
});

test('角色配置 UX 回归：禁用模型回退不锁死频道保存，项目收起模型池清除草稿并保留错误', async t => {
  const prevCSS = globalThis.CSS;
  globalThis.CSS = { escape: s => String(s) };
  t.after(() => { globalThis.CSS = prevCSS; });
  const { projectPages } = await import('./pages/project.js');
  const providers = [
    { id: 'zhipu', name: '智谱', models: ['glm-4.6', 'glm-4.5-air'] },
    { id: 'old', name: '旧厂商', models: ['legacy-m'], disabled_models: ['legacy-m'] },
  ];
  const sysRoles = {
    roles: {
      main: {
        model: { configured: 'zhipu/glm-4.5-air', effective: 'zhipu/glm-4.5-air', source: 'system', error: null },
        effort: { configured: 'low', effective: 'low', source: 'system' },
        prompt: { configured: null, effective: '内置主控职责', builtin: '内置主控职责', source: 'builtin' },
      },
      worker: {
        models: { configured: ['zhipu/glm-4.5-air'], effective: ['zhipu/glm-4.5-air'], source: 'system', error: null, invalid: [] },
        effort: { configured: null, effective: null, source: null },
        prompt: { configured: null, effective: '内置工作职责', builtin: '内置工作职责', source: 'builtin' },
      },
    },
  };
  const projRoles = structuredClone(sysRoles);
  projRoles.roles.worker.models = {
    configured: ['old/legacy-m', 'zhipu/glm-4.5-air'],
    effective: ['old/legacy-m', 'zhipu/glm-4.5-air'],
    source: 'project',
    error: 'MODEL_DISABLED',
    invalid: [{ ref: 'old/legacy-m', error: 'MODEL_DISABLED' }],
  };
  const chRoles = structuredClone(projRoles);
  chRoles.roles.worker.models = {
    configured: ['old/legacy-m', 'zhipu/glm-4.5-air'],
    effective: ['old/legacy-m', 'zhipu/glm-4.5-air'],
    source: 'channel',
    error: 'MODEL_DISABLED',
    invalid: [{ ref: 'old/legacy-m', error: 'MODEL_DISABLED' }],
  };

  const state = {};
  const refreshes = [];
  const writes = [];
  const dataMap = {
    providers: { value: providers },
    roles: { value: sysRoles },
    'roles:p1': { value: projRoles },
    'roles:p1:c1': { value: chRoles },
  };
  const P = { view: 'project-settings', psProject: 'p1', projectId: 'p1', modal: null, busy: {}, projects: [{ id: 'p1', name: 'Demo', auto_run: false, apps: [] }] };
  const ctx = {
    S: { focus: null, lang: 'zh' },
    P,
    state: (k, init) => (state[k] ??= init()),
    data: k => dataMap[k],
    need: (...keys) => ({ values: keys.map(k => dataMap[k].value) }),
    projectOf: () => P.projects[0],
    channelOf: () => ({ id: 'c1', project: 'p1', name: 'default', apps: {} }),
    channelsOf: () => [{ id: 'c1', project: 'p1', name: 'default', apps: {} }],
    hasProviderPause: () => false,
    render: () => {},
    refresh: (...keys) => { refreshes.push(keys); },
    refreshRoles: async () => {},
    gone: () => false,
    openModal: m => { P.modal = m; },
    closeModal: () => { P.modal = null; },
    write: async (_key, cmd, args) => {
      writes.push({ cmd, args });
      return null;
    },
  };

  const pages = projectPages(ctx);
  pages.acts['ps-tab']({ dataset: { v: 'role' } });

  // Must-fix 2：项目设置存在已禁用 worker 模型 -> 展开池 -> 勾选进入 workerDraft -> 点收起 -> 草稿清空且错误提示可见
  assert.match(pages.views['project-settings'](), /这个模型已不可用，请重新选择/);
  pages.acts['ps-models-toggle']();
  pages.onInput({ target: { dataset: { psModels: 'zhipu/glm-4.6' }, checked: true } });
  assert.ok(state.project.workerDraft['roles:p1']);
  const openHtml = pages.views['project-settings']();
  assert.match(openHtml, /取消勾选已禁用模型后保存/);
  assert.doesNotMatch(openHtml, /这个模型已不可用，请重新选择/);
  pages.acts['ps-models-toggle']();
  assert.equal(state.project.workerDraft['roles:p1'], undefined);
  assert.match(pages.views['project-settings'](), /这个模型已不可用，请重新选择/);

  // 拒绝不可用模型下拉选择时返回 true，驱动视图回弹到真实值
  assert.equal(pages.onInput({ target: { dataset: { psModel: 'main' }, value: 'old/legacy-m' } }), true);

  // Must-fix 1：频道设置已有含已禁用模型的 worker.models 覆盖 -> 修改 main.effort -> 勾上再取消 worker 模型 -> 保存仍可用并仅提交 main.effort
  pages.acts['run-model']({ dataset: { cid: 'c1', tab: 'role' } });
  pages.modals['channel-settings'](P.modal);
  // 切换 tab 到 role 同时刷新 parentKey；draft 为空时同步最新 original
  pages.acts['cs-tab']({ dataset: { v: 'role' } });
  assert.deepEqual(refreshes.at(-1), ['roles:p1:c1', 'roles:p1']);

  assert.equal(pages.onInput({ target: { dataset: { psModel: 'main' }, value: 'old/legacy-m' } }), true);
  pages.onInput({ target: { dataset: { psEffort: 'main' }, value: 'high' } });
  assert.match(pages.modals['channel-settings'](P.modal).actions, /data-act="cs-save" >保存/);

  pages.acts['ps-models-toggle']();
  pages.onInput({ target: { dataset: { psModels: 'zhipu/glm-4.6' }, checked: true } });
  assert.match(pages.modals['channel-settings'](P.modal).actions, /data-act="cs-save" disabled>保存/);

  pages.onInput({ target: { dataset: { psModels: 'zhipu/glm-4.6' }, checked: false } });
  assert.equal(P.modal.draft.worker, undefined);
  assert.equal(P.modal.edits.worker, undefined);
  assert.match(pages.modals['channel-settings'](P.modal).actions, /data-act="cs-save" >保存/);

  pages.acts['cs-save']();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(writes, [{ cmd: 'role.update', args: { project: 'p1', channel: 'c1', role: 'main', effort: 'high' } }]);
  assert.equal(P.modal, null);
});

test('多人群聊模型、预授权选择器与审批角色门禁单测', async () => {
  const { isOwner, myCallerOf, timelineKind, countsUnread, firstUnreadId, detectBotMentions, userAccountError, approvalTitle, nextStep } = await import('./model.js');
  const { userPages, createPregrantState, applyPregrantAction, collectPregrants } = await import('./pages/users.js');

  // 1. model.js 多人时间线、未读计数与 @机器人识别
  assert.equal(isOwner({ me: null }), true);
  assert.equal(isOwner({ me: { role: 'owner' } }), true);
  assert.equal(isOwner({ me: { role: 'member' } }), false);
  assert.equal(myCallerOf({ me: { account: 'alice' } }), 'user:alice');

  const rows = [
    { id: 1, kind: 'message', hops: 0, origin: 'user', from: 'user:alice', to: 'channel' },
    { id: 2, kind: 'message', hops: 0, origin: 'user', from: 'user:bob', to: 'channel', sender_name: 'Bob' },
    { id: 3, kind: 'message', hops: 0, origin: 'main', from: 'main.ch1.local', to: 'channel' },
    { id: 4, kind: 'report', channel: 'ch1', from: 'daemon' },
  ];
  assert.deepEqual(rows.map(r => timelineKind(r, 'user:alice')), ['me', 'other', 'chat', 'notice']);
  assert.deepEqual(rows.filter(r => countsUnread(r, 'user:alice')).map(r => r.id), [2, 3, 4]);
  assert.equal(firstUnreadId(rows, 3, 'user:alice'), 2);

  assert.deepEqual(detectBotMentions('请 @机器人 汇总一下'), ['main']);
  assert.deepEqual(detectBotMentions('ping @main check'), ['main']);
  assert.equal(detectBotMentions('alice@example.com hello'), null);
  assert.equal(userAccountError('alice_1'), null);
  assert.ok(userAccountError('1alice') !== null);
  assert.ok(userAccountError('system') !== null);

  assert.equal(approvalTitle({ request_kind: 'grant', cmd: 'project.create', requested_by_name: '爱丽丝' }), '爱丽丝 申请创建项目权限');
  assert.equal(nextStep({ request_kind: 'grant' }, 'all'), '已授予对应权限');
  assert.equal(nextStep({ request_kind: 'grant' }, 'deny'), '申请已拒绝');

  // 2. 预授权选择器：特殊能力 + 应用只读 + 整个应用 + 自选命令
  const pg = createPregrantState(true);
  applyPregrantAction(pg, 'cap', { v: 'project.create' });
  applyPregrantAction(pg, 'cap', { v: 'channel.create' });
  applyPregrantAction(pg, 'mode', { app: 'fetch', v: 'read' });
  applyPregrantAction(pg, 'mode', { app: 'shop', v: 'custom' });
  applyPregrantAction(pg, 'cmd', { app: 'shop', cmd: 'shop.list' });
  pg.project = 'acme';
  assert.deepEqual(collectPregrants(pg, { mode: 'user' }), [
    { scope: 'all', cmd: 'project.create' },
    { scope: 'project', project: 'acme', cmd: 'channel.create' },
    { scope: 'project', project: 'acme', app: 'fetch', cmd: '*:read' },
    { scope: 'project', project: 'acme', app: 'shop', cmd: 'shop.list' },
  ]);

  // 3. userPages 列表保护：最后一个活跃 owner 与当前自身禁用按钮置灰
  const uState = {};
  const uP = {
    me: { id: 'admin', account: 'admin', role: 'owner' },
    projects: [{ id: 'acme', name: 'acme', kind: 'user' }],
    rules: [],
    modal: null,
    confirm: null,
    data: {
      users: { value: [
        { id: 'admin', account: 'admin', display_name: '管理员', role: 'owner', status: 'active', grant_count: 0 },
        { id: 'alice', account: 'alice', display_name: '爱丽丝', role: 'member', status: 'active', grant_count: 2 },
      ] },
      apps: { value: [{ name: 'fetch', enabled: true, cmds: [{ name: 'fetch.get' }] }] },
    },
  };
  const up = userPages({
    P: uP, S: { focus: null },
    state: (k, init) => (uState[k] ??= init()),
    data: k => uP.data[k],
    need: k => ({ values: [uP.data[k].value] }),
    projectOf: id => uP.projects.find(p => p.id === id),
    time: () => '12:00',
    render() {}, refresh() {}, refreshRules() {}, openModal: m => { uP.modal = m; }, failModal() {}, readModal() {}, submit: async () => {}, write: async () => ({}), gone: () => false,
  });
  const usersHtml = up.views.users();
  assert.match(usersHtml, /id="user-toggle-admin"[^>]*disabled/);
  assert.match(usersHtml, /id="user-toggle-alice"[^>]*>禁用<\/button>/);
  assert.match(usersHtml, /2 条授权/);

  // 4. approvals.js：普通成员待审批卡只读无按钮；owner 审批成员工具卡与能力申请卡分流
  const makeAppr = role => {
    const apP = {
      me: { id: role === 'owner' ? 'admin' : 'alice', account: role === 'owner' ? 'admin' : 'alice', role },
      projects: [{ id: 'acme', name: 'acme', kind: 'user' }],
      channels: [{ id: 'ch1', project: 'acme', name: 'default' }],
      approvals: [], rules: [], decided: new Map(), recent: [], scope: {}, memberGrant: {}, deny: {}, busy: {}, apprErr: {}, confirm: null,
      data: { users: { value: [{ id: 'admin', role: 'owner' }, { id: 'alice', role: 'member' }] } },
    };
    return {
      P: apP,
      ap: approvalPages({
        P: apP, S: { focus: null },
        render() {}, write: async () => ({ released: [], rule: null }), time: () => '12:00', failBlock: () => '', skeleton: () => '',
        projectOf: id => apP.projects.find(p => p.id === id),
        channelOf: id => apP.channels.find(c => c.id === id),
        curProject: () => apP.projects[0],
        pendingList: () => apP.approvals,
        pendingOf: id => apP.approvals.find(a => a.id === id),
        needCall: () => null, refreshRules() {}, refreshApprovals() {},
      }),
    };
  };
  const grantReq = { id: 10, project: null, channel: null, from: 'user:alice', cmd: 'project.create', requested_by: 'alice', requested_by_name: '爱丽丝', request_kind: 'grant', reason: '建新项目', created_at: new Date().toISOString() };
  const toolReq = { id: 11, project: 'acme', channel: 'ch1', from: 'w1.ch1.local', cmd: 'fetch.get', app: 'fetch', target: 'fetch', requested_by: 'alice', requested_by_name: '爱丽丝', risk: 'read', created_at: new Date().toISOString() };

  const memberAp = makeAppr('member');
  const memberCard = memberAp.ap.approvalCard({ a: grantReq, outcome: 'pending' }, 'page');
  assert.match(memberCard, /等待 Owner 审批…/);
  assert.doesNotMatch(memberCard, /data-act="appr-(once|grant-user|grant-channel|deny)"/);

  const ownerAp = makeAppr('owner');
  const ownerGrantCard = ownerAp.ap.approvalCard({ a: grantReq, outcome: 'pending' }, 'page');
  assert.match(ownerGrantCard, /data-act="appr-grant-user"[^>]*>同意并授权<\/button>/);
  assert.doesNotMatch(ownerGrantCard, /data-act="appr-once"/);

  const ownerToolCard = ownerAp.ap.approvalCard({ a: toolReq, outcome: 'pending' }, 'page');
  assert.match(ownerToolCard, /data-act="appr-once"[^>]*>同意这次<\/button>/);
  assert.match(ownerToolCard, /data-act="appr-grant-user"[^>]*>授权给此人<\/button>/);
  assert.match(ownerToolCard, /data-act="appr-grant-channel"[^>]*>授权给本频道<\/button>/);
  ownerAp.P.approvals = [toolReq];
  ownerAp.ap.acts['appr-grant-user']({ dataset: { id: '11' } });
  const scopeCard = ownerAp.ap.approvalCard({ a: toolReq, outcome: 'pending' }, 'page');
  assert.match(scopeCard, /仅此命令[^]*应用只读[^]*整个应用/);
});

test('Batch B 评审回归：预授权过滤、member 新建项目零 app.list、多 owner 审批、live 建项目解锁与 i18n', async () => {
  const { isOwner, canCreateProject } = await import('./model.js');
  const { renderPregrantPicker, createPregrantState, applyPregrantAction, userPages } = await import('./pages/users.js');
  const { projectPages } = await import('./pages/project.js');

  // 1. isOwner fail-closed & canCreateProject 实时规则判定（含过期校验）
  assert.equal(isOwner({ loaded: true, me: null }), false);
  assert.equal(isOwner({ me: null }), true);
  assert.equal(canCreateProject({ loaded: true, me: { id: 'alice', role: 'member', can_create_project: false }, rules: [] }), false);
  assert.equal(canCreateProject({
    loaded: true,
    me: { id: 'alice', role: 'member', can_create_project: false },
    rules: [{ cmd: 'project.create', scope: 'all', grantee_type: 'user', grantee_id: 'alice', expires_at: new Date(Date.now() + 60_000).toISOString() }],
  }), true);
  assert.equal(canCreateProject({
    loaded: true,
    me: { id: 'alice', role: 'member', can_create_project: false },
    rules: [{ cmd: 'project.create', scope: 'all', grantee_type: 'user', grantee_id: 'alice', expires_at: new Date(Date.now() - 60_000).toISOString() }],
  }), false);

  // 2. Pre-grant picker 排除 daemon / schedules 等系统应用与 ownerOnly 命令
  const pg = createPregrantState(true);
  applyPregrantAction(pg, 'mode', { app: 'fs', v: 'custom' });
  const pickerHtml = renderPregrantPicker(pg, {
    prefix: 'ucpg',
    title: '预授权应用与功能',
    mode: 'user',
    projects: [{ id: 'acme', name: 'acme', kind: 'user' }],
    apps: [
      { name: 'daemon', enabled: true, grantable: false, cmds: [{ name: 'user.list', owner_only: true }] },
      { name: 'schedules', enabled: true, cmds: [{ name: 'schedule.delete', owner_only: true }] },
      { name: 'credential', enabled: true, cmds: [{ name: 'credential.list', owner_only: true }] },
      { name: 'fs', enabled: true, cmds: [{ name: 'fs.read' }, { name: 'fs.admin_purge', owner_only: true }] },
      { name: 'fetch', enabled: true, cmds: [{ name: 'fetch.get' }] },
    ],
  });
  assert.doesNotMatch(pickerHtml, /data-app="(daemon|schedules|credential)"/);
  assert.match(pickerHtml, /data-app="fs"/);
  assert.match(pickerHtml, /data-app="fetch"/);
  assert.match(pickerHtml, /data-cmd="fs\.read"/);
  assert.doesNotMatch(pickerHtml, /data-cmd="fs\.admin_purge"/);

  // 3. addUserGrants 部分失败时移除已写入项并透出 error.detail
  const writeCalls = [];
  let refreshedRules = 0;
  const uState = {};
  const uP = {
    me: { id: 'admin', role: 'owner' },
    projects: [{ id: 'acme', name: 'acme', kind: 'user' }],
    rules: [],
    modal: {
      kind: 'user-detail',
      uid: 'alice',
      pg: { open: true, project: '', caps: ['project.create'], apps: { fetch: { mode: 'read', cmds: [] } } },
      grantBusy: false,
      grantErr: '',
    },
    data: { users: { value: [{ id: 'alice', account: 'alice', display_name: '爱丽丝', role: 'member', status: 'active' }] }, apps: { value: [] } },
  };
  const up = userPages({
    P: uP, S: { focus: null },
    state: (k, init) => (uState[k] ??= init()),
    data: k => uP.data[k],
    need: k => ({ values: [uP.data[k].value] }),
    projectOf: id => uP.projects.find(p => p.id === id),
    time: () => '12:00',
    render() {}, refresh: async () => {}, refreshRules: async () => { refreshedRules++; },
    openModal() {}, failModal() {}, readModal() {}, submit: async () => {},
    write: async (_k, _c, args) => {
      writeCalls.push(args);
      if (writeCalls.length === 2) throw Object.assign(new Error('denied'), { code: 'FORBIDDEN', detail: '禁止对系统应用授权' });
      return { rule: { id: 1 } };
    },
    gone: () => false,
  });
  up.acts['user-grant-add-ok']();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(writeCalls.length, 2);
  assert.deepEqual(uP.modal.pg.caps, [], '已写入的 project.create 应从待提交列表移除避免重试重复');
  assert.equal(uP.modal.pg.apps.fetch.mode, 'read', '失败项保留供修正或重试');
  assert.equal(uP.modal.grantErr, '禁止对系统应用授权');
  assert.equal(refreshedRules, 1);

  // 4. 获批 member 打开「新建项目」零 app.list / providers 调用
  const dataRequested = [];
  const mP = {
    loaded: true,
    me: { id: 'alice', account: 'alice', role: 'member', can_create_project: true },
    projects: [{ id: 'acme', name: 'acme', kind: 'user' }],
    channels: [{ id: 'ch1', project: 'acme', name: 'default' }],
    rules: [],
    modal: null,
    projPanel: false,
  };
  const mp = projectPages({
    P: mP, S: { focus: null },
    state: (_k, init) => init(),
    data: k => { dataRequested.push(k); return { value: [] }; },
    openModal: m => { mP.modal = { errs: {}, form: {}, ...m }; },
    projectOf: id => mP.projects.find(p => p.id === id),
    channelOf: id => mP.channels.find(c => c.id === id),
  });
  mp.acts.newproj({});
  assert.equal(mP.modal?.kind, 'newproj');
  const modalOut = mp.modals.newproj(mP.modal);
  assert.equal(modalOut.title, '新建项目');
  assert.deepEqual(dataRequested, [], 'member 打开新建项目弹窗不得触发 app.list 或 providers 读取');

  // 5. 多 owner 审批：requested_by_role === 'owner' 不误判为普通成员；project.create 隐藏「授权给本频道」；普通成员空规则文案
  const apP = {
    loaded: true,
    me: { id: 'admin', account: 'admin', role: 'owner' },
    projects: [{ id: 'acme', name: 'acme', kind: 'user' }],
    channels: [{ id: 'ch1', project: 'acme', name: 'default' }],
    approvals: [], rules: [], decided: new Map(), recent: [], scope: {}, memberGrant: {}, deny: {}, busy: {}, apprErr: {}, confirm: null,
    data: {},
  };
  const ap = approvalPages({
    P: apP, S: { focus: null },
    render() {}, write: async () => ({ released: [], rule: null }), time: () => '12:00', failBlock: () => '', skeleton: () => '',
    projectOf: id => apP.projects.find(p => p.id === id),
    channelOf: id => apP.channels.find(c => c.id === id),
    curProject: () => apP.projects[0],
    pendingList: () => apP.approvals,
    pendingOf: id => apP.approvals.find(a => a.id === id),
    needCall: () => null, refreshRules() {}, refreshApprovals() {},
  });
  const secondOwnerReq = { id: 20, project: 'acme', channel: 'ch1', from: 'w1.ch1.local', cmd: 'http.post', target: 'shop', requested_by: 'owner2', requested_by_name: '二号管理员', requested_by_role: 'owner', risk: 'external', created_at: new Date().toISOString() };
  const secondOwnerHtml = ap.approvalCard({ a: secondOwnerReq, outcome: 'pending' }, 'page');
  assert.match(secondOwnerHtml, /data-act="appr-long"[^>]*>长期同意<\/button>/, '第二位 owner 触发的审批应走 owner 长期同意而非成员授权');
  assert.doesNotMatch(secondOwnerHtml, /data-act="appr-grant-(user|channel)"/);

  const projCreateWithCh = { id: 21, project: 'acme', channel: 'ch1', from: 'user:alice', cmd: 'project.create', requested_by: 'alice', requested_by_name: '爱丽丝', requested_by_role: 'member', request_kind: 'grant', created_at: new Date().toISOString() };
  const projCreateHtml = ap.approvalCard({ a: projCreateWithCh, outcome: 'pending' }, 'page');
  assert.match(projCreateHtml, /data-act="appr-grant-user"[^>]*>同意并授权<\/button>/);
  assert.doesNotMatch(projCreateHtml, /data-act="appr-grant-channel"/, 'project.create 审批卡不应展示「授权给本频道」');

  apP.me = { id: 'alice', account: 'alice', role: 'member' };
  apP.apprTab = 'rules';
  apP.rules = [];
  assert.match(ap.views.approvals(), /尚无已获批的授权规则/);

  // 6. i18n：「有效期至」在 EN/JA 均翻译；单数「用户」保持 User，data-pl 复数上下文渲染 Users
  const i18nCtx = vm.createContext({ window: {}, console, Intl });
  vm.runInContext(readFileSync(new URL('./i18n.js', import.meta.url), 'utf8'), i18nCtx);
  const { tr, apply } = i18nCtx.window.OCTO_I18N;
  assert.equal(tr('有效期至', 'en'), 'Expires');
  assert.equal(tr('有效期至', 'ja'), '有効期限');
  assert.equal(tr('· 有效期至', 'en'), '· Expires');
  assert.equal(tr('用户', 'en'), 'User');
  assert.equal(tr('用户 · 今天 12:00', 'en'), 'User · Today 12:00');
  const makeNode = (text, ctxSel = '') => ({
    nodeValue: text,
    parentElement: { closest: sel => (sel === ctxSel ? {} : null) },
  });
  const singularNode = makeNode('用户');
  const pluralNode = makeNode('用户', '[data-pl]');
  const userStatusNode = makeNode('已启用', '.user-detail-meta');
  const appStatusNode = makeNode('已启用');
  const fakeNodes = [singularNode, pluralNode, userStatusNode, appStatusNode];
  i18nCtx.NodeFilter = { SHOW_TEXT: 4 };
  i18nCtx.document = {
    createTreeWalker() {
      let i = -1;
      return {
        get currentNode() { return fakeNodes[i]; },
        nextNode() { i++; return i < fakeNodes.length; },
      };
    },
  };
  apply({ querySelectorAll: () => [] }, 'en');
  assert.equal(singularNode.nodeValue, 'User');
  assert.equal(pluralNode.nodeValue, 'Users');
  assert.equal(userStatusNode.nodeValue, 'Active');
  assert.equal(appStatusNode.nodeValue, 'Enabled');
  const userStatusJa = makeNode('已启用', '.user-detail-meta');
  fakeNodes.splice(0, fakeNodes.length, userStatusJa);
  apply({ querySelectorAll: () => [] }, 'ja');
  assert.equal(userStatusJa.nodeValue, '有効');
});
