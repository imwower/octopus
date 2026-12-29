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
import { esc, dutyHtml, field, appFieldLabel, acceptsAppCredential, opHtml, modelOptions, modelLabel, modelChecks, toggleModel, managedConnectorTag, markdown } from './ui.js';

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

  // 1) 右上角按钮为“全部刷新”和“添加”，表头 6 列含“启用”
  assert.match(html, /id="prov-discover" data-act="prov-discover">全部刷新<\/button>/);
  assert.match(html, /id="prov-add" data-act="prov-add">添加<\/button>/);
  assert.match(html, /role="columnheader">名称<\/span><span role="columnheader">接入方式<\/span><span role="columnheader">模型<\/span><span role="columnheader">状态<\/span><span role="columnheader">启用<\/span><span role="columnheader">操作<\/span>/);

  // 2) agy 超时展示“检查超时，请重试。”
  assert.match(html, /不可用<\/span><span class="muted small">检查超时，请重试。<\/span>/);

  // 3) 禁用的 deepseek：灰色已禁用状态（无错误/冷却）、保留模型标签与可点击计数、行内刷新按钮禁用、编辑保持可用、开关未勾选
  const dsRow = html.slice(html.indexOf('DeepSeek'), html.indexOf('</li>', html.indexOf('DeepSeek')));
  assert.match(dsRow, /<code class="tag" translate="no">ds-chat<\/code><button type="button" class="tag prov-model-count" id="prov-models-deepseek" data-act="prov-edit" data-id="deepseek" aria-label="编辑 DeepSeek 的模型（已启用 1 \/ 2）">1 \/ 2<\/button>/);
  assert.match(dsRow, /<div class="prov-status" role="cell"><span class="pill s-idle">已禁用<\/span><\/div>/);
  assert.doesNotMatch(dsRow, /额度受限|无法检查|检查超时/);
  assert.match(dsRow, /id="prov-enable-deepseek" data-act="prov-toggle" data-id="deepseek" aria-label="启用 DeepSeek">/);
  assert.doesNotMatch(dsRow, /id="prov-enable-deepseek"[^>]*checked/);
  assert.match(dsRow, /id="prov-check-deepseek"[^>]*disabled>刷新<\/button>/);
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

  // 5) 启用中的 API 提供商不可用且带脱敏失败原因时，状态标附带可聚焦 tooltip 且 HTML 转义
  providers.push(
    {
      id: 'opencode', name: 'OpenCode Go', runtime: 'claude', auth: 'api_key', api: 'anthropic',
      base_url: 'https://opencode.example/anthropic', enabled: true,
      models: ['glm-5.3-flash'], disabled_models: [], default_model: 'glm-5.3-flash',
      status: 'unavailable', error: '403 Model <glm-5.3-flash> disabled in workspace', checked_at: null,
    },
    {
      id: 'emptyerr', name: 'EmptyErr', runtime: 'claude', auth: 'api_key', api: 'anthropic',
      base_url: 'https://empty.example/anthropic', enabled: true,
      models: ['m1'], disabled_models: [], default_model: 'm1',
      status: 'unavailable', error: null, checked_at: null,
    },
  );
  const withTipHtml = mod.views.providers();
  const ocRow = withTipHtml.slice(withTipHtml.indexOf('OpenCode Go'), withTipHtml.indexOf('</li>', withTipHtml.indexOf('OpenCode Go')));
  assert.match(ocRow, /<span class="pill s-paused has-tip" tabindex="0" aria-describedby="prov-tip-opencode">不可用<\/span>/);
  assert.match(ocRow, /<span class="prov-tip" id="prov-tip-opencode" role="tooltip" translate="no">403 Model &lt;glm-5\.3-flash&gt; disabled in workspace<\/span>/);

  // 无 error 的不可用项与已禁用/可用项不渲染空 tooltip
  const emptyRow = withTipHtml.slice(withTipHtml.indexOf('EmptyErr'), withTipHtml.indexOf('</li>', withTipHtml.indexOf('EmptyErr')));
  assert.doesNotMatch(emptyRow, /prov-tip|has-tip/);
  const claudeRow = withTipHtml.slice(withTipHtml.indexOf('Claude'), withTipHtml.indexOf('</li>', withTipHtml.indexOf('Claude')));
  assert.doesNotMatch(claudeRow, /prov-tip|has-tip/);

  // 6) 全部刷新：同时调用 account.discover 与全部已启用 api_key 提供商的 account.check，跳过禁用项并汇总提示
  const cmdCalls = [];
  const toasts = [];
  ctx.cmd = async (name, args) => {
    cmdCalls.push({ name, args });
    if (name === 'account.check' && args.id === 'opencode') {
      return { provider: { ...providers.find(p => p.id === 'opencode'), status: 'available' }, added_models: 2 };
    }
    if (name === 'account.check' && args.id === 'emptyerr') {
      return { provider: { ...providers.find(p => p.id === 'emptyerr'), status: 'available' }, added_models: 0 };
    }
    return {};
  };
  ctx.showToast = (msg) => { toasts.push(msg); };
  mod.acts['prov-discover']({ dataset: {} });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(cmdCalls, [
    { name: 'account.discover', args: {} },
    { name: 'account.check', args: { id: 'opencode' } },
    { name: 'account.check', args: { id: 'emptyerr' } },
  ]);
  assert.deepEqual(toasts, ['刷新完成，新增 2 个模型']);

  // 7) 编辑弹窗：未改地址/密钥时隐藏“探测模型”，新增模式显示；模型按已启用优先排序且保留原始下标
  const addModal = mod.modals.prov({
    kind: 'prov', id: null,
    form: { name: '', url: '', key: '' },
    models: [], errs: {}, busy: false, readingModels: false, filter: '',
  });
  assert.match(addModal.body, /id="prov-read" data-act="prov-read">探测模型<\/button>/);

  providers.push({
    id: 'sorted-api', name: 'Sorted API', runtime: 'claude', auth: 'api_key', api: 'anthropic',
    base_url: 'https://sorted.example/anthropic', key_set: true, enabled: true,
    models: ['m-off-1', 'm-on-1', 'm-off-2', 'm-on-2'],
    disabled_models: ['m-off-1', 'm-off-2'],
    default_model: 'm-on-1', status: 'available', error: null, checked_at: null,
  });
  const editState = {
    kind: 'prov', id: 'sorted-api',
    form: { name: 'Sorted API', url: 'https://sorted.example/anthropic', key: '' },
    models: [
      { name: 'm-off-1', on: false },
      { name: 'm-on-1', on: true },
      { name: 'm-off-2', on: false },
      { name: 'm-on-2', on: true },
    ],
    errs: {}, busy: false, readingModels: false, filter: '',
  };
  const editModal = mod.modals.prov(editState);
  assert.match(editModal.body, /id="prov-read" data-act="prov-read" hidden>探测模型<\/button>/);
  const renderedModels = [...editModal.body.matchAll(/<code translate="no">([^<]+)<\/code>/g)].map(m => m[1]);
  assert.deepEqual(renderedModels, ['m-on-1', 'm-on-2', 'm-off-1', 'm-off-2']);
  assert.match(editModal.body, /id="pm-on-1" data-pm-on="1" checked><code translate="no">m-on-1<\/code>/);
  assert.match(editModal.body, /id="pm-on-0" data-pm-on="0"><code translate="no">m-off-1<\/code>/);

  // 编辑模式输入新密钥后即时显露 #prov-read（不触发整页重绘）
  const fakeReadBtn = { hidden: true };
  const origDoc = globalThis.document;
  globalThis.document = { getElementById: id => id === 'prov-read' ? fakeReadBtn : null };
  try {
    ctx.P.modal = editState;
    editState.form.key = 'sk-new';
    assert.equal(mod.onInput({ target: { dataset: { field: 'key' } } }), false);
    assert.equal(fakeReadBtn.hidden, false);
    editState.form.key = '';
    assert.equal(mod.onInput({ target: { dataset: { field: 'key' } } }), false);
    assert.equal(fakeReadBtn.hidden, true);
  } finally {
    ctx.P.modal = null;
    globalThis.document = origDoc;
  }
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
    { name: 'model-b', on: false, caps: { agent: true, web_search: false, image_generation: false } },
    { name: 'model-c', on: true, caps: { agent: true, web_search: false, image_generation: false } },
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
    { name: 'model-a', on: false, caps: { agent: true, web_search: false, image_generation: false } },
    { name: 'model-b', on: false, caps: { agent: true, web_search: false, image_generation: false } },
    { name: 'model-c', on: true, caps: { agent: true, web_search: false, image_generation: false } },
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
    { name: 'model-b', on: false, caps: { agent: true, web_search: false, image_generation: false } },
    { name: 'model-d', on: true, caps: { agent: true, web_search: false, image_generation: false } },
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

  // 2. 预授权选择器（方案 A）：预设档位 + 单项微调 + collectPregrants
  const pg = createPregrantState(true);
  applyPregrantAction(pg, 'special', { key: 'channel.create', v: 'on' });
  applyPregrantAction(pg, 'app', { app: 'fetch', v: 'read' });
  applyPregrantAction(pg, 'app', { app: 'fs', v: 'all' });
  applyPregrantAction(pg, 'app', { app: 'shell', v: 'all' });
  assert.deepEqual(collectPregrants(pg, 'project', 'acme'), [
    { scope: 'project', project: 'acme', cmd: 'channel.create' },
    { scope: 'project', project: 'acme', app: 'fetch', cmd: '*:read' },
    { scope: 'project', project: 'acme', app: 'fs', cmd: '*' },
    { scope: 'project', project: 'acme', app: 'shell', cmd: '*' },
  ]);
  applyPregrantAction(pg, 'app', { app: 'shell', v: 'off' });
  assert.equal(pg.apps.shell, 'off');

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
  assert.match(memberCard, /等待所有者审批/);
  assert.equal((memberCard.match(/class="pill /g) ?? []).length, 1, '审批卡只保留标题栏单一状态 pill');
  assert.doesNotMatch(memberCard, /data-act="appr-(once|grant-user|grant-channel|deny)"/);
  assert.doesNotMatch(memberCard, /<details class="args">/, '纯权限申请不渲染空详情折叠项');
  assert.doesNotMatch(memberCard, /<dl class="kv">/, '纯权限申请不渲染冗余键值表');

  const ownerAp = makeAppr('owner');
  const ownerGrantCard = ownerAp.ap.approvalCard({ a: grantReq, outcome: 'pending' }, 'page');
  assert.match(ownerGrantCard, /data-act="appr-grant-user"[^>]*>允许该成员<\/button>/);
  assert.doesNotMatch(ownerGrantCard, /data-act="appr-once"/);

  const schedGrantReq = { id: 12, project: 'acme', channel: 'ch1', from: 'user:alice', cmd: 'schedule.create', app: 'schedules', target: 'schedules', requested_by: 'alice', requested_by_name: '爱丽丝', request_kind: 'grant', reason: '成员申请能力授权', arguments: { cmd: 'schedule.create', project: 'acme', channel: 'ch1', app: 'schedules' }, created_at: new Date().toISOString() };
  const tlGrantCard = ownerAp.ap.approvalCard({ a: schedGrantReq, outcome: 'pending' }, 'timeline');
  assert.match(tlGrantCard, /<h3>爱丽丝 申请创建定时任务权限<\/h3>/, '频道内纯权限申请展示中文可读标题');
  assert.doesNotMatch(tlGrantCard, /appr-source/, '频道聊天气泡内不重复展示项目与频道来源标签');
  assert.doesNotMatch(tlGrantCard, /<pre class="exec">/, '纯权限申请不展示英文指令执行框');
  assert.doesNotMatch(tlGrantCard, /成员申请能力授权/, '纯权限申请省略默认占位原因');
  assert.doesNotMatch(tlGrantCard, /<details class="args">/, '纯权限申请不展示空详情折叠');

  const ownerToolCard = ownerAp.ap.approvalCard({ a: toolReq, outcome: 'pending' }, 'page');
  assert.match(ownerToolCard, /data-act="appr-once"[^>]*>仅这次<\/button>/);
  assert.match(ownerToolCard, /data-act="appr-grant-user"[^>]*>允许该成员<\/button>/);
  assert.match(ownerToolCard, /data-act="appr-grant-channel"[^>]*>允许本频道<\/button>/);
  assert.match(ownerToolCard, /class="tag appr-source"/, '全局审批页保留项目与频道来源标签');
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

  // 2. Pre-grant picker（方案 A：4 档预设 + 折叠双列微调）：排除系统应用、4 档预设与自动 custom 识别、select 合法选项、stateFromRules / diffPregrantRules
  const { renderGrantSummaryRow, detectPregrantPreset, stateFromRules, diffPregrantRules } = await import('./pages/users.js');
  const pg = createPregrantState(true);
  const sampleApps = [
    { name: 'daemon', enabled: true, grantable: false, cmds: [{ name: 'user.list', owner_only: true, read_only: true }] },
    { name: 'schedules', enabled: true, cmds: [{ name: 'schedule.delete', owner_only: true, read_only: false }] },
    { name: 'credential', enabled: true, cmds: [{ name: 'credential.list', owner_only: true, read_only: true }] },
    { name: 'fs', enabled: true, cmds: [{ name: 'fs.read', read_only: true }, { name: 'fs.write', read_only: false }, { name: 'fs.admin_purge', owner_only: true, read_only: false }] },
    { name: 'shell', enabled: true, cmds: [{ name: 'shell.exec', read_only: false }, { name: 'conn.list', read_only: true, user_only: true }] },
    { name: 'fetch', enabled: true, cmds: [{ name: 'fetch.get', read_only: true }, { name: 'fetch.page', read_only: true }] },
    { name: 'shop_dev', enabled: true, cmds: [{ name: 'shop.list', read_only: true }, { name: 'shop.cancel', read_only: false }] },
  ];
  assert.equal(detectPregrantPreset(pg, sampleApps, 'all'), 'approval');
  const defaultHtml = renderPregrantPicker(pg, {
    prefix: 'ucpg',
    label: '默认工具权限',
    scope: 'all',
    apps: sampleApps,
  });
  assert.doesNotMatch(defaultHtml, /data-pg-app="(daemon|schedules|credential)"/);
  assert.match(defaultHtml, /id="ucpg-preset-approval"[^>]*aria-checked="true"/);
  assert.match(defaultHtml, /按需审批[^]*默认[^]*仅查看[^]*协作编辑[^]*全部放行/);
  assert.match(defaultHtml, /class="pg-custom-toggle" id="ucpg-toggle"[^>]*aria-expanded="true"/);
  assert.doesNotMatch(defaultHtml, /特殊能力|未勾选的应用|已开 0 项|└|<code[^>]*>(?:channel|project)\.create<\/code>/);
  assert.match(defaultHtml, /id="ucpg-app-fs"[^>]*><option value="off" selected>需审批<\/option><option value="read"\s*>仅查看<\/option><option value="all"\s*>全部<\/option><\/select>/);
  assert.match(defaultHtml, /id="ucpg-app-shell"[^>]*><option value="off" selected>需审批<\/option><option value="all"\s*>全部<\/option><\/select>/, '纯写应用 shell 只提供需审批与全部');
  assert.match(defaultHtml, /id="ucpg-app-fetch"[^>]*><option value="off" selected>需审批<\/option><option value="read"\s*>仅查看<\/option><\/select>/, '纯读应用 fetch 只提供需审批与仅查看');
  assert.match(defaultHtml, /id="ucpg-special-channel-create"[^>]*><option value="off" selected>需审批<\/option><option value="on"\s*>开启<\/option><\/select>/);

  // 4 档预设切换与自动 custom 识别
  applyPregrantAction(pg, 'preset', { preset: 'readonly', apps: sampleApps });
  assert.equal(detectPregrantPreset(pg, sampleApps, 'all'), 'readonly');
  assert.equal(pg.apps.fs, 'read');
  assert.equal(pg.apps.fetch, 'read');
  assert.equal(pg.apps.shell, 'off');
  assert.equal(pg.special['channel.create'], false);

  applyPregrantAction(pg, 'preset', { preset: 'collab', apps: sampleApps });
  assert.equal(detectPregrantPreset(pg, sampleApps, 'all'), 'collab');
  assert.equal(pg.apps.fs, 'all');
  assert.equal(pg.apps.shop_dev, 'all');
  assert.equal(pg.apps.fetch, 'read');
  assert.equal(pg.apps.shell, 'off');
  assert.equal(pg.special['channel.create'], false);

  applyPregrantAction(pg, 'preset', { preset: 'full', apps: sampleApps });
  assert.equal(detectPregrantPreset(pg, sampleApps, 'all'), 'full');
  assert.equal(pg.apps.shell, 'all');
  assert.equal(pg.apps.fetch, 'read');
  assert.equal(pg.special['channel.create'], true);
  const fullHtml = renderPregrantPicker(pg, { prefix: 'ucpg', label: '默认工具权限', scope: 'all', apps: sampleApps });
  assert.match(fullHtml, /id="ucpg-preset-full"[^>]*aria-checked="true"/);
  assert.match(fullHtml, /class="muted small pg-custom-count">已开 5 项<\/span>/);

  // 微调其中一项自动变为 custom 并展示自定义胶囊
  applyPregrantAction(pg, 'app', { app: 'shell', v: 'off' });
  assert.equal(detectPregrantPreset(pg, sampleApps, 'all'), 'custom');
  const customHtml = renderPregrantPicker(pg, { prefix: 'ucpg', label: '默认工具权限', scope: 'all', apps: sampleApps });
  assert.match(customHtml, /class="tag pg-custom-pill">自定义 · 已开 4 项<\/span>/);
  assert.match(customHtml, /class="sel pg-cell-sel is-all" id="ucpg-app-fs"/);
  assert.match(customHtml, /class="sel pg-cell-sel is-read" id="ucpg-app-fetch"/);
  assert.match(customHtml, /class="sel pg-cell-sel is-off" id="ucpg-app-shell"/);

  // stateFromRules 与 diffPregrantRules：识别 * / *:read / channel.create，保留单命令 extraRules，忽略 project.create
  const sampleRules = [
    { id: 10, scope: 'all', app: 'project', cmd: 'project.create', expires_at: null },
    { id: 11, scope: 'all', app: 'fs', cmd: '*', expires_at: null },
    { id: 12, scope: 'all', app: 'fetch', cmd: '*:read', expires_at: null },
    { id: 13, scope: 'all', app: 'channel', cmd: 'channel.create', expires_at: null },
    { id: 14, scope: 'all', app: 'shell', cmd: 'shell.exec', expires_at: null },
  ];
  const hydrated = stateFromRules(sampleRules, sampleApps, 'all');
  assert.equal(hydrated.state.apps.fs, 'all');
  assert.equal(hydrated.state.apps.fetch, 'read');
  assert.equal(hydrated.state.apps.shell, 'off');
  assert.equal(hydrated.state.special['channel.create'], true);
  assert.deepEqual(hydrated.extraRules.map(r => r.id), [14], '单条命令规则应归入 extraRules 而不被覆盖');
  assert.deepEqual(diffPregrantRules(sampleRules, hydrated.state, sampleApps, 'all'), { toGrant: [], toRevoke: [] }, '未改动时 diff 为空');

  const nextState = createPregrantState(false);
  applyPregrantAction(nextState, 'preset', { preset: 'readonly', apps: sampleApps });
  const switchedDiff = diffPregrantRules(sampleRules, nextState, sampleApps, 'all');
  assert.deepEqual(switchedDiff.toRevoke.sort((a, b) => a - b), [11, 13], '切到仅查看应撤销 fs * 与 channel.create，不碰 extraRules #14');
  assert.deepEqual(switchedDiff.toGrant, [
    { scope: 'all', app: 'fs', cmd: '*:read' },
    { scope: 'all', app: 'shop_dev', cmd: '*:read' },
  ]);

  // renderGrantSummaryRow 友好映射 *:read / * 与内置应用名，同时保留单条命令规则原样显示
  const summaryOpts = { projectName: id => id, time: () => '12:00' };
  const readSummary = renderGrantSummaryRow({ id: 1, scope: 'all', app: 'fs', cmd: '*:read', source: 'pregrant' }, summaryOpts);
  const allSummary = renderGrantSummaryRow({ id: 2, scope: 'all', app: 'shell', cmd: '*', source: 'pregrant' }, summaryOpts);
  const exactSummary = renderGrantSummaryRow({ id: 3, scope: 'project', project: 'acme', app: 'fs', cmd: 'fs.read', source: 'approval' }, summaryOpts);
  assert.match(readSummary, /<span>文件<\/span> <code class="muted small" translate="no">fs<\/code> · <span class="tag">仅查看<\/span>/);
  assert.match(allSummary, /<span>命令行<\/span> <code class="muted small" translate="no">shell<\/code> · <span class="tag">全部<\/span>/);
  assert.match(exactSummary, /<span>文件<\/span> <code class="muted small" translate="no">fs<\/code> · <code translate="no">fs\.read<\/code>/);

  // 3. user-detail 全局工具权限保存：部分失败保留未写入项并透出 error.detail，再次保存仅补写剩余项
  const writeCalls = [];
  let refreshedRules = 0;
  let nextDetailRuleId = 100;
  const uState = {};
  const uP = {
    me: { id: 'admin', role: 'owner' },
    projects: [{ id: 'acme', name: 'acme', kind: 'user' }],
    rules: [],
    modal: null,
    data: {
      users: { value: [{ id: 'alice', account: 'alice', display_name: '爱丽丝', role: 'member', status: 'active' }] },
      apps: { value: sampleApps },
    },
  };
  const up = userPages({
    P: uP, S: { focus: null },
    state: (k, init) => (uState[k] ??= init()),
    data: k => uP.data[k],
    need: k => ({ values: [uP.data[k].value] }),
    projectOf: id => uP.projects.find(p => p.id === id),
    time: () => '12:00',
    render() {}, refresh: async () => {}, refreshRules: async () => { refreshedRules++; },
    openModal: m => { uP.modal = { errs: {}, form: {}, ...m }; }, failModal() {}, readModal() {}, submit: async () => {},
    write: async (_k, cmd, args) => {
      writeCalls.push({ cmd, args });
      if (cmd === 'rule.grant' && args.app === 'fetch' && writeCalls.length === 2) {
        throw Object.assign(new Error('denied'), { code: 'FORBIDDEN', detail: '禁止对系统应用授权' });
      }
      if (cmd === 'rule.grant') {
        const rule = { id: ++nextDetailRuleId, ...args, source: 'pregrant', expires_at: null };
        uP.rules.push(rule);
        return { rule };
      }
      return {};
    },
    gone: () => false,
  });
  up.acts['user-detail']({ dataset: { id: 'alice' } });
  refreshedRules = 0;
  up.onInput({ target: { id: 'udpg-app-fs', dataset: { pgSelect: 'udpg', pgApp: 'fs' }, value: 'read' } });
  up.onInput({ target: { id: 'udpg-app-fetch', dataset: { pgSelect: 'udpg', pgApp: 'fetch' }, value: 'read' } });
  up.acts['user-update-ok']();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(writeCalls.length, 2);
  assert.equal(uP.rules.length, 1, '第 1 条 fs *:read 写入成功');
  assert.equal(uP.modal.errs._, '禁止对系统应用授权');
  assert.equal(refreshedRules, 1);
  // 重试仅补写未落库的 fetch *:read
  writeCalls.length = 0;
  up.acts['user-update-ok']();
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(writeCalls, [{
    cmd: 'rule.grant',
    args: { grantee_type: 'user', grantee_id: 'alice', scope: 'all', app: 'fetch', cmd: '*:read' },
  }]);
  assert.equal(uP.modal.infoSaved, true);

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
  assert.match(projCreateHtml, /data-act="appr-grant-user"[^>]*>允许该成员<\/button>/);
  assert.doesNotMatch(projCreateHtml, /data-act="appr-grant-channel"/, 'project.create 审批卡不应展示「允许本频道」');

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

test('用户管理界面不硬编码连接器专属字段，权限双开关与频道内快速新建账号并添加行为正确', async () => {
  const usersSrc = readFileSync(new URL('./pages/users.js', import.meta.url), 'utf8');
  const i18nSrc = readFileSync(new URL('./i18n.js', import.meta.url), 'utf8');
  const forbiddenConnectorField = new RegExp(['ding' + 'talk', 'staff' + '_id', 'staff' + ' id', '钉' + '钉'].join('|'), 'i');
  assert.doesNotMatch(usersSrc, forbiddenConnectorField);
  assert.doesNotMatch(i18nSrc, forbiddenConnectorField);

  const { userPages, createPregrantState } = await import('./pages/users.js');
  const { projectPages } = await import('./pages/project.js');
  const writeCalls = [];
  let submitCall = null;
  const uState = {};
  const adminUser = {
    id: 'admin',
    account: 'admin',
    display_name: 'Admin',
    role: 'owner',
    status: 'active',
  };
  const alice = {
    id: 'alice',
    account: 'alice',
    display_name: '爱丽丝',
    role: 'member',
    status: 'active',
    external_ids: { ext_account: 'ext-001' },
  };
  const uP = {
    me: { id: 'admin', role: 'owner' },
    projects: [],
    rules: [],
    modal: null,
    data: { users: { value: [adminUser, alice] }, apps: { value: [] } },
  };
  const up = userPages({
    P: uP, S: { focus: null },
    state: (k, init) => (uState[k] ??= init()),
    data: k => uP.data[k],
    need: k => ({ values: [uP.data[k].value] }),
    projectOf: () => null,
    time: () => '12:00',
    render() {},
    refresh: async () => {},
    refreshRules: async () => {},
    openModal: m => { uP.modal = { errs: {}, form: {}, ...m }; },
    failModal() {},
    readModal() {},
    submit: async (_m, _k, cmd, args) => { submitCall = { cmd, args }; },
    write: async (_k, cmd, args) => { writeCalls.push({ cmd, args }); return {}; },
    gone: () => false,
  });

  // 1. 开通账号弹窗：无身份下拉框、展示两个系统权限复选框；勾选「允许自己创建项目」提交带 project.create 预授权；勾选「设为系统 Owner」隐藏建项目与预授权选择器
  up.acts['user-add']({});
  let createModalOut = up.modals['user-create'](uP.modal);
  assert.doesNotMatch(createModalOut.body, forbiddenConnectorField);
  assert.doesNotMatch(createModalOut.body, /id="f-uRole"/);
  assert.match(createModalOut.body, /id="f-ucAllowCreateProject"/);
  assert.match(createModalOut.body, /id="f-ucIsOwner"/);
  assert.match(createModalOut.body, /id="ucpg-toggle"/);

  up.acts['uc-toggle-owner']();
  createModalOut = up.modals['user-create'](uP.modal);
  assert.doesNotMatch(createModalOut.body, /id="f-ucAllowCreateProject"/);
  assert.doesNotMatch(createModalOut.body, /id="ucpg-toggle"/);
  assert.match(createModalOut.body, /所有者默认拥有全部系统权限，无需单独预授权/);

  up.acts['uc-toggle-owner']();
  up.acts['uc-toggle-create-project']();
  uP.modal.form = { uAccount: 'bob', uDisplayName: '鲍勃', uPassword: '' };
  up.acts['user-create-ok']();
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(submitCall, {
    cmd: 'user.create',
    args: {
      account: 'bob',
      display_name: '鲍勃',
      role: 'member',
      pregrants: [{ app: 'project', cmd: 'project.create', scope: 'all' }],
    },
  });

  // 2. 用户详情弹窗：编辑当前登录所有者（且最后一个活跃所有者）时禁取消所有者权限
  up.acts['user-detail']({ dataset: { id: 'admin' } });
  const adminDetail = up.modals['user-detail'](uP.modal);
  assert.doesNotMatch(adminDetail.body, /id="f-udRole"/);
  assert.match(adminDetail.body, /id="f-udIsOwner"[^>]*checked[^>]*disabled/);
  assert.match(adminDetail.body, /所有者默认拥有全部系统权限，无需单独预授权/);

  // 3. 用户详情弹窗：成员开启/关闭「允许自己创建项目」走 rule.grant / rule.revoke，提升为 Owner 仅提交 id/display_name/role
  up.acts['user-detail']({ dataset: { id: 'alice' } });
  assert.deepEqual(uP.modal.form, { udDisplayName: '爱丽丝' });
  assert.equal(uP.modal.isOwner, false);
  assert.equal(uP.modal.allowCreateProject, false);
  const detailModalOut = up.modals['user-detail'](uP.modal);
  assert.doesNotMatch(detailModalOut.body, forbiddenConnectorField);
  assert.match(detailModalOut.body, /id="f-udAllowCreateProject"/);
  assert.match(detailModalOut.body, /id="f-udIsOwner"/);

  // 开启「允许自己创建项目」
  up.acts['ud-toggle-create-project']();
  up.acts['user-update-ok']();
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(writeCalls.splice(0), [{
    cmd: 'rule.grant',
    args: { grantee_type: 'user', grantee_id: 'alice', app: 'project', cmd: 'project.create', scope: 'all' },
  }]);

  // 已有规则时关闭「允许自己创建项目」触发 rule.revoke
  uP.rules = [{ id: 88, grantee_type: 'user', grantee_id: 'alice', app: 'project', cmd: 'project.create', scope: 'all', expires_at: null }];
  up.acts['user-detail']({ dataset: { id: 'alice' } });
  assert.equal(uP.modal.allowCreateProject, true);
  up.acts['ud-toggle-create-project']();
  up.acts['user-update-ok']();
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(writeCalls.splice(0), [{
    cmd: 'rule.revoke',
    args: { id: 88 },
  }]);

  // 修改显示名并设为系统 Owner：仅提交 { id, display_name, role }，不含 external_ids
  uP.modal.form.udDisplayName = '爱丽丝·新';
  up.acts['ud-toggle-owner']();
  up.acts['user-update-ok']();
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(writeCalls.splice(0), [{
    cmd: 'user.update',
    args: { id: 'alice', display_name: '爱丽丝·新', role: 'owner' },
  }]);

  // 4. 频道设置成员页签：移除触发模式控件；全员已在频道（candidates=0）时仍展示「暂无其他已有账号」与「+ 新建账号并添加」；创建 member（含项目级预授权）后立即调用 channel.member_add
  const chWrites = [];
  const chRefreshed = [];
  const cP = {
    loaded: true,
    me: { id: 'admin', role: 'owner' },
    projects: [{ id: 'demo', name: 'demo', kind: 'user', disabled_apps: [] }],
    channels: [{ id: 'ch-demo', project: 'demo', name: 'default', apps: {}, trigger_mode: 'normal', member_count: 2 }],
    rules: [],
    modal: null,
    data: {
      apps: {
        value: [
          { name: 'fs', enabled: true, builtin: true, cmds: [{ name: 'fs.read', read_only: true }, { name: 'fs.write', read_only: false }] },
          { name: 'shell', enabled: true, builtin: true, cmds: [{ name: 'shell.exec', read_only: false }] },
          { name: 'fetch', enabled: true, builtin: true, cmds: [{ name: 'fetch.get', read_only: true }] },
        ],
      },
      'channelMembers:ch-demo': {
        value: {
          trigger_mode: 'normal',
          members: [
            { user_id: 'admin', account: 'admin', display_name: 'Admin', role: 'owner' },
            { user_id: 'alice', account: 'alice', display_name: 'Alice', role: 'member' },
          ],
        },
      },
      userDirectory: {
        value: [
          { id: 'admin', account: 'admin', display_name: 'Admin', role: 'owner' },
          { id: 'alice', account: 'alice', display_name: 'Alice', role: 'member' },
        ],
      },
    },
  };
  let nextRuleId = 500;
  let failSecondGrant = false;
  const cp = projectPages({
    P: cP, S: { focus: null },
    state: (_k, init) => init(),
    data: k => cP.data[k] ?? { value: [] },
    need: (...ks) => ({ values: ks.map(k => (cP.data[k] ?? { value: [] }).value) }),
    openModal: m => { cP.modal = { errs: {}, form: {}, ...m }; },
    projectOf: id => cP.projects.find(p => p.id === id),
    channelOf: id => cP.channels.find(c => c.id === id),
    time: () => '12:00',
    readModal() {},
    render() {},
    hasProviderPause: () => false,
    refresh: async (...keys) => { chRefreshed.push(...keys); },
    refreshRules: async () => { chRefreshed.push('rules'); },
    write: async (_k, cmd, args) => {
      chWrites.push({ cmd, args });
      if (cmd === 'user.create') return { user: { id: args.account, account: args.account }, grants: [] };
      if (cmd === 'rule.grant') {
        if (failSecondGrant && chWrites.filter(x => x.cmd === 'rule.grant').length === 2) {
          throw Object.assign(new Error('denied'), { code: 'FORBIDDEN', detail: '禁止授予该应用' });
        }
        const rule = { id: ++nextRuleId, ...args, source: 'pregrant', expires_at: null };
        cP.rules.push(rule);
        return { rule };
      }
      if (cmd === 'rule.revoke') return { ok: true };
      if (args.user_id === 'dave') throw Object.assign(new Error('add failed'), { code: 'EXECUTION_FAILED' });
      return { member_count: 3 };
    },
    gone: () => false,
    failBlock: () => '',
    skeleton: () => '',
  });
  cp.acts['run-model']({ dataset: { cid: 'ch-demo', tab: 'members' } });
  let csModalOut = cp.modals['channel-settings'](cP.modal);
  let csHtml = csModalOut.body;
  assert.doesNotMatch(csHtml, /id="cs-trigger-mode"|触发模式/);
  assert.match(csHtml, /<h3 class="sub-h">当前成员<\/h3>/);
  assert.match(csHtml, /<h3 class="sub-h">添加成员<\/h3>/);
  assert.match(csHtml, /暂无其他已有账号/);
  assert.match(csHtml, /class="btn ghost sm" id="cs-member-grants-alice" data-act="cs-member-grants" data-uid="alice"[^>]*>权限<\/button>/);
  assert.doesNotMatch(csHtml, /data-act="cs-member-grants" data-uid="admin"/, '所有者不显示项目权限按钮');
  assert.match(csHtml, /class="btn ghost" id="cs-member-new" data-act="cs-member-new"[^>]*>\+ 新建账号并添加<\/button>/);
  assert.equal(csModalOut.cancel, false, '成员主视图不显示取消按钮');
  assert.match(csModalOut.actions, /data-act="modal-close"[^>]*>关闭<\/button>/, '成员主视图底栏显示关闭按钮');
  assert.doesNotMatch(csModalOut.actions, /data-act="cs-save"/, '成员主视图不显示禁用保存按钮');

  // 4a. 进入「新建账号并添加」子视图：2列账号/显示名 + 方案 A 本项目权限预设 + 智能底栏 [返回][新建并添加]
  cp.acts['cs-member-new']();
  assert.deepEqual(cP.modal.membersSubView, { mode: 'create' });
  csModalOut = cp.modals['channel-settings'](cP.modal);
  csHtml = csModalOut.body;
  assert.match(csHtml, /data-act="cs-members-back"[^>]*>← 返回成员列表<\/button>/);
  assert.match(csHtml, /新建账号并添加到本频道/);
  assert.match(csHtml, /class="cs-field-pair"[^]*id="f-qcAccount"[^]*id="f-qcDisplayName"/);
  assert.match(csHtml, /id="f-qcPassword"/);
  assert.match(csHtml, /class="pg-picker-title">本项目权限<\/span>/);
  assert.match(csHtml, /id="csqcpg-preset-approval"[^>]*aria-checked="true"/);
  assert.match(csHtml, /class="pg-custom-toggle" id="csqcpg-toggle"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(csHtml, /└|设为系统所有者|允许自己创建项目|特殊能力/);
  assert.match(csModalOut.actions, /data-act="cs-members-back"[^>]*>返回<\/button>/);
  assert.match(csModalOut.actions, /id="cs-qc-submit" data-act="cs-qc-submit"[^>]*disabled>新建并添加<\/button>/);

  cP.modal.form = { qcAccount: 'charlie', qcDisplayName: '查理', qcPassword: 'pw-charlie-1' };
  cp.acts['csqcpg-toggle']();
  csModalOut = cp.modals['channel-settings'](cP.modal);
  assert.match(csModalOut.body, /允许在本项目创建频道/);
  assert.doesNotMatch(csModalOut.body, /<code[^>]*>channel\.create<\/code>/);
  assert.match(csModalOut.actions, /id="cs-qc-submit" data-act="cs-qc-submit"[^>]*>新建并添加<\/button>/);
  cp.onInput({ target: { id: 'csqcpg-app-fetch', dataset: { pgSelect: 'csqcpg', pgApp: 'fetch' }, value: 'read' } });
  cp.acts['cs-qc-submit']();
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(chWrites.splice(0), [
    {
      cmd: 'user.create',
      args: {
        account: 'charlie',
        display_name: '查理',
        role: 'member',
        password: 'pw-charlie-1',
        pregrants: [{ scope: 'project', project: 'demo', app: 'fetch', cmd: '*:read' }],
      },
    },
    {
      cmd: 'channel.member_add',
      args: { channel: 'ch-demo', user_id: 'charlie' },
    },
  ]);
  assert.equal(cP.modal.membersSubView, null);
  assert.equal(cP.modal.form.qcAccount, '');
  assert.ok(chRefreshed.includes('users') && chRefreshed.includes('channelMembers:ch-demo') && chRefreshed.includes('rules'));

  // 4b. user.create 成功但 channel.member_add 失败时刷新用户列表并给出明确错误提示
  chRefreshed.length = 0;
  cp.acts['cs-member-new']();
  cP.modal.form = { qcAccount: 'dave', qcDisplayName: '戴夫', qcPassword: '' };
  cp.acts['cs-qc-submit']();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(cP.modal.quickCreateErr, '账号已创建，但无法添加到频道，请返回成员列表添加。');
  assert.ok(chRefreshed.includes('users') && chRefreshed.includes('userDirectory'));
  cp.acts['cs-members-back']();
  assert.equal(cP.modal.membersSubView, null);

  // 4c. 进入已有普通成员「项目权限」子视图（单一真源编辑器）：无重复列表、预设切换 diff 保存、部分失败重试、单独命令 extraRules
  chWrites.length = 0;
  chRefreshed.length = 0;
  cp.acts['cs-member-grants']({ dataset: { uid: 'alice' } });
  assert.deepEqual(cP.modal.membersSubView, { mode: 'grants', userId: 'alice' });
  csModalOut = cp.modals['channel-settings'](cP.modal);
  assert.match(csModalOut.body, /data-act="cs-members-back"[^>]*>← 返回成员列表<\/button>/);
  assert.match(csModalOut.body, /translate="no">Alice<\/span><span>（本项目权限）<\/span>/);
  assert.doesNotMatch(csModalOut.body, /当前已生效的本项目授权|暂未配置本项目预授权|新增 \/ 调整本项目预授权|其他单独放行的命令/, '无单条命令规则时不渲染冗余列表');
  assert.match(csModalOut.body, /id="csmgpg-preset-approval"[^>]*aria-checked="true"/);
  assert.match(csModalOut.body, /id="csmgpg-toggle"[^>]*aria-expanded="false"/);
  assert.match(csModalOut.actions, /data-act="cs-members-back"[^>]*>返回<\/button>/);
  assert.match(csModalOut.actions, /id="cs-grant-save" data-act="cs-grant-save"[^>]*disabled>保存权限<\/button>/);

  // 部分失败：选择自定义两项（channel.create + fetch:read），第 1 条写入成功、第 2 条失败 -> 保留剩余项可重试
  failSecondGrant = true;
  cp.acts['csmgpg-toggle']();
  cp.onInput({ target: { id: 'csmgpg-special-channel-create', dataset: { pgSelect: 'csmgpg', pgSpecial: 'channel.create' }, value: 'on' } });
  cp.onInput({ target: { id: 'csmgpg-app-fetch', dataset: { pgSelect: 'csmgpg', pgApp: 'fetch' }, value: 'read' } });
  csModalOut = cp.modals['channel-settings'](cP.modal);
  assert.match(csModalOut.body, /自定义 · 已开 2 项/);
  assert.match(csModalOut.actions, /id="cs-grant-save" data-act="cs-grant-save"[^>]*>保存权限<\/button>/);
  cp.acts['cs-grant-save']();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(cP.modal.grantErr, '禁止授予该应用');
  assert.equal(cP.rules.length, 1, '已写入的 channel.create 已生效');
  assert.deepEqual(cP.modal.membersSubView, { mode: 'grants', userId: 'alice' }, '部分失败停留在子视图供重试');

  // 重试剩余项并全部成功 -> 自动返回成员列表并展示权限标签
  failSecondGrant = false;
  chWrites.length = 0;
  cp.acts['cs-grant-save']();
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(chWrites.splice(0), [{
    cmd: 'rule.grant',
    args: { grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'demo', app: 'fetch', cmd: '*:read' },
  }]);
  assert.equal(cP.modal.membersSubView, null, '保存成功后返回成员列表');
  assert.equal(cP.rules.length, 2);

  // 重新进入 Alice 项目权限：当前为自定义组合自动展开，点「全部放行」生成单条动态通配规则 app='*', cmd='*'，再切「仅查看」验证完整 revoke + grant diff
  cp.acts['cs-member-grants']({ dataset: { uid: 'alice' } });
  csModalOut = cp.modals['channel-settings'](cP.modal);
  assert.match(csModalOut.body, /id="csmgpg-toggle"[^>]*aria-expanded="true"/, '自定义组合打开时自动展开微调区');
  assert.match(csModalOut.body, /自定义 · 已开 2 项/);
  cp.acts['csmgpg-preset']({ dataset: { v: 'full' } });
  chWrites.length = 0;
  cp.acts['cs-grant-save']();
  await new Promise(r => setTimeout(r, 0));
  const fullRevokes = chWrites.filter(w => w.cmd === 'rule.revoke');
  const fullGrants = chWrites.filter(w => w.cmd === 'rule.grant');
  assert.equal(fullRevokes.length, 1, '切到动态全部放行时撤销旧的单条 fetch *:read 冗余规则');
  assert.deepEqual(fullGrants, [
    { cmd: 'rule.grant', args: { grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'demo', app: '*', cmd: '*' } },
  ]);
  csModalOut = cp.modals['channel-settings'](cP.modal);
  assert.match(csModalOut.body, /<span class="tag pg-member-tag">全部放行<\/span>/);

  // 从动态「全部放行」切到「仅查看」：撤销 channel.create 与动态通配 app='*'，授予 fs *:read、fetch *:read、schedules *:read 与 log *:read
  cp.acts['cs-member-grants']({ dataset: { uid: 'alice' } });
  csModalOut = cp.modals['channel-settings'](cP.modal);
  assert.match(csModalOut.body, /id="csmgpg-preset-full"[^>]*aria-checked="true"/);
  assert.match(csModalOut.body, /id="csmgpg-toggle"[^>]*aria-expanded="false"/, '命中预设时默认折叠微调区');
  cp.acts['csmgpg-preset']({ dataset: { v: 'readonly' } });
  chWrites.length = 0;
  cp.acts['cs-grant-save']();
  await new Promise(r => setTimeout(r, 0));
  const revokes = chWrites.filter(w => w.cmd === 'rule.revoke');
  const grants = chWrites.filter(w => w.cmd === 'rule.grant');
  assert.equal(revokes.length, 2, '应撤销 channel.create 与动态通配 app="*" 两条规则');
  assert.deepEqual(grants, [
    { cmd: 'rule.grant', args: { grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'demo', app: 'fs', cmd: '*:read' } },
    { cmd: 'rule.grant', args: { grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'demo', app: 'fetch', cmd: '*:read' } },
    { cmd: 'rule.grant', args: { grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'demo', app: 'schedules', cmd: '*:read' } },
    { cmd: 'rule.grant', args: { grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'demo', app: 'log', cmd: '*:read' } },
  ]);

  // 当存在单条命令规则（如聊天审批放行的 fs.read）时，底部展示「其他单独放行的命令」并支持撤销
  cP.rules.push({ id: 901, grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'demo', app: 'fs', cmd: 'fs.read', source: 'approval', expires_at: null });
  cp.acts['cs-member-grants']({ dataset: { uid: 'alice' } });
  csModalOut = cp.modals['channel-settings'](cP.modal);
  assert.match(csModalOut.body, /其他单独放行的命令/);
  assert.match(csModalOut.body, /data-act="cs-grant-revoke" data-id="901"[^>]*>撤销<\/button>/);
  chWrites.length = 0;
  cp.acts['cs-grant-revoke']({ dataset: { id: '901' } });
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(chWrites.splice(0), [{ cmd: 'rule.revoke', args: { id: 901 } }]);
  assert.equal(cP.rules.some(r => r.id === 901), false);

  // 切离成员页签自动重置子视图并恢复 [取消][保存] 底栏
  cp.acts['cs-tab']({ dataset: { v: 'role' } });
  assert.equal(cP.modal.membersSubView, null);
  cP.data['roles:demo:ch-demo'] = { value: { roles: { main: { model: { effective: null }, effort: { effective: null }, prompt: { effective: 'x', source: 'builtin' } }, worker: { models: { effective: [], invalid: [] }, effort: { effective: null }, prompt: { effective: 'y', source: 'builtin' } } } } };
  cP.data['roles:demo'] = cP.data['roles:demo:ch-demo'];
  csModalOut = cp.modals['channel-settings'](cP.modal);
  assert.equal(csModalOut.cancel, true);
  assert.match(csModalOut.actions, /data-act="cs-save"/);
});

test('EN/JA 下用户列表与频道设置成员页签的角色徽章和页签文案完整翻译且无中文残留', async () => {
  const { userPages } = await import('./pages/users.js');
  const { projectPages } = await import('./pages/project.js');
  const i18nSrc = readFileSync(new URL('./i18n.js', import.meta.url), 'utf8');

  const VOID_TAGS = new Set(['input', 'img', 'br', 'hr']);
  function parseMiniDom(html) {
    const root = { tag: '#root', attrs: {}, parent: null, children: [] };
    const stack = [root];
    const tokRe = /<!--[\s\S]*?-->|<\/([a-z0-9-]+)\s*>|<([a-z0-9-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/gi;
    let m;
    while ((m = tokRe.exec(html))) {
      const parent = stack.at(-1);
      if (m[1]) {
        const closeTag = m[1].toLowerCase();
        while (stack.length > 1 && stack.at(-1).tag !== closeTag) stack.pop();
        if (stack.length > 1) stack.pop();
      } else if (m[2]) {
        const tag = m[2].toLowerCase();
        const attrs = {};
        const attrRe = /([a-z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+)))?/gi;
        let am;
        while ((am = attrRe.exec(m[3] || ''))) {
          attrs[am[1].toLowerCase()] = am[2] ?? am[3] ?? am[4] ?? '';
        }
        const el = {
          tag,
          attrs,
          parent,
          children: [],
          dataset: Object.fromEntries(
            Object.entries(attrs)
              .filter(([k]) => k.startsWith('data-'))
              .map(([k, v]) => [k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()), v]),
          ),
          getAttribute: k => (Object.hasOwn(attrs, k) ? attrs[k] : null),
          setAttribute: (k, v) => { attrs[k] = String(v); },
          matchesOne(sel) {
            const s = sel.trim();
            if (s === '[translate="no"]') return attrs.translate === 'no';
            if (s === '[data-pl]') return Object.hasOwn(attrs, 'data-pl');
            if (s === '[data-sg]') return Object.hasOwn(attrs, 'data-sg');
            if (s === '[role="columnheader"]') return attrs.role === 'columnheader';
            if (s.startsWith('.')) return (attrs.class || '').split(/\s+/).includes(s.slice(1));
            return tag === s;
          },
          closest(selList) {
            const parts = selList.split(',');
            for (let cur = this; cur && cur.tag !== '#root'; cur = cur.parent) {
              if (parts.some(p => cur.matchesOne(p))) return cur;
            }
            return null;
          },
        };
        parent.children.push(el);
        if (!m[4] && !VOID_TAGS.has(tag)) stack.push(el);
      } else if (m[5]) {
        parent.children.push({ text: true, nodeValue: m[5], parentElement: parent });
      }
    }
    const textNodes = [];
    const elements = [];
    const walk = node => {
      for (const ch of node.children ?? []) {
        if (ch.text) textNodes.push(ch);
        else { elements.push(ch); walk(ch); }
      }
    };
    walk(root);
    return {
      root,
      textNodes,
      elements,
      querySelectorAll(sel) {
        const names = [...sel.matchAll(/\[([a-z-]+)\]/g)].map(x => x[1]);
        return elements.filter(el => names.some(a => Object.hasOwn(el.attrs, a)));
      },
      serialize(node = root) {
        if (node.text) return node.nodeValue;
        const inner = (node.children ?? []).map(c => this.serialize(c)).join('');
        if (node.tag === '#root') return inner;
        const attrsStr = Object.entries(node.attrs).map(([k, v]) => (v === '' ? ` ${k}` : ` ${k}="${v}"`)).join('');
        return VOID_TAGS.has(node.tag) ? `<${node.tag}${attrsStr}>` : `<${node.tag}${attrsStr}>${inner}</${node.tag}>`;
      },
    };
  }

  function applyI18nToHtml(html, lang) {
    const dom = parseMiniDom(html);
    const warnings = [];
    let idx = 0;
    const applyCtx = {
      window: {},
      console: { warn: msg => warnings.push(String(msg)) },
      Intl,
      NodeFilter: { SHOW_TEXT: 4 },
      document: {
        createTreeWalker: () => ({
          currentNode: null,
          nextNode() {
            this.currentNode = dom.textNodes[idx++];
            return Boolean(this.currentNode);
          },
        }),
      },
    };
    vm.createContext(applyCtx);
    vm.runInContext(i18nSrc, applyCtx);
    applyCtx.window.OCTO_I18N.apply(dom, lang);
    return { html: dom.serialize(), dom, warnings };
  }

  const uP = {
    me: { id: 'admin', role: 'owner' },
    projects: [{ id: 'demo', name: 'demo', kind: 'user' }],
    rules: [
      { id: 1, grantee_type: 'user', grantee_id: 'alice', scope: 'project', project: 'demo', app: 'fs', cmd: 'fs.read', source: 'approval', expires_at: null },
    ],
    modal: null,
    data: {
      users: {
        value: [
          { id: 'admin', account: 'admin', display_name: 'Admin', role: 'owner', status: 'active' },
          { id: 'alice', account: 'alice', display_name: 'Alice', role: 'member', status: 'active', grant_count: 1 },
        ],
      },
      apps: {
        value: [
          { name: 'fs', enabled: true, builtin: true, cmds: [{ name: 'fs.read', read_only: true }, { name: 'fs.write', read_only: false }] },
          { name: 'shell', enabled: true, builtin: true, cmds: [{ name: 'shell.exec', read_only: false }] },
          { name: 'fetch', enabled: true, builtin: true, cmds: [{ name: 'fetch.get', read_only: true }] },
        ],
      },
    },
  };
  const up = userPages({
    P: uP, S: { focus: null },
    state: (_k, init) => init(),
    data: k => uP.data[k],
    need: k => ({ values: [uP.data[k].value] }),
    projectOf: id => uP.projects.find(p => p.id === id),
    time: () => '12:00',
    render() {},
    refresh: async () => {},
    refreshRules: async () => {},
    openModal: m => { uP.modal = { errs: {}, form: {}, ...m }; },
    failModal() {},
    readModal() {},
    submit: async () => {},
    write: async () => ({}),
    gone: () => false,
  });
  const usersHtml = up.views.users();
  up.acts['user-add']({});
  up.acts['ucpg-toggle']();
  const userCreateOut = up.modals['user-create'](uP.modal);
  up.acts['user-detail']({ dataset: { id: 'alice' } });
  up.acts['udpg-toggle']();
  const userDetailOut = up.modals['user-detail'](uP.modal);

  const cP = {
    loaded: true,
    me: { id: 'admin', role: 'owner' },
    projects: [{ id: 'demo', name: 'demo', kind: 'user', disabled_apps: [] }],
    channels: [{ id: 'ch-demo', project: 'demo', name: 'default', apps: {}, trigger_mode: 'normal', member_count: 2 }],
    rules: [],
    modal: null,
    data: {
      apps: { value: [] },
      'channelMembers:ch-demo': {
        value: {
          trigger_mode: 'normal',
          members: [
            { user_id: 'admin', account: 'admin', display_name: 'Admin', role: 'owner' },
            { user_id: 'alice', account: 'alice', display_name: 'Alice', role: 'member' },
          ],
        },
      },
      userDirectory: {
        value: [
          { id: 'admin', account: 'admin', display_name: 'Admin', role: 'owner' },
          { id: 'alice', account: 'alice', display_name: 'Alice', role: 'member' },
        ],
      },
    },
  };
  const cp = projectPages({
    P: cP, S: { focus: null },
    state: (_k, init) => init(),
    data: k => cP.data[k] ?? { value: [] },
    openModal: m => { cP.modal = { errs: {}, form: {}, ...m }; },
    projectOf: id => cP.projects.find(p => p.id === id),
    channelOf: id => cP.channels.find(c => c.id === id),
    readModal() {},
    render() {},
    hasProviderPause: () => false,
    refresh: async () => {},
    refreshRules: async () => {},
    write: async () => ({}),
    gone: () => false,
    failBlock: () => '',
    skeleton: () => '',
  });
  cp.acts['run-model']({ dataset: { cid: 'ch-demo', tab: 'members' } });
  const csHtml = cp.modals['channel-settings'](cP.modal).body;
  cp.acts['cs-member-new']();
  const csCreateOut = cp.modals['channel-settings'](cP.modal);
  cp.acts['cs-member-grants']({ dataset: { uid: 'alice' } });
  const csGrantsOut = cp.modals['channel-settings'](cP.modal);

  assert.match(usersHtml, /<span class="tag">所有者<\/span>/, 'users.js zh 所有者标签');
  assert.doesNotMatch(usersHtml, /<span class="tag">Owner<\/span>/, 'users.js zh 不应出现英文 Owner 标签');
  assert.match(csHtml, /<span class="tag">所有者<\/span>/, 'project.js zh 所有者标签');
  assert.doesNotMatch(csHtml, /<span class="tag">Owner<\/span>/, 'project.js zh 不应出现英文 Owner 标签');

  for (const [lang, ownerBadge, roleBadge, tabLabel, curHeading, addHeading, emptyHint, qcToggle] of [
    ['en', 'Owner', 'Member', 'Members', 'Current members', 'Add members', 'No other existing accounts', '+ Create account & add'],
    ['ja', 'オーナー', 'メンバー', 'メンバー', '現在のメンバー', 'メンバーを追加', '追加できる既存アカウントがありません', '+ アカウントを作成して追加'],
  ]) {
    const uOut = applyI18nToHtml(usersHtml, lang);
    assert.deepEqual(uOut.warnings, [], `users.js ${lang} 不应有缺少文案告警`);
    assert.match(uOut.html, new RegExp(`<span class="tag">${ownerBadge}<\\/span>`), `users.js ${lang} 所有者标签`);
    assert.match(uOut.html, new RegExp(`<span class="tag">${roleBadge}<\\/span>`), `users.js ${lang} 成员标签`);
    if (lang === 'en') assert.doesNotMatch(uOut.html, /[㐀-鿿]/, 'users.js en 不应残留中文');
    assert.doesNotMatch(uOut.html, />(?:所有者|成员)</, `users.js ${lang} 不应残留未翻译角色标签`);

    const csOut = applyI18nToHtml(csHtml, lang);
    assert.deepEqual(csOut.warnings, [], `project.js ${lang} 不应有缺少文案告警`);
    assert.match(csOut.html, new RegExp(`data-v="members"[^>]*data-pl>${tabLabel}<\\/button>`), `project.js ${lang} 成员页签`);
    assert.match(csOut.html, new RegExp(`<span class="tag">${ownerBadge}<\\/span>`), `project.js ${lang} 所有者标签`);
    assert.match(csOut.html, new RegExp(`<span class="tag">${roleBadge}<\\/span>`), `project.js ${lang} 成员标签`);
    assert.match(csOut.html, new RegExp(`<h3 class="sub-h">${curHeading}<\\/h3>`), `project.js ${lang} 当前成员标题`);
    assert.match(csOut.html, new RegExp(`<h3 class="sub-h">${addHeading}<\\/h3>`), `project.js ${lang} 添加成员标题`);
    assert.ok(csOut.html.includes(emptyHint), `project.js ${lang} 空态提示`);
    assert.ok(csOut.html.includes(qcToggle), `project.js ${lang} 新建账号并添加按钮`);
    if (lang === 'en') assert.doesNotMatch(csOut.html, /[㐀-鿿]/, 'project.js en 不应残留中文');
    assert.doesNotMatch(csOut.html, />(?:所有者|成员)</, `project.js ${lang} 不应残留未翻译角色标签`);

    const createI18n = applyI18nToHtml(`${csCreateOut.body}${csCreateOut.actions}`, lang);
    assert.deepEqual(createI18n.warnings, [], `project.js create sub-view ${lang} 不应有缺少文案告警`);
    if (lang === 'en') assert.doesNotMatch(createI18n.html, /[㐀-鿿]/, 'project.js create sub-view en 不应残留中文');

    const grantsI18n = applyI18nToHtml(`${csGrantsOut.body}${csGrantsOut.actions}`, lang);
    assert.deepEqual(grantsI18n.warnings, [], `project.js grants sub-view ${lang} 不应有缺少文案告警`);
    if (lang === 'en') assert.doesNotMatch(grantsI18n.html, /[㐀-鿿]/, 'project.js grants sub-view en 不应残留中文');

    const userCreateI18n = applyI18nToHtml(`${userCreateOut.body}${userCreateOut.actions}`, lang);
    assert.deepEqual(userCreateI18n.warnings, [], `users.js createModal ${lang} 不应有缺少文案告警`);
    if (lang === 'en') assert.doesNotMatch(userCreateI18n.html, /[㐀-鿿]/, 'users.js createModal en 不应残留中文');

    const userDetailI18n = applyI18nToHtml(`${userDetailOut.body}${userDetailOut.actions}`, lang);
    assert.deepEqual(userDetailI18n.warnings, [], `users.js detailModal ${lang} 不应有缺少文案告警`);
    if (lang === 'en') assert.doesNotMatch(userDetailI18n.html, /[㐀-鿿]/, 'users.js detailModal en 不应残留中文');
  }
});

test('右侧抽屉成员页签仅在多人频道展示、单人自动回退状态，并正确渲染机器人/成员/管理入口及三语翻译', async () => {
  const { parseMentionQuery, mentionCandidates, applyMentionPick, detectMentions } = await import('./model.js');

  const channels = {
    chGroup: { id: 'chGroup', name: 'team', project: 'p1', member_count: 2, trigger_mode: 'normal' },
    chSolo: { id: 'chSolo', name: 'solo', project: 'p1', member_count: 1, trigger_mode: 'normal' },
    chInternal: { id: 'chInternal', name: 'ops', project: 'pInt', member_count: 2, trigger_mode: 'muted' },
  };
  const projects = {
    p1: { id: 'p1', name: 'acme', kind: 'normal' },
    pInt: { id: 'pInt', name: 'octopus', kind: 'internal' },
  };
  const stateMap = {};
  const tabs = { chGroup: { panel: true }, chSolo: { panel: true }, chInternal: { panel: true } };
  const P = {
    loaded: true,
    active: 'chGroup',
    me: { id: 'admin', account: 'admin', display_name: 'Admin', role: 'owner' },
    agents: new Map(),
    agentsFailed: {},
    agentActivity: new Map(),
  };
  const dataStore = {
    'channelMembers:chGroup': {
      value: {
        members: [
          { user_id: 'admin', account: 'admin', display_name: 'Admin', role: 'owner', status: 'active' },
          { user_id: 'alice', account: 'alice', display_name: '爱丽丝', role: 'member', status: 'active' },
        ],
      },
      failed: false,
    },
    'channelMembers:chInternal': { value: { members: [] }, failed: false },
    desktops: { value: [] },
    browsers: { value: { apps: [] } },
    'conns:chGroup': { value: { connections: [] } },
    'conns:chSolo': { value: { connections: [] } },
    'conns:chInternal': { value: { connections: [] } },
  };
  const refreshed = [];
  const ctx = {
    P,
    S: {},
    cmd: async () => ({}),
    time: () => '<time>12:00</time>',
    fmtTime: () => '12:00',
    state: (k, init) => (stateMap[k] ??= init()),
    tabOf: id => tabs[id],
    channelOf: id => channels[id],
    projectOf: id => projects[id],
    data: key => dataStore[key] ?? { value: undefined, failed: false },
    refresh: (...keys) => refreshed.push(...keys),
    refreshAgents: () => {},
    pendingList: () => [],
    failBlock: () => '<div class="fail">fail</div>',
    skeleton: () => '<div class="skel">loading</div>',
  };
  const activity = activityPanel(ctx, {});

  // 1. 多人频道：「成员」位于最左侧，切到成员页签渲染机器人、成员列表、所有者/我 标签与「管理」按钮
  activity.acts['activity-tab']({ dataset: { tab: 'members' } });
  const groupHtml = activity.panel('chGroup');
  const membersTabIdx = groupHtml.indexOf('id="activity-tab-members"');
  const statusTabIdx = groupHtml.indexOf('id="activity-tab-status"');
  assert.ok(membersTabIdx > 0 && statusTabIdx > membersTabIdx, '成员页签应排在状态页签左侧');
  assert.match(groupHtml, /id="activity-tab-members"[^>]*aria-selected="true"[^>]*data-pl>成员<\/button>/);
  assert.match(groupHtml, /<h3 class="group-h">成员（2）<\/h3>/);
  assert.match(groupHtml, /data-act="run-model" data-cid="chGroup" data-tab="members">管理<\/button>/);
  assert.match(groupHtml, /class="member-row is-bot"[^]*src="assets\/logo-small\.png"[^]*class="member-name" translate="no">Bot<\/span><span class="tag">助手<\/span>/);
  assert.match(groupHtml, /class="member-av"[^>]*>A<\/span>[^]*Admin<\/span><span class="tag">所有者<\/span><span class="tag">我<\/span>[^]*@admin/);
  assert.match(groupHtml, /class="member-av"[^>]*>爱<\/span>[^]*爱丽丝<\/span>[^]*@alice/);
  assert.ok(refreshed.includes('channelMembers:chGroup'));

  // 2. 非 owner 看不到「管理」按钮，且「我」标签落在自己身上
  P.me = { id: 'alice', account: 'alice', display_name: '爱丽丝', role: 'member' };
  const memberViewHtml = activity.panel('chGroup');
  assert.doesNotMatch(memberViewHtml, /data-act="run-model"[^>]*>管理<\/button>/);
  assert.match(memberViewHtml, /爱丽丝<\/span><span class="tag">我<\/span>/);

  // 3. 内部项目 owner 不显示「管理」按钮，静音显示「已静音」，空成员显示「暂无成员」
  P.me = { id: 'admin', account: 'admin', display_name: 'Admin', role: 'owner' };
  P.active = 'chInternal';
  activity.acts['activity-tab']({ dataset: { tab: 'members' } });
  const internalHtml = activity.panel('chInternal');
  assert.doesNotMatch(internalHtml, /data-act="run-model"[^>]*>管理<\/button>/);
  assert.match(internalHtml, /class="member-name" translate="no">Bot<\/span><span class="tag">已静音<\/span>/);
  assert.match(internalHtml, /暂无成员/);

  // 4. 多人频道降级为单人频道时，不再渲染成员页签并自动回退到 status
  channels.chGroup.member_count = 1;
  const fallbackHtml = activity.panel('chGroup');
  assert.doesNotMatch(fallbackHtml, /id="activity-tab-members"/);
  assert.match(fallbackHtml, /id="activity-tab-status"[^>]*aria-selected="true"/);
  assert.equal(stateMap.channelActivity.get('chGroup').fixed, 'status');

  // 5. 单人频道尝试切 members 时直接回退 status
  P.active = 'chSolo';
  activity.acts['activity-tab']({ dataset: { tab: 'members' } });
  const soloHtml = activity.panel('chSolo');
  assert.doesNotMatch(soloHtml, /id="activity-tab-members"/);
  assert.match(soloHtml, /id="activity-tab-status"[^>]*aria-selected="true"/);

  // 6. 三语翻译验证：成员页签与抽屉主体在 EN / JA 下零中文残留且无缺键警告
  channels.chGroup.member_count = 2;
  P.active = 'chGroup';
  activity.acts['activity-tab']({ dataset: { tab: 'members' } });
  const i18nSrcHtml = activity.panel('chGroup');
  const i18nSource = readFileSync(new URL('./i18n.js', import.meta.url), 'utf8');
  const translateHtml = (html, lang) => {
    const warnings = [];
    const ctxI18n = { window: {}, console: { ...console, warn: (...a) => warnings.push(a.join(' ')) } };
    vm.createContext(ctxI18n);
    vm.runInContext(i18nSource, ctxI18n);
    const L = ctxI18n.window.OCTO_I18N;
    const translated = html.replace(/(<[^>]+>)([^<>]+)(?=<)/g, (m, openTag, txt) => {
      if (/translate="no"/.test(openTag)) return m;
      const t = txt.trim();
      if (!t || !/[㐀-鿿]/.test(t)) return m;
      const out = t === '成员' ? (lang === 'en' ? 'Members' : 'メンバー') : L.tr(t, lang);
      assert.ok(out, `${lang} 缺少译文: ${t}`);
      return openTag + txt.replace(t, out);
    });
    return { html: translated, warnings };
  };
  for (const lang of ['en', 'ja']) {
    const res = translateHtml(i18nSrcHtml, lang);
    assert.deepEqual(res.warnings, []);
    if (lang === 'en') {
      assert.match(res.html, /Members \(2\)/);
      assert.match(res.html, />Bot</);
      assert.match(res.html, />Assistant</);
      assert.match(res.html, />Manage</);
      assert.match(res.html, />Me</);
    } else {
      assert.match(res.html, /メンバー（2）/);
      assert.match(res.html, /translate="no">Bot</);
      assert.match(res.html, />アシスタント</);
      assert.match(res.html, />自分</);
    }
  }

  // 7. @ 提及补全纯函数：句首/句中/中文标点后任意位置触发、空格结束、无匹配邮箱自动隐藏、候选过滤与插入定位
  assert.equal(parseMentionQuery('hello @alice ', 13), null);
  assert.deepEqual(parseMentionQuery('@', 1), { start: 0, end: 1, query: '' });
  assert.deepEqual(parseMentionQuery('hello @al', 9), { start: 6, end: 9, query: 'al' });
  assert.deepEqual(parseMentionQuery('第一行\n@机', 6), { start: 4, end: 6, query: '机' });
  assert.deepEqual(parseMentionQuery('能挂定时器不，@', 8), { start: 7, end: 8, query: '' });
  assert.deepEqual(parseMentionQuery('能挂定时器不@', 7), { start: 6, end: 7, query: '' });
  assert.deepEqual(parseMentionQuery('能挂定时器不，@bo', 10), { start: 7, end: 10, query: 'bo' });
  assert.deepEqual(parseMentionQuery('alice@example.com', 17), { start: 5, end: 17, query: 'example.com' });

  const sampleMembers = [
    { account: 'admin', display_name: 'Admin', role: 'owner', status: 'active' },
    { account: 'alice', display_name: 'Alice', role: 'member', status: 'active' },
    { account: 'bob', display_name: 'Bob', role: 'member', status: 'active' },
    { account: 'off', display_name: 'Disabled', role: 'member', status: 'disabled' },
  ];
  // 顺序：1st 所有人 (2) -> 2nd Bot -> 3rd+ 活跃其他成员（排除自己与禁用成员）
  const allZh = mentionCandidates({ query: '', members: sampleMembers, myAccount: 'admin', triggerMode: 'normal', lang: 'zh' });
  assert.deepEqual(allZh.map(x => [x.key, x.token, x.count ?? null]), [
    ['all', '@所有人 ', 2],
    ['bot', '@Bot ', null],
    ['alice', '@Alice ', null],
    ['bob', '@Bob ', null],
  ]);
  const allEn = mentionCandidates({ query: 'all', members: sampleMembers, myAccount: 'admin', triggerMode: 'normal', lang: 'en' });
  assert.deepEqual(allEn.map(x => [x.key, x.token, x.count]), [['all', '@all ', 2]]);
  const allJa = mentionCandidates({ query: '全員', members: sampleMembers, myAccount: 'admin', triggerMode: 'normal', lang: 'ja' });
  assert.deepEqual(allJa.map(x => [x.key, x.token, x.count]), [['all', '@全員 ', 2]]);
  const botEn = mentionCandidates({ query: 'bot', members: sampleMembers, myAccount: 'admin', triggerMode: 'normal', lang: 'en' });
  assert.deepEqual(botEn.map(x => [x.key, x.token]), [['bot', '@Bot ']]);
  const botJa = mentionCandidates({ query: 'ボ', members: sampleMembers, myAccount: 'admin', triggerMode: 'normal', lang: 'ja' });
  assert.deepEqual(botJa.map(x => [x.key, x.token]), [['bot', '@Bot ']]);
  const botZhAlias = mentionCandidates({ query: '机', members: sampleMembers, myAccount: 'admin', triggerMode: 'normal', lang: 'zh' });
  assert.deepEqual(botZhAlias.map(x => [x.key, x.token]), [['bot', '@Bot ']]);
  const mutedList = mentionCandidates({ query: '', members: sampleMembers, myAccount: 'admin', triggerMode: 'muted', lang: 'zh' });
  assert.deepEqual(mutedList.map(x => x.key), ['all', 'alice', 'bob']);
  const soloOther = mentionCandidates({ query: '', members: [sampleMembers[0]], myAccount: 'admin', triggerMode: 'normal', lang: 'zh' });
  assert.deepEqual(soloOther.map(x => x.key), ['bot']);
  assert.deepEqual(mentionCandidates({ query: 'example.com', members: sampleMembers, myAccount: 'admin', triggerMode: 'normal', lang: 'zh' }), []);
  assert.deepEqual(applyMentionPick('hi @al world', 3, 6, '@Alice '), { value: 'hi @Alice  world', caret: 10 });
  assert.deepEqual(applyMentionPick('能挂定时器不，@bo 看看', 7, 10, '@Bot '), { value: '能挂定时器不，@Bot  看看', caret: 12 });
  assert.deepEqual(detectMentions('@所有人 同步一下', sampleMembers), ['all']);
  assert.deepEqual(detectMentions('@all please review', sampleMembers), ['all']);
  assert.deepEqual(detectMentions('@全員 ご確認ください', sampleMembers), ['all']);
  assert.deepEqual(detectMentions('@所有人 @Bot @Alice 看下', sampleMembers), ['all', 'main', 'alice']);
  assert.deepEqual(detectMentions('@Bot @Alice 看下', sampleMembers), ['main', 'alice']);
  assert.deepEqual(detectMentions('@机器人 @Alice 看下', sampleMembers), ['main', 'alice']);
  assert.deepEqual(detectMentions('找 @admin 确认', sampleMembers), ['admin']);
  assert.equal(detectMentions('发给 alice@example.com', sampleMembers), null);
});

test('消息撤回纯函数：canRecallMessage 权限矩阵与 timelineKind/countsUnread 撤回态', async () => {
  const { canRecallMessage, timelineKind, countsUnread, firstUnreadId } = await import('./model.js');
  const aliceMsg = { id: 10, channel: 'ch1', kind: 'message', hops: 0, origin: 'user', from: 'user:alice', to: 'channel', body: 'hi', recalled_at: null };
  const adminMsg = { id: 11, channel: 'ch1', kind: 'message', hops: 0, origin: 'user', from: 'user:admin', to: 'channel', body: 'ok', recalled_at: null };
  const botMsg = { id: 12, channel: 'ch1', kind: 'message', hops: 0, origin: 'main', from: 'main.ch1.local', to: 'channel', body: 'reply', recalled_at: null };
  const uiAnswer = { id: 13, channel: 'ch1', kind: 'message', hops: 0, origin: 'user', from: 'user:alice', to: 'main.ch1.local', event_type: 'ui_answer', body: 'yes', recalled_at: null };
  const recalledRow = { ...aliceMsg, body: '', recalled_at: '2026-12-23T11:00:00.000Z', recalled_by: 'user:alice' };
  const reportRow = { id: 14, channel: 'ch1', kind: 'report', hops: 0, origin: 'daemon', from: 'daemon', body: 'notice' };
  const innerHop = { ...aliceMsg, id: 15, hops: 1 };

  // canRecallMessage 矩阵
  assert.equal(canRecallMessage(aliceMsg, { myCaller: 'user:alice', myRole: 'member', archived: false }), true);
  assert.equal(canRecallMessage(aliceMsg, { myCaller: 'user:admin', myRole: 'owner', archived: false }), true);
  assert.equal(canRecallMessage(adminMsg, { myCaller: 'user:alice', myRole: 'member', archived: false }), false);
  assert.equal(canRecallMessage(aliceMsg, { myCaller: 'user:alice', myRole: 'member', archived: true }), false);
  assert.equal(canRecallMessage(aliceMsg, { myCaller: 'user:admin', myRole: 'owner', archived: true }), false);
  assert.equal(canRecallMessage(uiAnswer, { myCaller: 'user:alice', myRole: 'member', archived: false }), false);
  assert.equal(canRecallMessage(uiAnswer, { myCaller: 'user:admin', myRole: 'owner', archived: false }), false);
  assert.equal(canRecallMessage(botMsg, { myCaller: 'user:admin', myRole: 'owner', archived: false }), false);
  assert.equal(canRecallMessage(recalledRow, { myCaller: 'user:alice', myRole: 'member', archived: false }), false);
  assert.equal(canRecallMessage(recalledRow, { myCaller: 'user:admin', myRole: 'owner', archived: false }), false);
  assert.equal(canRecallMessage(reportRow, { myCaller: 'user:admin', myRole: 'owner', archived: false }), false);
  assert.equal(canRecallMessage(innerHop, { myCaller: 'user:alice', myRole: 'member', archived: false }), false);
  assert.equal(canRecallMessage({ ...aliceMsg, id: 0 }, { myCaller: 'user:alice', myRole: 'member', archived: false }), false);
  assert.equal(canRecallMessage(null, { myCaller: 'user:admin', myRole: 'owner', archived: false }), false);

  // timelineKind 与 countsUnread 对已撤回消息返回 recalled / false
  assert.equal(timelineKind(recalledRow, 'user:alice'), 'recalled');
  assert.equal(timelineKind(recalledRow, 'user:admin'), 'recalled');
  assert.equal(timelineKind(recalledRow), 'recalled');
  assert.equal(countsUnread(recalledRow, 'user:alice'), false);
  assert.equal(countsUnread(recalledRow, 'user:admin'), false);
  assert.equal(firstUnreadId([recalledRow, botMsg], 1, 'user:alice'), botMsg.id);
});

test('定时任务与非敏感能力授权契约、重新申请与右上角动态按钮 SVG/动效约束', async () => {
  const {
    OPERATIONAL_GRANT_APPS,
    withOperationalApps,
    isGrantableCommandClient,
    memberRequestableCapabilities,
  } = await import('./pages/users.js');
  const { I } = await import('./ui.js');
  const { projectPages } = await import('./pages/project.js');
  const css = readFileSync(new URL('./app.css', import.meta.url), 'utf8');

  // 1) 运维能力列表与 project/all 作用域过滤
  const opNames = OPERATIONAL_GRANT_APPS.map(a => a.name);
  for (const name of ['schedules', 'desktop', 'event', 'log', 'peer', 'browsers']) {
    assert.ok(opNames.includes(name), `OPERATIONAL_GRANT_APPS 应包含 ${name}`);
  }
  const allApps = withOperationalApps([{ name: 'fs', cmds: [{ name: 'fs.read', read_only: true }, { name: 'fs.write', read_only: false }] }], 'all');
  assert.ok(allApps.some(a => a.name === 'browsers'), '全局作用域应包含 browsers');
  const projApps = withOperationalApps([{ name: 'fs', cmds: [{ name: 'fs.read', read_only: true }] }], 'project');
  assert.ok(projApps.some(a => a.name === 'schedules'));
  assert.ok(!projApps.some(a => a.name === 'browsers'), '项目作用域应排除全局专属 browsers');

  // 2) isGrantableCommandClient 放行定时任务与非敏感运维命令，严格拦截凭证/账号/提供商/治理/清登录态
  for (const okCmd of ['schedule.create', 'schedule.update', 'desktop.restart', 'event.emit', 'log.read', 'peer.delegate', 'browsers.list', 'project.create', 'channel.create']) {
    assert.equal(isGrantableCommandClient(okCmd), true, `${okCmd} 应允许成员申请`);
  }
  for (const blocked of [
    'credential.list', 'user.create', 'account.list', 'provider.update',
    'event.ingest_key_create', 'browsers.clear_profile', 'browsers.engine_update',
    'peer.add', 'system.config_update', 'approval.decide', 'rule.grant', 'app.add', 'connector.install',
  ]) {
    assert.equal(isGrantableCommandClient(blocked), false, `${blocked} 必须禁止成员申请`);
  }

  // 3) memberRequestableCapabilities 无需 app.list 即可推导项目能力，不含敏感系统应用
  const caps = memberRequestableCapabilities(
    { id: 'p1', disabled_apps: [], apps: ['crm'] },
    { id: 'ch1', apps: { shell: false } },
  );
  const capNames = caps.map(a => a.name);
  assert.ok(capNames.includes('fs'));
  assert.ok(!capNames.includes('shell'), '频道禁用的内置能力不应出现在可申请列表');
  assert.ok(capNames.includes('crm'));
  assert.ok(capNames.includes('schedules'));
  assert.ok(capNames.includes('desktop'));
  assert.ok(capNames.includes('event'));
  assert.ok(capNames.includes('log'));
  assert.ok(capNames.includes('peer'));
  assert.ok(capNames.includes('browsers'));
  for (const secretApp of ['credential', 'account', 'provider', 'user', 'daemon', 'system', 'rule', 'approval']) {
    assert.ok(!capNames.includes(secretApp), `成员可申请能力不得包含 ${secretApp}`);
  }

  // 4) 被拒/过期审批卡展示「重新申请」按钮（仅对发起成员/非 owner 且可授权命令展示，ownerOnly 与 owner 本人不展示）
  const sentReReq = [];
  const makeTestAppr = (role, approvals = []) => {
    const apP = {
      loaded: true,
      me: { id: role === 'owner' ? 'admin' : 'alice', account: role === 'owner' ? 'admin' : 'alice', role },
      projects: [{ id: 'p1', name: '演示项目', kind: 'user' }],
      channels: [{ id: 'ch1', project: 'p1', name: '主频道' }],
      approvals, rules: [], decided: new Map(), recent: [], scope: {}, memberGrant: {}, deny: {}, busy: {}, apprErr: {}, confirm: null,
      data: { users: { value: [{ id: 'admin', role: 'owner' }, { id: 'alice', role: 'member' }] } },
    };
    return approvalPages({
      P: apP,
      S: { focus: null },
      render() {},
      write: async (_k, c, a) => { sentReReq.push({ c, a }); return { id: 99 }; },
      time: () => '12:00',
      failBlock: () => '',
      skeleton: () => '',
      projectOf: id => apP.projects.find(p => p.id === id),
      channelOf: id => apP.channels.find(c => c.id === id),
      curProject: () => apP.projects[0],
      pendingList: () => apP.approvals,
      pendingOf: id => apP.approvals.find(a => a.id === id),
      needCall: () => null,
      refreshRules() {},
      refreshApprovals: async () => {},
    });
  };
  const memberAp = makeTestAppr('member');
  const deniedScheduleCard = memberAp.approvalCard({
    a: { id: 50, cmd: 'schedule.create', app: 'schedules', project: 'p1', channel: 'ch1', requested_by: 'alice', from: 'user:alice', args: { name: '日报' } },
    outcome: 'deny',
  }, 'chat');
  assert.match(deniedScheduleCard, /data-act="appr-rerequest"[^>]*>重新申请<\/button>/, '被拒的可授权卡片应对非 owner 发起人展示重新申请');
  const deniedSecretCard = memberAp.approvalCard({
    a: { id: 51, cmd: 'credential.list', app: 'credential', project: 'p1', channel: 'ch1', requested_by: 'alice', from: 'user:alice' },
    outcome: 'deny',
  }, 'chat');
  assert.doesNotMatch(deniedSecretCard, /appr-rerequest/, 'ownerOnly 命令绝不展示重新申请');

  // browsers 待审批卡片不提供「授权给本频道」选项，明确标明「全局」并提交 decision='all'（覆盖 grant 与 tool 两类卡片）
  const brGrantReq = { id: 52, from: 'user:alice', cmd: 'browsers.list', app: 'browsers', project: 'p1', channel: 'ch1', request_kind: 'grant', requested_by: 'alice', created_at: new Date().toISOString() };
  const brToolReq = { id: 53, from: 'main.ch1.local', cmd: 'browsers.list', app: 'browsers', project: 'p1', channel: 'ch1', request_kind: 'tool', requested_by: 'alice', created_at: new Date().toISOString() };
  const ownerAp = makeTestAppr('owner', [brGrantReq, brToolReq]);
  const brGrantCard = ownerAp.approvalCard({ a: brGrantReq, outcome: 'pending' }, 'page');
  assert.doesNotMatch(brGrantCard, /data-d="channel"/, '宿主机浏览器权限卡片不提供频道级授权');
  assert.match(brGrantCard, /data-act="appr-grant-user"[^>]*>允许该成员（全局）<\/button>/, '宿主机浏览器权限卡片须明确标明全局');
  sentReReq.length = 0;
  ownerAp.acts['appr-grant-user']({ dataset: { id: '52' } });
  await new Promise(r => setTimeout(r, 0));
  assert.equal(sentReReq[0]?.c, 'approval.decide');
  assert.equal(sentReReq[0]?.a?.decision, 'all', '宿主机浏览器 grant 审批必须显式提交 decision=all');

  const brToolCard = ownerAp.approvalCard({ a: brToolReq, outcome: 'pending' }, 'page');
  assert.match(brToolCard, /data-act="appr-grant-user"[^>]*>允许该成员（全局）<\/button>/);
  ownerAp.acts['appr-grant-user']({ dataset: { id: '53' } });
  const brConfirmCard = ownerAp.approvalCard({ a: brToolReq, outcome: 'pending' }, 'page');
  assert.match(brConfirmCard, /data-act="mgrant-ok"[^>]*>确认允许该成员（全局）<\/button>/, '宿主机浏览器工具审批确认按钮须明确标明全局');
  sentReReq.length = 0;
  ownerAp.acts['mgrant-ok']({ dataset: { id: '53' } });
  await new Promise(r => setTimeout(r, 0));
  assert.equal(sentReReq[0]?.c, 'approval.decide');
  assert.equal(sentReReq[0]?.a?.decision, 'all', '宿主机浏览器 tool 审批确认必须显式提交 decision=all');

  // 5) 频道设置 -> 成员：普通成员可见「申请权限」按钮并可打开子视图提交 approval.request_grant（零 app.list 调用）
  const memCalls = [];
  const memP = {
    loaded: true,
    me: { id: 'alice', role: 'member' },
    projects: [{ id: 'p1', name: '演示项目', kind: 'user', disabled_apps: [], apps: ['crm'] }],
    channels: [{ id: 'ch1', project: 'p1', name: '主频道', apps: {} }],
    apps: [],
    rules: [],
    users: [],
    busy: {},
    errs: {},
    data: {
      'channelMembers:ch1': { value: [{ user_id: 'admin', account: 'admin', display_name: '管理员', role: 'owner' }, { user_id: 'alice', account: 'alice', display_name: 'Alice', role: 'member' }] },
    },
    modal: {
      kind: 'channel-settings',
      cid: 'ch1',
      tab: 'members',
      errs: {},
      form: {},
      membersSubView: null,
    },
  };
  const memProj = projectPages({
    P: memP,
    S: { focus: null },
    state: (_k, init) => init(),
    write: async (_k, c, a) => { memCalls.push({ c, a }); return { id: 88 }; },
    render() {},
    readModal() {},
    closeModal() {},
    refresh: async () => {},
    refreshRules: async () => {},
    refreshApprovals: async () => {},
    toast() {},
    close() {},
    openModal(m) { memP.modal = { errs: {}, form: {}, ...m }; },
    need: (...ks) => ({ values: ks.map(k => (memP.data[k] ?? { value: [] }).value) }),
    data: k => memP.data[k] ?? { value: [] },
    projectOf: id => memP.projects.find(p => p.id === id),
    channelOf: id => memP.channels.find(c => c.id === id),
    time: () => '12:00',
    hasProviderPause: () => false,
    gone: () => false,
    failBlock: () => '',
    skeleton: () => '',
    openTab() {},
  });
  const memberTabHtml = memProj.modals['channel-settings'](memP.modal);
  assert.match(memberTabHtml.body, /data-act="cs-member-request-grant"[^>]*>申请权限<\/button>/);
  memProj.acts['cs-member-request-grant']();
  const reqSubViewHtml = memProj.modals['channel-settings'](memP.modal);
  assert.match(reqSubViewHtml.body, /向所有者申请权限/);
  assert.match(reqSubViewHtml.body, /value="app:schedules"/);
  assert.doesNotMatch(reqSubViewHtml.body, /value="app:(credential|account|provider|user|daemon)"/);
  memP.modal.rgTarget = 'app:schedules';
  memP.modal.rgLevel = '*';
  memP.modal.form.rgReason = '创建每日汇总';
  memProj.acts['cs-rg-submit']();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(memCalls.some(x => x.c === 'app.list'), false, '普通成员申请权限不得调用 ownerOnly app.list');
  assert.deepEqual(memCalls, [{
    c: 'approval.request_grant',
    a: { project: 'p1', channel: 'ch1', app: 'schedules', cmd: '*', reason: '创建每日汇总' },
  }]);

  // 6) I.panelRight 具备分层动画类且 app.css 具备 reduced-motion 兜底
  assert.match(I.panelRight, /class="panel-ico-frame"/);
  assert.match(I.panelRight, /class="panel-ico-pane"/);
  assert.match(I.panelRight, /class="panel-ico-divider"/);
  assert.match(css, /\.btn\.panel-toggle\[aria-pressed="true"\]/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.btn\.panel-toggle/);

  // 7) 新增中英日三语文案完整覆盖
  const i18nSrc = readFileSync(new URL('./i18n.js', import.meta.url), 'utf8');
  const ctx = { window: {}, localStorage: { getItem: () => null, setItem() {} }, navigator: { language: 'zh-CN' }, document: { documentElement: {} }, Intl };
  vm.runInNewContext(i18nSrc, ctx);
  const i18n = ctx.window.OCTO_I18N;
  const newPhrases = [
    '定时任务', '工作区环境', '项目事件', '运行日志', '跨节点委托', '宿主机浏览器',
    '重新申请', '重新申请权限', '申请权限', '向所有者申请权限', '申请能力', '访问级别', '所有项目生效',
    '允许该成员（全局）', '确认允许该成员（全局）',
  ];
  for (const zh of newPhrases) {
    const en = i18n.tr(zh, 'en');
    const ja = i18n.tr(zh, 'ja');
    assert.ok(en && !/[\u3400-\u9fff]/.test(en), `en 翻译缺失或含中文: ${zh} -> ${en}`);
    assert.ok(ja && ja.length > 0, `ja 翻译缺失: ${zh} -> ${ja}`);
  }
});

test('动态通配 app="*" 规则表三语渲染、旧 schedule 规则前端规范化与聊天授权卡对齐样式', async () => {
  const { approvalPages } = await import('./pages/approvals.js');
  const { stateFromRules } = await import('./pages/users.js');
  const { BUILTIN_APP_LABELS } = await import('./model.js');
  const vm = await import('node:vm');

  // 1. BUILTIN_APP_LABELS 与 approvals 规则表正确渲染 app: '*' 为「全部非敏感能力」且支持 EN/JA
  assert.equal(BUILTIN_APP_LABELS['*'], '全部非敏感能力');
  const ap = approvalPages({
    P: {
      loaded: true,
      view: 'approvals',
      apprTab: 'rules',
      approvals: [],
      rules: [{
        id: 77, grantee_type: 'user', grantee_id: 'alice', grantee_name: 'Alice', scope: 'project', project: 'demo',
        app: '*', cmd: '*', target_id: null, source: 'pregrant', created_at: '2026-12-28T00:00:00.000Z', last_used_at: null, expires_at: null,
      }],
      projects: [{ id: 'demo', name: '演示项目', kind: 'user' }],
      channels: [],
      me: { id: 'admin', account: 'admin', role: 'owner' },
      decided: new Map(), recent: [], scope: {}, memberGrant: {}, deny: {}, busy: {}, apprErr: {}, confirm: null,
      data: { users: { value: [{ id: 'alice', account: 'alice', display_name: 'Alice', role: 'member', status: 'active' }] }, apps: { value: [] } },
      errs: {},
    },
    S: { route: '#approvals', focus: null },
    failBlock: () => '',
    skeleton: () => '',
    projectOf: id => (id === 'demo' ? { id: 'demo', name: '演示项目' } : null),
    curProject: () => null,
    channelOf: () => null,
    pendingList: () => [],
    pendingOf: () => null,
    needCall: () => null,
    time: () => '12:00',
    write: async () => {},
    render() {},
    refreshRules: async () => {},
    refreshApprovals: async () => {},
  });
  const rulesHtml = ap.views.approvals();
  assert.match(rulesHtml, /全部非敏感能力/);
  assert.match(rulesHtml, /全部/);

  const i18nSrc = readFileSync(new URL('./i18n.js', import.meta.url), 'utf8');
  const ctx = { window: {}, localStorage: { getItem: () => null, setItem() {} }, navigator: { language: 'zh-CN' }, document: { documentElement: {} }, Intl };
  vm.runInNewContext(i18nSrc, ctx);
  const i18n = ctx.window.OCTO_I18N;
  assert.equal(i18n.tr('全部非敏感能力', 'en'), 'All non-sensitive apps');
  assert.equal(i18n.tr('全部非敏感能力', 'ja'), '全非機密機能');

  // 2. users.js stateFromRules 兼容旧规则 app='schedule'、保留同名自定义应用 'schedule'，并正确识别 dynamicFull / dynamicRead 与 diff
  const { detectPregrantPreset, diffPregrantRules, presetStateFor } = await import('./pages/users.js');
  const { state: legacyState } = stateFromRules([{ scope: 'all', app: 'schedule', cmd: '*', target_id: null }], [{ name: 'schedules' }], 'all');
  assert.equal(legacyState.apps.schedules, 'all');
  const { state: customSchedState } = stateFromRules(
    [{ id: 10, scope: 'all', app: 'schedule', cmd: '*', target_id: 'app:schedule' }],
    [{ name: 'schedule' }, { name: 'schedules' }],
    'all',
  );
  assert.equal(customSchedState.apps.schedule, 'all', '存在同名自定义应用 schedule 时不重映射到 schedules');
  assert.equal(customSchedState.apps.schedules, 'off');

  const { state: dynState } = stateFromRules([{ scope: 'all', app: '*', cmd: '*', target_id: null }], [{ name: 'fs' }, { name: 'schedules' }], 'all');
  assert.equal(dynState.dynamicFull, true);

  // P1 #6: 全局只读通配 (app='*', cmd='*:read') 在 stateFromRules / detectPregrantPreset / diffPregrantRules 完整闭环
  const dynReadRules = [{ id: 88, scope: 'all', app: '*', cmd: '*:read', target_id: null }];
  const dynReadApps = [{ name: 'fs' }, { name: 'schedules' }];
  const { state: dynReadState } = stateFromRules(dynReadRules, dynReadApps, 'all');
  assert.equal(dynReadState.dynamicRead, true);
  assert.equal(dynReadState.apps.fs, 'read');
  assert.equal(dynReadState.apps.schedules, 'read');
  assert.equal(detectPregrantPreset(dynReadState, dynReadApps, 'all'), 'readonly');
  assert.equal(detectPregrantPreset(stateFromRules(dynReadRules, [], 'all').state, [], 'all'), 'readonly', '空应用列表时全局只读通配不得退化为 approval');
  assert.deepEqual(diffPregrantRules(dynReadRules, dynReadState, dynReadApps, 'all'), { toGrant: [], toRevoke: [] }, '未改动全局只读通配时 diff 为空');

  const toApproval = diffPregrantRules(dynReadRules, presetStateFor('approval', dynReadApps, 'all'), dynReadApps, 'all');
  assert.deepEqual(toApproval.toRevoke, [88], '从全局只读通配切回按需审批时必须撤销原通配规则');
  assert.deepEqual(toApproval.toGrant, []);

  const toFull = diffPregrantRules(dynReadRules, presetStateFor('full', dynReadApps, 'all'), dynReadApps, 'all');
  assert.deepEqual(toFull.toRevoke, [88], '从全局只读通配切到全部放行时必须撤销旧只读通配规则');
  assert.ok(toFull.toGrant.some(g => g.app === '*' && g.cmd === '*'));

  const editedRead = { ...dynReadState, dynamicRead: false, apps: { ...dynReadState.apps, fs: 'all' } };
  const toEdited = diffPregrantRules(dynReadRules, editedRead, dynReadApps, 'all');
  assert.deepEqual(toEdited.toRevoke, [88], '微调单个应用时必须撤销原全局只读通配规则');
  assert.ok(toEdited.toGrant.some(g => g.app === 'fs' && g.cmd === '*'));
  assert.ok(toEdited.toGrant.some(g => g.app === 'schedules' && g.cmd === '*:read'));

  // 3. app.css 中 .tl-appr 桌面 42px / 移动端 <=640px 36px 对齐样式存在
  const css = readFileSync(new URL('./app.css', import.meta.url), 'utf8');
  assert.match(css, /\.tl-appr\s*\{[^}]*margin-inline-start:\s*42px/);
  assert.match(css, /@media\s*\(max-width:\s*640px\)[\s\S]*\.tl-appr\s*\{[^}]*margin-inline-start:\s*36px/);
});

test('规则表展示优化：内置能力与已知指令人性化显示、自定义回落原样且最近使用列不重复前缀', () => {
  const P = {
    loaded: true,
    me: { id: 'admin', account: 'admin', role: 'owner' },
    projects: [{ id: 'p1', name: 'acme', kind: 'user' }],
    channels: [{ id: 'ch1', project: 'p1', name: 'general' }],
    approvals: [],
    apprTab: 'rules',
    rules: [
      { id: 1, app: 'schedules', cmd: '*', scope: 'project', project: 'p1', grantee_type: 'user', grantee_name: 'Alice', source: 'pregrant', created_at: '2026-12-25T10:00:00Z', last_used_at: null },
      { id: 2, app: 'schedules', cmd: '*:read', scope: 'project', project: 'p1', grantee_type: 'user', grantee_name: 'Alice', source: 'pregrant', created_at: '2026-12-25T10:00:00Z', last_used_at: '2026-12-25T11:00:00Z' },
      { id: 3, app: 'schedules', cmd: 'schedule.create', scope: 'project', project: 'p1', grantee_type: 'user', grantee_name: 'Alice', source: 'approval', created_at: '2026-12-25T10:00:00Z', last_used_at: null },
      { id: 4, app: 'peer', cmd: 'peer.delegate', scope: 'all', project: null, grantee_type: 'user', grantee_name: 'Alice', source: 'approval', created_at: '2026-12-25T10:00:00Z', last_used_at: null },
      { id: 5, app: 'project', cmd: 'project.create', scope: 'all', project: null, grantee_type: 'user', grantee_name: 'Alice', source: 'approval', created_at: '2026-12-25T10:00:00Z', last_used_at: null },
      { id: 6, app: 'channel', cmd: 'channel.create', scope: 'project', project: 'p1', grantee_type: 'user', grantee_name: 'Alice', source: 'pregrant', created_at: '2026-12-25T10:00:00Z', last_used_at: null },
      { id: 7, app: 'fs', cmd: 'fs.delete', scope: 'project', project: 'p1', grantee_type: 'user', grantee_name: 'Alice', source: 'approval', created_at: '2026-12-25T10:00:00Z', last_used_at: null },
      { id: 8, app: 'shop', cmd: '*', scope: 'project', project: 'p1', grantee_type: 'user', grantee_name: 'Alice', source: 'pregrant', created_at: '2026-12-25T10:00:00Z', last_used_at: null },
      { id: 9, app: 'shop', cmd: 'http.get', scope: 'project', project: 'p1', grantee_type: 'user', grantee_name: 'Alice', source: 'approval', created_at: '2026-12-25T10:00:00Z', last_used_at: null },
      { id: 10, app: null, cmd: 'http.post', target: 'shop', scope: 'all', project: null, grantee_type: 'owner', source: 'approval', created_at: '2026-12-25T10:00:00Z', last_used_at: '2026-12-25T11:00:00Z' },
    ],
    decided: new Map(), recent: [], scope: {}, memberGrant: {}, deny: {}, busy: {}, apprErr: {}, confirm: null, data: {},
  };
  const ap = approvalPages({
    P, S: { focus: null },
    render() {}, write: async () => ({}), time: iso => `<span translate="no">${iso.includes('11:00') ? '19:00' : '18:00'}</span>`,
    failBlock: () => '', skeleton: () => '',
    projectOf: id => P.projects.find(p => p.id === id),
    channelOf: id => P.channels.find(c => c.id === id),
    curProject: () => P.projects[0],
    pendingList: () => P.approvals,
    pendingOf: id => P.approvals.find(a => a.id === id),
    needCall: () => null, refreshRules() {}, refreshApprovals() {},
  });
  const html = ap.views.approvals();
  assert.match(html, /<span class="r-cmd"><span>定时任务<\/span> · <span>全部<\/span><\/span>/);
  assert.match(html, /<span class="r-cmd"><span>定时任务<\/span> · <span>仅查看<\/span><\/span>/);
  assert.match(html, /<span class="r-cmd"><span>定时任务<\/span> · <span>创建定时任务<\/span><\/span>/);
  assert.match(html, /<span class="r-cmd"><span>跨节点委托<\/span><\/span>/);
  assert.match(html, /<span class="r-cmd"><span>创建项目<\/span><\/span>/);
  assert.match(html, /<span class="r-cmd"><span>创建频道<\/span><\/span>/);
  assert.match(html, /<span class="r-cmd"><span>文件<\/span> · <code>fs\.delete<\/code><\/span>/);
  assert.match(html, /<span class="r-cmd"><code translate="no">shop<\/code> · <span>全部<\/span><\/span>/);
  assert.match(html, /<span class="r-cmd"><code translate="no">shop<\/code> · <code>http\.get<\/code><\/span>/);
  assert.match(html, /<span class="r-cmd"><code>http\.post<\/code><\/span>/);

  // 最近使用列：列头保留“最近使用”，单元格直接显示时间或“还没用过”，不再拼接“最近使用 ”前缀
  assert.match(html, /<span>最近使用<\/span>/);
  assert.match(html, /<span class="r-meta">还没用过<\/span>/);
  assert.match(html, /<span class="r-meta"><span translate="no">19:00<\/span><\/span>/);
  assert.doesNotMatch(html, /最近使用 还没用过/);
  assert.doesNotMatch(html, /最近使用 <span translate="no">19:00<\/span>/);

  // 三语覆盖检查
  const i18nSrc = readFileSync(new URL('./i18n.js', import.meta.url), 'utf8');
  const ctx = { window: {}, console, Intl };
  vm.runInNewContext(i18nSrc, ctx);
  const { tr } = ctx.window.OCTO_I18N;
  assert.equal(tr('定时任务 · 全部', 'en'), 'Schedules · All');
  assert.equal(tr('定时任务 · 全部', 'ja'), '定期タスク · すべて');
  assert.equal(tr('定时任务 · 创建定时任务', 'en'), 'Schedules · Create schedules');
  assert.equal(tr('定时任务 · 创建定时任务', 'ja'), '定期タスク · 定期タスク作成');
  assert.equal(tr('还没用过', 'en'), 'Never used');
  assert.equal(tr('还没用过', 'ja'), '未使用');
});

test('动态面板 roleRow：清理失败 worker 展示具体原因且重试同错时不重复渲染，并支持 en/ja 翻译', () => {
  const i18nSrc = readFileSync(new URL('./i18n.js', import.meta.url), 'utf8');
  const prevWin = globalThis.window;
  const ctxWin = { window: {}, console, Intl };
  vm.runInNewContext(i18nSrc, ctxWin);
  globalThis.window = ctxWin.window;
  try {
    const missingImg = '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理';
    const actP = {
      st: {}, active: 'c1', tabs: [{ id: 'c1', panel: true }],
      agents: new Map([[
        'w1.c1.local',
        {
          address: 'w1.c1.local', channel: 'c1', role: 'worker', model: 'gpt', inbox: 0,
          stopped_at: '2026-12-28T06:00:00.000Z', sweep_failed_at: '2026-12-28T06:00:05.000Z',
          sweep_failed_reason: missingImg,
        },
      ]]),
      agentsFailed: {}, stoppingWorkers: new Set(), workerStopErr: { 'w1.c1.local': missingImg }, confirm: null,
    };
    const S = { focus: null, lang: 'zh' };
    const act = activityPanel({
      P: actP, S,
      state: (k, init) => (actP.st[k] ??= init()),
      data: () => ({ value: [] }),
      channelOf: () => ({ id: 'c1', name: 'default', project: 'octopus' }),
      projectOf: () => ({ id: 'octopus', name: 'octopus' }),
      tabOf: () => actP.tabs[0],
      pendingList: () => [],
      needCall: () => null,
      skeleton: () => '',
      failBlock: () => '',
      time: () => '刚刚', fmtTime: () => '12:00',
      cmd: async () => ({}), render() {}, queueRender() {}, refresh() {}, refreshAgents() {}, gone: () => false,
    }, {});
    const zhHtml = act.panel('c1');
    assert.equal((zhHtml.match(/缺少工作区镜像 octopus-desktop:1/g) ?? []).length, 1);
    assert.match(zhHtml, /class="field-err role-err" role="alert" translate="no">缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理<\/p>/);

    S.lang = 'en';
    const enHtml = act.panel('c1');
    assert.match(enHtml, /Workspace image octopus-desktop:1 is missing\. Ask an admin to run pnpm desktop-image, then retry cleanup\./);
    assert.doesNotMatch(enHtml, /缺少工作区镜像/);
  } finally {
    globalThis.window = prevWin;
  }
});

test('成员频道设置应用页：两 tab 展示、权限胶囊/已停用态、行内预选申请与三语翻译', async () => {
  const { projectPages } = await import('./pages/project.js');
  const calls = [];
  const refreshed = [];
  const memP = {
    loaded: true,
    me: { id: 'alice', role: 'member' },
    projects: [{ id: 'p1', name: '演示项目', kind: 'user', disabled_apps: [], apps: ['crm-ops'] }],
    channels: [{ id: 'ch1', project: 'p1', name: '主频道', apps: {} }],
    apps: [],
    rules: [],
    users: [],
    busy: {},
    errs: {},
    data: {
      'channelMembers:ch1': {
        value: [
          { user_id: 'admin', account: 'admin', display_name: '管理员', role: 'owner' },
          { user_id: 'alice', account: 'alice', display_name: 'Alice', role: 'member' },
        ],
      },
      'channelAppsStatus:ch1': {
        value: {
          channel: 'ch1',
          project: 'p1',
          items: [
            { id: 'crm-ops', name: 'crm-ops', kind: 'app', enabled: true, disabled_reason: null, status: 'partial', scope: 'user', granted_commands: ['crm.query'], can_request: true, global_only: false },
            { id: 'erp-old', name: 'erp-old', kind: 'app', enabled: false, disabled_reason: 'channel', status: 'needs_approval', scope: null, granted_commands: [], can_request: false, global_only: false },
            { id: 'schedules', name: '定时任务', kind: 'builtin', enabled: true, disabled_reason: null, status: 'allowed_all', scope: 'channel', granted_commands: [], can_request: false, global_only: false },
            { id: 'log', name: '运行日志', kind: 'builtin', enabled: true, disabled_reason: null, status: 'allowed_read', scope: 'user', granted_commands: [], can_request: true, global_only: false },
            { id: 'desktop', name: '工作区环境', kind: 'builtin', enabled: true, disabled_reason: null, status: 'needs_approval', scope: null, granted_commands: [], can_request: true, global_only: false },
            { id: 'browsers', name: '宿主机浏览器', kind: 'builtin', enabled: true, disabled_reason: null, status: 'allowed_all', scope: 'global', granted_commands: [], can_request: false, global_only: true },
          ],
        },
      },
    },
    modal: { kind: 'channel-settings', cid: 'ch1', tab: 'app', errs: {}, form: {}, membersSubView: null },
  };
  const S = { focus: null };
  const pages = projectPages({
    P: memP,
    S,
    state: (_k, init) => init(),
    write: async (_k, c, a) => { calls.push({ c, a }); return { id: 91 }; },
    render() {},
    readModal() {},
    closeModal() {},
    refresh: async k => { refreshed.push(k); },
    refreshRules: async () => {},
    refreshApprovals: async () => {},
    toast() {},
    close() {},
    openModal(m) { memP.modal = { errs: {}, form: {}, ...m }; },
    need: (...ks) => ({ values: ks.map(k => (memP.data[k] ?? { value: [] }).value) }),
    data: k => memP.data[k] ?? { value: [] },
    projectOf: id => memP.projects.find(p => p.id === id),
    channelOf: id => memP.channels.find(c => c.id === id),
    time: () => '12:00',
    hasProviderPause: () => false,
    gone: () => false,
    failBlock: () => '',
    skeleton: () => '',
    openTab() {},
  });

  // 1) 普通成员仅见「成员」「应用」两 tab，不见「角色」
  const appTab = pages.modals['channel-settings'](memP.modal);
  assert.match(appTab.body, /data-act="cs-tab" data-v="members"[^>]*>成员<\/button>/);
  assert.match(appTab.body, /aria-selected="true" data-act="cs-tab" data-v="app"[^>]*>应用<\/button>/);
  assert.doesNotMatch(appTab.body, /data-v="role"/);
  assert.doesNotMatch(appTab.body, /class="toggle"/, '成员应用页只读，不得出现启停开关');

  // 2) 分组与四态胶囊/停用态/部分授权命令/行内申请按钮
  assert.match(appTab.body, /<h3 class="sub-h">频道应用<\/h3>/);
  assert.match(appTab.body, /<h3 class="sub-h">运维能力<\/h3>/);
  assert.match(appTab.body, /<code class="item-name" translate="no">crm-ops<\/code>/);
  assert.match(appTab.body, /<code translate="no">crm\.query<\/code>/);
  assert.match(appTab.body, /class="pill s-sleeping">部分权限 · 个人<\/span>/);
  assert.match(appTab.body, /class="cs-app-row is-off"[\s\S]*erp-old[\s\S]*class="tag cs-app-off-tag">已停用<\/span>/);
  assert.doesNotMatch(appTab.body, /data-act="cs-app-request-grant" data-app="erp-old"/, '已停用应用不显示申请按钮');
  assert.match(appTab.body, /class="pill s-ok">已授权 · 本频道<\/span>/);
  assert.doesNotMatch(appTab.body, /data-act="cs-app-request-grant" data-app="schedules"/, '已全部授权项不显示申请按钮');
  assert.match(appTab.body, /class="pill s-running">仅查看 · 个人<\/span>/);
  assert.match(appTab.body, /data-act="cs-app-request-grant" data-app="log"/, '仅查看项允许继续申请全部权限');
  assert.match(appTab.body, /class="pill s-idle">需审批<\/span>/);
  assert.match(appTab.body, /data-act="cs-app-request-grant" data-app="desktop"/);
  assert.match(appTab.body, /class="pill s-ok">已授权 · 全局<\/span>/);

  // 3) 行内「申请权限」预选当前应用，返回时恢复到该按钮焦点
  pages.acts['cs-app-request-grant']({ dataset: { app: 'crm-ops' } });
  const inlineSub = pages.modals['channel-settings'](memP.modal);
  assert.match(inlineSub.body, /← 返回应用列表/);
  assert.match(inlineSub.body, /value="app:crm-ops" selected/);
  assert.match(inlineSub.body, /value="app:schedules" disabled>定时任务 \(schedules\) · 已授权<\/option>/);
  assert.doesNotMatch(inlineSub.body, /value="app:erp-old"/, '已停用应用不出现在可申请下拉里');
  pages.acts['cs-members-back']();
  assert.equal(S.focus, '[data-act="cs-app-request-grant"][data-app="crm-ops"]');

  // 3b) P1 #4：即使 project.apps 目录过期，也优先从 channelAppsStatus 构造候选，精准预选新接入应用；目标不可用时不静默切换为其他应用
  memP.data['channelAppsStatus:ch1'] = {
    value: {
      channel: 'ch1',
      project: 'p1',
      items: [
        ...memP.data['channelAppsStatus:ch1'].value.items,
        { id: 'erp-new', name: 'erp-new', kind: 'app', enabled: true, disabled_reason: null, status: 'needs_approval', scope: null, granted_commands: [], can_request: true, global_only: false },
      ],
    },
  };
  pages.acts['cs-app-request-grant']({ dataset: { app: 'erp-new' } });
  const staleCatalogSub = pages.modals['channel-settings'](memP.modal);
  assert.equal(memP.modal.rgTarget, 'app:erp-new', '新接入应用即使不在过期的 project.apps 中也应精准选中');
  assert.match(staleCatalogSub.body, /value="app:erp-new" selected/);
  assert.doesNotMatch(staleCatalogSub.actions, /id="cs-rg-submit"[^>]*disabled/);

  // 打开期间目标应用被停用 -> 不得静默改选其他应用，应清空选择、显示提示并禁用提交
  memP.data['channelAppsStatus:ch1'] = {
    value: {
      channel: 'ch1',
      project: 'p1',
      items: memP.data['channelAppsStatus:ch1'].value.items.map(item =>
        item.id === 'erp-new' ? { ...item, enabled: false, disabled_reason: 'project', can_request: false } : item,
      ),
    },
  };
  const revokedMidOpen = pages.modals['channel-settings'](memP.modal);
  assert.equal(memP.modal.rgTarget, '', '目标失效后不得静默切换到别的应用');
  assert.match(revokedMidOpen.body, /value="" selected disabled>请选择能力<\/option>/);
  assert.match(revokedMidOpen.body, /该应用当前不可申请，请重新选择。/);
  assert.match(revokedMidOpen.actions, /id="cs-rg-submit"[^>]*disabled/);

  // 直接点击已停用或不存在应用 -> 同样清空选择、提示并禁用提交
  pages.acts['cs-app-request-grant']({ dataset: { app: 'erp-old' } });
  const disabledClickSub = pages.modals['channel-settings'](memP.modal);
  assert.equal(memP.modal.rgTarget, '');
  assert.match(disabledClickSub.body, /value="" selected disabled>请选择能力<\/option>/);
  assert.match(disabledClickSub.body, /该应用当前不可申请，请重新选择。/);
  assert.match(disabledClickSub.actions, /id="cs-rg-submit"[^>]*disabled/);
  pages.acts['cs-members-back']();

  // 4) 空频道应用状态提示
  memP.data['channelAppsStatus:ch1'] = {
    value: {
      channel: 'ch1',
      project: 'p1',
      items: [
        { id: 'schedules', name: '定时任务', kind: 'builtin', enabled: true, disabled_reason: null, status: 'needs_approval', scope: null, granted_commands: [], can_request: true, global_only: false },
      ],
    },
  };
  const emptyAppsTab = pages.modals['channel-settings'](memP.modal);
  assert.match(emptyAppsTab.body, /当前频道未接入应用/);

  // 5) 成员通用申请入口默认跳过 disabled 的已授权项
  memP.data['channelAppsStatus:ch1'] = {
    value: {
      channel: 'ch1',
      project: 'p1',
      items: [
        ...['artifact', 'browser', 'canvas', 'crm-ops', 'fetch', 'fs', 'schedules', 'shell', 'ui'].map(id => ({
          id, name: id, kind: id === 'schedules' ? 'builtin' : 'app', enabled: true, disabled_reason: null,
          status: 'allowed_all', scope: 'channel', granted_commands: [], can_request: false, global_only: false,
        })),
        { id: 'desktop', name: '工作区环境', kind: 'builtin', enabled: true, disabled_reason: null, status: 'needs_approval', scope: null, granted_commands: [], can_request: true, global_only: false },
      ],
    },
  };
  memP.modal.tab = 'members';
  pages.acts['cs-member-request-grant']();
  assert.equal(memP.modal.rgTarget, 'app:desktop');

  // 6) 三语翻译覆盖（含动态「· 已授权」规则）
  const i18nSrc = readFileSync(new URL('./i18n.js', import.meta.url), 'utf8');
  const ctx = { window: {}, localStorage: { getItem: () => null, setItem() {} }, navigator: { language: 'zh-CN' }, document: { documentElement: {} }, Intl };
  vm.runInNewContext(i18nSrc, ctx);
  const { tr } = ctx.window.OCTO_I18N;
  const phrases = [
    '频道应用', '运维能力', '当前频道未接入应用', '← 返回应用列表',
    '已授权', '已授权 · 个人', '已授权 · 本频道', '已授权 · 全局',
    '仅查看 · 个人', '仅查看 · 本频道', '仅查看 · 全局',
    '部分权限', '部分权限 · 个人', '部分权限 · 本频道', '部分权限 · 全局',
    '需审批', '已停用', '本频道', '个人', '全局', '暂无',
    '请选择能力', '该应用当前不可申请，请重新选择。',
  ];
  for (const zh of phrases) {
    const en = tr(zh, 'en');
    const ja = tr(zh, 'ja');
    assert.ok(en && !/[\u3400-\u9fff]/.test(en), `en 翻译缺失或含中文: ${zh} -> ${en}`);
    assert.ok(ja && ja.length > 0, `ja 翻译缺失: ${zh} -> ${ja}`);
  }
  assert.equal(tr('定时任务 (schedules) · 已授权', 'en'), 'Schedules (schedules) · Granted');
  assert.equal(tr('定时任务 (schedules) · 已授权', 'ja'), '定期タスク（schedules） · 許可済み');
  assert.equal(tr('crm-ops · 已授权', 'en'), 'crm-ops · Granted');
  assert.equal(tr('crm-ops · 已授权', 'ja'), 'crm-ops · 許可済み');
  assert.deepEqual(calls, []);
  assert.ok(Array.isArray(refreshed));
});

test('应用可编辑说明：新建/编辑弹窗表单、清空回退、详情头回退、频道设置展示与三语翻译', async () => {
  const { appPages } = await import('./pages/apps.js');
  const { projectPages } = await import('./pages/project.js');

  const submitted = [];
  const state = {};
  const gitConnector = {
    name: 'git',
    description: '在工作区操作 Git 仓库',
    options_schema: { auth: { mode: 'optional', types: ['token'] }, fields: [{ name: 'default_branch', label: '默认分支', type: 'text' }] },
    cmds: [],
  };
  const customApp = {
    name: 'git_web', connector: 'git', builtin: false, kind: 'connector',
    description: '管理平台前端主仓\n补充第二行',
    credential: null, config: { default_branch: 'main' },
    options_schema: gitConnector.options_schema,
    cmds: [], projects: ['p1'], enabled: true,
  };
  const blankDescApp = {
    name: 'git_blank', connector: 'git', builtin: false, kind: 'connector',
    description: '   ',
    credential: null, config: {},
    options_schema: gitConnector.options_schema,
    cmds: [], projects: ['p1'], enabled: true,
  };
  const builtinApp = {
    name: 'fetch', connector: null, builtin: true, kind: 'builtin',
    description: '抓取网页内容',
    credential: null, config: {},
    options_schema: { auth: { mode: 'none' }, fields: [] },
    cmds: [], projects: ['p1'], enabled: true,
  };

  const P = {
    modal: null,
    busy: {},
    me: { account: 'admin', user_id: 'admin', role: 'owner' },
    projects: [{ id: 'p1', name: '项目一', apps: ['git_web', 'git_blank'] }],
    channels: [{ id: 'ch1', project: 'p1', name: '主频道', apps: {} }],
  };
  const dataMap = {
    apps: [customApp, blankDescApp, builtinApp],
    connectors: [gitConnector],
    credentials: [],
    browsers: [],
    engines: [],
  };
  const ctx = {
    S: { focus: null, view: 'settings', set: 'apps', channel: 'ch1', project: 'p1' },
    P,
    state: (k, init) => (state[k] ??= init()),
    data: k => ({ value: dataMap[k] ?? [] }),
    need: (...keys) => ({ values: keys.map(k => dataMap[k] ?? []) }),
    projectOf: id => P.projects.find(p => p.id === id),
    channelOf: id => P.channels.find(c => c.id === id),
    hasProviderPause: () => false,
    time: () => '12:00',
    toast: () => {},
    openModal: m => { P.modal = { errs: {}, ...m }; },
    readModal: () => {},
    failModal: errs => { P.modal.errs = errs; },
    closeModal: () => { P.modal = null; },
    render: () => {},
    submit: async (_m, _key, cmd, args) => { submitted.push({ cmd, args }); },
    refresh: async () => {},
    refreshRules: () => {},
    refreshApprovals: () => {},
    gone: () => false,
    go: () => {},
  };

  const appMod = appPages(ctx);

  // 1) 详情头：有自定义说明时按原样 translate="no" 展示，空白说明回退连接器默认说明
  appMod.acts['svc-sel']({ dataset: { v: 'git_web' } });
  const detailCustom = appMod.views.apps();
  assert.match(detailCustom, /translate="no">管理平台前端主仓\n补充第二行</);
  appMod.acts['svc-sel']({ dataset: { v: 'git_blank' } });
  const detailFallback = appMod.views.apps();
  assert.match(detailFallback, /在工作区操作 Git 仓库/);
  assert.doesNotMatch(detailFallback, /translate="no">\s*<\/div>/);

  // 2) 新建弹窗：说明字段渲染为 textarea rows="2"，切换连接器保留说明，留空不传 description，填写时裁剪并传入
  appMod.acts['svc-add']({ dataset: {} });
  const createModal = appMod.modals.svc(P.modal);
  assert.match(createModal.body, /<textarea[^>]*id="f-description"[^>]*data-ai-id="modal\.app\.description"[^>]*rows="2"/);
  P.modal.form.name = 'git_api';
  P.modal.form.description = '切换连接器应保留';
  appMod.onInput({ target: { id: 'svc-connector', value: 'git' } });
  assert.equal(P.modal.connector, 'git');
  assert.equal(P.modal.form.description, '切换连接器应保留');
  P.modal.form.description = '   ';
  appMod.acts['svc-save']();
  await Promise.resolve();
  assert.equal(submitted[0].cmd, 'app.add');
  assert.equal('description' in submitted[0].args, false);

  appMod.acts['svc-add']({ dataset: { connector: 'git' } });
  P.modal.form.name = 'git_mobile';
  P.modal.form.description = '  移动端主仓库  ';
  appMod.acts['svc-save']();
  await Promise.resolve();
  assert.equal(submitted[1].cmd, 'app.add');
  assert.equal(submitted[1].args.description, '移动端主仓库');

  // 3) 自定义应用编辑：textarea 保留多行说明，仅改无关配置不传 description，主动清空时传空串 ""
  appMod.acts['svc-edit']({ dataset: { v: 'git_web' } });
  assert.equal(P.modal.form.description, '管理平台前端主仓\n补充第二行');
  const multiEditModal = appMod.modals.svc(P.modal);
  assert.match(multiEditModal.body, /<textarea[^>]*id="f-description"[^>]*data-ai-id="modal\.app\.description"[^>]*rows="2"[^>]*>管理平台前端主仓\n补充第二行<\/textarea>/);
  P.modal.form['config:default_branch'] = 'release';
  appMod.acts['svc-save']();
  await Promise.resolve();
  assert.equal(submitted[2].cmd, 'app.update');
  assert.deepEqual(submitted[2].args.config, { default_branch: 'release' });
  assert.equal('description' in submitted[2].args, false, '未修改说明时不得发送 description');

  // 主动清空已有说明时仍发送 description: ''
  appMod.acts['svc-edit']({ dataset: { v: 'git_web' } });
  P.modal.form.description = '   ';
  appMod.acts['svc-save']();
  await Promise.resolve();
  assert.equal(submitted[3].cmd, 'app.update');
  assert.equal(submitted[3].args.description, '');

  // 仅回填自定义说明（不回填连接器默认说明），空白旧值清空时传空串 ""
  appMod.acts['svc-edit']({ dataset: { v: 'git_blank' } });
  assert.equal(P.modal.form.description, '   ');
  const editModal = appMod.modals.svc(P.modal);
  assert.match(editModal.body, /<textarea[^>]*id="f-description"[^>]*data-ai-id="modal\.app\.description"[^>]*rows="2"/);
  assert.doesNotMatch(editModal.body, /在工作区操作 Git 仓库/, '编辑框不得预填连接器默认说明');
  P.modal.form.description = '  ';
  appMod.acts['svc-save']();
  await Promise.resolve();
  assert.equal(submitted[4].cmd, 'app.update');
  assert.equal(submitted[4].args.description, '');

  // 超 500 字前端拦截不提交
  appMod.acts['svc-edit']({ dataset: { v: 'git_web' } });
  P.modal.form.description = '说'.repeat(501);
  appMod.acts['svc-save']();
  await Promise.resolve();
  assert.equal(submitted.length, 5);
  assert.equal(P.modal.errs.description, '应用说明最多 500 字');

  // 4) 内置应用编辑：不展示说明框，也不发送 description
  appMod.acts['svc-edit']({ dataset: { v: 'fetch' } });
  const builtinModal = appMod.modals.svc(P.modal);
  assert.doesNotMatch(builtinModal.body, /modal\.app\.description/);
  appMod.acts['svc-save']();
  await Promise.resolve();
  assert.equal(submitted[5].cmd, 'app.update');
  assert.equal('description' in submitted[5].args, false);

  // 5) 频道设置「应用」：owner 视图与 member 视图均展示说明且带 translate="no"
  const projMod = projectPages(ctx);
  P.modal = { kind: 'channel-settings', cid: 'ch1', tab: 'app', errs: {}, form: {}, draft: {}, edits: {}, appsDraft: {}, origApps: {}, membersSubView: null };
  const ownerTab = projMod.modals['channel-settings'](P.modal);
  assert.match(ownerTab.body, /class="cs-app-desc muted small" translate="no">管理平台前端主仓\n补充第二行</);

  P.me = { account: 'alice', user_id: 'alice', role: 'member' };
  dataMap['channelAppsStatus:ch1'] = {
    channel: 'ch1',
    project: 'p1',
    items: [
      { id: 'git_web', name: 'git_web', kind: 'app', description: '管理平台前端主仓', enabled: true, disabled_reason: null, status: 'allowed_all', scope: 'channel', granted_commands: [], can_request: false, global_only: false },
      { id: 'schedules', name: '定时任务', kind: 'builtin', description: '', enabled: true, disabled_reason: null, status: 'needs_approval', scope: null, granted_commands: [], can_request: true, global_only: false },
    ],
  };
  const memberTab = projMod.modals['channel-settings'](P.modal);
  assert.match(memberTab.body, /class="cs-app-desc muted small" translate="no">管理平台前端主仓</);

  // 6) 三语翻译完整
  const i18nSrc = readFileSync(new URL('./i18n.js', import.meta.url), 'utf8');
  const i18nCtx = { window: {}, localStorage: { getItem: () => null, setItem() {} }, navigator: { language: 'zh-CN' }, document: { documentElement: {} }, Intl };
  vm.runInNewContext(i18nSrc, i18nCtx);
  const { tr } = i18nCtx.window.OCTO_I18N;
  for (const zh of ['说明', '应用说明最多 500 字']) {
    const en = tr(zh, 'en');
    const ja = tr(zh, 'ja');
    assert.ok(en && !/[\u3400-\u9fff]/.test(en), `en 翻译缺失: ${zh} -> ${en}`);
    assert.ok(ja && ja.length > 0, `ja 翻译缺失: ${zh} -> ${ja}`);
  }
});

test('时间线 Markdown 表格包裹与单元格自然断词契约', () => {
  const md = [
    '当前节点状态汇总：',
    '',
    '| 环境 | 别名 | 主机名 | 内网地址 | 进程数 | 状态 |',
    '| --- | --- | --- | --- | --- | --- |',
    '| prod | `web-01` | node-01-ubuntu | 192.0.2.10 / 198.51.100.12 | 30 RUNNING | 正常 |',
    '',
    '- 全部核心进程运行正常',
  ].join('\n');
  const html = markdown(md);
  assert.match(html, /<p>当前节点状态汇总：<\/p><div class="md-table"><table><thead><tr><th>环境<\/th>/);
  assert.match(html, /<td>prod<\/td><td><code>web-01<\/code><\/td>/);
  assert.match(html, /<\/table><\/div><ul><li>全部核心进程运行正常<\/li><\/ul>/);

  // CSS 不变量：表格单元格必须重置 overflow-wrap: normal / word-break: normal，防止继承 .bubble 的 overflow-wrap: anywhere 拆断短词
  const css = readFileSync(new URL('./app.css', import.meta.url), 'utf8');
  assert.match(css, /\.bubble th,\s*\.bubble td\s*\{[^}]*overflow-wrap:\s*normal;[^}]*word-break:\s*normal;/);
  assert.match(css, /\.bubble th\s*\{[^}]*white-space:\s*nowrap;/);
  assert.match(css, /\.bubble pre,\s*\.bubble \.md-table\s*\{[^}]*overflow-x:\s*auto;/);
  assert.match(css, /\.msg:has\(\.md-table,\s*pre,\s*\.canvas-card\)\s+\.bubble\s+\.md\s*>\s*:is\(/);
});

test('时间线内嵌画布预览卡宽气泡自适应不变量', () => {
  const css = readFileSync(new URL('./app.css', import.meta.url), 'utf8');
  assert.match(css, /\.msg\.bot:has\(\.md-table,\s*pre,\s*\.canvas-card\)\s+\.msg-col,\s*\.msg\.other:has\(\.md-table,\s*pre,\s*\.canvas-card\)\s+\.msg-col\s*\{[^}]*var\(--msg-wide-max\)/);
  assert.match(css, /\.msg\.me:has\(\.md-table,\s*pre,\s*\.canvas-card\)\s+\.msg-col\s*\{[^}]*var\(--msg-wide-max\)/);
  // 内嵌 iframe 固有宽度较窄，须沿 .msg-col -> .bubble-row -> .bubble 撑开以填满宽气泡可用宽度
  assert.match(css, /\.msg:has\(\.canvas-card\)\s+\.msg-col\s*\{[^}]*flex:\s*1 1 auto;/);
  assert.match(css, /\.msg:has\(\.canvas-card\)\s+\.bubble-row\s*\{[^}]*width:\s*100%;/);
  assert.match(css, /\.msg:has\(\.canvas-card\)\s+\.bubble\s*\{[^}]*flex:\s*1 1 auto;/);
  // 移除 .genui 560px 硬上限后，不应截断同时包含 .canvas-card 的消息气泡
  assert.doesNotMatch(css, /\.bubble:has\(\.genui\)[^{]*\{[^}]*560px/);
  assert.doesNotMatch(css, /\.genui[^{]*\{[^}]*560px/);
});

test('交互卡片自适应宽度不设 560px 硬上限且放宽正文自适应阅读宽度，ui_answer 不生成独立时间线气泡', async () => {
  const { timelineKind, countsUnread } = await import('./model.js');
  const css = readFileSync(new URL('./app.css', import.meta.url), 'utf8');

  // 1) .bubble:has(.genui) 移除 560px 硬上限并随气泡列自适应延展，--msg-prose-max 放宽自适应阅读上限
  assert.doesNotMatch(css, /\.bubble:has\(\.genui\)\s*\{[^}]*560px/);
  assert.match(css, /\.msg:has\(\.genui\)\s+\.msg-col\s*\{[^}]*flex:\s*1\s+1\s+auto;/);
  assert.match(css, /\.bubble:has\(\.genui\)\s*\{[^}]*flex:\s*1\s+1\s+auto;/);
  const proseMatch = css.match(/--msg-prose-max:\s*clamp\(\s*(\d+)px\s*,\s*(\d+)%\s*,\s*(\d+)px\s*\)/);
  assert.ok(proseMatch, '--msg-prose-max 应使用 clamp(min, pct, max) 自适应范围');
  assert.ok(Number(proseMatch[1]) >= 840 && Number(proseMatch[2]) >= 65 && Number(proseMatch[3]) >= 1100);

  // 2) ui_answer 仅按结构字段过滤，不误伤普通手打「已选择：...」消息
  const uiAnswer = { id: 21, channel: 'ch1', kind: 'message', hops: 0, origin: 'user', from: 'user:admin', to: 'main.ch1.local', event_type: 'ui_answer', reply_to: 20, body: '已选择：同意通过', ui_response: { kind: 'action', action_id: 'approve', label: '同意通过' } };
  const plainUser = { id: 22, channel: 'ch1', kind: 'message', hops: 0, origin: 'user', from: 'user:admin', to: 'main.ch1.local', body: '已选择：同意通过' };
  assert.equal(timelineKind(uiAnswer, 'user:admin'), null);
  assert.equal(timelineKind(uiAnswer, 'user:bob'), null);
  assert.equal(countsUnread(uiAnswer, 'user:bob'), false);
  assert.equal(timelineKind(plainUser, 'user:admin'), 'me');
  assert.equal(timelineKind(plainUser, 'user:bob'), 'other');
});

test('提供商模型能力声明：编辑弹窗渲染与切换 Agent/联网/生图，CLI 刷新保留本地覆盖，保存仅提交变更差分且三语齐全', async () => {
  const { configPages } = await import('./pages/config.js');
  const state = {};
  const P = { modal: null, busy: {} };
  const submitted = [];
  let cliProvider = {
    id: 'codex', name: 'Codex', runtime: 'codex', api: 'responses', auth: 'chatgpt',
    enabled: true, status: 'available', cli_version: '0.121.0',
    models: ['gpt-6.3-astra', 'gpt-6.2-sol'],
    disabled_models: [],
    model_capabilities: {
      'gpt-6.3-astra': { agent: true, web_search: true, image_generation: true },
      'gpt-6.2-sol': { agent: true, web_search: true },
    },
  };
  let nextCliProvider = cliProvider;
  const apiProvider = {
    id: 'relay', name: 'Relay', runtime: 'claude', api: 'anthropic', auth: 'api_key',
    base_url: 'https://relay.example/anthropic', key_set: true, enabled: true, status: 'available',
    models: ['m1', 'm2'],
    disabled_models: [],
    model_capabilities: {
      m1: { agent: null },
      m2: { agent: null, web_search: true },
    },
  };
  const ctx = {
    S: { focus: null },
    P,
    state: (k, init) => (state[k] ??= init()),
    data: k => (k === 'providers' ? { value: [cliProvider, apiProvider] } : { value: [] }),
    openModal: m => { P.modal = { errs: {}, form: {}, ...m }; },
    readModal: () => {},
    failModal: (errs, focus) => { P.modal.errs = errs; ctx.S.focus = focus; },
    closeModal: () => { P.modal = null; },
    render: () => {},
    cmd: async name => {
      if (name === 'account.discover') return [nextCliProvider];
      return {};
    },
    submit: async (_m, _key, cmd, args, opts) => {
      submitted.push({ cmd, args });
      opts.done?.();
    },
    refresh: async k => {
      if (k === 'providers') cliProvider = nextCliProvider;
    },
    refreshRoles: () => {},
    gone: () => false,
  };
  const mod = configPages(ctx);

  // 1) CLI 编辑弹窗渲染三项能力开关并反映初始值
  mod.acts['prov-edit']({ dataset: { id: 'codex' } });
  const cliHtml = mod.modals.prov(P.modal).body;
  assert.match(cliHtml, /id="pm-cap-agent-0" data-pm-cap="agent" data-i="0" checked><span>Agent<\/span>/);
  assert.match(cliHtml, /id="pm-cap-web_search-0" data-pm-cap="web_search" data-i="0" checked><span>联网<\/span>/);
  assert.match(cliHtml, /id="pm-cap-image_generation-0" data-pm-cap="image_generation" data-i="0" checked><span>生图<\/span>/);
  assert.match(cliHtml, /id="pm-cap-image_generation-1" data-pm-cap="image_generation" data-i="1"><span>生图<\/span>/);

  // 未改动能力直接保存：不传 model_capabilities
  mod.acts['prov-save']();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0], { cmd: 'account.update', args: { id: 'codex', disabled_models: [] } });

  // 切换能力不触发整页重绘（返回 false），且弹窗内 CLI 刷新保留本地覆盖、同时吸收服务端新模型能力
  assert.equal(mod.onInput({ target: { dataset: { pmCap: 'image_generation', i: '0' }, checked: false } }), false);
  assert.equal(P.modal.models[0].caps.image_generation, false);
  nextCliProvider = {
    ...cliProvider,
    models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.4-new'],
    model_capabilities: {
      'gpt-6.3-astra': { agent: true, web_search: true, image_generation: true },
      'gpt-6.2-sol': { agent: true, web_search: true },
      'gpt-6.4-new': { agent: true, web_search: true, image_generation: true },
    },
  };
  mod.acts['prov-cli-refresh']();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(P.modal.models[0].caps.image_generation, false);
  assert.equal(P.modal.models[2].caps.image_generation, true);

  mod.acts['prov-save']();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(submitted[1], {
    cmd: 'account.update',
    args: {
      id: 'codex',
      disabled_models: [],
      model_capabilities: { 'gpt-6.3-astra': { image_generation: false } },
    },
  });

  // 并发刷新场景：弹窗打开时服务端尚未探测出能力，随后后台「全部刷新」补齐了服务端能力；
  // 此时保存其他无关改动（如停用另一个模型）不得把未改动模型的新能力写回 false
  cliProvider = {
    ...cliProvider,
    models: ['gpt-6.3-astra', 'gpt-6.2-sol'],
    model_capabilities: {
      'gpt-6.3-astra': { agent: null },
      'gpt-6.2-sol': { agent: null },
    },
  };
  mod.acts['prov-edit']({ dataset: { id: 'codex' } });
  // 模拟后台刷新完成并更新了全局 providers 缓存
  cliProvider = {
    ...cliProvider,
    model_capabilities: {
      'gpt-6.3-astra': { agent: null, web_search: true, image_generation: true },
      'gpt-6.2-sol': { agent: null, web_search: true, image_generation: true },
    },
  };
  // 仅停用 gpt-6.2-sol，未触碰任何能力勾选框
  mod.onInput({ target: { dataset: { pmOn: '1' }, checked: false } });
  mod.acts['prov-save']();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(submitted[2], {
    cmd: 'account.update',
    args: {
      id: 'codex',
      disabled_models: ['gpt-6.2-sol'],
    },
  });

  // 2) 第三方提供商编辑与新建：按差分提交 model_capabilities
  mod.acts['prov-edit']({ dataset: { id: 'relay' } });
  mod.onInput({ target: { dataset: { pmCap: 'web_search', i: '0' }, checked: true } });
  mod.onInput({ target: { dataset: { pmCap: 'web_search', i: '1' }, checked: false } });
  mod.acts['prov-save']();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(submitted[3], {
    cmd: 'account.update',
    args: {
      id: 'relay',
      disabled_models: [],
      model_capabilities: { m1: { web_search: true }, m2: { web_search: false } },
    },
  });

  mod.acts['prov-add']({});
  P.modal.form = { name: 'NewProv', url: 'https://new.example/v1', key: 'sk-new' };
  mod.acts['pm-add']();
  P.modal.form.model0 = 'custom-m';
  mod.onInput({ target: { dataset: { pmCap: 'image_generation', i: '0' }, checked: true } });
  mod.onInput({ target: { dataset: { pmCap: 'agent', i: '0' }, checked: false } });
  mod.acts['prov-save']();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(submitted[4], {
    cmd: 'account.create',
    args: {
      name: 'NewProv',
      base_url: 'https://new.example/v1',
      api_key: 'sk-new',
      models: ['custom-m'],
      disabled_models: [],
      model_capabilities: { 'custom-m': { agent: false, image_generation: true } },
    },
  });

  // 3) 中英日三语文案检查
  const i18nSrc = readFileSync(new URL('./i18n.js', import.meta.url), 'utf8');
  const i18nCtx = { window: {}, localStorage: { getItem: () => null, setItem() {} }, navigator: { language: 'zh-CN' }, document: { documentElement: {} }, Intl };
  vm.runInNewContext(i18nSrc, i18nCtx);
  const i18n = i18nCtx.window.OCTO_I18N;
  assert.equal(i18n.tr('联网', 'en'), 'Web search');
  assert.equal(i18n.tr('联网', 'ja'), 'Web 検索');
  assert.equal(i18n.tr('生图', 'en'), 'Image gen');
  assert.equal(i18n.tr('生图', 'ja'), '画像生成');
});
