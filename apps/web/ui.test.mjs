// apps/web/ui.js：设置各页共用的字段、服务凭证规则和模型选项。
import test from 'node:test';
import { browsersPages } from './pages/browsers.js';
import { activityPanel } from './pages/activity.js';
import { credentialPages } from './pages/credentials.js';
import assert from 'node:assert/strict';
import { esc, dutyHtml, field, appFieldLabel, acceptsAppCredential, opHtml, modelOptions, modelLabel, modelChecks, toggleModel } from './ui.js';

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
