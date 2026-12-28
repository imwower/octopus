import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { CmdError } from '@octopus/catalog';
import { createAuth, openPasswords } from './auth.ts';
import { registerEventCmds } from './events.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { createTurns } from './runner.ts';
import { openStore } from './store.ts';
import {
  buildUiManifest,
  channelSourceKind,
  createUiBridge,
  DESTRUCTIVE_CLICK_LABEL_RE,
  HOST_PROTECTED_SELECTORS,
  HOST_THEME_TOKENS,
  isAllowedSameOriginArtifactUrl,
  parseUiCapability,
  registerUiCopilotCmds,
  resolveEffectiveSystemUiSpec,
  SAFE_CLICK_KINDS,
  scopeCustomCss,
  synthesizeSandboxCsp,
  SYSTEM_UI_CUSTOM_CSS_MAX_BYTES,
  SYSTEM_UI_MAX_BYTES,
  SYSTEM_UI_SANDBOX_HTML_MAX_BYTES,
  UI_ACT_FORM_MAX_STEPS,
  UI_ACT_WAIT_MAX_MS,
  UI_TARGET_REGISTRY,
  validateSystemUiSpec,
} from './ui-copilot.ts';

function clientTextFrame(text: string) {
  const payload = Buffer.from(text, 'utf8');
  const length = payload.length;
  const head = Buffer.alloc(length < 126 ? 2 : length < 65536 ? 4 : 10);
  head[0] = 0x81; // FIN + TEXT
  if (length < 126) head[1] = 0x80 | length;
  else if (length < 65536) {
    head[1] = 0x80 | 126;
    head.writeUInt16BE(length, 2);
  } else {
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(length), 2);
  }
  const mask = Buffer.from([0x21, 0x43, 0x65, 0x87]);
  const masked = Buffer.from(payload.map((b, i) => b ^ mask[i & 3]));
  return Buffer.concat([head, mask, masked]);
}

function connectWs(port: number, cookie: string) {
  return new Promise<{
    socket: Duplex;
    sendJson(obj: unknown): void;
    nextJson(): Promise<Record<string, unknown>>;
    close(): void;
  }>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path: '/ws',
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': Buffer.alloc(16, 9).toString('base64'),
        origin: `http://127.0.0.1:${port}`,
        cookie,
      },
    });
    req.on('response', res => reject(new Error(`WS 握手被拒绝：HTTP ${res.statusCode}`)));
    req.on('upgrade', (_res, socket: Duplex, head: Buffer) => {
      let buffer = head;
      const messages: Record<string, unknown>[] = [];
      const waiters: ((msg: Record<string, unknown>) => void)[] = [];
      const drain = () => {
        while (buffer.length >= 2) {
          const opcode = buffer[0] & 0x0f;
          const size = buffer[1] & 0x7f;
          const extended = size === 126 ? 2 : size === 127 ? 8 : 0;
          if (buffer.length < 2 + extended) return;
          const length = size === 126 ? buffer.readUInt16BE(2) : size === 127 ? Number(buffer.readBigUInt64BE(2)) : size;
          if (buffer.length < 2 + extended + length) return;
          const payload = buffer.subarray(2 + extended, 2 + extended + length);
          buffer = buffer.subarray(2 + extended + length);
          if (opcode !== 1) continue;
          const parsed = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
          const waiter = waiters.shift();
          if (waiter) waiter(parsed);
          else messages.push(parsed);
        }
      };
      socket.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        drain();
      });
      socket.on('error', () => {});
      drain();
      resolve({
        socket,
        sendJson(obj) {
          socket.write(clientTextFrame(JSON.stringify(obj)));
        },
        nextJson() {
          const next = messages.shift();
          if (next) return Promise.resolve(next);
          return new Promise(r => waiters.push(r));
        },
        close() {
          socket.destroy();
        },
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function setupEnv(t: import('node:test').TestContext, { rpcTimeoutMs = 1500 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-ui-copilot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(':memory:');
  t.after(() => store.close());
  const nowStr = '2026-12-06T00:00:00.000Z';
  store.addProject({ id: 'p1', name: 'p1', kind: 'user', auto_run: false, created_at: nowStr });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'general', created_at: nowStr });
  store.addChannel({ id: 'ch2', project: 'p1', name: 'empty', created_at: nowStr });
  for (const account of ['alice', 'bob', 'other']) {
    store.addUser({
      id: account, account, display_name: account, role: 'owner',
      password_hash: '', status: 'active', external_ids: {},
      created_at: nowStr, updated_at: nowStr,
    });
  }

  const passwords = openPasswords(dir);
  await passwords.set('secret-pass-123');
  const auth = createAuth({ passwords });
  const turns = createTurns(store);
  const mailbox = createMailbox({ store, turns });
  const bridge = createUiBridge();
  const daemon = createDaemon({ auth, mailbox, turns, uiBridge: bridge, uiStore: store });
  registerUiCopilotCmds(daemon.register, { store, mailbox, bridge, turns, rpcTimeoutMs });
  registerEventCmds(daemon.register, store, { onEvent: event => mailbox.schedules.receive(event) });

  daemon.server.listen(0, '127.0.0.1');
  await once(daemon.server, 'listening');
  t.after(() => new Promise<void>(resolve => {
    daemon.sockets.closeAll();
    daemon.server.close(() => resolve());
  }));
  const address = daemon.server.address();
  assert.ok(address && typeof address !== 'string');
  const loginRes = await auth.login('admin', 'secret-pass-123');
  assert.ok('session' in loginRes);
  const cookie = `octopus_session=${loginRes.session}`;
  return { store, mailbox, bridge, turns, daemon, port: address.port, cookie };
}

test('Batch 5：替换壳只绑定本 spec 的视图，viewport 高度不外溢', () => {
  const block = { type: 'sandbox_html', id: 'frame', html: '<canvas></canvas>' };
  const view = (height: number | 'viewport') => ({ id: 'immersive', title: '工作空间', blocks: [{ ...block, height }] });
  const shell = { mode: 'replace', view_id: 'immersive' };
  assert.deepEqual(validateSystemUiSpec({ shell, views: [view('viewport')] }).shell, shell);
  assert.deepEqual(validateSystemUiSpec({ shell: { mode: 'default' }, views: [view(120), { ...view(900), id: 'second' }] }).shell, { mode: 'default' });
  assert.throws(() => validateSystemUiSpec({ shell: { mode: 'replace' } }), /view_id/);
  assert.throws(() => validateSystemUiSpec({ shell: { mode: 'replace', view_id: 'missing' }, views: [view(120)] }), /view_id/);
  assert.throws(() => validateSystemUiSpec({ shell: { mode: 'invalid' } }), /shell/);
  assert.throws(() => validateSystemUiSpec({ views: [view('viewport')] }), /viewport/);
  assert.throws(() => validateSystemUiSpec({ shell, views: [view(120), { ...view('viewport'), id: 'other' }] }), /viewport/);
  for (const height of [119, 901]) assert.throws(() => validateSystemUiSpec({ views: [view(height)] }), /height/);
  assert.throws(() => validateSystemUiSpec({ shell, views: [view(120)], widgets: [{ id: 'w', slot: 'channel.top', blocks: [{ ...block, height: 'viewport' }] }] }), /viewport/);
  assert.throws(() => validateSystemUiSpec({ shell, views: [view(120)], theme: { custom_css: '[data-ui-escape] { display: none }' } }));
});

test('validateSystemUiSpec：高表达力主题、个人专属视图、真实数据源与 sandbox_html 合法通过', () => {
  const spec = validateSystemUiSpec({
    version: 1,
    theme: {
      mode: 'dark',
      accent: 'oklch(0.72 0.16 230)',
      density: 'compact',
      radius: 'rounded',
      sidebar_width: 260,
      font_scale: 'md',
      surface: 'glass',
      tokens: {
        '--bg': 'linear-gradient(135deg, #0f172a, #1e293b)',
        'accent-soft': 'rgba(56, 189, 248, 0.18)',
        '--shadow': '0 10px 30px rgba(0, 0, 0, 0.35)',
      },
      custom_css: '.card { backdrop-filter: blur(12px); }',
    },
    layout: {
      hidden_sections: ['system.charts'],
      nav_order: ['view:ops-board', 'approvals', 'schedules', 'channels', 'settings'],
      sidebar_collapsed: false,
      default_route: '#view/ops-board',
    },
    views: [
      {
        id: 'ops-board',
        title: '值班驾驶舱',
        icon: 'chart',
        description: '实时聚合审批与计划数据',
        data_sources: [
          { id: 'pending', kind: 'approvals', limit: 20 },
          { id: 'recent_msgs', kind: 'messages', channel: 'ch1', limit: 30 },
        ],
        blocks: [
          { type: 'hero', title: '今日值班总览', subtitle: '支持多栏布局与隔离沙盒', badge: 'LIVE', tone: 'accent' },
          {
            type: 'split',
            ratio: '2:1',
            left: [
              {
                type: 'table',
                title: '待审批',
                source: 'pending',
                columns: [{ key: 'cmd', label: '指令' }, { key: 'status', label: '状态', align: 'right' }],
              },
            ],
            right: [
              {
                type: 'chart',
                kind: 'line',
                title: '7日趋势',
                items: [{ label: '周一', value: 12 }, { label: '周二', value: 19 }],
              },
            ],
          },
          {
            type: 'sandbox_html',
            id: 'interactive-canvas',
            title: '实时交互画布',
            height: 360,
            sources: ['pending', 'recent_msgs'],
            html: '<!doctype html><html><body><div id="app">hello</div><script>window.addEventListener("message", () => {});</script></body></html>',
          },
        ],
      },
    ],
    widgets: [
      {
        id: 'ch-banner',
        slot: 'channel.top',
        title: '快捷提醒',
        ui: { version: 1, blocks: [{ type: 'text', content: '当前为自定义工作台', tone: 'accent' }] },
      },
    ],
  });
  assert.equal(spec.version, 1);
  assert.equal(spec.theme?.tokens?.['--accent-soft'], 'rgba(56, 189, 248, 0.18)');
  assert.equal(spec.views?.[0].id, 'ops-board');
  assert.equal(spec.layout?.default_route, '#view/ops-board');
});

test('validateSystemUiSpec：拒绝超 64 KiB、超 12 KiB CSS、超 32 KiB 沙盒、原型污染、安全壳篡改与越权隐藏', () => {
  // 1. 原型污染键（含 JSON.parse 生成的自有 __proto__）
  assert.throws(
    () => validateSystemUiSpec(JSON.parse('{"version":1,"theme":{"tokens":{"__proto__":"bad"}}}')),
    /保留键/,
  );
  assert.throws(
    () => validateSystemUiSpec({ version: 1, theme: { tokens: { constructor: 'bad' } } }),
    /保留键/,
  );

  // 2. custom_css 禁止危险指令与宿主安全壳选择器
  for (const badCss of [
    '@import "https://evil.test/x.css";',
    '.a { background: url(https://evil.test/x.png); }',
    '.a { width: expression(alert(1)); }',
    '#copilot-dock { display: none !important; }',
    '#copilot-layer { opacity: 0; }',
    '[data-ui-escape] { visibility: hidden; }',
    '[data-ui-host-safe] { pointer-events: none; }',
  ]) {
    assert.throws(() => validateSystemUiSpec({ version: 1, theme: { custom_css: badCss } }), /不允许|禁止触碰/);
  }

  // 3. custom_css 超 12 KiB 拒绝
  assert.throws(
    () => validateSystemUiSpec({ version: 1, theme: { custom_css: 'a'.repeat(SYSTEM_UI_CUSTOM_CSS_MAX_BYTES + 1) } }),
    /12288/,
  );

  // 4. tokens 含注入字符拒绝
  assert.throws(
    () => validateSystemUiSpec({ version: 1, theme: { tokens: { '--accent': 'red; } body { display: none' } } }),
    /不允许的 CSS 语法/,
  );

  // 5. 禁止隐藏宿主页头 / 设置逃生舱 / 聊天输入框
  for (const forbidden of ['host.header', 'settings.ui_versions', 'channel.composer', 'copilot.dock']) {
    assert.throws(() => validateSystemUiSpec({ version: 1, layout: { hidden_sections: [forbidden] } }), /不允许隐藏/);
  }

  // 6. sandbox_html 超 32 KiB 拒绝 & 引用未声明数据源拒绝
  assert.throws(
    () => validateSystemUiSpec({
      version: 1,
      views: [{
        id: 'v1',
        title: '过大沙盒',
        blocks: [{ type: 'sandbox_html', id: 's1', html: 'x'.repeat(SYSTEM_UI_SANDBOX_HTML_MAX_BYTES + 1) }],
      }],
    }),
    /32768/,
  );
  assert.throws(
    () => validateSystemUiSpec({
      version: 1,
      views: [{
        id: 'v1',
        title: '未声明源',
        blocks: [{ type: 'sandbox_html', id: 's1', html: '<p>ok</p>', sources: ['missing'] }],
      }],
    }),
    /未在 data_sources 中声明/,
  );

  // 7. 总 Spec 体积超 64 KiB 拒绝（3 个合法 25 KiB 沙盒拼在一起超过 64 KiB）
  const chunk = 'a'.repeat(25 * 1024);
  assert.throws(
    () => validateSystemUiSpec({
      version: 1,
      views: [
        { id: 'v1', title: 'v1', blocks: [{ type: 'sandbox_html', id: 's1', html: chunk }] },
        { id: 'v2', title: 'v2', blocks: [{ type: 'sandbox_html', id: 's2', html: chunk }] },
        { id: 'v3', title: 'v3', blocks: [{ type: 'sandbox_html', id: 's3', html: chunk }] },
      ],
    }),
    new RegExp(String(SYSTEM_UI_MAX_BYTES)),
  );

  // 8. 个人视图 id 不能与系统内置路由冲突；default_route 不能指向不存在的视图
  assert.throws(
    () => validateSystemUiSpec({
      version: 1,
      views: [{ id: 'accounts', title: '冲突', blocks: [{ type: 'text', content: 'x' }] }],
    }),
    /冲突/,
  );
  assert.throws(
    () => validateSystemUiSpec({ version: 1, layout: { default_route: '#view/not-exist' } }),
    /不在允许的路由白名单中/,
  );
});

test('ui_versions 存储完整生命周期与 A/B 两用户严格千人千面隔离', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());

  const alice = 'user:alice';
  const bob = 'user:bob';

  // 初始为空
  assert.deepEqual(store.getUiState(alice), { active: null, draft: null, versions: [], recent_discarded: [], active_capabilities: [], active_preset_id: null });

  // Alice 保存草稿并覆盖，始终只有 1 条 draft
  const d1 = store.saveUiDraft(alice, { title: '初版草稿', summary: '调暗主题', spec: { version: 1, theme: { mode: 'dark' } }, createdBy: 'main.ch1.local' });
  assert.equal(d1.status, 'draft');
  assert.equal(d1.version, 0);
  const d1Updated = store.saveUiDraft(alice, { title: '更新草稿', summary: '加宽侧栏', spec: { version: 1, theme: { sidebar_width: 280 } }, createdBy: 'main.ch1.local' });
  assert.notEqual(d1Updated.id, d1.id);
  assert.equal(store.publishUiDraft(alice, d1.id), null);
  assert.equal(d1Updated.title, '更新草稿');

  // 撤回草稿
  assert.equal(store.discardUiDraft(alice), true);
  assert.equal(store.discardUiDraft(alice), false);
  assert.equal(store.getUiState(alice).draft, null);

  // 重新保存并固化为 v1 -> v2
  const d2 = store.saveUiDraft(alice, { title: '蓝色主题', summary: 'v1', spec: { version: 1, theme: { accent: '#2563eb' } }, createdBy: alice });
  const v1 = store.publishUiDraft(alice, d2.id);
  assert.ok(v1);
  assert.equal(v1.version, 1);
  assert.equal(v1.status, 'published');
  assert.equal(v1.active, true);

  const d3 = store.saveUiDraft(alice, { title: '翡翠主题', summary: 'v2', spec: { version: 1, theme: { accent: '#10b981' } }, createdBy: alice });
  const v2 = store.publishUiDraft(alice, d3.id);
  assert.ok(v2);
  assert.equal(v2.version, 2);
  assert.equal(v2.active, true);

  const aliceAfterV2 = store.getUiState(alice);
  assert.equal(aliceAfterV2.active?.id, v2.id);
  assert.equal(aliceAfterV2.draft, null);
  assert.deepEqual(aliceAfterV2.versions.map(v => v.version), [2, 1]);

  // Bob 独立保存并发布自己的 v1，不受 Alice 影响
  const bobDraft = store.saveUiDraft(bob, { title: 'Bob 专属', summary: 'bob v1', spec: { version: 1, theme: { mode: 'light' } }, createdBy: bob });
  const bobV1 = store.publishUiDraft(bob, bobDraft.id);
  assert.ok(bobV1);
  assert.equal(bobV1.version, 1);
  assert.equal(store.getUiState(bob).active?.id, bobV1.id);
  assert.equal(store.getUiState(alice).active?.id, v2.id);

  // Alice 不能回滚到 Bob 的版本
  assert.equal(store.rollbackUiVersion(alice, bobV1.id), null);

  // Alice 写入新草稿后回滚到自己的 v1（回滚同步清理未发布草稿）
  store.saveUiDraft(alice, { title: '待丢弃草稿', summary: 'tmp', spec: { version: 1 }, createdBy: alice });
  const rolled = store.rollbackUiVersion(alice, v1.id);
  assert.ok(rolled);
  assert.equal(rolled.changed, true);
  assert.equal(rolled.version.id, v1.id);
  assert.equal(rolled.version.active, true);
  assert.equal(store.getUiState(alice).draft, null);
  assert.equal(store.getUiState(alice).active?.id, v1.id);

  // Alice 一键恢复默认，Bob 保持生效不变
  const reset = store.resetUiDefault(alice);
  assert.equal(reset.hadActive, true);
  assert.equal(store.getUiState(alice).active, null);
  assert.equal(store.getUiState(alice).versions.length, 2);
  assert.equal(store.getUiState(bob).active?.id, bobV1.id);
});

test('鉴权边界：Agent 不可调用版本发布/撤回/回滚/重置，不可绕过 human-only，不可跨用户猜测', async t => {
  const { daemon, bridge } = await setupEnv(t);
  const chat = 'main.ch1.local';
  const main = 'main.ch1.local';

  // 1. Agent 调用仅限 user 的版本变更命令全部被拒绝（NOT_FOUND）
  for (const cmd of ['ui.version_publish', 'ui.version_discard', 'ui.version_rollback', 'ui.version_reset']) {
    for (const caller of [chat, main]) {
      const res = await daemon.catalog.execute({ name: cmd, arguments: cmd === 'ui.version_rollback' ? { version_id: 'uiv_1' } : {} }, caller);
      assert.ok('error' in res, `${caller} 不应能调用 ${cmd}`);
      assert.equal(res.error.code, 'NOT_FOUND');
    }
  }

  // 2. ui.manifest 对 Agent 和 user 均开放，返回真实 kit.css 变量与安全壳选择器
  const manifestRes = await daemon.catalog.execute({ name: 'ui.manifest', arguments: {} }, chat);
  assert.ok('result' in manifestRes);
  const manifest = manifestRes.result as ReturnType<typeof buildUiManifest>;
  assert.deepEqual(manifest.host_theme_tokens, [...HOST_THEME_TOKENS]);
  assert.deepEqual(manifest.protected_selectors, [...HOST_PROTECTED_SELECTORS]);
  assert.ok(manifest.data_sources.approvals.fields.includes('cmd'));
  assert.ok(manifest.data_sources.projects.fields.includes('auto_run'));
  assert.deepEqual(manifest.shell.modes, ['default', 'replace']);
  assert.ok(manifest.sandbox_html_bridge.sandbox_to_host.routes.includes('#channel/<channel_id>'));
  assert.deepEqual(manifest.sandbox_html_bridge.host_to_sandbox.types, ['ui.snapshot', 'ui.patch']);
  assert.deepEqual(Object.keys(manifest.data_sources).sort(), ['approvals', 'apps', 'channels', 'messages', 'peers', 'projects', 'records', 'schedules']);
  assert.equal(manifest.capabilities.requires_human_confirm, 'boolean');

  // 3. Agent 对 human-only 目标执行 ui.act 直接被 FORBIDDEN 拦截
  const humanOnlyRes = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'btn-submit-publish', action: 'click', base_rev: 1 },
  }, chat);
  assert.ok('error' in humanOnlyRes);
  assert.equal(humanOnlyRes.error.code, 'FORBIDDEN');

  const explicitHumanOnlyRes = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'custom-btn', action: 'click', base_rev: 1, human_only: true },
  }, chat);
  assert.ok('error' in explicitHumanOnlyRes);
  assert.equal(explicitHumanOnlyRes.error.code, 'FORBIDDEN');

  // 4. 多用户同时在线且新频道 ch2 无历史用户消息时，Agent 调用 ui.draft_save 返回 FORBIDDEN（绝不猜用户）
  bridge.onConnect('conn-a', 'user:alice', () => true);
  bridge.onConnect('conn-b', 'user:bob', () => true);
  const multiRes = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '越权测试', summary: 'x', spec: { version: 1 } },
  }, 'main.ch2.local');
  assert.ok('error' in multiRes);
  assert.equal(multiRes.error.code, 'FORBIDDEN');
});

test('UiBridge 单元测试：多标签页选路、超时清理、断连快速失败、严格按 user_id 隔离推送', async () => {
  let clock = 1000;
  const bridge = createUiBridge({ now: () => ++clock });
  const aliceTab1Frames: string[] = [];
  const aliceTab2Frames: string[] = [];
  const bobFrames: string[] = [];

  bridge.onConnect('c-a1', 'user:alice', text => { aliceTab1Frames.push(text); return true; });
  bridge.onConnect('c-a2', 'user:alice', text => { aliceTab2Frames.push(text); return true; });
  bridge.onConnect('c-b1', 'user:bob', text => { bobFrames.push(text); return true; });

  bridge.onMessage('c-a1', JSON.stringify({ type: 'ui.hello', session_id: 's-a1', route: '#channel', rev: 1, focused: false }));
  bridge.onMessage('c-a2', JSON.stringify({ type: 'ui.hello', session_id: 's-a2', route: '#system', rev: 3, focused: true }));
  bridge.onMessage('c-b1', JSON.stringify({ type: 'ui.hello', session_id: 's-b1', route: '#approvals', rev: 2, focused: true }));

  // 0. ui.hello 握手后定向回推当前控制权状态（默认 agent）
  assert.equal(aliceTab1Frames.length, 1);
  assert.equal(aliceTab2Frames.length, 1);
  assert.equal(bobFrames.length, 1);
  assert.equal((JSON.parse(aliceTab1Frames[0]) as { type: string; owner: string }).type, 'ui.control.updated');
  assert.equal((JSON.parse(aliceTab1Frames[0]) as { type: string; owner: string }).owner, 'agent');
  aliceTab1Frames.length = 0;
  aliceTab2Frames.length = 0;
  bobFrames.length = 0;

  // 1. 推送 presence 只到 Alice，Bob 绝不收到
  bridge.emitPresence('user:alice', { agent: 'main.ch1.local', role: 'main', channel_id: 'ch1', state: 'acting', target: 'nav.system' });
  assert.equal(aliceTab1Frames.length, 1);
  assert.equal(aliceTab2Frames.length, 1);
  assert.equal(bobFrames.length, 0);

  // 2. callClient 优先路由到 focused=true 的 c-a2
  const rpcPromise = bridge.callClient('user:alice', 'ui.snapshot', { include_elements: true }, 500);
  assert.equal(aliceTab2Frames.length, 2);
  const rpcMsg = JSON.parse(aliceTab2Frames[1]) as { type: string; rpc_id: string; method: string };
  assert.equal(rpcMsg.type, 'ui.rpc');
  assert.equal(rpcMsg.method, 'ui.snapshot');
  bridge.onMessage('c-a2', JSON.stringify({ type: 'ui.rpc.result', rpc_id: rpcMsg.rpc_id, ok: true, result: { route: '#system', rev: 3 } }));
  assert.deepEqual(await rpcPromise, { route: '#system', rev: 3 });

  // 3. RPC 超时清理
  await assert.rejects(
    () => bridge.callClient('user:alice', 'ui.snapshot', {}, 30),
    /超时/,
  );

  // 4. 连接断开时挂起 RPC 立即失败
  const pendingBeforeClose = bridge.callClient('user:bob', 'ui.snapshot', {}, 5000);
  bridge.onDisconnect('c-b1');
  await assert.rejects(() => pendingBeforeClose, /已断开/);

  // 5. 无活跃连接时报错
  await assert.rejects(() => bridge.callClient('user:bob', 'ui.snapshot', {}, 500), /没有活跃的浏览器界面连接/);
});

test('端到端链路：真实 /ws 双向共驾（snapshot → navigate → act → draft_save → confirm → 真人 ui_respond 原子发布）', { timeout: 10000 }, async t => {
  const { daemon, port, cookie } = await setupEnv(t);
  const user = 'user:admin';
  const chat = 'main.ch1.local';

  // 用户先在 ch1 发言以绑定频道归属用户
  const postRes = await daemon.catalog.execute({
    name: 'channel.post',
    arguments: { channel: 'ch1', body: '帮我改成深色玻璃主题并跳到系统设置页' },
  }, user);
  assert.ok('result' in postRes);

  // 建立真实 /ws 连接并上报 ui.hello
  const ws = await connectWs(port, cookie);
  t.after(() => ws.close());
  const nextOfType = async (type: string) => {
    for (;;) {
      const msg = await ws.nextJson();
      if (msg.type === type) return msg;
    }
  };
  ws.sendJson({ type: 'ui.hello', session_id: 'tab-main', route: '#channel/ch1', rev: 1, copilot_active: false, focused: true });
  // 等待服务端消费 ui.hello
  await new Promise(r => setTimeout(r, 30));

  // 1. ui.snapshot 经真实 /ws 往返
  const snapCall = daemon.catalog.execute({ name: 'ui.snapshot', arguments: {} }, chat);
  const snapRpc = await nextOfType('ui.rpc');
  assert.equal(snapRpc.method, 'ui.snapshot');
  ws.sendJson({ type: 'ui.rpc.result', rpc_id: snapRpc.rpc_id, ok: true, result: { route: '#channel/ch1', rev: 1, ime_composing: false, elements: [] } });
  const snapRes = await snapCall;
  assert.ok('result' in snapRes);
  assert.equal((snapRes.result as { rev: number }).rev, 1);

  // 2. ui.navigate 触发 ui.presence + ui.rpc
  const navCall = daemon.catalog.execute({ name: 'ui.navigate', arguments: { route: '#system', label: '打开系统页' } }, chat);
  const navPresence = await nextOfType('ui.presence');
  assert.equal(navPresence.state, 'navigating');
  assert.equal(navPresence.agent, chat);
  const navRpc = await nextOfType('ui.rpc');
  assert.equal(navRpc.method, 'ui.navigate');
  ws.sendJson({ type: 'ui.rpc.result', rpc_id: navRpc.rpc_id, ok: true, result: { route: '#system', rev: 2 } });
  const navRes = await navCall;
  assert.ok('result' in navRes);
  assert.equal((navRes.result as { route: string }).route, '#system');

  // 3. ui.act 带 base_rev 触发 ui.presence + ui.rpc
  const actCall = daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'filter.keyword', action: 'fill', value: 'warn', base_rev: 2 },
  }, chat);
  const actPresence = await nextOfType('ui.presence');
  assert.equal(actPresence.state, 'acting');
  assert.equal(actPresence.target, 'filter.keyword');
  const actRpc = await nextOfType('ui.rpc');
  assert.equal(actRpc.method, 'ui.act');
  ws.sendJson({ type: 'ui.rpc.result', rpc_id: actRpc.rpc_id, ok: true, result: { ok: true, rev: 3 } });
  const actRes = await actCall;
  assert.ok('result' in actRes);
  assert.equal((actRes.result as { rev: number }).rev, 3);

  // 4. Agent 调用 ui.draft_save，自动推送 ui.version.updated 给当前用户
  const draftRes = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: '深色玻璃工作台',
      summary: '优化视觉与圆角',
      spec: { version: 1, theme: { mode: 'dark', surface: 'glass', tokens: { '--r-lg': '18px' } } },
    },
  }, chat);
  assert.ok('result' in draftRes);
  const draftEvent = await nextOfType('ui.version.updated');
  assert.equal(draftEvent.user_id, user);

  // 5. Agent 调用 ui.confirm 高亮并发布频道审批确认卡
  const confirmRes = await daemon.catalog.execute({
    name: 'ui.confirm',
    arguments: {
      title: '确认发布深色玻璃工作台',
      summary: '请在右下角点击确认以固化为 v1',
      target: 'settings.ui_versions',
      confirm_action: 'ui.version_publish',
      confirm_label: '固化为 v1',
    },
  }, chat);
  assert.ok('result' in confirmRes);
  const confirmMsgId = (confirmRes.result as { message: { id: number } }).message.id;
  assert.equal((await nextOfType('message')).type, 'message');
  const confirmPresence = await nextOfType('ui.presence');
  assert.equal(confirmPresence.state, 'confirming');

  const respondRes = await daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel_id: 'ch1', message_id: confirmMsgId, action_id: 'confirm' },
  }, user);
  assert.ok('result' in respondRes, JSON.stringify(respondRes));
  const published = z.object({ execution: z.object({ mode: z.literal('executed'), version: z.number() }) }).parse(respondRes.result);
  assert.equal(published.execution.version, 1);
  let publishedEvent = await ws.nextJson();
  while (publishedEvent.type === 'record') publishedEvent = await ws.nextJson();
  assert.equal(publishedEvent.type, 'ui.version.updated', '先推送版本变更，再广播并唤醒 Agent');
  assert.equal(z.object({ state: z.object({ active: z.object({ version: z.number() }), draft: z.null() }) }).parse(publishedEvent).state.active.version, 1);

  const listRes = await daemon.catalog.execute({ name: 'ui.version_list', arguments: {} }, user);
  assert.ok('result' in listRes);
  const state = listRes.result as { active: { version: number }; draft: null; versions: { version: number }[] };
  assert.equal(state.active.version, 1);
  assert.equal(state.draft, null);
  assert.equal(state.versions.length, 1);
});

test('审批卡撤回、暂不发布、过期草稿、白名单和重复请求', { timeout: 10000 }, async t => {
  const { daemon, store, port, cookie } = await setupEnv(t);
  const user = 'user:admin', chat = 'main.ch1.local';
  const call = (caller: string, name: string, args: unknown, request_id?: string) => daemon.catalog.execute({ name, arguments: args, request_id }, caller);
  const ok = async (result: ReturnType<typeof call>) => {
    const res = await result;
    assert.ok('result' in res, JSON.stringify(res));
    return res.result;
  };
  const failed = async (result: ReturnType<typeof call>, code: string) => {
    const res = await result;
    assert.ok('error' in res, JSON.stringify(res));
    assert.equal(res.error.code, code, JSON.stringify(res));
  };
  const save = async () => z.object({ draft: z.object({ id: z.string() }) }).parse(await ok(call(chat, 'ui.draft_save', {
    title: '深色草稿', summary: '主题预览', spec: { version: 1, theme: { mode: 'dark' } },
  }))).draft.id;
  const card = async (overrides = {}) => z.object({ message: z.object({ id: z.number(), ui: z.unknown() }) }).parse(await ok(call(chat, 'ui.confirm', {
    title: '确认草稿', summary: '确认当前草稿', confirm_action: 'ui.version_publish', ...overrides,
  }))).message;
  const respond = (id: number, action_id: string, key?: string, caller = user) => call(caller, 'channel.ui_respond', { channel_id: 'ch1', message_id: id, action_id }, key);
  await ok(call(user, 'channel.post', { channel: 'ch1', body: '请修改界面' }));
  const original = await save();
  const stale = await card();
  const latest = await save();
  assert.notEqual(original, latest);
  for (const id of ['discard', 'confirm']) await failed(respond(stale.id, id), 'CONFLICT');
  assert.equal(store.get(stale.id)?.ui_answer, null);
  assert.equal(store.getUiState(user).draft?.id, latest);
  await failed(call(chat, 'ui.confirm', {
    title: '越权动作', summary: '不能绑定', actions: [{ id: 'bad', label: '运行', exec: { cmd: 'account.delete' } }],
  }), 'INVALID_ARGUMENTS');
  const rollback = await card({ actions: [{ id: 'missing', label: '回滚', exec: { cmd: 'ui.version_rollback', args: { version_id: 'missing' } } }] });
  await failed(respond(rollback.id, 'missing'), 'NOT_FOUND');
  assert.equal(store.get(rollback.id)?.ui_answer, null);

  const later = await card({ cancel_label: '撤回' });
  assert.match(JSON.stringify(later.ui), /撤回草稿/);
  assert.match(JSON.stringify(later.ui), /暂不发布/);
  assert.doesNotMatch(JSON.stringify(later.ui), /_exec|draft_id/);
  assert.deepEqual(z.object({ execution: z.unknown() }).parse(await ok(respond(later.id, 'cancel'))).execution, { mode: 'reply_only' });
  assert.equal(store.getUiState(user).draft?.id, latest);
  const target = await card();
  await failed(respond(target.id, 'discard', undefined, 'user:other'), 'FORBIDDEN');
  const first = await connectWs(port, cookie), second = await connectWs(port, cookie);
  t.after(() => { first.close(); second.close(); });
  const originalLock = store.answerUi;
  store.answerUi = () => false;
  try {
    await failed(respond(target.id, 'discard'), 'CONFLICT');
    assert.equal(store.getUiState(user).draft?.id, latest, '锁卡失败时回滚已执行动作');
    assert.equal(store.get(target.id)?.ui_answer, null);
  } finally {
    store.answerUi = originalLock;
  }
  const result = await ok(respond(target.id, 'discard', 'discard-once'));
  assert.deepEqual(await ok(respond(target.id, 'discard', 'discard-once')), result);
  for (const ws of [first, second]) {
    let update = await ws.nextJson();
    while (update.type === 'record') update = await ws.nextJson();
    assert.equal(update.type, 'ui.version.updated');
    assert.equal(update.user_id, user);
    z.object({ state: z.object({ draft: z.null() }) }).parse(update);
  }
  const execution = { mode: 'executed', cmd: 'ui.version_discard', status: 'ok', summary: '撤回草稿', draft_id: latest };
  const out = z.object({ execution: z.unknown(), message: z.object({ id: z.number(), body: z.string(), event_type: z.string() }) }).parse(result);
  assert.deepEqual(out.execution, execution);
  assert.equal(out.message.event_type, 'ui_answer');
  assert.equal(out.message.body, '已执行：撤回草稿');
  assert.deepEqual(store.get(target.id)?.ui_answer?.execution, execution);
  const answer = z.object({ body: z.string(), ui_response: z.object({ execution: z.unknown() }) }).parse(await ok(call(chat, 'history.get', { id: out.message.id })));
  assert.match(answer.body, /系统已直接执行完成（executed），无需再次调用 ui.version_discard/);
  assert.deepEqual(answer.ui_response.execution, execution);
  await failed(respond(target.id, 'discard'), 'CONFLICT');
  assert.equal(store.getUiState(user).draft, null);
});

test('普通 Gen UI 表单绑定：先校验字段和当前频道，再启停计划并通知 Agent', async t => {
  const { daemon, store } = await setupEnv(t);
  const user = 'user:admin', chat = 'main.ch1.local';
  async function run(caller: string, name: string, args: unknown) {
    return daemon.catalog.execute({ name, arguments: args }, caller);
  }
  async function ok(caller: string, name: string, args: unknown) {
    const result = await run(caller, name, args);
    assert.ok('result' in result, JSON.stringify(result));
    return result.result;
  }
  await ok(user, 'channel.post', { channel: 'ch1', body: '设置计划' });
  const { schedule: { id } } = z.object({ schedule: z.object({ id: z.string() }) }).parse(await ok(user, 'schedule.create', {
    project_id: 'p1', channel_id: 'ch1', name: '值班提醒', prompt: '提醒值班', trigger_kind: 'cron', cron_expr: '0 9 * * *', enabled: false,
  }));
  const { id: message_id, ui } = z.object({ id: z.number(), ui: z.unknown() }).parse(await ok(chat, 'channel.post', {
    channel: 'ch1', ui: { blocks: [{ type: 'form', fields: [{ name: 'enabled', label: '启用计划', type: 'checkbox' }],
      exec: { cmd: 'schedule.update', args: { id }, include_values: true },
    }] },
  }));
  assert.doesNotMatch(JSON.stringify(ui), /schedule\.update|include_values/);
  const invalid = await run(user, 'channel.ui_respond', { channel_id: 'ch1', message_id, values: { enabled: true, id: 'other' } });
  assert.ok('error' in invalid);
  assert.equal(invalid.error.code, 'INVALID_ARGUMENTS');
  assert.equal(store.get(message_id)?.ui_answer, null);
  assert.equal(store.schedules.get(id)?.enabled, false);
  const output = z.object({ message: z.object({ id: z.number() }), execution: z.unknown() }).parse(await ok(user, 'channel.ui_respond', {
    channel_id: 'ch1', message_id, values: { enabled: true },
  }));
  assert.equal(store.schedules.get(id)?.enabled, true);
  assert.deepEqual(output.execution, { mode: 'executed', cmd: 'schedule.update', status: 'ok', summary: '启用计划', result: { id, enabled: true } });
  const { messages } = z.object({ messages: z.array(z.object({ id: z.number(), body: z.string(), event_type: z.string().nullable() })) }).parse(await ok(chat, 'inbox.read', { ids: [output.message.id] }));
  const answer = messages.find(msg => msg.id === output.message.id);
  assert.equal(answer?.event_type, 'ui_answer');
  assert.match(answer?.body ?? '', /无需再次调用 schedule.update/);
});

test('ui.manifest 暴露 safe_click_kinds、form_max_steps、target_registry 与 #copilot-spotlight 宿主保护', () => {
  const manifest = buildUiManifest();
  assert.deepEqual(manifest.safe_click_kinds, [...SAFE_CLICK_KINDS]);
  assert.equal(manifest.form_max_steps, UI_ACT_FORM_MAX_STEPS);
  assert.equal(manifest.wait_max_ms, UI_ACT_WAIT_MAX_MS);
  assert.ok(manifest.protected_selectors.includes('#copilot-spotlight'));
  assert.ok(HOST_PROTECTED_SELECTORS.includes('#copilot-spotlight'));
  assert.deepEqual(manifest.target_registry, UI_TARGET_REGISTRY);
  assert.ok(DESTRUCTIVE_CLICK_LABEL_RE.test('保存设置'));
  assert.ok(DESTRUCTIVE_CLICK_LABEL_RE.test('Delete item'));
  assert.equal(DESTRUCTIVE_CLICK_LABEL_RE.test('关闭面板'), false);
});

test('ui.act 5 层安全点击门禁、过期 base_rev、下拉选项校验与 fill_form 多步编排', { timeout: 10000 }, async t => {
  const { daemon, port, cookie } = await setupEnv(t);
  const user = 'user:admin';
  const chat = 'main.ch1.local';
  const ws = await connectWs(port, cookie);
  t.after(() => ws.close());

  const nextOfType = async (type: string) => {
    for (let i = 0; i < 20; i++) {
      const msg = await ws.nextJson();
      if (msg.type === type) return msg;
    }
    throw new Error(`未收到 ${type}`);
  };

  await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '打开设置并填表' } }, user);
  ws.sendJson({ type: 'ui.hello', session_id: 's1', route: '#settings/providers', rev: 5, copilot_active: true, focused: true });
  await nextOfType('ui.control.updated');

  // 1. 先采集一次 ui.snapshot，写入 daemon 侧缓存（rev = 5）
  const snapCall = daemon.catalog.execute({ name: 'ui.snapshot', arguments: { include_elements: true } }, chat);
  const snapRpc = await nextOfType('ui.rpc');
  assert.equal(snapRpc.method, 'ui.snapshot');
  ws.sendJson({
    type: 'ui.rpc.result',
    rpc_id: snapRpc.rpc_id,
    ok: true,
    result: {
      rev: 5,
      route: '#settings/providers',
      controls: [
        { id: 'settings.providers.add', tag: 'button', label: '添加提供商', safe_click: 'open_form', human_only: false },
        { id: 'settings.apps', tag: 'button', label: '应用', safe_click: 'switch_tab', human_only: false },
        { id: 'unlisted.btn', tag: 'button', label: '普通按钮', human_only: false },
        { id: 'fake.destructive', tag: 'button', label: '保存设置', safe_click: 'open_form', human_only: false },
        { id: 'modal.provider.save', tag: 'button', label: '保存', safe_click: 'open_form', human_only: true },
        { id: 'dup.tab', tag: 'button', label: '重复标签', safe_click: 'switch_tab', duplicate: true },
        { id: 'settings.lang', tag: 'select', label: '语言', options: [{ value: 'zh', label: '中文' }, { value: 'en', label: 'English' }] },
        { id: 'settings.role.model.main', tag: 'select', label: '模型', human_only: true, options: [{ value: 'p1/m1', label: 'm1' }] },
        { id: 'settings.role.effort.main', tag: 'select', label: '思考深度', human_only: true, options: [{ value: 'low', label: '低' }, { value: 'high', label: '高' }] },
        { id: 'modal.provider.name', tag: 'input', type: 'text', label: '名称' },
        { id: 'modal.provider.url', tag: 'input', type: 'url', label: '地址' },
        { id: 'modal.provider.key', tag: 'input', type: 'password', label: 'API Key', sensitive: true },
        { id: 'custom.vault', tag: 'input', type: 'text', label: '密文框', sensitive: true },
      ],
    },
  });
  const snapRes = await snapCall;
  assert.ok('result' in snapRes);

  // 2. 允许的 safe_click（open_form / switch_tab）通过服务端门禁并下发到浏览器
  const safeClickCall = daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'settings.providers.add', action: 'click', base_rev: 5 },
  }, chat);
  await nextOfType('ui.presence');
  const safeClickRpc = await nextOfType('ui.rpc');
  assert.equal(safeClickRpc.method, 'ui.act');
  ws.sendJson({ type: 'ui.rpc.result', rpc_id: safeClickRpc.rpc_id, ok: true, result: { ok: true, rev: 6 } });
  const safeClickRes = await safeClickCall;
  assert.ok('result' in safeClickRes, JSON.stringify(safeClickRes));

  // 3. 缺 safe_click、标了 human_only、命中破坏性文案均被服务端 FORBIDDEN 拦截；重复目标被 CONFLICT 拦截
  const unlisted = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'unlisted.btn', action: 'click', base_rev: 6 },
  }, chat);
  assert.ok('error' in unlisted && unlisted.error.code === 'FORBIDDEN');

  const destructive = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'fake.destructive', action: 'click', base_rev: 6 },
  }, chat);
  assert.ok('error' in destructive && destructive.error.code === 'FORBIDDEN');

  const humanOnly = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'modal.provider.save', action: 'click', base_rev: 6 },
  }, chat);
  assert.ok('error' in humanOnly && humanOnly.error.code === 'FORBIDDEN');

  const dupClick = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'dup.tab', action: 'click', base_rev: 6 },
  }, chat);
  assert.ok('error' in dupClick && dupClick.error.code === 'CONFLICT');

  // 4. 过期 base_rev < cached.rev（当前缓存 rev=6）被 CONFLICT 拒绝
  const stale = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'modal.provider.name', action: 'fill', value: 'demo', base_rev: 4 },
  }, chat);
  assert.ok('error' in stale && stale.error.code === 'CONFLICT');

  // 5. select 选项不匹配给出可选值提示
  const badSelect = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'settings.lang', action: 'select', value: 'fr', base_rev: 6 },
  }, chat);
  assert.ok('error' in badSelect && badSelect.error.code === 'INVALID_ARGUMENTS');
  assert.match(badSelect.error.message, /zh.*en/);

  // 5b. 自动保存系统配置（role.model / role.effort）与敏感/密码字段一律被服务端 FORBIDDEN 拦截
  const roleModelBlocked = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'settings.role.model.main', action: 'select', value: 'p1/m1', base_rev: 6 },
  }, chat);
  assert.ok('error' in roleModelBlocked && roleModelBlocked.error.code === 'FORBIDDEN');

  const roleEffortBlocked = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'settings.role.effort.main', action: 'select', value: 'high', base_rev: 6 },
  }, chat);
  assert.ok('error' in roleEffortBlocked && roleEffortBlocked.error.code === 'FORBIDDEN');

  const pwBlocked = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'modal.provider.key', action: 'fill', value: 'sk-test-never-persist-123', base_rev: 6 },
  }, chat);
  assert.ok('error' in pwBlocked && pwBlocked.error.code === 'FORBIDDEN');

  const sensitiveBlocked = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'custom.vault', action: 'fill', value: 'vault-secret-456', base_rev: 6 },
  }, chat);
  assert.ok('error' in sensitiveBlocked && sensitiveBlocked.error.code === 'FORBIDDEN');

  const formPwBlocked = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: {
      action: 'fill_form',
      base_rev: 6,
      steps: [
        { target: 'modal.provider.name', action: 'fill', value: 'Safe' },
        { target: 'modal.provider.key', action: 'fill', value: 'sk-form-secret-789' },
      ],
    },
  }, chat);
  assert.ok('error' in formPwBlocked && formPwBlocked.error.code === 'FORBIDDEN');

  // 5c. 历史/mailbox 执行记录中，敏感目标对应的 ui.act 参数值必须脱敏，不得落库明文
  const readCh = await daemon.catalog.execute({ name: 'channel.read', arguments: { channel: 'ch1', limit: 50 } }, user);
  assert.ok('result' in readCh);
  const actCalls = (readCh.result as { messages: { id: number; kind?: string; cmd?: string }[] }).messages
    .filter(m => m.kind === 'call' && m.cmd === 'ui.act');
  assert.ok(actCalls.length >= 2);
  const callBodies: string[] = [];
  for (const c of actCalls) {
    const h = await daemon.catalog.execute({ name: 'history.get', arguments: { id: c.id } }, user);
    assert.ok('result' in h);
    callBodies.push(JSON.stringify(h.result));
  }
  const allBodies = callBodies.join('\n');
  assert.doesNotMatch(allBodies, /sk-test-never-persist-123/);
  assert.doesNotMatch(allBodies, /sk-form-secret-789/);
  assert.ok((allBodies.match(/\[REDACTED\]/g) ?? []).length >= 2, '敏感单步与 fill_form 步骤参数均应脱敏落库');

  // 6. fill_form 多步编排：允许携带 human-only confirm_target（仅高亮不自动点击）
  const formCall = daemon.catalog.execute({
    name: 'ui.act',
    arguments: {
      action: 'fill_form',
      base_rev: 6,
      wait_ms: 1200,
      confirm_target: 'modal.provider.save',
      steps: [
        { target: 'modal.provider.name', action: 'fill', value: 'Anthropic' },
        { target: 'modal.provider.url', action: 'fill', value: 'https://api.example.com' },
      ],
    },
  }, chat);
  await nextOfType('ui.presence');
  const formRpc = await nextOfType('ui.rpc');
  assert.equal(formRpc.method, 'ui.act');
  assert.equal((formRpc.params as { action: string }).action, 'fill_form');
  assert.equal((formRpc.params as { confirm_target: string }).confirm_target, 'modal.provider.save');
  ws.sendJson({
    type: 'ui.rpc.result',
    rpc_id: formRpc.rpc_id,
    ok: true,
    result: { ok: true, rev: 7, completed_steps: 2, confirm_target: 'modal.provider.save' },
  });
  const formRes = await formCall;
  assert.ok('result' in formRes, JSON.stringify(formRes));

  // 7. fill_form 超出 20 步、wait_ms 超过 3000ms、或步骤内含 human-only 目标均拒绝
  const tooMany = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: {
      action: 'fill_form',
      base_rev: 7,
      steps: Array.from({ length: UI_ACT_FORM_MAX_STEPS + 1 }, (_, i) => ({
        target: `field.${i}`, action: 'fill', value: 'x',
      })),
    },
  }, chat);
  assert.ok('error' in tooMany && tooMany.error.code === 'INVALID_ARGUMENTS');

  const tooLongWait = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'modal.provider.name', action: 'fill', value: 'x', wait_ms: UI_ACT_WAIT_MAX_MS + 1, base_rev: 7 },
  }, chat);
  assert.ok('error' in tooLongWait && tooLongWait.error.code === 'INVALID_ARGUMENTS');

  const formHumanStep = await daemon.catalog.execute({
    name: 'ui.act',
    arguments: {
      action: 'fill_form',
      base_rev: 7,
      steps: [
        { target: 'modal.provider.name', action: 'fill', value: 'demo' },
        { target: 'modal.provider.save', action: 'click' },
      ],
    },
  }, chat);
  assert.ok('error' in formHumanStep && formHumanStep.error.code === 'FORBIDDEN');
});


test('P1 回归：CSS 注释与转义绕过、schedule toggle 拦截、单在线用户不猜测、跨频道越权、CAS 409、审计脱敏与 /ui 端点', async t => {
  const { store, daemon, bridge, port, cookie } = await setupEnv(t);
  const user = 'user:admin';
  const chatCh1 = 'main.ch1.local';
  const chatCh2 = 'main.ch2.local';

  // P1-2: CSS 注释拆分、十六进制转义绕过与兄弟/前导组合符穿透 #root 均被拦截，合法 CSS 强制加上 #root 作用域
  assert.throws(() => validateSystemUiSpec({ version: 1, theme: { custom_css: '#cop/**/ilot-dock { display: none; }' } }), /禁止/);
  assert.throws(() => validateSystemUiSpec({ version: 1, theme: { custom_css: '#\\63 opilot-dock { display: none; }' } }), /禁止/);
  assert.throws(() => validateSystemUiSpec({ version: 1, theme: { custom_css: '@\\69 mport url("x");' } }), /禁止/);
  for (const escapeCss of [
    '~ div { display: none; }',
    '+ * { opacity: 0; }',
    '> aside { visibility: hidden; }',
    '#root ~ div { display: none; }',
    '#root + aside { display: none; }',
    'body ~ aside { display: none; }',
    ':root + div { opacity: 0; }',
    '\\7e div { display: none; }',
  ]) {
    assert.throws(() => validateSystemUiSpec({ version: 1, theme: { custom_css: escapeCss } }), /禁止/, `应拦截越界 CSS: ${escapeCss}`);
    assert.throws(() => scopeCustomCss(escapeCss), /禁止/, `scopeCustomCss 应拦截: ${escapeCss}`);
  }
  const scoped = scopeCustomCss('.card { border-radius: 12px; } #root .a + .b { margin-top: 8px; } #root > .app { opacity: 1; }');
  assert.ok(scoped.includes('#root .card'));
  assert.ok(scoped.includes('#root .a + .b'));
  assert.ok(scoped.includes('#root > .app'));

  // P1-2: schedules.toggle 在 click 与 toggle 上均被 human-only 拦截
  for (const action of ['click', 'toggle'] as const) {
    const res = await daemon.catalog.execute({
      name: 'ui.act',
      arguments: { target: 'schedules.toggle.sch_1', action, base_rev: 1 },
    }, chatCh1);
    assert.ok('error' in res);
    assert.equal(res.error.code, 'FORBIDDEN');
  }

  // P1-4: 单用户在线但频道 ch2 无用户发言时，严禁回退猜测在线用户
  bridge.onConnect('conn-only', user, () => true);
  const noGuess = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '不应猜用户', summary: 'x', spec: { version: 1 } },
  }, chatCh2);
  assert.ok('error' in noGuess);
  assert.equal(noGuess.error.code, 'FORBIDDEN');

  // 先由 user:admin 在 ch1 发言建立归属
  await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '开始共驾' } }, user);

  // P1-4: main.ch1.local 不可跨项目调用 ui.navigate，不可跨频道调用 ui.confirm 指向 ch2
  store.addChannel({ id: 'ch_other_proj', project: 'p2', name: 'other-proj', created_at: '2026-12-06T00:00:00.000Z' });
  const crossNav = await daemon.catalog.execute({
    name: 'ui.navigate',
    arguments: { route: '#channel/ch_other_proj' },
  }, chatCh1);
  assert.ok('error' in crossNav);
  assert.equal(crossNav.error.code, 'FORBIDDEN');

  const crossConfirm = await daemon.catalog.execute({
    name: 'ui.confirm',
    arguments: { title: '跨项目', summary: '禁止', channel: 'ch_other_proj' },
  }, chatCh1);
  assert.ok('error' in crossConfirm);
  assert.equal(crossConfirm.error.code, 'FORBIDDEN');

  // P1-5: 覆盖草稿刷新 draft_id，旧 draft_id 发布返回 CONFLICT
  const save1 = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: '草稿一',
      summary: '首版',
      spec: {
        version: 1,
        theme: { custom_css: '.card { opacity: 0.98; }' },
        views: [{
          id: 'ops',
          title: '值班',
          blocks: [{ type: 'sandbox_html', id: 'sb1', html: '<div>hello</div>', sources: [] }],
        }],
      },
    },
  }, chatCh1);
  assert.ok('result' in save1);
  const oldDraftId = (save1.result as { draft: { id: string } }).draft.id;

  const save2 = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: '草稿二',
      summary: '覆盖版',
      spec: {
        version: 1,
        theme: { custom_css: '.card { opacity: 0.95; }' },
        views: [{
          id: 'ops',
          title: '值班',
          blocks: [{
            type: 'tabs',
            items: [{ id: 'preview', label: '预览', blocks: [
              { type: 'sandbox_html', id: 'sb1', html: '<div id="v2">v2</div>', sources: [] },
            ] }],
          }],
        }],
      },
    },
  }, chatCh1);
  assert.ok('result' in save2);
  const newDraftId = (save2.result as { draft: { id: string } }).draft.id;
  assert.notEqual(newDraftId, oldDraftId);

  const stalePub = await daemon.catalog.execute({ name: 'ui.version_publish', arguments: { draft_id: oldDraftId } }, user);
  assert.ok('error' in stalePub);
  assert.equal(stalePub.error.code, 'CONFLICT');

  // P1-1: /ui/custom.css 与 /ui/sandbox 需鉴权且下发严格响应头与沙盒 CSP
  const httpGet = (path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });

  const unauthCss = await httpGet('/ui/custom.css');
  assert.equal(unauthCss.status, 401);
  const authCss = await httpGet('/ui/custom.css', { cookie });
  assert.equal(authCss.status, 200);
  assert.match(String(authCss.headers['content-type']), /text\/css/);
  assert.equal(authCss.headers['x-content-type-options'], 'nosniff');
  assert.ok(authCss.body.includes('#root .card'));

  const unauthSb = await httpGet('/ui/sandbox?view_id=ops&block_id=sb1');
  assert.equal(unauthSb.status, 401);
  const authSb = await httpGet(`/ui/sandbox?v=${newDraftId}&view_id=ops&block_id=sb1`, { cookie });
  assert.equal(authSb.status, 200);
  assert.match(String(authSb.headers['content-security-policy']), /default-src 'none'/);
  assert.match(String(authSb.headers['content-security-policy']), /connect-src 'none'/);
  assert.ok(authSb.body.includes('<div id="v2">v2</div>'));
  assert.match(String(authSb.headers['content-security-policy']), /style-src-attr 'none'/);
  assert.doesNotMatch(String(authSb.headers['content-security-policy']), /allow-same-origin|unsafe-eval|https:/);
  assert.match(authSb.body, /webglcontextlost/);
  assert.equal((await httpGet(`/ui/sandbox?v=${oldDraftId}&view_id=ops&block_id=sb1`, { cookie })).status, 404);
  const missingSb = await httpGet(`/ui/sandbox?v=${newDraftId}&view_id=ops&block_id=missing`, { cookie });
  assert.equal(missingSb.status, 404);

  // P1-6: 审计历史不泄漏 ui.draft_save 的 spec 原文
  const readRes = await daemon.catalog.execute({ name: 'channel.read', arguments: { channel: 'ch1', limit: 50 } }, user);
  assert.ok('result' in readRes);
  const calls = (readRes.result as { messages: { id: number; kind?: string; cmd?: string }[] }).messages
    .filter(m => m.kind === 'call' && m.cmd === 'ui.draft_save');
  assert.ok(calls.length >= 1);
  const historyRes = await daemon.catalog.execute({ name: 'history.get', arguments: { id: calls[calls.length - 1].id } }, user);
  assert.ok('result' in historyRes);
  const histText = JSON.stringify(historyRes.result);
  assert.ok(!histText.includes('opacity: 0.95'), 'history.get 不应暴露原始 custom_css');
  assert.ok(!histText.includes('<div id="v2">'), 'history.get 不应暴露原始 sandbox_html');
});

test('四条草稿丢弃路径均软丢弃留状态并清空 spec_json，且 recent_discarded 最多返回 10 条不含 spec', t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-ui-discard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'test.sqlite');
  const store = openStore(dbPath);
  t.after(() => store.close());

  const alice = 'user:alice';
  const bigSpec = { version: 1, theme: { accent: '#0ea5e9', custom_css: '.demo { color: red; }' } };

  // 1. draft_save 覆盖旧草稿
  const d1 = store.saveUiDraft(alice, {
    title: '草稿1', summary: '被覆盖', spec: bigSpec, createdBy: 'main.ch1.local',
    sourceProject: 'p1', sourceChannel: 'ch1', now: '2026-12-06T01:00:00.000Z',
  });
  const d2 = store.saveUiDraft(alice, {
    title: '草稿2', summary: '将被主动撤回', spec: bigSpec, createdBy: 'main.ch1.local',
    sourceProject: 'p1', sourceChannel: 'ch1', now: '2026-12-06T01:01:00.000Z',
  });

  // 2. discardUiDraft 主动放弃
  assert.equal(store.discardUiDraft(alice, d2.id, '2026-12-06T01:02:00.000Z'), true);

  // 先固化一个 v1，便于测试 rollback 与 reset
  const dPub = store.saveUiDraft(alice, {
    title: '正式版1', summary: 'v1', spec: bigSpec, createdBy: 'main.ch1.local',
    sourceProject: 'p1', sourceChannel: 'ch1', now: '2026-12-06T01:03:00.000Z',
  });
  const v1 = store.publishUiDraft(alice, dPub.id, '2026-12-06T01:04:00.000Z');
  assert.ok(v1);

  // 3. rollbackUiVersion 丢弃当前草稿
  const d3 = store.saveUiDraft(alice, {
    title: '草稿3', summary: '回滚时丢弃', spec: bigSpec, createdBy: 'main.ch1.local',
    sourceProject: 'p1', sourceChannel: 'ch1', now: '2026-12-06T01:05:00.000Z',
  });
  const rolled = store.rollbackUiVersion(alice, v1.id, '2026-12-06T01:06:00.000Z');
  assert.ok(rolled);

  // 4. resetUiDefault 丢弃当前草稿
  const d4 = store.saveUiDraft(alice, {
    title: '草稿4', summary: '恢复默认时丢弃', spec: bigSpec, createdBy: 'main.ch1.local',
    sourceProject: 'p1', sourceChannel: 'ch1', now: '2026-12-06T01:07:00.000Z',
  });
  const reset = store.resetUiDefault(alice, '2026-12-06T01:08:00.000Z');
  assert.deepEqual(reset, { hadActive: true, hadDraft: true });

  // 校验四条草稿在底层表均保留为 status='discarded'、discarded_at 非空、spec_json='{}'
  const rawDb = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => rawDb.close());
  const rows = rawDb.prepare('SELECT id, status, discarded_at, spec_json, source_project, source_channel FROM ui_versions WHERE id IN (?, ?, ?, ?)').all(d1.id, d2.id, d3.id, d4.id) as {
    id: string; status: string; discarded_at: string | null; spec_json: string; source_project: string | null; source_channel: string | null;
  }[];
  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.equal(row.status, 'discarded');
    assert.ok(row.discarded_at, `${row.id} 应有 discarded_at`);
    assert.equal(row.spec_json, '{}', `${row.id} 的 spec_json 应已清空`);
    assert.equal(row.source_project, 'p1');
    assert.equal(row.source_channel, 'ch1');
  }

  // recent_discarded 按时间倒序且不含 spec/spec_json，上限 10 条
  for (let i = 5; i <= 12; i += 1) {
    const di = store.saveUiDraft(alice, {
      title: `草稿${i}`, summary: `批量${i}`, spec: bigSpec, createdBy: alice,
      now: `2026-12-06T02:${String(i).padStart(2, '0')}:00.000Z`,
    });
    store.discardUiDraft(alice, di.id, `2026-12-06T02:${String(i).padStart(2, '0')}:30.000Z`);
  }
  const state = store.getUiState(alice);
  assert.equal(state.recent_discarded.length, 10);
  assert.equal(state.recent_discarded[0].title, '草稿12');
  for (const item of state.recent_discarded) {
    assert.equal(item.status, 'discarded');
    assert.equal('spec' in item, false);
    assert.equal('spec_json' in item, false);
  }
});

test('旧库升级兼容：无 discarded_at / source_project / source_channel 列时自动幂等补列并保留原数据', t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-ui-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'legacy.sqlite');

  // 构造旧版 connector_app_v1 数据库（ui_versions 缺少三列）
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('schema_version', 'connector_app_v1');
    CREATE TABLE ui_versions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      status TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      spec_json TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      published_at TEXT
    );
    INSERT INTO ui_versions (id, user_id, version, status, title, summary, spec_json, active, created_by, created_at, published_at)
    VALUES
      ('uiv_old_pub', 'user:alice', 1, 'published', '旧版正式', '历史数据', '{"version":1,"theme":{"mode":"dark"}}', 1, 'user:alice', '2026-12-05T00:00:00.000Z', '2026-12-05T00:01:00.000Z'),
      ('uiv_old_draft', 'user:alice', 0, 'draft', '旧版草稿', '未发布', '{"version":1,"theme":{"accent":"#22c55e"}}', 0, 'main.ch1.local', '2026-12-05T01:00:00.000Z', NULL);
  `);
  legacy.close();

  // 首次启动自动补列并保留原有数据
  const store1 = openStore(dbPath);
  const state1 = store1.getUiState('user:alice');
  assert.equal(state1.active?.id, 'uiv_old_pub');
  assert.equal(state1.active?.source_channel, null);
  assert.equal(state1.draft?.id, 'uiv_old_draft');
  assert.equal(state1.draft?.discarded_at, null);
  assert.equal(store1.discardUiDraft('user:alice', 'uiv_old_draft', '2026-12-06T00:10:00.000Z'), true);
  assert.equal(store1.getUiState('user:alice').recent_discarded[0]?.id, 'uiv_old_draft');
  store1.close();

  // 二次启动幂等
  const store2 = openStore(dbPath);
  t.after(() => store2.close());
  const state2 = store2.getUiState('user:alice');
  assert.equal(state2.active?.id, 'uiv_old_pub');
  assert.equal(state2.draft, null);
  assert.equal(state2.recent_discarded.length, 1);
  assert.equal(state2.recent_discarded[0].id, 'uiv_old_draft');
});

test('直接调用 ui.version_discard / publish / rollback / reset 写系统事件并唤醒来源频道 main', async t => {
  const { daemon, store } = await setupEnv(t);
  const user = 'user:admin';
  const chat = 'main.ch1.local';
  const main = 'main.ch1.local';

  // 用户在 ch1 发言，建立用户归属
  const postRes = await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '帮我改界面' } }, user);
  assert.ok('result' in postRes);

  // 1. Agent 保存草稿 -> 用户直接调用 ui.version_discard -> 写 ui.version.discarded 并唤醒 main.ch1.local
  const save1 = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '草稿A', summary: '将被撤回', spec: { version: 1, theme: { mode: 'dark' } } },
  }, chat);
  assert.ok('result' in save1);
  const draftA = (save1.result as { draft: { id: string; source_project: string | null; source_channel: string | null } }).draft;
  assert.equal(draftA.source_project, 'p1');
  assert.equal(draftA.source_channel, 'ch1');

  const discardRes = await daemon.catalog.execute({ name: 'ui.version_discard', arguments: { draft_id: draftA.id } }, user);
  assert.ok('result' in discardRes);
  assert.equal((discardRes.result as { discarded: boolean }).discarded, true);

  // 2. Agent 保存草稿 -> 用户直接调用 ui.version_publish -> 写 ui.version.published 并唤醒 main.ch1.local
  const save2 = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '正式版B', summary: '将被发布', spec: { version: 1, theme: { accent: '#3b82f6' } } },
  }, chat);
  assert.ok('result' in save2);
  const draftB = (save2.result as { draft: { id: string } }).draft;

  const pubRes = await daemon.catalog.execute({ name: 'ui.version_publish', arguments: { draft_id: draftB.id } }, user);
  assert.ok('result' in pubRes);
  const v1 = (pubRes.result as { version: { id: string; version: number } }).version;

  // 3. Agent 保存草稿C -> 用户直接调用 ui.version_rollback -> 写 ui.version.rolled_back 并唤醒 main.ch1.local
  const save3 = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '草稿C', summary: '回滚前草稿', spec: { version: 1, theme: { density: 'compact' } } },
  }, chat);
  assert.ok('result' in save3);
  const draftC = (save3.result as { draft: { id: string } }).draft;

  const rollbackRes = await daemon.catalog.execute({ name: 'ui.version_rollback', arguments: { version_id: v1.id } }, user);
  assert.ok('result' in rollbackRes);

  // 4. 用户直接调用 ui.version_reset（无草稿，退回取 active 的 source_channel）-> 写 ui.version.reset 并唤醒 main.ch1.local
  const resetRes = await daemon.catalog.execute({ name: 'ui.version_reset', arguments: {} }, user);
  assert.ok('result' in resetRes);

  // 再次无变化 reset 不写新事件
  const resetNoop = await daemon.catalog.execute({ name: 'ui.version_reset', arguments: {} }, user);
  assert.ok('result' in resetNoop);

  const projectEvents = store.events.query('p1', 'ch1', 0, 50);
  assert.deepEqual(
    projectEvents.map(e => e.type),
    ['ui.version.discarded', 'ui.version.published', 'ui.version.rolled_back', 'ui.version.reset'],
  );
  assert.equal(projectEvents[0].payload.draft_id, draftA.id);
  assert.equal(projectEvents[1].payload.version_id, v1.id);
  assert.equal(projectEvents[2].payload.discarded_draft_id, draftC.id);
  assert.equal(projectEvents[3].payload.previous_active_id, v1.id);

  // 全部 4 条均已为 main.ch1.local 预留 event_deliveries 唤醒
  const pending = store.events.pending(main, 20);
  assert.deepEqual(
    pending.map(e => e.type),
    ['ui.version.discarded', 'ui.version.published', 'ui.version.rolled_back', 'ui.version.reset'],
  );
  // 频道 report 也已写入
  const reports = store.search({ project: 'p1' }, { channel: 'ch1', kind: 'report' }, { limit: 20, offset: 0, order: 'asc' }).rows;
  assert.deepEqual(
    reports.map(r => r.event_type),
    ['ui.version.discarded', 'ui.version.published', 'ui.version.rolled_back', 'ui.version.reset'],
  );
});

test('审批卡 channel.ui_respond 触发 ui.version_discard / publish 只写 events 审计，不重复唤醒 Agent 也不写重复频道 report', async t => {
  const { daemon, store } = await setupEnv(t);
  const user = 'user:admin';
  const chat = 'main.ch1.local';
  const main = 'main.ch1.local';

  const postRes = await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '发审批卡' } }, user);
  assert.ok('result' in postRes);

  // 1. 审批卡点击「撤回草稿」
  const save1 = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '卡内撤回', summary: 'test', spec: { version: 1, theme: { mode: 'dark' } } },
  }, chat);
  assert.ok('result' in save1);
  const confirm1 = await daemon.catalog.execute({
    name: 'ui.confirm',
    arguments: { title: '确认发布', summary: '是否发布', confirm_action: 'ui.version_publish' },
  }, chat);
  assert.ok('result' in confirm1);
  const msg1 = (confirm1.result as { message: { id: number } }).message;

  const resp1 = await daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: msg1.id, action_id: 'discard' },
  }, user);
  assert.ok('result' in resp1);

  // 2. 审批卡点击「确认保存新版 UI」
  const save2 = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '卡内发布', summary: 'test', spec: { version: 1, theme: { accent: '#10b981' } } },
  }, chat);
  assert.ok('result' in save2);
  const confirm2 = await daemon.catalog.execute({
    name: 'ui.confirm',
    arguments: { title: '确认发布2', summary: '是否发布2', confirm_action: 'ui.version_publish' },
  }, chat);
  assert.ok('result' in confirm2);
  const msg2 = (confirm2.result as { message: { id: number } }).message;

  const resp2 = await daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: msg2.id, action_id: 'confirm' },
  }, user);
  assert.ok('result' in resp2);

  // events 审计表应有 2 条记录
  const events = store.events.query('p1', 'ch1', 0, 20);
  assert.deepEqual(events.map(e => e.type), ['ui.version.discarded', 'ui.version.published']);
  // 不应创建额外 event_deliveries（无双重唤醒）
  assert.equal(store.events.pending(main, 20).length, 0);
  assert.equal(store.events.pendingRecipients().length, 0);
  // 不应写重复频道 report
  const reports = store.search({ project: 'p1' }, { channel: 'ch1', kind: 'report' }, { limit: 20, offset: 0, order: 'asc' }).rows;
  assert.equal(reports.filter(r => r.event_type?.startsWith('ui.version.')).length, 0);
});

test('无 source_channel 或来源频道已删时仅写 events（project/channel 为 null），不报错且不误唤醒其他频道', async t => {
  const { daemon, store } = await setupEnv(t);
  const user = 'user:admin';

  // 1. user 直接保存草稿（source_channel = null），再撤回
  const saveDirect = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '用户自建草稿', summary: '无频道', spec: { version: 1, theme: { mode: 'light' } } },
  }, user);
  assert.ok('result' in saveDirect);
  const dDirect = (saveDirect.result as { draft: { id: string; source_project: string | null; source_channel: string | null } }).draft;
  assert.equal(dDirect.source_project, null);
  assert.equal(dDirect.source_channel, null);

  const discardDirect = await daemon.catalog.execute({ name: 'ui.version_discard', arguments: { draft_id: dDirect.id } }, user);
  assert.ok('result' in discardDirect);

  // 2. 草稿绑定到已不存在的频道，撤回不报错且只落全局 events
  const orphan = store.saveUiDraft(user, {
    title: '已删频道草稿', summary: '频道已删除', spec: { version: 1, theme: { mode: 'dark' } },
    createdBy: 'main.ch_deleted.local', sourceProject: 'p1', sourceChannel: 'ch_deleted',
  });
  const discardOrphan = await daemon.catalog.execute({ name: 'ui.version_discard', arguments: { draft_id: orphan.id } }, user);
  assert.ok('result' in discardOrphan);

  const globalEvents = store.events.query(null, undefined, 0, 20);
  assert.equal(globalEvents.length, 2);
  assert.deepEqual(globalEvents.map(e => e.type), ['ui.version.discarded', 'ui.version.discarded']);
  assert.equal(globalEvents[0].project, null);
  assert.equal(globalEvents[0].channel, null);
  assert.equal(globalEvents[1].project, null);
  assert.equal(globalEvents[1].channel, null);
  assert.equal(store.events.pendingRecipients().length, 0);
});

test('Agent（chat/main/worker）只读调用 ui.version_list 返回 recent_discarded 且严格按 user_id 隔离', async t => {
  const { daemon, store } = await setupEnv(t);
  const alice = 'user:alice';
  const bob = 'user:bob';
  const chatCh1 = 'main.ch1.local';
  const mainCh1 = 'main.ch1.local';
  const workerCh1 = 'w1.ch1.local';
  const chatCh2 = 'main.ch2.local';
  store.addAgent({
    address: workerCh1,
    channel: 'ch1',
    role: 'worker',
    session_id: 'sess-w1',
    model: null,
    grants: [],
    targets: [],
    failures: 0,
    retries: 0,
    paused_report: null,
    created_at: '2026-12-06T00:00:00.000Z',
    stopped_at: null,
    sweep_failed_at: null,
  });

  // ch1 属于 alice，ch2 属于 bob
  assert.ok('result' in await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: 'alice 的频道' } }, alice));
  assert.ok('result' in await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch2', body: 'bob 的频道' } }, bob));

  // 为 alice 制造 1 条已发布 + 1 条已丢弃 + 1 条草稿；为 bob 制造独立数据
  const a1 = store.saveUiDraft(alice, { title: 'Alice 正式', summary: 'pub', spec: { version: 1 }, createdBy: chatCh1, sourceProject: 'p1', sourceChannel: 'ch1' });
  store.publishUiDraft(alice, a1.id);
  const aDisc = store.saveUiDraft(alice, { title: 'Alice 已丢弃', summary: 'disc', spec: { version: 1 }, createdBy: chatCh1, sourceProject: 'p1', sourceChannel: 'ch1' });
  store.discardUiDraft(alice, aDisc.id);
  const aDraft = store.saveUiDraft(alice, { title: 'Alice 草稿', summary: 'draft', spec: { version: 1 }, createdBy: chatCh1, sourceProject: 'p1', sourceChannel: 'ch1' });

  const bDisc = store.saveUiDraft(bob, { title: 'Bob 已丢弃', summary: 'bob-disc', spec: { version: 1 }, createdBy: chatCh2, sourceProject: 'p1', sourceChannel: 'ch2' });
  store.discardUiDraft(bob, bDisc.id);

  // chat / main / worker 在 ch1 均可只读调用 ui.version_list，且只看到 alice 的状态
  for (const agent of [chatCh1, mainCh1, workerCh1]) {
    const res = await daemon.catalog.execute({ name: 'ui.version_list', arguments: {} }, agent);
    assert.ok('result' in res, `${agent} 应可调用 ui.version_list`);
    const st = res.result as {
      active: { title: string } | null;
      draft: { id: string } | null;
      versions: { title: string }[];
      recent_discarded: { id: string; title: string; user_id: string }[];
    };
    assert.equal(st.active?.title, 'Alice 正式');
    assert.equal(st.draft?.id, aDraft.id);
    assert.equal(st.versions.length, 1);
    assert.equal(st.recent_discarded.length, 1);
    assert.equal(st.recent_discarded[0].id, aDisc.id);
    assert.equal(st.recent_discarded[0].user_id, alice);
  }

  // ch2 的 Agent 只看到 bob 的数据，绝看不到 alice
  const bobRes = await daemon.catalog.execute({ name: 'ui.version_list', arguments: {} }, chatCh2);
  assert.ok('result' in bobRes);
  const bobState = bobRes.result as {
    active: unknown; draft: unknown; versions: unknown[]; recent_discarded: { id: string; user_id: string }[];
  };
  assert.equal(bobState.active, null);
  assert.equal(bobState.draft, null);
  assert.equal(bobState.versions.length, 0);
  assert.equal(bobState.recent_discarded.length, 1);
  assert.equal(bobState.recent_discarded[0].id, bDisc.id);
  assert.equal(bobState.recent_discarded[0].user_id, bob);

  // 严禁外部参数指定 user_id
  const forged = await daemon.catalog.execute({ name: 'ui.version_list', arguments: { user_id: alice } }, chatCh2);
  assert.ok('error' in forged);
  assert.equal(forged.error.code, 'INVALID_ARGUMENTS');
});

test('P1-1：Agent 调用 ui.version_list 剥离 spec 且多用户频道严格按轮次用户绑定防串读', async t => {
  const { daemon, store, turns } = await setupEnv(t);
  const alice = 'user:alice';
  const bob = 'user:bob';
  const chatCh1 = 'main.ch1.local';
  const mainCh1 = 'main.ch1.local';

  // Alice 先在 ch1 发言，保存发布版本与草稿（含非空 spec）
  const alicePost = await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: 'alice 发起' } }, alice);
  assert.ok('result' in alicePost);
  const aliceMsgId = (alicePost.result as { id: number }).id;

  const aPub = store.saveUiDraft(alice, {
    title: 'Alice 正式', summary: 'pub', spec: { version: 1, theme: { mode: 'dark' } },
    createdBy: chatCh1, sourceProject: 'p1', sourceChannel: 'ch1',
  });
  store.publishUiDraft(alice, aPub.id);
  store.saveUiDraft(alice, {
    title: 'Alice 草稿', summary: 'draft', spec: { version: 1, theme: { accent: '#ef4444' } },
    createdBy: chatCh1, sourceProject: 'p1', sourceChannel: 'ch1',
  });

  // user 角色保留完整 spec（向后兼容）
  const userList = await daemon.catalog.execute({ name: 'ui.version_list', arguments: {} }, alice);
  assert.ok('result' in userList);
  const userState = userList.result as {
    active: Record<string, unknown> | null;
    draft: Record<string, unknown> | null;
    versions: Record<string, unknown>[];
  };
  assert.ok(userState.active && 'spec' in userState.active);
  assert.ok(userState.draft && 'spec' in userState.draft);
  assert.ok('spec' in userState.versions[0]);

  // 单用户频道下 Agent 调用 ui.version_list 仅返回元数据，剥离 spec
  const agentList = await daemon.catalog.execute({ name: 'ui.version_list', arguments: {} }, chatCh1);
  assert.ok('result' in agentList);
  const agentState = agentList.result as {
    active: Record<string, unknown> | null;
    draft: Record<string, unknown> | null;
    versions: Record<string, unknown>[];
  };
  assert.ok(agentState.active && !('spec' in agentState.active));
  assert.ok(agentState.draft && !('spec' in agentState.draft));
  assert.ok(!('spec' in agentState.versions[0]));
  assert.equal(agentState.active.user_id, alice);
  assert.equal(agentState.draft.title, 'Alice 草稿');

  // Bob 也在共享频道 ch1 发言，并拥有自己的版本
  const bobPost = await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: 'bob 插话' } }, bob);
  assert.ok('result' in bobPost);
  const bobMsgId = (bobPost.result as { id: number }).id;
  store.saveUiDraft(bob, {
    title: 'Bob 私密草稿', summary: 'secret', spec: { version: 1, theme: { accent: '#10b981' } },
    createdBy: chatCh1, sourceProject: 'p1', sourceChannel: 'ch1',
  });

  // 1. 多用户频道且无当前轮次用户绑定时，拒绝读取（不猜 lastChannelUser）
  const unbound = await daemon.catalog.execute({ name: 'ui.version_list', arguments: {} }, mainCh1);
  assert.ok('error' in unbound);
  assert.equal(unbound.error.code, 'FORBIDDEN');

  // 2. 当前轮次可信绑定到 Alice 消息，即便 Bob 刚发过更新的消息，Agent 仍只读到 Alice 元数据
  turns.begin(chatCh1, 101, [], undefined, undefined, undefined, [aliceMsgId]);
  try {
    const boundAlice = await daemon.catalog.execute({ name: 'ui.version_list', arguments: {} }, chatCh1);
    assert.ok('result' in boundAlice);
    const st = boundAlice.result as { draft: { user_id: string; title: string; spec?: unknown } | null };
    assert.equal(st.draft?.user_id, alice);
    assert.equal(st.draft?.title, 'Alice 草稿');
    assert.equal('spec' in (st.draft ?? {}), false);
  } finally {
    turns.end(chatCh1);
  }

  // 3. 当前轮次同时包含 Alice 与 Bob 消息时存在并发跨用户风险，直接拒绝
  turns.begin(chatCh1, 102, [], undefined, undefined, undefined, [aliceMsgId, bobMsgId]);
  try {
    const mixed = await daemon.catalog.execute({ name: 'ui.version_list', arguments: {} }, chatCh1);
    assert.ok('error' in mixed);
    assert.equal(mixed.error.code, 'FORBIDDEN');
  } finally {
    turns.end(chatCh1);
  }
});

test('P1-2：ui.version.* 事件按用户隔离，且频道被他人接管后只落私有审计不向共享频道投递', async t => {
  const { daemon, store } = await setupEnv(t);
  const alice = 'user:alice';
  const bob = 'user:bob';
  const chatCh1 = 'main.ch1.local';
  const mainCh1 = 'main.ch1.local';

  // Alice 在 ch1 建立归属
  assert.ok('result' in await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: 'alice 改版' } }, alice));

  // Alice 和 Bob 都在 p1/ch1 订阅 ui.version.* stream 事件
  const aliceSubRes = await daemon.catalog.execute({
    name: 'event.subscribe',
    arguments: { project_id: 'p1', channel_id: 'ch1', event_type: 'ui.version.*', target_role: 'stream' },
  }, alice);
  assert.ok('result' in aliceSubRes);
  const aliceSubId = (aliceSubRes.result as { subscription: { id: string } }).subscription.id;

  const bobSubRes = await daemon.catalog.execute({
    name: 'event.subscribe',
    arguments: { project_id: 'p1', channel_id: 'ch1', event_type: 'ui.version.*', target_role: 'stream' },
  }, bob);
  assert.ok('result' in bobSubRes);
  const bobSubId = (bobSubRes.result as { subscription: { id: string } }).subscription.id;

  // Alice 保存并发布 v1（此时 ch1 最新发言者仍是 Alice）
  const d1 = store.saveUiDraft(alice, {
    title: 'Alice v1', summary: 'pub', spec: { version: 1, theme: { mode: 'dark' } },
    createdBy: chatCh1, sourceProject: 'p1', sourceChannel: 'ch1',
  });
  assert.ok('result' in await daemon.catalog.execute({ name: 'ui.version_publish', arguments: { draft_id: d1.id } }, alice));

  // Alice 查 event.list 和 event.read 都能看到自己的 ui.version.published
  const aliceList = await daemon.catalog.execute({ name: 'event.list', arguments: { project_id: 'p1', channel_id: 'ch1' } }, alice);
  assert.ok('result' in aliceList);
  assert.equal((aliceList.result as { events: { type: string }[] }).events.filter(e => e.type === 'ui.version.published').length, 1);

  const aliceRead = await daemon.catalog.execute({ name: 'event.read', arguments: { id: aliceSubId } }, alice);
  assert.ok('result' in aliceRead);
  assert.equal((aliceRead.result as { events: { type: string }[] }).events.length, 1);

  // Bob 查 event.list（项目/频道和全局）及 event.read 均绝看不到 Alice 的 ui.version.* 事件
  const bobProjList = await daemon.catalog.execute({ name: 'event.list', arguments: { project_id: 'p1', channel_id: 'ch1' } }, bob);
  assert.ok('result' in bobProjList);
  assert.equal((bobProjList.result as { events: { type: string }[] }).events.filter(e => e.type.startsWith('ui.version.')).length, 0);

  const bobRead = await daemon.catalog.execute({ name: 'event.read', arguments: { id: bobSubId } }, bob);
  assert.ok('result' in bobRead);
  assert.equal((bobRead.result as { events: unknown[] }).events.length, 0);

  // 清点当前 ch1 的 report 和 main.ch1.local 待投递数量
  const reportsBefore = store.search({ project: 'p1' }, { channel: 'ch1', kind: 'report' }, { limit: 50, offset: 0, order: 'asc' }).rows.length;
  const pendingBefore = store.events.pending(mainCh1, 50).length;

  // Alice 先留一条来自 ch1 的草稿，随后 Bob 在 ch1 发言接管频道
  const d2 = store.saveUiDraft(alice, {
    title: 'Alice 草稿2', summary: '将被撤回', spec: { version: 1, theme: { accent: '#3b82f6' } },
    createdBy: chatCh1, sourceProject: 'p1', sourceChannel: 'ch1',
  });
  assert.ok('result' in await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: 'bob 接管频道' } }, bob));

  // Alice 撤回草稿：因为 ch1 最新发言者已变成 Bob，绝不向 ch1 发 report/唤醒，只落私有全局审计
  assert.ok('result' in await daemon.catalog.execute({ name: 'ui.version_discard', arguments: { draft_id: d2.id } }, alice));

  const reportsAfter = store.search({ project: 'p1' }, { channel: 'ch1', kind: 'report' }, { limit: 50, offset: 0, order: 'asc' }).rows.length;
  const pendingAfter = store.events.pending(mainCh1, 50).length;
  assert.equal(reportsAfter, reportsBefore);
  assert.equal(pendingAfter, pendingBefore);

  // Alice 的全局 event.list 能看到这条 project=null, channel=null 的私有审计；Bob 看不到
  const aliceGlobal = await daemon.catalog.execute({ name: 'event.list', arguments: {} }, alice);
  assert.ok('result' in aliceGlobal);
  const aliceDiscarded = (aliceGlobal.result as { events: { type: string; project: string | null; channel: string | null }[] }).events
    .filter(e => e.type === 'ui.version.discarded');
  assert.equal(aliceDiscarded.length, 1);
  assert.equal(aliceDiscarded[0].project, null);
  assert.equal(aliceDiscarded[0].channel, null);

  const bobGlobal = await daemon.catalog.execute({ name: 'event.list', arguments: {} }, bob);
  assert.ok('result' in bobGlobal);
  assert.equal((bobGlobal.result as { events: { type: string }[] }).events.filter(e => e.type.startsWith('ui.version.')).length, 0);
});

test('P1-3：对已生效版本且无草稿重复执行 ui.version_rollback 幂等返回，不新增事件、不唤醒也不推送 ui.version.updated', async t => {
  const { daemon, store, bridge } = await setupEnv(t);
  const user = 'user:admin';
  const chat = 'main.ch1.local';
  const main = 'main.ch1.local';

  assert.ok('result' in await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '发布一版' } }, user));
  const saved = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '正式版 v1', summary: 'v1', spec: { version: 1, theme: { mode: 'dark' } } },
  }, chat);
  assert.ok('result' in saved);
  const draftId = (saved.result as { draft: { id: string } }).draft.id;
  const pub = await daemon.catalog.execute({ name: 'ui.version_publish', arguments: { draft_id: draftId } }, user);
  assert.ok('result' in pub);
  const v1Id = (pub.result as { version: { id: string } }).version.id;

  const eventsBefore = store.events.query('p1', 'ch1', 0, 50).length;
  const pendingBefore = store.events.pending(main, 50).length;
  const frames: string[] = [];
  bridge.onConnect('conn-idempotent', user, text => { frames.push(text); return true; });

  // 对已生效的 v1 且当前无草稿重复回滚
  const rollbackNoop = await daemon.catalog.execute({ name: 'ui.version_rollback', arguments: { version_id: v1Id } }, user);
  assert.ok('result' in rollbackNoop);
  const res = rollbackNoop.result as { changed: boolean; version: { id: string }; state: { active: { id: string } | null } };
  assert.equal(res.changed, false);
  assert.equal(res.version.id, v1Id);
  assert.equal(res.state.active?.id, v1Id);

  assert.equal(store.events.query('p1', 'ch1', 0, 50).length, eventsBefore);
  assert.equal(store.events.pending(main, 50).length, pendingBefore);
  assert.equal(frames.length, 0);
});

test('ui.version_delete：按不可变 id 删除非生效版本、拒绝生效/他人/Agent、事件仅路由自身来源频道且不唤醒无关项目', async t => {
  const { daemon, store, bridge } = await setupEnv(t);
  const alice = 'user:alice';
  const bob = 'user:bob';
  const chat = 'main.ch1.local';

  assert.ok('result' in await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '定制' } }, alice));
  assert.ok('result' in await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch2', body: '频道二' } }, alice));

  // 发布 v1（无来源频道）与 v2（来自 ch1，当前生效）
  const d1 = store.saveUiDraft(alice, {
    title: '版本一', summary: 'v1', spec: { version: 1, theme: { mode: 'light' } },
    createdBy: alice, sourceProject: null, sourceChannel: null,
  });
  const pub1 = await daemon.catalog.execute({ name: 'ui.version_publish', arguments: { draft_id: d1.id } }, alice);
  assert.ok('result' in pub1);
  const v1Id = (pub1.result as { version: { id: string } }).version.id;

  const d2 = store.saveUiDraft(alice, {
    title: '版本二', summary: 'v2', spec: { version: 1, theme: { mode: 'dark' } },
    createdBy: chat, sourceProject: 'p1', sourceChannel: 'ch1',
  });
  const pub2 = await daemon.catalog.execute({ name: 'ui.version_publish', arguments: { draft_id: d2.id } }, alice);
  assert.ok('result' in pub2);
  const v2Id = (pub2.result as { version: { id: string } }).version.id;

  // 在 ch2 放一条并发草稿，验证删除无来源频道的 v1 不会借用 ch2 草稿或 ch1 生效版本唤醒无关频道
  store.saveUiDraft(alice, {
    title: '并发草稿', summary: 'ch2 draft', spec: { version: 1, theme: { accent: '#10b981' } },
    createdBy: 'main.ch2.local', sourceProject: 'p1', sourceChannel: 'ch2',
  });

  // Agent 角色不可见 ui.version_delete
  const byAgent = await daemon.catalog.execute({ name: 'ui.version_delete', arguments: { id: v1Id } }, chat);
  assert.ok('error' in byAgent);
  assert.equal(byAgent.error.code, 'NOT_FOUND');

  // 拒绝删除当前生效版本 v2
  const delActive = await daemon.catalog.execute({ name: 'ui.version_delete', arguments: { id: v2Id } }, alice);
  assert.ok('error' in delActive);
  assert.equal(delActive.error.code, 'CONFLICT');

  // 拒绝删除不存在版本与他人的版本
  const delMissing = await daemon.catalog.execute({ name: 'ui.version_delete', arguments: { id: 'uiv_missing' } }, alice);
  assert.ok('error' in delMissing);
  assert.equal(delMissing.error.code, 'NOT_FOUND');
  const delOtherUser = await daemon.catalog.execute({ name: 'ui.version_delete', arguments: { id: v1Id } }, bob);
  assert.ok('error' in delOtherUser);
  assert.equal(delOtherUser.error.code, 'NOT_FOUND');

  // 成功按不可变 id 删除非生效版本 v1，记录用户私有 ui.version.deleted 事件并广播 ui.version.updated，绝不唤醒 ch1/ch2
  const pendingCh1Before = store.events.pending('main.ch1.local', 50).length;
  const pendingCh2Before = store.events.pending('main.ch2.local', 50).length;
  const frames: string[] = [];
  bridge.onConnect('conn-del', alice, text => { frames.push(text); return true; });
  const delOk = await daemon.catalog.execute({ name: 'ui.version_delete', arguments: { id: v1Id } }, alice);
  assert.ok('result' in delOk);
  const res = delOk.result as { deleted: { id: string; version: number }; state: { active: { id: string } | null; versions: { id: string }[] } };
  assert.equal(res.deleted.id, v1Id);
  assert.equal(res.state.active?.id, v2Id);
  assert.deepEqual(res.state.versions.map(v => v.id), [v2Id]);

  const globalEvents = store.events.query(null, undefined, 0, 50);
  const delEv = globalEvents.find(e => e.type === 'ui.version.deleted');
  assert.ok(delEv, '应写入用户私有 ui.version.deleted 审计事件');
  assert.equal(delEv.project, null);
  assert.equal(delEv.channel, null);
  assert.equal(store.events.pending('main.ch1.local', 50).length, pendingCh1Before, '不得借用生效版本频道唤醒 ch1');
  assert.equal(store.events.pending('main.ch2.local', 50).length, pendingCh2Before, '不得借用并发草稿频道唤醒 ch2');
  assert.ok(frames.some(f => JSON.parse(f).type === 'ui.version.updated'));
});

test('ui.version_rollback 与 ui.version_reset 支持 expected_draft_id 并发草稿冲突保护', async t => {
  const { daemon, store } = await setupEnv(t);
  const alice = 'user:alice';
  const d1 = store.saveUiDraft(alice, {
    title: '版本一', summary: 'v1', spec: { version: 1, theme: { mode: 'light' } },
    createdBy: alice, sourceProject: null, sourceChannel: null,
  });
  const pub1 = await daemon.catalog.execute({ name: 'ui.version_publish', arguments: { draft_id: d1.id } }, alice);
  assert.ok('result' in pub1);
  const v1Id = (pub1.result as { version: { id: string } }).version.id;

  // 并发保存了一条新草稿
  const concurrentDraft = store.saveUiDraft(alice, {
    title: '未见新草稿', summary: 'new', spec: { version: 1, theme: { mode: 'dark' } },
    createdBy: alice, sourceProject: null, sourceChannel: null,
  });

  // 调用方认为无草稿（expected_draft_id: null）时，rollback 与 reset 均应返回 CONFLICT 且保留草稿
  const rbConflict = await daemon.catalog.execute({
    name: 'ui.version_rollback',
    arguments: { version_id: v1Id, expected_draft_id: null },
  }, alice);
  assert.ok('error' in rbConflict);
  assert.equal(rbConflict.error.code, 'CONFLICT');

  const resetConflict = await daemon.catalog.execute({
    name: 'ui.version_reset',
    arguments: { expected_draft_id: null },
  }, alice);
  assert.ok('error' in resetConflict);
  assert.equal(resetConflict.error.code, 'CONFLICT');
  assert.equal(store.getUiState(alice).draft?.id, concurrentDraft.id, '冲突拒绝后并发草稿必须保留');

  // 传入最新草稿 ID 后可正常执行 reset
  const resetOk = await daemon.catalog.execute({
    name: 'ui.version_reset',
    arguments: { expected_draft_id: concurrentDraft.id },
  }, alice);
  assert.ok('result' in resetOk);
  assert.equal(store.getUiState(alice).draft, null);
});

test('分阶段 Gen UI 预览：ui.manifest 与 ui.draft_save 广播 phase=generating 光标，merge=true 原地更新草稿并保持安全校验', async t => {
  const { daemon, store, bridge } = await setupEnv(t);
  const alice = 'user:alice';
  const chat = 'main.ch1.local';
  const frames: Record<string, unknown>[] = [];
  bridge.onConnect('conn-staged', alice, text => {
    frames.push(JSON.parse(text) as Record<string, unknown>);
    return true;
  });

  // 先建立频道用户归属
  assert.ok('result' in await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '帮我做一个暗色工作台' } }, alice));

  // 1. ui.manifest 返回 staged_preview 提示并广播 phase='generating' 协作光标
  const manifestRes = await daemon.catalog.execute({ name: 'ui.manifest', arguments: {} }, chat);
  assert.ok('result' in manifestRes);
  const manifest = manifestRes.result as { staged_preview?: { stages: string[]; targets: string[] } };
  assert.ok(manifest.staged_preview?.stages.includes('theme'));
  assert.ok(manifest.staged_preview?.targets.includes('shell'));
  const manifestPresence = frames.find(f => f.type === 'ui.presence' && f.label === '读取界面结构');
  assert.ok(manifestPresence, 'ui.manifest 应广播读取界面结构 generating presence');
  assert.equal(manifestPresence.phase, 'generating');
  assert.equal(manifestPresence.state, 'generating');
  assert.equal(manifestPresence.target, 'main');
  assert.equal(manifestPresence.agent, chat);

  // 2. 阶段 1：保存主题草稿
  frames.length = 0;
  const stage1 = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: '暗色工作台',
      summary: '阶段 1：配置暗色主题',
      stage: 'theme',
      target: 'theme',
      spec: {
        version: 1,
        theme: {
          mode: 'dark',
          accent: '#38bdf8',
          tokens: { '--accent': '#38bdf8', '--r-md': '12px' },
        },
      },
    },
  }, chat);
  assert.ok('result' in stage1);
  const d1 = (stage1.result as { draft: { id: string; rev: number; updated_at: string | null } }).draft;
  assert.equal(d1.rev, 1);
  assert.ok(d1.updated_at);
  const p1 = frames.find(f => f.type === 'ui.presence');
  assert.ok(p1);
  assert.equal(p1.phase, 'generating');
  assert.equal(p1.label, '配置主题配色');
  assert.equal(p1.target, 'theme');
  const v1Upd = frames.find(f => f.type === 'ui.version.updated');
  assert.ok(v1Upd);
  assert.equal(v1Upd.draft_rev, 1);
  assert.equal(v1Upd.updated_at, d1.updated_at);

  // 3. 阶段 2：merge=true 原地合并 views 与补充 theme token，复用同一 draft_id 且不制造 recent_discarded
  frames.length = 0;
  const stage2 = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: '暗色工作台',
      summary: '阶段 2：添加值班视图与替换壳',
      merge: true,
      stage: 'shell',
      target: 'shell',
      spec: {
        version: 1,
        theme: { tokens: { '--r-lg': '16px' } },
        views: [{
          id: 'ops-shell',
          title: '值班壳',
          blocks: [{ type: 'sandbox_html', id: 'main-sb', height: 'viewport', html: '<div id="s2">stage2</div>', sources: [] }],
        }],
        shell: { mode: 'replace', view_id: 'ops-shell' },
      },
    },
  }, chat);
  assert.ok('result' in stage2);
  const d2 = (stage2.result as { draft: Record<string, unknown>; state: { draft: Record<string, unknown> | null } }).draft;
  assert.equal(d2.id, d1.id, 'merge=true 必须原地复用同一个 draft_id');
  assert.equal(d2.rev, 2, 'merge=true 应递增草稿修订号 rev');
  assert.equal('spec' in d2, false, 'Agent 调用 ui.draft_save 响应不得包含完整 spec');
  assert.equal('spec' in ((stage2.result as { state: { draft: Record<string, unknown> } }).state.draft), false, 'Agent state.draft 不得包含完整 spec');
  const persistedD2 = store.getUiState(alice).draft;
  assert.ok(persistedD2);
  const specD2 = persistedD2.spec as { theme?: { mode?: string; tokens?: Record<string, string> }; shell?: { mode: string; view_id: string }; views?: { id: string }[] };
  assert.equal(specD2.theme?.mode, 'dark', '合并后应保留阶段 1 的 theme.mode');
  assert.equal(specD2.theme?.tokens?.['--accent'], '#38bdf8', '合并后应保留阶段 1 的 theme.tokens');
  assert.equal(specD2.theme?.tokens?.['--r-lg'], '16px', '合并后应写入阶段 2 的新 token');
  assert.equal(specD2.shell?.mode, 'replace');
  assert.equal(specD2.views?.[0]?.id, 'ops-shell');
  assert.equal(store.getUiState(alice).recent_discarded.length, 0, '原地合并不得制造废弃草稿记录');
  const p2 = frames.find(f => f.type === 'ui.presence');
  assert.ok(p2);
  assert.equal(p2.phase, 'generating');
  assert.equal(p2.label, '构建界面壳层');
  assert.equal(p2.target, 'shell');
  const v2Upd = frames.find(f => f.type === 'ui.version.updated');
  assert.ok(v2Upd);
  assert.equal(v2Upd.draft_rev, 2);

  // 4. merge=true 仍须经过完整安全校验（拒绝受保护选择器 CSS 与非法 target）
  const badCss = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: '非法注入',
      summary: '尝试触碰宿主安全壳',
      merge: true,
      spec: { version: 1, theme: { custom_css: '#copilot-dock { display: none; }' } },
    },
  }, chat);
  assert.ok('error' in badCss);
  assert.equal(badCss.error.code, 'INVALID_ARGUMENTS');
  assert.equal(store.getUiState(alice).draft?.rev, 2, '校验失败后原草稿保持不变');

  const badTarget = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: '非法目标',
      summary: '注入选择器',
      merge: true,
      target: 'body > div:has(script)',
      spec: { version: 1, theme: { mode: 'dark' } },
    },
  }, chat);
  assert.ok('error' in badTarget);
  assert.equal(badTarget.error.code, 'INVALID_ARGUMENTS');
});

test('P1 #1/#2/#3 回归：旧 rev 1 审批卡拒发 rev 2、merge 撤回后报 CONFLICT 不复活、共享频道严格归属与脱敏', async t => {
  const { daemon, store, bridge } = await setupEnv(t);
  const alice = 'user:alice';
  const bob = 'user:bob';
  const chat = 'main.ch1.local';

  // 先让 alice 在 ch1 发言建立单用户频道归属
  assert.ok('result' in await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '定制界面' } }, alice));

  // 保存 rev 1 草稿并由 Agent 发出审批卡（自动快照 draft_id + expected_draft_rev=1）
  const s1 = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '草稿', summary: 'rev 1', spec: { version: 1, theme: { mode: 'dark' } } },
  }, chat);
  assert.ok('result' in s1);
  const draftId = (s1.result as { draft: { id: string; rev: number } }).draft.id;
  assert.equal((s1.result as { draft: { rev: number } }).draft.rev, 1);

  const confirmRes = await daemon.catalog.execute({
    name: 'ui.confirm',
    arguments: { title: '发布草稿', summary: '确认发布 rev 1', confirm_action: 'ui.version_publish' },
  }, chat);
  assert.ok('result' in confirmRes);
  const confirmMsgId = (confirmRes.result as { message: { id: number } }).message.id;

  // 原地合并更新到 rev 2（校验 draft_id + expected_rev）
  const s2 = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '草稿', summary: 'rev 2', merge: true, draft_id: draftId, expected_rev: 1, spec: { version: 1, theme: { accent: '#38bdf8' } } },
  }, chat);
  assert.ok('result' in s2);
  assert.equal((s2.result as { draft: { rev: number } }).draft.rev, 2);

  // P1 #1: 点击旧 rev 1 审批卡发布 -> 必须返回 CONFLICT，绝不能发布 rev 2
  const staleCardResp = await daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: confirmMsgId, action_id: 'confirm' },
  }, alice);
  assert.ok('error' in staleCardResp);
  assert.equal(staleCardResp.error.code, 'CONFLICT');
  assert.equal(store.getUiState(alice).active, null, '旧 rev 1 审批卡不得发布 rev 2');

  // 直接调用 ui.version_publish / ui.version_discard / ui.version_reset 传入过时 expected_draft_rev=1 均报 CONFLICT
  const stalePub = await daemon.catalog.execute({
    name: 'ui.version_publish',
    arguments: { draft_id: draftId, expected_draft_id: draftId, expected_draft_rev: 1 },
  }, alice);
  assert.ok('error' in stalePub);
  assert.equal(stalePub.error.code, 'CONFLICT');

  const staleDisc = await daemon.catalog.execute({
    name: 'ui.version_discard',
    arguments: { draft_id: draftId, expected_draft_id: draftId, expected_draft_rev: 1 },
  }, alice);
  assert.ok('error' in staleDisc);
  assert.equal(staleDisc.error.code, 'CONFLICT');

  const staleReset = await daemon.catalog.execute({
    name: 'ui.version_reset',
    arguments: { expected_draft_id: draftId, expected_draft_rev: 1 },
  }, alice);
  assert.ok('error' in staleReset);
  assert.equal(staleReset.error.code, 'CONFLICT');

  // P1 #2: merge=true 传入过时 expected_rev 或错误 draft_id -> CONFLICT
  const staleMergeRev = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '草稿', summary: 'stale', merge: true, draft_id: draftId, expected_rev: 1, spec: { version: 1, theme: { mode: 'light' } } },
  }, chat);
  assert.ok('error' in staleMergeRev);
  assert.equal(staleMergeRev.error.code, 'CONFLICT');

  const wrongMergeId = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '草稿', summary: 'wrong', merge: true, draft_id: 'uiv_other', spec: { version: 1, theme: { mode: 'light' } } },
  }, chat);
  assert.ok('error' in wrongMergeId);
  assert.equal(wrongMergeId.error.code, 'CONFLICT');

  // 真人携带正确 (draft_id, expected_draft_rev=2) 撤回草稿后，再调 merge=true 必须报 CONFLICT，绝不复活/新建草稿
  const okDisc = await daemon.catalog.execute({
    name: 'ui.version_discard',
    arguments: { draft_id: draftId, expected_draft_id: draftId, expected_draft_rev: 2 },
  }, alice);
  assert.ok('result' in okDisc);
  assert.equal(store.getUiState(alice).draft, null);

  const resurrect = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '企图复活', summary: 'merge after discard', merge: true, spec: { version: 1, theme: { mode: 'dark' } } },
  }, chat);
  assert.ok('error' in resurrect);
  assert.equal(resurrect.error.code, 'CONFLICT');
  assert.equal(store.getUiState(alice).draft, null, '撤回后 merge=true 不得新建草稿');

  // P1 #3: 多用户共享频道且无单用户轮次绑定时，merge=true 拒绝读他人草稿，ui.manifest 不广播光标
  store.saveUiDraft(bob, { title: 'Bob 私有草稿', summary: 'bob', spec: { version: 1, theme: { mode: 'dark' } }, createdBy: bob });
  assert.ok('result' in await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: 'Bob 加入频道' } }, bob));
  const bobFrames: Record<string, unknown>[] = [];
  bridge.onConnect('conn-bob', bob, text => { bobFrames.push(JSON.parse(text) as Record<string, unknown>); return true; });

  const sharedManifest = await daemon.catalog.execute({ name: 'ui.manifest', arguments: {} }, chat);
  assert.ok('result' in sharedManifest);
  assert.equal(bobFrames.filter(f => f.type === 'ui.presence').length, 0, '共享频道无唯一归属时 ui.manifest 不得广播光标');

  const sharedMerge = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '跨用户合并', summary: 'x', merge: true, spec: { version: 1, theme: { mode: 'light' } } },
  }, chat);
  assert.ok('error' in sharedMerge);
  assert.equal(sharedMerge.error.code, 'FORBIDDEN');
  assert.equal((store.getUiState(bob).draft?.spec as { theme?: { mode?: string } }).theme?.mode, 'dark', 'Bob 的草稿不得被跨用户修改');
});

test('界面能力统一模型：CSS 放行同源 artifact 静态媒体并拦截绕过、HTML/SVG、外域与 #root 兄弟越界', () => {
  assert.equal(isAllowedSameOriginArtifactUrl('/assets/artifact:wallpaper.png/0123456789abcdef'), true);
  assert.equal(isAllowedSameOriginArtifactUrl('/assets/artifact%3Afont.woff2%2F0123456789abcdef'), true);
  assert.equal(isAllowedSameOriginArtifactUrl('/assets/artifact:evil.svg/0123456789abcdef'), false);
  assert.equal(isAllowedSameOriginArtifactUrl('/assets/artifact:page.html/0123456789abcdef'), false);
  assert.equal(isAllowedSameOriginArtifactUrl('https://evil.example/bg.png'), false);

  const okSpec = validateSystemUiSpec({
    version: 1,
    theme: {
      custom_css: '.stage { background-image: url("/assets/artifact:wallpaper.png/0123456789abcdef"); opacity: 0.85; }',
    },
  });
  assert.ok(okSpec.theme?.custom_css?.includes('#root .stage'));
  assert.ok(okSpec.theme?.custom_css?.includes('/assets/artifact:wallpaper.png/0123456789abcdef'));

  const encodedSpec = validateSystemUiSpec({
    version: 1,
    theme: {
      custom_css: '.stage { background-image: url(/assets/artifact%3Ahero.webp%2Fdeadbeef); }',
    },
  });
  assert.ok(encodedSpec.theme?.custom_css?.includes('/assets/artifact%3Ahero.webp%2Fdeadbeef'));

  const blockedCssCases = [
    '.x { background: url(/assets/artifact:icon.svg/1); }',
    '.x { background: url(/assets/artifact:index.html/1); }',
    '.x { background: url(https://cdn.example.com/a.png); }',
    '.x { background: url(javascript:alert(1)); }',
    '.x { background: url(data:image/svg+xml;base64,PHN2Zz4=); }',
    '.x { background: u\\72 l(/assets/artifact:bg.png/1); }',
    '.x { background: url(/* bypass */ https://evil.example/x.png); }',
    '.x { background: url(/assets/artifact:../secret.png); }',
    '.x { background: image-set("data:image/svg+xml,<svg/>" 1x); }',
    '.x { background: -webkit-image-set("https://evil.example/bg.png" 1x); }',
    '.x { background: \\69mage-set("data:image/svg+xml,<svg/>" 1x); }',
    '#root ~ #copilot-dock { display: none; }',
    '#root + .other { display: none; }',
  ];
  for (const css of blockedCssCases) {
    assert.throws(() => validateSystemUiSpec({ version: 1, theme: { custom_css: css } }), /不允许|禁止/, `应拦截：${css}`);
  }
});

test('界面能力统一模型：capabilities[] 校验、单张合并审批卡、_exec_user 防重放、动态 CSP 与即时撤销', async t => {
  // 1. capabilities[] 静态校验拒绝通配符、非 http/https、路径与 userinfo
  assert.equal(parseUiCapability('js'), 'js');
  assert.equal(parseUiCapability('asset:https://cdn.example.com'), 'asset:https://cdn.example.com');
  assert.equal(parseUiCapability('connect:https://api.example.com:8443'), 'connect:https://api.example.com:8443');
  for (const bad of [
    'asset:*',
    'asset:https://*.example.com',
    'connect:https://api.example.com/*',
    'asset:https://cdn.example.com/path',
    'connect:https://user:pass@api.example.com',
    'asset:https://a;connect-src.example',
    'connect:https://a;script-src.example',
    'asset:https://a,b.example',
    "asset:https://a'b.example",
    'asset:javascript:alert(1)',
    'connect:ftp://files.example.com',
    'eval',
  ]) {
    assert.throws(() => parseUiCapability(bad), /无效|禁止|不支持|精确/, `应拒绝：${bad}`);
  }
  // 即使历史库记录里混入含分号/注入字符的畸形能力，synthesizeSandboxCsp 也必须拒绝写入 CSP
  const injectedCsp = synthesizeSandboxCsp(['asset:https://a;connect-src.example', 'connect:https://b;script-src.example', 'asset:https://cdn.example.com']);
  assert.doesNotMatch(injectedCsp, /a;connect-src|b;script-src/);
  assert.match(injectedCsp, /img-src data: https:\/\/cdn\.example\.com/);
  assert.match(injectedCsp, /connect-src 'none'/);

  // 2. 动态 CSP 纯展示 vs 授权后合成（永不含 allow-same-origin 与 *）
  const baseCsp = synthesizeSandboxCsp([]);
  assert.match(baseCsp, /script-src 'none'/);
  assert.match(baseCsp, /style-src-attr 'none'/);
  assert.match(baseCsp, /connect-src 'none'/);
  assert.doesNotMatch(baseCsp, /allow-scripts|allow-same-origin|\*/);

  const fullCsp = synthesizeSandboxCsp(['js', 'asset:https://cdn.example.com', 'connect:https://api.example.com']);
  assert.match(fullCsp, /script-src 'unsafe-inline' blob:/);
  assert.match(fullCsp, /style-src-attr 'unsafe-inline'/);
  assert.match(fullCsp, /img-src data: blob: https:\/\/cdn\.example\.com/);
  assert.match(fullCsp, /font-src data: blob: https:\/\/cdn\.example\.com/);
  assert.match(fullCsp, /media-src blob: https:\/\/cdn\.example\.com/);
  assert.match(fullCsp, /connect-src https:\/\/api\.example\.com/);
  assert.match(fullCsp, /sandbox allow-scripts/);
  assert.doesNotMatch(fullCsp, /allow-same-origin|\*/);

  // 3. 端到端：ui.draft_save 合并单卡 -> /ui/sandbox 动态 CSP -> channel.ui_respond 审批 -> ui.capability_list / revoke 即时降级
  const { daemon, store, bridge, port, cookie } = await setupEnv(t);
  const alice = 'user:alice';
  const chat = 'main.ch1.local';
  const httpGet = (path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });

  // 默认登录账号为 user:admin，在 ch1 发一条消息建立归属
  const user = 'user:admin';
  const postRes = await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '给我加一个可交互沙盒看板' } }, user);
  assert.ok('result' in postRes);

  const sandboxSpec = {
    version: 1,
    views: [{
      id: 'cap-board',
      title: '能力验证看板',
      blocks: [{ type: 'sandbox_html', id: 'sb-cap', html: '<div id="ok">hi</div>' }],
    }],
  };

  // Agent 尝试伪造 ui.capability_decide 审批卡 -> FORBIDDEN
  const forgedCard = await daemon.catalog.execute({
    name: 'channel.post',
    arguments: {
      channel: 'ch1',
      body: '伪造授权',
      ui: {
        version: 1,
        blocks: [{ type: 'actions', items: [{ id: 'x', label: '允许', exec: { cmd: 'ui.capability_decide', args: { approval_id: 'uicap_fake', decision: 'project' } } }] }],
      },
    },
  }, chat);
  assert.ok('error' in forgedCard && forgedCard.error.code === 'FORBIDDEN');

  // 申请 3 项未批准能力 -> 仅生成 1 张合并审批卡
  const msgsBefore = store.search({ project: 'p1' }, { kind: 'message' }, { limit: 100, offset: 0, order: 'asc' }).rows.length;
  const saved = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: '交互看板草稿',
      summary: '申请 js 与两个外域能力',
      spec: sandboxSpec,
      capabilities: ['js', 'asset:https://cdn.example.com', 'connect:https://api.example.com'],
    },
  }, chat);
  assert.ok('result' in saved);
  const saveOut = saved.result as {
    draft: { id: string };
    capabilities: { requested: string[]; granted: string[]; pending: string[]; approval_message_id: number | null };
  };
  assert.deepEqual(saveOut.capabilities.pending, ['js', 'asset:https://cdn.example.com', 'connect:https://api.example.com']);
  assert.equal(typeof saveOut.capabilities.approval_message_id, 'number');
  const msgsAfter = store.search({ project: 'p1' }, { kind: 'message' }, { limit: 100, offset: 0, order: 'asc' }).rows;
  const newUiMsgs = msgsAfter.slice(msgsBefore).filter(m => m.ui !== null);
  assert.equal(newUiMsgs.length, 1, '多项未批准能力必须合并为单张审批卡');
  const cardMsgId = saveOut.capabilities.approval_message_id!;

  // 未批准前访问 /ui/sandbox -> 纯展示 CSP (script-src 'none')
  const sbBefore = await httpGet(`/ui/sandbox?v=${saveOut.draft.id}&view_id=cap-board&block_id=sb-cap`, { cookie });
  assert.equal(sbBefore.status, 200);
  assert.match(String(sbBefore.headers['content-security-policy']), /script-src 'none'/);
  assert.doesNotMatch(String(sbBefore.headers['content-security-policy']), /allow-scripts|allow-same-origin|cdn\.example\.com|api\.example\.com/);

  // 禁止直调 ui.capability_decide（必须经 channel.ui_respond）
  const directDecide = await daemon.catalog.execute({
    name: 'ui.capability_decide',
    arguments: { approval_id: 'uicap_fake', decision: 'project' },
  }, user);
  assert.ok('error' in directDecide && directDecide.error.code === 'FORBIDDEN');

  // 其他用户（alice）无权审批绑定给 user:admin 的审批卡 -> FORBIDDEN
  const wrongUser = await daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: cardMsgId, action_id: 'project' },
  }, alice);
  assert.ok('error' in wrongUser && wrongUser.error.code === 'FORBIDDEN');

  // 真人 user:admin 点击「本项目允许」-> 落库并立即推送 ui.version.updated
  const wsFrames: string[] = [];
  bridge.onConnect('conn-cap', user, text => { wsFrames.push(text); return true; });
  const approved = await daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: cardMsgId, action_id: 'project' },
  }, user);
  assert.ok('result' in approved);
  assert.ok(wsFrames.some(f => f.includes('ui.version.updated') && f.includes('cdn.example.com')));

  // 重放同一审批卡 -> CONFLICT（SQL 原子防重放）
  const replay = await daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: cardMsgId, action_id: 'once' },
  }, user);
  assert.ok('error' in replay && replay.error.code === 'CONFLICT');

  // 批准后访问 /ui/sandbox -> 动态 CSP 包含精确源与 allow-scripts，且无 allow-same-origin 或 *
  const sbAfter = await httpGet(`/ui/sandbox?v=${saveOut.draft.id}&view_id=cap-board&block_id=sb-cap`, { cookie });
  assert.equal(sbAfter.status, 200);
  const cspAfter = String(sbAfter.headers['content-security-policy']);
  assert.match(cspAfter, /script-src 'unsafe-inline' blob:/);
  assert.match(cspAfter, /style-src-attr 'unsafe-inline'/);
  assert.match(cspAfter, /img-src data: blob: https:\/\/cdn\.example\.com/);
  assert.match(cspAfter, /connect-src https:\/\/api\.example\.com/);
  assert.match(cspAfter, /sandbox allow-scripts/);
  assert.doesNotMatch(cspAfter, /allow-same-origin|\*/);

  // ui.capability_list 仅限 user，且列出 3 条有效授权
  const agentList = await daemon.catalog.execute({ name: 'ui.capability_list', arguments: { project: 'p1' } }, chat);
  assert.ok('error' in agentList);
  const userList = await daemon.catalog.execute({ name: 'ui.capability_list', arguments: { project: 'p1' } }, user);
  assert.ok('result' in userList);
  const caps = (userList.result as { capabilities: { id: string; capability: string; scope: string }[] }).capabilities;
  assert.equal(caps.length, 3);
  const jsGrant = caps.find(c => c.capability === 'js');
  assert.ok(jsGrant && jsGrant.scope === 'project');

  // 撤销 js 授权 -> 立即从列表与 /ui/sandbox CSP 移除，并推送 ui.version.updated
  wsFrames.length = 0;
  const revoked = await daemon.catalog.execute({ name: 'ui.capability_revoke', arguments: { id: jsGrant.id, project: 'p1' } }, user);
  assert.ok('result' in revoked);
  assert.equal((revoked.result as { revoked: boolean }).revoked, true);
  assert.ok(wsFrames.some(f => f.includes('ui.version.updated')));

  const sbRevoked = await httpGet(`/ui/sandbox?v=${saveOut.draft.id}&view_id=cap-board&block_id=sb-cap`, { cookie });
  const cspRevoked = String(sbRevoked.headers['content-security-policy']);
  assert.match(cspRevoked, /script-src 'none'/);
  assert.match(cspRevoked, /style-src-attr 'none'/);
  assert.doesNotMatch(cspRevoked, /allow-scripts/);
  assert.match(cspRevoked, /connect-src https:\/\/api\.example\.com/);

  // 测试 deny 与 once 作用域：新草稿申请 js -> deny 不落库；再申请 js -> once 仅对当前草稿生效
  const savedDeny = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '拒绝测试', summary: '申请 js', spec: sandboxSpec, capabilities: ['js'] },
  }, chat);
  assert.ok('result' in savedDeny);
  const denyMsgId = (savedDeny.result as { capabilities: { approval_message_id: number } }).capabilities.approval_message_id;
  const denyRes = await daemon.catalog.execute({ name: 'channel.ui_respond', arguments: { channel: 'ch1', message_id: denyMsgId, action_id: 'deny' } }, user);
  assert.ok('result' in denyRes);
  assert.equal(store.hasActiveUiCapability('p1', 'js', { grantedByMsgId: String(denyMsgId) }), false);

  const savedOnce = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '单次允许测试', summary: '申请 js', spec: sandboxSpec, capabilities: ['js'] },
  }, chat);
  assert.ok('result' in savedOnce);
  const onceOut = savedOnce.result as { draft: { id: string }; capabilities: { approval_message_id: number } };
  const onceRes = await daemon.catalog.execute({ name: 'channel.ui_respond', arguments: { channel: 'ch1', message_id: onceOut.capabilities.approval_message_id, action_id: 'once' } }, user);
  assert.ok('result' in onceRes);
  const sbOnce = await httpGet(`/ui/sandbox?v=${onceOut.draft.id}&view_id=cap-board&block_id=sb-cap`, { cookie });
  assert.match(String(sbOnce.headers['content-security-policy']), /script-src 'unsafe-inline' blob:/);
});

test('界面能力统一模型：待审批卡片持久化到 SQLite，daemon 重启后仍可正常审批且保持防重放与 _exec_user 校验', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-ui-cap-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'state.db');
  const passwords = openPasswords(dir);
  await passwords.set('secret-pass-123');
  const user = 'user:admin';
  const otherUser = 'user:guest';
  const chat = 'main.ch1.local';

  // 实例 1：建项目频道并保存带待审批能力的草稿
  const store1 = openStore(dbPath);
  const nowStr = '2026-12-08T00:00:00.000Z';
  store1.addProject({ id: 'p1', name: 'p1', kind: 'user', auto_run: false, created_at: nowStr });
  store1.addChannel({ id: 'ch1', project: 'p1', name: 'general', created_at: nowStr });
  store1.addUser({
    id: 'guest', account: 'guest', display_name: 'guest', role: 'owner',
    password_hash: '', status: 'active', external_ids: {},
    created_at: nowStr, updated_at: nowStr,
  });
  const auth1 = createAuth({ passwords });
  const turns1 = createTurns(store1);
  const mailbox1 = createMailbox({ store: store1, turns: turns1 });
  const bridge1 = createUiBridge();
  const daemon1 = createDaemon({ auth: auth1, mailbox: mailbox1, turns: turns1, uiBridge: bridge1, uiStore: store1 });
  registerUiCopilotCmds(daemon1.register, { store: store1, mailbox: mailbox1, bridge: bridge1, turns: turns1 });

  assert.ok('result' in await daemon1.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '启动' } }, user));
  const saved = await daemon1.catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: '重启持久化草稿',
      summary: '验证重启后审批',
      spec: { version: 1, views: [{ id: 'v1', title: 'V1', blocks: [{ type: 'sandbox_html', id: 'sb1', html: '<div>ok</div>' }] }] },
      capabilities: ['js', 'asset:https://cdn.example.com'],
    },
  }, chat);
  assert.ok('result' in saved);
  const cardMsgId = (saved.result as { capabilities: { approval_message_id: number } }).capabilities.approval_message_id;
  assert.ok(typeof cardMsgId === 'number' && cardMsgId > 0);
  store1.close();

  // 实例 2：使用同一 SQLite 文件全新初始化（模拟 daemon 重启，内存中无任何 pending Map）
  const store2 = openStore(dbPath);
  t.after(() => store2.close());
  const auth2 = createAuth({ passwords });
  const turns2 = createTurns(store2);
  const mailbox2 = createMailbox({ store: store2, turns: turns2 });
  const bridge2 = createUiBridge();
  const daemon2 = createDaemon({ auth: auth2, mailbox: mailbox2, turns: turns2, uiBridge: bridge2, uiStore: store2 });
  registerUiCopilotCmds(daemon2.register, { store: store2, mailbox: mailbox2, bridge: bridge2, turns: turns2 });

  // 非目标用户尝试审批 -> FORBIDDEN（_exec_user 绑定校验）
  const wrongUser = await daemon2.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: cardMsgId, action_id: 'project' },
  }, otherUser);
  assert.ok('error' in wrongUser && wrongUser.error.code === 'FORBIDDEN');

  // 原用户在重启后点击「本项目允许」-> 成功落库
  const approved = await daemon2.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: cardMsgId, action_id: 'project' },
  }, user);
  assert.ok('result' in approved);
  assert.equal(store2.hasActiveUiCapability('p1', 'js'), true);
  assert.equal(store2.hasActiveUiCapability('p1', 'asset:https://cdn.example.com'), true);

  // 重启后再次重放同一审批卡 -> CONFLICT（SQL 原子防重放）
  const replay = await daemon2.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: cardMsgId, action_id: 'once' },
  }, user);
  assert.ok('error' in replay && replay.error.code === 'CONFLICT');
});

test('runtime:wasm 能力解析、审批流、动态 CSP（仅 wasm-unsafe-eval 永不含 unsafe-eval）、撤销与 ui.manifest 暴露', async t => {
  // 1. 解析与拒绝非法变体
  assert.equal(parseUiCapability('runtime:wasm'), 'runtime:wasm');
  for (const bad of ['runtime:*', 'runtime:eval', 'wasm', 'runtime:wasm/extra']) {
    assert.throws(() => parseUiCapability(bad), /无效|禁止|不支持|精确/, `应拒绝：${bad}`);
  }

  // 2. synthesizeSandboxCsp 严格门禁：仅 js + runtime:wasm 才含 'wasm-unsafe-eval'，永不含 'unsafe-eval' 或 allow-same-origin
  const cspEmpty = synthesizeSandboxCsp([]);
  assert.doesNotMatch(cspEmpty, /wasm-unsafe-eval|unsafe-eval|allow-same-origin/);

  const cspJsOnly = synthesizeSandboxCsp(['js']);
  assert.match(cspJsOnly, /script-src 'unsafe-inline' blob:;/);
  assert.doesNotMatch(cspJsOnly, /wasm-unsafe-eval|unsafe-eval|allow-same-origin/);

  const cspWasmOnly = synthesizeSandboxCsp(['runtime:wasm']);
  assert.match(cspWasmOnly, /script-src 'none';/);
  assert.doesNotMatch(cspWasmOnly, /wasm-unsafe-eval|unsafe-eval|allow-scripts|allow-same-origin/);

  const cspJsWasm = synthesizeSandboxCsp(['js', 'runtime:wasm']);
  assert.match(cspJsWasm, /script-src 'unsafe-inline' blob: 'wasm-unsafe-eval';/);
  assert.match(cspJsWasm, /sandbox allow-scripts/);
  assert.doesNotMatch(cspJsWasm, /'unsafe-eval'|allow-same-origin|\*/);

  // 3. ui.manifest 暴露 runtime:wasm、requestAssetBuffer 与混合渲染指导
  const { daemon, port, cookie } = await setupEnv(t);
  const user = 'user:admin';
  const chat = 'main.ch1.local';
  const manifestRes = await daemon.catalog.execute({ name: 'ui.manifest', arguments: {} }, chat);
  assert.ok('result' in manifestRes);
  const manifest = manifestRes.result as {
    sandbox_html_bridge: {
      capabilities: { requestable: string[] };
      asset_bridge: { requestAsset: string; requestAssetBuffer: string };
      rendering_guidance: { standard_ui: string; heavy_graphics: string; lan_http_compat: string };
    };
  };
  assert.ok(manifest.sandbox_html_bridge.capabilities.requestable.includes('runtime:wasm'));
  assert.match(manifest.sandbox_html_bridge.asset_bridge.requestAssetBuffer, /requestAssetBuffer/);
  assert.match(manifest.sandbox_html_bridge.rendering_guidance.heavy_graphics, /WebGL2/);
  assert.match(manifest.sandbox_html_bridge.rendering_guidance.lan_http_compat, /HTTP/);

  // 4. 端到端审批流 -> /ui/sandbox 包含 'wasm-unsafe-eval' -> 撤销 runtime:wasm 立即移除
  const httpGet = (path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });

  await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '建一个 3D Splatting 视图' } }, user);
  const saved = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: '3D 渲染草稿',
      summary: '申请 js 与 runtime:wasm',
      spec: {
        version: 1,
        views: [{ id: 'splat-v', title: '3D 视图', blocks: [{ type: 'sandbox_html', id: 'sb-wasm', html: '<canvas id="c"></canvas>' }] }],
      },
      capabilities: ['js', 'runtime:wasm'],
    },
  }, chat);
  assert.ok('result' in saved);
  const saveOut = saved.result as { draft: { id: string }; capabilities: { pending: string[]; approval_message_id: number } };
  assert.deepEqual(saveOut.capabilities.pending, ['js', 'runtime:wasm']);

  // 批准前不含 wasm-unsafe-eval
  const before = await httpGet(`/ui/sandbox?v=${saveOut.draft.id}&view_id=splat-v&block_id=sb-wasm`, { cookie });
  assert.equal(before.status, 200);
  assert.doesNotMatch(String(before.headers['content-security-policy']), /wasm-unsafe-eval|'unsafe-eval'/);

  // 批准后含 wasm-unsafe-eval 且不含 unsafe-eval
  const approveRes = await daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: saveOut.capabilities.approval_message_id, action_id: 'project' },
  }, user);
  assert.ok('result' in approveRes);

  const after = await httpGet(`/ui/sandbox?v=${saveOut.draft.id}&view_id=splat-v&block_id=sb-wasm`, { cookie });
  assert.equal(after.status, 200);
  const cspAfter = String(after.headers['content-security-policy']);
  assert.match(cspAfter, /script-src 'unsafe-inline' blob: 'wasm-unsafe-eval';/);
  assert.doesNotMatch(cspAfter, /'unsafe-eval'|allow-same-origin/);

  // 仅撤销 runtime:wasm -> 立即移除 wasm-unsafe-eval，保留 js
  const listRes = await daemon.catalog.execute({ name: 'ui.capability_list', arguments: { project: 'p1' } }, user);
  assert.ok('result' in listRes);
  const wasmGrant = (listRes.result as { capabilities: { id: string; capability: string }[] }).capabilities.find(c => c.capability === 'runtime:wasm');
  assert.ok(wasmGrant);
  const revRes = await daemon.catalog.execute({ name: 'ui.capability_revoke', arguments: { id: wasmGrant.id, project: 'p1' } }, user);
  assert.ok('result' in revRes);

  const afterRevoke = await httpGet(`/ui/sandbox?v=${saveOut.draft.id}&view_id=splat-v&block_id=sb-wasm`, { cookie });
  const cspAfterRevoke = String(afterRevoke.headers['content-security-policy']);
  assert.match(cspAfterRevoke, /script-src 'unsafe-inline' blob:;/);
  assert.doesNotMatch(cspAfterRevoke, /wasm-unsafe-eval|'unsafe-eval'/);
});

test('P1 #1：撤销非当前活跃项目的能力时，ui.version.updated 携带 revoked_project/revoked_capability 与逐版本 active_capabilities', async t => {
  const { store, bridge, daemon, port, cookie } = await setupEnv(t);
  const user = 'user:admin';
  const nowStr = '2026-12-06T00:01:00.000Z';
  store.addProject({ id: 'p2', name: '项目 B', kind: 'user', auto_run: false, created_at: nowStr });
  store.addChannel({ id: 'chb', project: 'p2', name: 'B 频道', created_at: nowStr });

  const chatA = 'main.ch1.local';
  const chatB = 'main.chb.local';

  const httpGet = (path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });

  // 1. 项目 p1 保存并批准 js + runtime:wasm，发布为 v1
  await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '建项目 A 沙盒' } }, user);
  const saveA = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: '项目 A 3D 视图',
      summary: 'A 视图',
      spec: { version: 1, views: [{ id: 'va', title: 'VA', blocks: [{ type: 'sandbox_html', id: 'sba', html: '<canvas></canvas>' }] }] },
      capabilities: ['js', 'runtime:wasm'],
    },
  }, chatA);
  assert.ok('result' in saveA);
  const outA = saveA.result as { draft: { id: string }; capabilities: { approval_message_id: number } };
  await daemon.catalog.execute({ name: 'channel.ui_respond', arguments: { channel: 'ch1', message_id: outA.capabilities.approval_message_id, action_id: 'project' } }, user);
  const pubA = await daemon.catalog.execute({ name: 'ui.version_publish', arguments: { draft_id: outA.draft.id } }, user);
  assert.ok('result' in pubA);
  const vAId = (pubA.result as { version: { id: string } }).version.id;

  // 2. 项目 p2 保存无能力的草稿并发布为当前活跃版本 v2
  await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'chb', body: '建项目 B 视图' } }, user);
  const saveB = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: '项目 B 视图',
      summary: 'B 视图',
      spec: { version: 1, theme: { mode: 'dark' } },
    },
  }, chatB);
  assert.ok('result' in saveB);
  const outB = saveB.result as { draft: { id: string } };
  await daemon.catalog.execute({ name: 'ui.version_publish', arguments: { draft_id: outB.draft.id } }, user);

  // 3. 连接 UI Bridge 捕获广播，撤销项目 p1 的 runtime:wasm
  const frames: Record<string, unknown>[] = [];
  bridge.onConnect('conn-hist-1', user, (raw: string) => {
    frames.push(JSON.parse(raw) as Record<string, unknown>);
    return true;
  });

  const listA = await daemon.catalog.execute({ name: 'ui.capability_list', arguments: { project: 'p1' } }, user);
  assert.ok('result' in listA);
  const wasmGrant = (listA.result as { capabilities: { id: string; capability: string }[] }).capabilities.find(c => c.capability === 'runtime:wasm');
  assert.ok(wasmGrant);

  const revokeRes = await daemon.catalog.execute({ name: 'ui.capability_revoke', arguments: { id: wasmGrant.id, project: 'p1' } }, user);
  assert.ok('result' in revokeRes);

  const evt = frames.find(f => f.type === 'ui.version.updated');
  assert.ok(evt, '应广播 ui.version.updated');
  assert.equal(evt.action, 'capability_revoke');
  assert.equal(evt.revoked_project, 'p1');
  assert.equal(evt.revoked_capability, 'runtime:wasm');
  const st = evt.state as { active_capabilities: string[]; versions: { id: string; source_project: string | null; active_capabilities?: string[] }[] };
  assert.deepEqual(st.active_capabilities, [], '当前活跃版本属于项目 p2，无能力');
  const histV1 = st.versions.find(v => v.id === vAId);
  assert.ok(histV1);
  assert.equal(histV1.source_project, 'p1');
  assert.deepEqual(histV1.active_capabilities, ['js'], '历史版本 v1 应携带刷新后的逐版本 active_capabilities');

  const histSandbox = await httpGet(`/ui/sandbox?v=${vAId}&view_id=va&block_id=sba`, { cookie });
  assert.equal(histSandbox.status, 200);
  assert.doesNotMatch(String(histSandbox.headers['content-security-policy']), /wasm-unsafe-eval/);
});

test('界面能力系统事件：granted/denied 按频道作用域、revoked 按项目作用域触发本机事件计划', async t => {
  const { daemon, store } = await setupEnv(t);
  store.setProjectApps('p1', ['schedules']);
  const user = 'user:admin';
  const chat = 'main.ch1.local';

  const postRes = await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '准备能力事件计划测试' } }, user);
  assert.ok('result' in postRes);

  const createSchedule = async (channel_id: string, name: string, event_type: string) => {
    const res = await daemon.catalog.execute({
      name: 'schedule.create',
      arguments: {
        project_id: 'p1',
        channel_id,
        name,
        trigger_kind: 'event',
        event_type,
        prompt: `处理 ${event_type}`,
      },
    }, user);
    assert.ok('result' in res, `创建事件计划失败：${JSON.stringify(res)}`);
    return (res.result as { schedule: { id: string } }).schedule.id;
  };

  const grantedCh1 = await createSchedule('ch1', '监听能力授权 ch1', 'ui.capability.granted');
  const grantedCh2 = await createSchedule('ch2', '监听能力授权 ch2', 'ui.capability.granted');
  const deniedCh1 = await createSchedule('ch1', '监听能力拒绝 ch1', 'ui.capability.denied');
  const revokedCh1 = await createSchedule('ch1', '监听能力撤销 ch1', 'ui.capability.revoked');
  const revokedCh2 = await createSchedule('ch2', '监听能力撤销 ch2', 'ui.capability.revoked');

  const sandboxSpec = {
    version: 1,
    views: [{
      id: 'cap-sch-view',
      title: '能力计划测试',
      blocks: [{ type: 'sandbox_html', id: 'sb-sch', html: '<div>ok</div>' }],
    }],
  };

  // 1. 授权 js -> 仅触发 ch1 的 ui.capability.granted（不跨频道触发 ch2，也不触发 denied/revoked）
  const saveGrant = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '草稿授权', summary: '申请 js', spec: sandboxSpec, capabilities: ['js'] },
  }, chat);
  assert.ok('result' in saveGrant);
  const grantMsgId = (saveGrant.result as { capabilities: { approval_message_id: number } }).capabilities.approval_message_id;
  const grantResp = await daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: grantMsgId, action_id: 'project' },
  }, user);
  assert.ok('result' in grantResp);

  assert.equal(store.schedules.recent(grantedCh1, 10).length, 1);
  assert.equal(store.schedules.recent(grantedCh2, 10).length, 0);
  assert.equal(store.schedules.recent(deniedCh1, 10).length, 0);
  assert.equal(store.schedules.recent(revokedCh1, 10).length, 0);
  assert.equal(store.schedules.recent(revokedCh2, 10).length, 0);

  // 2. 拒绝 runtime:wasm -> 触发 ch1 的 ui.capability.denied
  const saveDeny = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '草稿拒绝', summary: '申请 wasm', spec: sandboxSpec, capabilities: ['runtime:wasm'] },
  }, chat);
  assert.ok('result' in saveDeny);
  const denyMsgId = (saveDeny.result as { capabilities: { approval_message_id: number } }).capabilities.approval_message_id;
  const denyResp = await daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: denyMsgId, action_id: 'deny' },
  }, user);
  assert.ok('result' in denyResp);

  assert.equal(store.schedules.recent(deniedCh1, 10).length, 1);
  assert.equal(store.schedules.recent(grantedCh1, 10).length, 1);

  // 3. 撤销 js -> 按项目作用域同时触发 ch1 和 ch2 的 ui.capability.revoked
  const capList = await daemon.catalog.execute({ name: 'ui.capability_list', arguments: { project: 'p1' } }, user);
  assert.ok('result' in capList);
  const jsGrant = (capList.result as { capabilities: { id: string; capability: string }[] }).capabilities.find(c => c.capability === 'js');
  assert.ok(jsGrant);
  const revokeResp = await daemon.catalog.execute({ name: 'ui.capability_revoke', arguments: { id: jsGrant.id, project: 'p1' } }, user);
  assert.ok('result' in revokeResp);

  const revRuns1 = store.schedules.recent(revokedCh1, 10);
  const revRuns2 = store.schedules.recent(revokedCh2, 10);
  assert.equal(revRuns1.length, 1);
  assert.equal(revRuns2.length, 1);
  assert.equal(revRuns1[0].event_id, revRuns2[0].event_id);
});

test('Stage 2：scope、source_kind、presets 校验与安全拦截，及 legacy spec 向后兼容', () => {
  // 1. 合法 scope、presets、apply_preset 与 target 按钮通过校验
  const valid = validateSystemUiSpec({
    version: 1,
    theme: { mode: 'light', accent: '#2563eb', tokens: { '--surface': '#ffffff' } },
    presets: [
      {
        id: 'midnight',
        label: '午夜蓝',
        description: '深色护眼预设',
        theme: {
          mode: 'dark',
          accent: '#38bdf8',
          tokens: { '--surface': '#0f172a' },
          custom_css: '.card { background-image: url("/assets/artifact:bg-night.png"); }',
        },
        layout: { sidebar_collapsed: true, default_route: '#view/scoped-board' },
      },
      {
        id: 'compact',
        label: '紧凑布局',
        layout: { hidden_sections: ['system.recent_logs'], nav_order: ['view:scoped-board', 'approvals'] },
      },
    ],
    views: [{
      id: 'scoped-board',
      title: '项目看板',
      scope: { projects: ['p1', 'p2'] },
      blocks: [{
        type: 'actions',
        items: [
          { id: 'preset-night', label: '切到午夜蓝', action_type: 'apply_preset', preset_id: 'midnight' },
          { id: 'preset-base', label: '恢复基础', action_type: 'apply_preset', preset_id: null },
          { id: 'ask-copilot', label: '问助手', target: 'ui_copilot' },
          { id: 'ask-current', label: '发本频道', target: 'current_channel' },
          { id: 'ask-explicit', label: '发指定频道', target: { channel: 'ch1' } },
        ],
      }],
    }],
    widgets: [
      {
        id: 'w-legacy',
        slot: 'channel.top',
        blocks: [{ type: 'text', content: '无 scope 历史挂件仍完全兼容' }],
      },
      {
        id: 'w-peer',
        slot: 'channel.top',
        scope: { projects: ['p1'], channels: ['ch-peer'], channel_kinds: ['peer'] },
        blocks: [{ type: 'text', content: '协作频道专用挂件' }],
      },
    ],
  });
  assert.equal(valid.presets?.length, 2);
  assert.deepEqual(valid.views?.[0].scope, { projects: ['p1', 'p2'] });
  assert.deepEqual(valid.widgets?.[1].scope, { projects: ['p1'], channels: ['ch-peer'], channel_kinds: ['peer'] });

  // 合并预设效果校验
  const merged = resolveEffectiveSystemUiSpec(valid, 'midnight');
  assert.equal(merged?.theme?.mode, 'dark');
  assert.equal(merged?.theme?.accent, '#38bdf8');
  assert.equal(merged?.theme?.tokens?.['--surface'], '#0f172a');
  assert.match(merged?.theme?.custom_css ?? '', /bg-night\.png/);
  assert.equal(merged?.layout?.sidebar_collapsed, true);

  // channelSourceKind 对普通与 peer 频道分类准确
  assert.equal(channelSourceKind({}), 'normal');
  assert.equal(channelSourceKind({ source: null }), 'normal');
  assert.equal(channelSourceKind({ source: { kind: 'peer' } }), 'peer');

  // 2. 非法 scope 拒绝
  assert.throws(() => validateSystemUiSpec({
    version: 1,
    views: [{ id: 'v1', title: 'V', scope: { channels: ['ch1'] }, blocks: [{ type: 'text', content: 'x' }] }],
  }), /不支持的字段/);
  assert.throws(() => validateSystemUiSpec({
    version: 1,
    widgets: [{ id: 'w1', slot: 'channel.top', scope: { channel_kinds: ['invalid'] }, blocks: [{ type: 'text', content: 'x' }] }],
  }), /channel_kinds/);
  assert.throws(() => validateSystemUiSpec({
    version: 1,
    widgets: [{ id: 'w1', slot: 'channel.top', scope: { channel_kinds: [] }, blocks: [{ type: 'text', content: 'x' }] }],
  }), /channel_kinds/);
  assert.throws(() => validateSystemUiSpec({
    version: 1,
    widgets: [{ id: 'w1', slot: 'channel.top', scope: { projects: ['p1', 'p1'] }, blocks: [{ type: 'text', content: 'x' }] }],
  }), /重复/);

  // 3. 非法 presets 安全拦截（外域 URL、@import、保护选择器、重复 ID、空预设、无效路由、未声明 preset_id 引用）
  assert.throws(() => validateSystemUiSpec({
    version: 1,
    presets: [{ id: 'evil-url', label: '外域', theme: { custom_css: 'body { background: url(https://evil.example/a.png); }' } }],
  }), /不允许的 url/);
  assert.throws(() => validateSystemUiSpec({
    version: 1,
    presets: [{ id: 'evil-import', label: '导入', theme: { custom_css: '@import "https://evil.example/x.css";' } }],
  }), /不允许的 CSS 指令/);
  assert.throws(() => validateSystemUiSpec({
    version: 1,
    presets: [{ id: 'evil-dock', label: '改小窗', theme: { custom_css: '#copilot-dock { display: none; }' } }],
  }), /宿主安全壳选择器/);
  assert.throws(() => validateSystemUiSpec({
    version: 1,
    presets: [
      { id: 'dup', label: 'A', theme: { mode: 'dark' } },
      { id: 'dup', label: 'B', theme: { mode: 'light' } },
    ],
  }), /重复/);
  assert.throws(() => validateSystemUiSpec({
    version: 1,
    presets: [{ id: 'empty', label: '空预设' }],
  }), /至少包含 theme 或 layout 之一/);
  assert.throws(() => validateSystemUiSpec({
    version: 1,
    presets: [{ id: 'bad-route', label: '坏路由', layout: { default_route: '#view/missing' } }],
  }), /default_route/);
  assert.throws(() => validateSystemUiSpec({
    version: 1,
    presets: [{ id: 'night', label: '夜间', theme: { mode: 'dark' } }],
    views: [{
      id: 'v-bad-ref',
      title: '坏预设引用',
      blocks: [{ type: 'actions', items: [{ id: 'b1', label: '不存在', action_type: 'apply_preset', preset_id: 'nope' }] }],
    }],
  }), /未在 presets 中声明/);
});

test('Stage 2：ui.manifest 一致性（含 source_kind、scope、presets、移除 delete_channel）与 ui.preset_apply 端到端确定性切换', async t => {
  const manifest = buildUiManifest();
  assert.ok(manifest.data_sources.channels.fields.includes('source_kind'), 'channels 数据源契约应声明 source_kind');
  assert.deepEqual(Object.keys(manifest.sandbox_html_bridge.sandbox_to_host.modals).sort(), ['approval', 'delete_app', 'delete_project'], 'modals 列表须与前端分发器完全一致，不再包含 delete_channel');
  assert.equal(manifest.limits.max_presets, 20);
  assert.match(manifest.scope.channel_top_default, /normal/);
  assert.match(manifest.presets.cmd, /ui\.preset_apply/);
  assert.match(manifest.sandbox_html_bridge.sandbox_to_host.payload, /apply_preset/);

  const { store, bridge, daemon, port, cookie } = await setupEnv(t);
  store.addChannel({ id: 'ch-peer', project: 'p1', name: 'ops(mini)', created_at: '2026-12-11T00:00:00.000Z', source: { kind: 'peer', peer: 'mini', channel: 'ch-remote' } });

  const user = 'user:admin';
  const chat = 'main.ch1.local';
  const aliceFrames1: Record<string, unknown>[] = [];
  const aliceFrames2: Record<string, unknown>[] = [];
  const bobFrames: Record<string, unknown>[] = [];
  bridge.onConnect('conn-a1', user, text => { aliceFrames1.push(JSON.parse(text)); return true; });
  bridge.onConnect('conn-a2', user, text => { aliceFrames2.push(JSON.parse(text)); return true; });
  bridge.onConnect('conn-b1', 'user:bob', text => { bobFrames.push(JSON.parse(text)); return true; });

  // 初始保存含预设的草稿并发布
  const saveRes = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: '双壁纸主题',
      summary: '含白天和夜间预设',
      spec: {
        version: 1,
        theme: { mode: 'light', accent: '#111111', custom_css: '.card { opacity: 0.98; }' },
        presets: [
          {
            id: 'night',
            label: '夜间壁纸',
            theme: { mode: 'dark', accent: '#38bdf8', custom_css: 'body { background-image: url("/assets/artifact:night.png"); }' },
            layout: { sidebar_collapsed: true },
          },
        ],
      },
    },
  }, user);
  assert.ok('result' in saveRes);
  const draftId = (saveRes.result as { draft: { id: string } }).draft.id;
  const pubRes = await daemon.catalog.execute({ name: 'ui.version_publish', arguments: { draft_id: draftId } }, user);
  assert.ok('result' in pubRes);

  // Agent 不可调用 ui.preset_apply
  const agentDenied = await daemon.catalog.execute({ name: 'ui.preset_apply', arguments: { preset_id: 'night' } }, chat);
  assert.ok('error' in agentDenied);

  // 无效 preset_id 被拒绝
  const invalidPreset = await daemon.catalog.execute({ name: 'ui.preset_apply', arguments: { preset_id: 'missing' } }, user);
  assert.ok('error' in invalidPreset);
  assert.equal(invalidPreset.error.code, 'INVALID_ARGUMENTS');

  aliceFrames1.length = 0;
  aliceFrames2.length = 0;
  bobFrames.length = 0;
  const msgCountBefore = store.dialogue('p1', 'ch1', { limit: 50 }).rows.length;
  const peerMsgCountBefore = store.dialogue('p1', 'ch-peer', { limit: 50 }).rows.length;

  // 确定性应用 preset_id: 'night'
  const applyRes = await daemon.catalog.execute({ name: 'ui.preset_apply', arguments: { preset_id: 'night' } }, user);
  assert.ok('result' in applyRes);
  assert.equal((applyRes.result as { active_preset_id: string | null }).active_preset_id, 'night');
  assert.equal((applyRes.result as { state: { active_preset_id: string | null } }).state.active_preset_id, 'night');

  // 广播到该用户全部在线会话，且不跨用户广播，不向任何频道发消息
  assert.equal(aliceFrames1.length, 1);
  assert.equal(aliceFrames2.length, 1);
  assert.equal(bobFrames.length, 0);
  assert.equal(aliceFrames1[0].type, 'ui.version.updated');
  assert.equal(aliceFrames1[0].action, 'preset');
  assert.equal(aliceFrames1[0].active_preset_id, 'night');
  assert.equal((aliceFrames1[0].state as { active_preset_id: string | null }).active_preset_id, 'night');
  assert.equal(store.dialogue('p1', 'ch1', { limit: 50 }).rows.length, msgCountBefore, 'ui.preset_apply 绝不向普通频道发消息');
  assert.equal(store.dialogue('p1', 'ch-peer', { limit: 50 }).rows.length, peerMsgCountBefore, 'ui.preset_apply 绝不向协作频道发消息');

  // /ui/custom.css 自动合并激活预设的 custom_css
  const getCss = (path: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method: 'GET', headers: { cookie } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
  const cssRes = await getCss(`/ui/custom.css?v=${encodeURIComponent(draftId)}&preset=night`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.body, /opacity:\s*0\.98/, '保留基础 custom_css');
  assert.match(cssRes.body, /artifact:night\.png/, '合并激活预设的 custom_css');

  // 已有已发布版本 v1 (draftId)，新建带同名预设 night 的 v2 草稿：验证历史版本 /ui/custom.css 预览不误继承当前草稿的 active_preset_id
  const v1Id = draftId;
  const v2Draft = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: 'v2 新草稿',
      summary: '新版配色',
      spec: {
        version: 1,
        theme: { mode: 'light', custom_css: '.v2-base { opacity: 0.95; }' },
        presets: [
          { id: 'night', label: 'v2 夜间', theme: { mode: 'dark', custom_css: '.v2-night { background-image: url("/assets/artifact:v2-night.png"); }' } },
        ],
      },
    },
  }, user);
  assert.ok('result' in v2Draft);
  const v2Id = (v2Draft.result as { draft: { id: string } }).draft.id;
  assert.equal(store.getUiState(user).active_preset_id, 'night', '同名预设在草稿覆盖后保持激活');

  const v1BaseCss = await getCss(`/ui/custom.css?v=${encodeURIComponent(v1Id)}`);
  assert.equal(v1BaseCss.status, 200);
  assert.match(v1BaseCss.body, /opacity:\s*0\.98/, '历史版本默认返回自身基础 custom_css');
  assert.doesNotMatch(v1BaseCss.body, /artifact:night\.png/, '历史版本未显式传 preset 时不误继承当前草稿的 active_preset_id');

  const v1ExplicitPresetCss = await getCss(`/ui/custom.css?v=${encodeURIComponent(v1Id)}&preset=night`);
  assert.equal(v1ExplicitPresetCss.status, 200);
  assert.match(v1ExplicitPresetCss.body, /artifact:night\.png/, '历史版本显式传自身 preset 时返回对应预设 CSS');

  const v1MissingPresetCss = await getCss(`/ui/custom.css?v=${encodeURIComponent(v1Id)}&preset=unknown`);
  assert.equal(v1MissingPresetCss.status, 200);
  assert.match(v1MissingPresetCss.body, /opacity:\s*0\.98/, '历史版本传入不兼容 preset 时安全回退基础 CSS');
  assert.doesNotMatch(v1MissingPresetCss.body, /artifact:night\.png/);

  const v2DefaultCss = await getCss(`/ui/custom.css?v=${encodeURIComponent(v2Id)}`);
  assert.equal(v2DefaultCss.status, 200);
  assert.match(v2DefaultCss.body, /artifact:v2-night\.png/, '当前草稿省略 preset 时照常使用已激活预设');

  // 传 null 重置回基础配置
  const resetRes = await daemon.catalog.execute({ name: 'ui.preset_apply', arguments: { preset_id: null } }, user);
  assert.ok('result' in resetRes);
  assert.equal((resetRes.result as { active_preset_id: string | null }).active_preset_id, null);
  assert.equal(store.getUiState(user).active_preset_id, null);
});

test('Live Control：ui.control 接管/交还广播、重连同步、断连自动释放、USER_TAKEN_OVER 拦截与全量遥测字段', async t => {
  const { store, bridge, daemon } = await setupEnv(t);
  const user = 'user:admin';
  const chat = 'main.ch1.local';
  const tab1Frames: Record<string, unknown>[] = [];
  const tab2Frames: Record<string, unknown>[] = [];
  const bobFrames: Record<string, unknown>[] = [];

  // 绑定 ch1 用户归属
  assert.ok('result' in await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '开启界面实时控制' } }, user));

  bridge.onConnect('conn-1', user, text => { tab1Frames.push(JSON.parse(text)); return true; });
  bridge.onConnect('conn-2', user, text => { tab2Frames.push(JSON.parse(text)); return true; });
  bridge.onConnect('conn-bob', 'user:bob', text => { bobFrames.push(JSON.parse(text)); return true; });

  bridge.onMessage('conn-1', JSON.stringify({ type: 'ui.hello', session_id: 'sess-1', route: '#channel/ch1', rev: 2, focused: true }));
  bridge.onMessage('conn-2', JSON.stringify({ type: 'ui.hello', session_id: 'sess-2', route: '#channel/ch1', rev: 2, focused: false }));
  assert.equal(bridge.isUserTakenOver(user), false);
  assert.equal(bridge.getControlState(user).owner, 'agent');
  assert.equal(tab1Frames[0].type, 'ui.control.updated');
  assert.equal(tab1Frames[0].owner, 'agent');
  tab1Frames.length = 0;
  tab2Frames.length = 0;

  // 1. 用户发送 ui.control (owner: 'user') -> 广播 ui.control.updated + ui.presence(idle, taken_over)，严格按用户隔离
  bridge.onMessage('conn-1', JSON.stringify({ type: 'ui.control', session_id: 'sess-1', owner: 'user', channel_id: 'ch1' }));
  assert.equal(bridge.isUserTakenOver(user), true);
  assert.equal(bridge.isUserTakenOver('user:bob'), false);
  assert.deepEqual(bridge.getControlState(user).owner, 'user');
  assert.equal(bridge.getControlState(user).session_id, 'sess-1');
  assert.equal(bridge.getControlState(user).channel_id, 'ch1');
  assert.equal(bobFrames.length, 0);

  for (const frames of [tab1Frames, tab2Frames]) {
    const ctrl = frames.find(f => f.type === 'ui.control.updated');
    const idle = frames.find(f => f.type === 'ui.presence');
    assert.ok(ctrl, '应广播 ui.control.updated');
    assert.equal(ctrl.owner, 'user');
    assert.equal(ctrl.session_id, 'sess-1');
    assert.equal(ctrl.channel_id, 'ch1');
    assert.equal(typeof ctrl.at, 'string');
    assert.ok(idle, '应立即下发 idle ui.presence');
    assert.equal(idle.state, 'idle');
    assert.equal(idle.phase, 'idle');
    assert.equal(idle.reason, 'taken_over');
    assert.equal(idle.channel_id, 'ch1');
    assert.equal(typeof idle.at, 'string');
  }
  tab1Frames.length = 0;
  tab2Frames.length = 0;

  // 2. 新开/重连标签页发送 ui.hello 时立即同步当前 owner='user'
  const tab3Frames: Record<string, unknown>[] = [];
  bridge.onConnect('conn-3', user, text => { tab3Frames.push(JSON.parse(text)); return true; });
  bridge.onMessage('conn-3', JSON.stringify({ type: 'ui.hello', session_id: 'sess-3', route: '#channel/ch1', rev: 2, focused: false }));
  assert.equal(tab3Frames.length, 1);
  assert.equal(tab3Frames[0].type, 'ui.control.updated');
  assert.equal(tab3Frames[0].owner, 'user');
  assert.equal(tab3Frames[0].session_id, 'sess-1');
  bridge.onDisconnect('conn-3');

  // 3. 接管期间：Agent 发起的 ui.navigate / ui.act / ui.draft_save 全部以 CONFLICT + USER_TAKEN_OVER 拒绝，且零副作用
  const navBlocked = await daemon.catalog.execute({ name: 'ui.navigate', arguments: { route: '#system', label: '切去系统页' } }, chat);
  assert.ok('error' in navBlocked);
  assert.equal(navBlocked.error.code, 'CONFLICT');
  assert.match(navBlocked.error.message, /USER_TAKEN_OVER/);

  const actBlocked = await daemon.catalog.execute({ name: 'ui.act', arguments: { target: 'filter.keyword', action: 'fill', value: 'x', base_rev: 2 } }, chat);
  assert.ok('error' in actBlocked);
  assert.equal(actBlocked.error.code, 'CONFLICT');
  assert.match(actBlocked.error.message, /USER_TAKEN_OVER/);

  const draftBlocked = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '被拦截草稿', summary: '不应落库', spec: { version: 1, theme: { mode: 'dark' } } },
  }, chat);
  assert.ok('error' in draftBlocked);
  assert.equal(draftBlocked.error.code, 'CONFLICT');
  assert.match(draftBlocked.error.message, /USER_TAKEN_OVER/);
  assert.equal(store.getUiState(user).draft, null, 'USER_TAKEN_OVER 时不得保存草稿');
  assert.equal(tab1Frames.length, 0, 'USER_TAKEN_OVER 时不得推送 ui.presence 或 ui.rpc');

  // 4. 接管期间：只读命令（ui.manifest / ui.snapshot / ui.version_list）与用户自主命令（ui.draft_save / ui.version_discard）继续放行
  const manifestOk = await daemon.catalog.execute({ name: 'ui.manifest', arguments: {} }, chat);
  assert.ok('result' in manifestOk);
  assert.equal(tab1Frames.filter(f => f.type === 'ui.presence').length, 0, '接管期间 ui.manifest 不应广播生成态光标');

  const verListOk = await daemon.catalog.execute({ name: 'ui.version_list', arguments: {} }, chat);
  assert.ok('result' in verListOk);

  const snapCall = daemon.catalog.execute({ name: 'ui.snapshot', arguments: {} }, chat);
  const snapRpc = tab1Frames.find(f => f.type === 'ui.rpc') as { rpc_id: string; method: string } | undefined;
  assert.ok(snapRpc);
  assert.equal(snapRpc.method, 'ui.snapshot');
  bridge.onMessage('conn-1', JSON.stringify({ type: 'ui.rpc.result', rpc_id: snapRpc.rpc_id, ok: true, result: { route: '#channel/ch1', rev: 2 } }));
  const snapRes = await snapCall;
  assert.ok('result' in snapRes);

  const userDraftOk = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '用户自建草稿', summary: '接管期间用户可自由操作', spec: { version: 1, theme: { mode: 'dark' } } },
  }, user);
  assert.ok('result' in userDraftOk);
  const userDiscardOk = await daemon.catalog.execute({ name: 'ui.version_discard', arguments: {} }, user);
  assert.ok('result' in userDiscardOk);
  tab1Frames.length = 0;
  tab2Frames.length = 0;

  // 5. 从另一标签页（conn-2）交还控制权（owner: 'agent'）后立即恢复 Agent 操作，并校验全量遥测字段
  bridge.onMessage('conn-2', JSON.stringify({ type: 'ui.control', session_id: 'sess-2', owner: 'agent', channel_id: 'ch1' }));
  assert.equal(bridge.isUserTakenOver(user), false);
  const handbackFrame = tab1Frames.find(f => f.type === 'ui.control.updated');
  assert.ok(handbackFrame);
  assert.equal(handbackFrame.owner, 'agent');
  tab1Frames.length = 0;

  const navOkCall = daemon.catalog.execute({ name: 'ui.navigate', arguments: { route: '#system', label: '打开系统页' } }, chat);
  const navPresence = tab1Frames.find(f => f.type === 'ui.presence');
  assert.ok(navPresence);
  assert.equal(navPresence.state, 'navigating');
  assert.equal(navPresence.action, 'navigate');
  assert.equal(navPresence.route, '#system');
  assert.equal(navPresence.label, '打开系统页');
  assert.equal(typeof navPresence.at, 'string');
  const navRpc = tab1Frames.find(f => f.type === 'ui.rpc') as { rpc_id: string };
  bridge.onMessage('conn-1', JSON.stringify({ type: 'ui.rpc.result', rpc_id: navRpc.rpc_id, ok: true, result: { route: '#system', rev: 3 } }));
  assert.ok('result' in await navOkCall);
  tab1Frames.length = 0;

  const actOkCall = daemon.catalog.execute({ name: 'ui.act', arguments: { target: 'filter.keyword', action: 'fill', value: 'err', base_rev: 3 } }, chat);
  const actPresence = tab1Frames.find(f => f.type === 'ui.presence');
  assert.ok(actPresence);
  assert.equal(actPresence.state, 'acting');
  assert.equal(actPresence.action, 'fill');
  assert.equal(actPresence.target, 'filter.keyword');
  assert.equal(typeof actPresence.at, 'string');
  const actRpc = tab1Frames.find(f => f.type === 'ui.rpc') as { rpc_id: string };
  bridge.onMessage('conn-1', JSON.stringify({ type: 'ui.rpc.result', rpc_id: actRpc.rpc_id, ok: true, result: { ok: true, rev: 4 } }));
  assert.ok('result' in await actOkCall);
  tab1Frames.length = 0;

  const draftOk = await daemon.catalog.execute({
    name: 'ui.draft_save',
    arguments: { title: '暗夜主题', summary: '恢复控制后保存', stage: 'theme', target: 'theme', spec: { version: 1, theme: { mode: 'dark' } } },
  }, chat);
  assert.ok('result' in draftOk);
  const draftPresence = tab1Frames.find(f => f.type === 'ui.presence');
  assert.ok(draftPresence);
  assert.equal(draftPresence.state, 'generating');
  assert.equal(draftPresence.phase, 'generating');
  assert.equal(draftPresence.action, 'draft_save');
  assert.equal(draftPresence.stage, 'theme');
  assert.equal(draftPresence.target, 'theme');
  assert.equal(draftPresence.rev, 1);
  assert.equal(typeof draftPresence.at, 'string');
  tab1Frames.length = 0;

  const confirmOk = await daemon.catalog.execute({
    name: 'ui.confirm',
    arguments: { title: '发布主题', summary: '确认保存新版 UI', target: 'theme', confirm_action: 'ui.version_publish' },
  }, chat);
  assert.ok('result' in confirmOk);
  const confirmPresence = tab1Frames.find(f => f.type === 'ui.presence');
  assert.ok(confirmPresence);
  assert.equal(confirmPresence.state, 'confirming');
  assert.equal(confirmPresence.action, 'confirm');
  assert.equal(confirmPresence.target, 'theme');
  assert.equal(confirmPresence.label, '发布主题');
  assert.equal(typeof confirmPresence.at, 'string');
  tab1Frames.length = 0;

  // 6. 持有接管的标签页断开时自动释放控制权并广播给剩余标签页
  bridge.onMessage('conn-1', JSON.stringify({ type: 'ui.control', session_id: 'sess-1', owner: 'user', channel_id: 'ch1' }));
  assert.equal(bridge.isUserTakenOver(user), true);
  tab2Frames.length = 0;
  bridge.onDisconnect('conn-1');
  assert.equal(bridge.isUserTakenOver(user), false, '接管标签页断开后应自动释放控制权');
  const autoRelease = tab2Frames.find(f => f.type === 'ui.control.updated');
  assert.ok(autoRelease, '应向剩余标签页广播自动交还');
  assert.equal(autoRelease.owner, 'agent');
  tab2Frames.length = 0;

  // 7. clearPresence 下发带 reason 与 agent/role 的 idle 帧
  bridge.clearPresence({ user_id: user, channel_id: 'ch1', agent: chat, role: 'main', reason: 'done' });
  const cleared = tab2Frames.find(f => f.type === 'ui.presence');
  assert.ok(cleared);
  assert.equal(cleared.state, 'idle');
  assert.equal(cleared.phase, 'idle');
  assert.equal(cleared.channel_id, 'ch1');
  assert.equal(cleared.agent, chat);
  assert.equal(cleared.role, 'main');
  assert.equal(cleared.reason, 'done');
  assert.equal(typeof cleared.at, 'string');
});

test('Live Control 回归：跨标签页 ui.control(owner=user) 立即拒绝在途 ui.act/ui.navigate，不阻断 ui.snapshot 与他人 RPC', async () => {
  const bridge = createUiBridge();
  const aliceTab1Frames: Record<string, unknown>[] = [];
  const aliceTab2Frames: Record<string, unknown>[] = [];
  const bobFrames: Record<string, unknown>[] = [];

  bridge.onConnect('alice-1', 'user:alice', text => { aliceTab1Frames.push(JSON.parse(text)); return true; });
  bridge.onConnect('alice-2', 'user:alice', text => { aliceTab2Frames.push(JSON.parse(text)); return true; });
  bridge.onConnect('bob-1', 'user:bob', text => { bobFrames.push(JSON.parse(text)); return true; });

  bridge.onMessage('alice-1', JSON.stringify({ type: 'ui.hello', session_id: 's-a1', route: '#channel', rev: 1, focused: true }));
  bridge.onMessage('alice-2', JSON.stringify({ type: 'ui.hello', session_id: 's-a2', route: '#channel', rev: 1, focused: false }));
  bridge.onMessage('bob-1', JSON.stringify({ type: 'ui.hello', session_id: 's-b1', route: '#channel', rev: 1, focused: true }));
  aliceTab1Frames.length = 0;
  aliceTab2Frames.length = 0;
  bobFrames.length = 0;

  const actRpc = bridge.callClient('user:alice', 'ui.act', { target: 'btn-1', action: 'click' }, 5000);
  const navRpc = bridge.callClient('user:alice', 'ui.navigate', { route: '#rules' }, 5000);
  const snapRpc = bridge.callClient('user:alice', 'ui.snapshot', { include_elements: true }, 5000);
  const bobActRpc = bridge.callClient('user:bob', 'ui.act', { target: 'btn-2', action: 'click' }, 5000);

  const snapFrame = aliceTab1Frames.find(f => f.type === 'ui.rpc' && f.method === 'ui.snapshot');
  const bobActFrame = bobFrames.find(f => f.type === 'ui.rpc' && f.method === 'ui.act');
  assert.ok(snapFrame && typeof snapFrame.rpc_id === 'string');
  assert.ok(bobActFrame && typeof bobActFrame.rpc_id === 'string');

  // 另一标签页 alice-2 发起接管 -> 立即拒绝 user:alice 在途写 RPC，不中断只读 snapshot 与 bob 的写入
  bridge.onMessage('alice-2', JSON.stringify({ type: 'ui.control', session_id: 's-a2', owner: 'user', channel_id: 'ch1' }));

  await assert.rejects(actRpc, err => err instanceof CmdError && err.code === 'CONFLICT' && /USER_TAKEN_OVER/.test(err.message));
  await assert.rejects(navRpc, err => err instanceof CmdError && err.code === 'CONFLICT' && /USER_TAKEN_OVER/.test(err.message));

  bridge.onMessage('alice-1', JSON.stringify({ type: 'ui.rpc.result', rpc_id: snapFrame.rpc_id, ok: true, result: { route: '#channel', rev: 1 } }));
  bridge.onMessage('bob-1', JSON.stringify({ type: 'ui.rpc.result', rpc_id: bobActFrame.rpc_id, ok: true, result: { ok: true } }));

  assert.deepEqual(await snapRpc, { route: '#channel', rev: 1 });
  assert.deepEqual(await bobActRpc, { ok: true });
});

test('Declarative Effects：theme.effects 校验、merge 深度合并与 null 重置、预设继承、非法值拦截与 ui.manifest 暴露', () => {
  // 1. 合法完整 theme.effects（含 hex/rgb/rgba/hsl/oklch/color-mix）通过校验
  const validSpec = validateSystemUiSpec({
    version: 1,
    theme: {
      mode: 'dark',
      surface: 'glass',
      effects: {
        glass_opacity: 0.78,
        glass_blur: 20,
        scrim_color: 'color-mix(in srgb, #0f172a 80%, transparent)',
        scrim_opacity: 0.55,
        aura_style: 'neon',
        aura_opacity: 0.85,
        aura_colors: ['#38bdf8', 'oklch(0.68 0.22 295)', 'rgba(236, 72, 153, 0.9)'],
        backdrop_effect: 'aurora-mesh',
        backdrop_opacity: 0.32,
        motion_intensity: 'vivid',
      },
    },
    presets: [
      {
        id: 'prism_focus',
        label: '棱镜专注',
        theme: {
          effects: {
            aura_style: 'prism',
            backdrop_effect: 'grid-glow',
          },
        },
      },
    ],
  });
  assert.equal(validSpec.theme?.effects?.aura_style, 'neon');
  assert.equal(validSpec.theme?.effects?.glass_blur, 20);
  assert.deepEqual(validSpec.theme?.effects?.aura_colors, ['#38bdf8', 'oklch(0.68 0.22 295)', 'rgba(236, 72, 153, 0.9)']);

  // 2. resolveEffectiveSystemUiSpec 深度合并预设 effects，保留基础未覆盖子字段
  const effective = resolveEffectiveSystemUiSpec(validSpec, 'prism_focus');
  assert.equal(effective?.theme?.effects?.aura_style, 'prism');
  assert.equal(effective?.theme?.effects?.backdrop_effect, 'grid-glow');
  assert.equal(effective?.theme?.effects?.glass_opacity, 0.78, '未覆盖的基础 glass_opacity 保留');
  assert.equal(effective?.theme?.effects?.scrim_opacity, 0.55, '未覆盖的基础 scrim_opacity 保留');

  // 3. 非法色值注入、越界数值、非法枚举与 tokens 绕过 --fx-* 均以 INVALID_ARGUMENTS 拒绝
  const invalidCases: Array<[string, Record<string, unknown>]> = [
    ['url 注入', { scrim_color: 'url(https://evil.example/x.png)' }],
    ['var 注入', { scrim_color: 'var(--bg)' }],
    ['expression 注入', { scrim_color: 'expression(alert(1))' }],
    ['分号注入', { scrim_color: '#0f172a; background: red' }],
    ['花括号注入', { scrim_color: '#0f172a { color: red }' }],
    ['超长色值', { scrim_color: `rgb(${'1'.repeat(75)}, 0, 0)` }],
    ['glass_opacity 过低', { glass_opacity: 0.1 }],
    ['glass_opacity 过高', { glass_opacity: 1.0 }],
    ['glass_blur 越界', { glass_blur: 48 }],
    ['scrim_opacity 越界', { scrim_opacity: 0.95 }],
    ['aura_opacity 越界', { aura_opacity: 0.05 }],
    ['backdrop_opacity 越界', { backdrop_opacity: 0.8 }],
    ['非法 aura_style', { aura_style: 'laser' }],
    ['非法 backdrop_effect', { backdrop_effect: 'matrix-rain' }],
    ['非法 motion_intensity', { motion_intensity: 'hyper' }],
    ['空 aura_colors', { aura_colors: [] }],
    ['超过 3 色 aura_colors', { aura_colors: ['#111', '#222', '#333', '#444'] }],
    ['aura_colors 含非法色值', { aura_colors: ['#38bdf8', 'javascript:alert(1)'] }],
  ];
  for (const [label, effects] of invalidCases) {
    assert.throws(
      () => validateSystemUiSpec({ version: 1, theme: { effects } }),
      (err: unknown) => err instanceof CmdError && err.code === 'INVALID_ARGUMENTS',
      `应拒绝非法 theme.effects：${label}`,
    );
  }
  assert.throws(
    () => validateSystemUiSpec({ version: 1, theme: { tokens: { '--fx-glass-opacity': '0.01' } } }),
    (err: unknown) => err instanceof CmdError && err.code === 'INVALID_ARGUMENTS',
    'theme.tokens 禁止直接设置 --fx-* 绕过安全钳制',
  );

  // 4. ui.manifest 暴露 effects_schema
  const manifest = buildUiManifest();
  assert.equal(manifest.effects_schema.path, 'theme.effects');
  assert.deepEqual(manifest.effects_schema.fields.aura_style.values, ['aurora', 'neon', 'pulse', 'prism', 'minimal', 'none']);
  assert.deepEqual(manifest.effects_schema.fields.backdrop_effect.values, ['none', 'aurora-mesh', 'grid-glow', 'spotlight', 'vignette']);
  assert.deepEqual(manifest.effects_schema.fields.motion_intensity.values, ['calm', 'normal', 'vivid']);
  assert.equal(manifest.effects_schema.fields.glass_opacity.min, 0.45);
  assert.equal(manifest.effects_schema.fields.glass_opacity.max, 0.98);
});

test('Declarative Effects 端到端：ui.draft_save merge/null 重置、ui.preset_apply/reset/discard 与单步 presence fx 透传', async t => {
  const { store, bridge, daemon } = await setupEnv(t);
  const { catalog } = daemon;
  const user = 'user:admin';
  const chat = 'main.ch1.local';
  assert.ok('result' in await catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '调整视觉特效' } }, user));

  const frames: Record<string, unknown>[] = [];
  bridge.onConnect('conn-fx', user, text => { frames.push(JSON.parse(text)); return true; });
  bridge.onMessage('conn-fx', JSON.stringify({ type: 'ui.hello', session_id: 's-fx', route: '#channel/ch1', rev: 1, focused: true }));
  frames.length = 0;

  // 1. 首次 ui.draft_save 保存 effects 并带单步 fx 透传至 ui.presence
  const save1 = await catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: '赛博玻璃',
      summary: '开启玻璃与霓虹光效',
      stage: 'theme',
      fx: { aura_style: 'prism', aura_opacity: 0.9, aura_colors: ['#38bdf8', '#a855f7'] },
      spec: {
        version: 1,
        theme: {
          mode: 'dark',
          effects: {
            glass_opacity: 0.72,
            glass_blur: 22,
            scrim_color: '#0f172a',
            scrim_opacity: 0.6,
            aura_style: 'neon',
            aura_opacity: 0.8,
            backdrop_effect: 'aurora-mesh',
            backdrop_opacity: 0.3,
            motion_intensity: 'vivid',
          },
        },
        presets: [
          { id: 'calm', label: '沉静', theme: { effects: { aura_style: 'minimal', motion_intensity: 'calm' } } },
        ],
      },
    },
  }, chat);
  assert.ok('result' in save1);
  const draftPresence = frames.find(f => f.type === 'ui.presence');
  assert.ok(draftPresence);
  assert.deepEqual(draftPresence.fx, { aura_style: 'prism', aura_opacity: 0.9, aura_colors: ['#38bdf8', '#a855f7'] });
  frames.length = 0;

  // 2. merge: true 增量更新部分子字段并用 null 清除 scrim_color，保留未触碰子字段
  const save2 = await catalog.execute({
    name: 'ui.draft_save',
    arguments: {
      title: '赛博玻璃 v2',
      summary: '调整模糊度并清除蒙板色',
      merge: true,
      spec: {
        theme: {
          effects: {
            glass_blur: 14,
            scrim_color: null,
          },
        },
      },
    },
  }, chat);
  assert.ok('result' in save2);
  const afterMerge = store.getUiState(user).draft?.spec as { theme?: { effects?: Record<string, unknown> } };
  assert.equal(afterMerge.theme?.effects?.glass_blur, 14);
  assert.equal(afterMerge.theme?.effects?.glass_opacity, 0.72, '未修改子字段保留');
  assert.equal('scrim_color' in (afterMerge.theme?.effects ?? {}), false, 'null 应清除该子字段回默认');
  frames.length = 0;

  // 3. ui.preset_apply 切换预设，ui.version_discard 清除草稿
  const appliedPreset = await catalog.execute({ name: 'ui.preset_apply', arguments: { preset_id: 'calm' } }, user);
  assert.ok('result' in appliedPreset);
  assert.equal(store.getUiState(user).active_preset_id, 'calm');
  const discarded = await catalog.execute({ name: 'ui.version_discard', arguments: {} }, user);
  assert.ok('result' in discarded);
  assert.equal(store.getUiState(user).draft, null);
  assert.equal(store.getUiState(user).active_preset_id, null);
  frames.length = 0;

  // 4. ui.navigate / ui.act / ui.confirm 携带合法 fx 透传至 ui.presence，非法 fx 拒绝
  const navPromise = catalog.execute({
    name: 'ui.navigate',
    arguments: { route: '#rules', fx: { aura_style: 'pulse', aura_opacity: 0.75, aura_colors: ['#22d3ee'] } },
  }, chat);
  const navRpc = frames.find(f => f.type === 'ui.rpc' && f.method === 'ui.navigate');
  const navPresence = frames.find(f => f.type === 'ui.presence' && f.state === 'navigating');
  assert.ok(navRpc && typeof navRpc.rpc_id === 'string');
  assert.deepEqual(navPresence?.fx, { aura_style: 'pulse', aura_opacity: 0.75, aura_colors: ['#22d3ee'] });
  bridge.onMessage('conn-fx', JSON.stringify({ type: 'ui.rpc.result', rpc_id: navRpc.rpc_id, ok: true, result: { route: '#rules', rev: 2 } }));
  assert.ok('result' in await navPromise);
  frames.length = 0;

  const actPromise = catalog.execute({
    name: 'ui.act',
    arguments: { target: 'filter-input', action: 'focus', base_rev: 2, fx: { aura_style: 'neon', aura_colors: ['#f43f5e', '#fb923c'] } },
  }, chat);
  const actRpc = frames.find(f => f.type === 'ui.rpc' && f.method === 'ui.act');
  const actPresence = frames.find(f => f.type === 'ui.presence' && f.state === 'acting');
  assert.ok(actRpc && typeof actRpc.rpc_id === 'string');
  assert.deepEqual(actPresence?.fx, { aura_style: 'neon', aura_colors: ['#f43f5e', '#fb923c'] });
  bridge.onMessage('conn-fx', JSON.stringify({ type: 'ui.rpc.result', rpc_id: actRpc.rpc_id, ok: true, result: { ok: true, rev: 3 } }));
  assert.ok('result' in await actPromise);
  frames.length = 0;

  const confirmRes = await catalog.execute({
    name: 'ui.confirm',
    arguments: { title: '确认视觉方案', summary: '发布新视觉特效', fx: { aura_style: 'minimal', aura_opacity: 0.6 } },
  }, chat);
  assert.ok('result' in confirmRes);
  const confirmPresence = frames.find(f => f.type === 'ui.presence' && f.state === 'confirming');
  assert.deepEqual(confirmPresence?.fx, { aura_style: 'minimal', aura_opacity: 0.6 });

  const badFxNav = await catalog.execute({
    name: 'ui.navigate',
    arguments: { route: '#rules', fx: { aura_colors: ['url(https://evil.test/a.png)'] } },
  }, chat);
  assert.ok('error' in badFxNav && badFxNav.error.code === 'INVALID_ARGUMENTS');

  const badFxAct = await catalog.execute({
    name: 'ui.act',
    arguments: { target: 'filter-input', action: 'focus', base_rev: 3, fx: { aura_opacity: 0.01 } },
  }, chat);
  assert.ok('error' in badFxAct && badFxAct.error.code === 'INVALID_ARGUMENTS');
});

test('Batch 4：UI_TARGET_REGISTRY 覆盖项目设置/频道设置与成员管理页，严格拦截 human-only 目标并放行 project.auto_run.info', async t => {
  const { daemon, bridge } = await setupEnv(t);
  const user = 'user:admin';
  const chat = 'main.ch1.local';

  // 1. ui.manifest 暴露 #project-settings 与 #settings/users 目标注册表
  const manifestRes = await daemon.catalog.execute({ name: 'ui.manifest', arguments: {} }, chat);
  assert.ok('result' in manifestRes);
  const registry = (manifestRes.result as { target_registry: typeof UI_TARGET_REGISTRY }).target_registry;
  assert.ok(registry.routes['#project-settings']);
  assert.ok(registry.routes['#settings/users']);
  assert.ok(registry.routes['#project-settings'].safe_clicks.includes('project.auto_run.info'));
  assert.ok(registry.routes['#project-settings'].human_only.includes('project.auto_run'));
  assert.ok(registry.routes['#project-settings'].human_only.includes('channel.settings.save'));
  assert.ok(registry.routes['#settings/users'].safe_clicks.includes('settings.users.add'));
  assert.ok(registry.routes['#settings/users'].human_only.includes('modal.user.create_submit'));
  assert.ok(registry.routes['#settings/users'].human_only.includes('modal.user_reset.submit'));

  // 2. 服务端 human-only 正则拦截项目/成员高危目标，但放行安全点击 project.auto_run.info
  await daemon.catalog.execute({ name: 'channel.post', arguments: { channel: 'ch1', body: '开始共驾' } }, user);
  const frames: Record<string, unknown>[] = [];
  bridge.onConnect('conn-b4', user, text => { frames.push(JSON.parse(text)); return true; });
  bridge.onMessage('conn-b4', JSON.stringify({ type: 'ui.hello', session_id: 's-b4', route: '#project-settings', rev: 1, focused: true }));

  for (const blockedTarget of [
    'project.auto_run',
    'project.delete.confirm',
    'project.role.model.main',
    'channel.settings.save',
    'channel.settings.grants.save',
    'modal.user.create_submit',
    'modal.user_reset.submit',
    'settings.users.disable.u1',
    'modal.user_detail.save',
    'modal.user.is_owner',
  ]) {
    const res = await daemon.catalog.execute({
      name: 'ui.act',
      arguments: { target: blockedTarget, action: 'click', base_rev: 1 },
    }, chat);
    assert.ok('error' in res && res.error.code === 'FORBIDDEN', `应拦截 human-only 目标：${blockedTarget}`);
  }

  // 先缓存包含 project.auto_run.info 安全点击的快照，验证服务端放行
  frames.length = 0;
  const snapPromise = daemon.catalog.execute({ name: 'ui.snapshot', arguments: {} }, chat);
  await new Promise(r => setImmediate(r));
  const snapRpc = frames.find(f => f.type === 'ui.rpc' && f.method === 'ui.snapshot') as { rpc_id: string };
  assert.ok(snapRpc);
  bridge.onMessage('conn-b4', JSON.stringify({
    type: 'ui.rpc.result',
    rpc_id: snapRpc.rpc_id,
    ok: true,
    result: {
      route: '#project-settings',
      rev: 1,
      elements: [
        { target: 'project.auto_run.info', tag: 'button', text: '了解自动执行', safe_click: 'view_detail', human_only: false },
      ],
    },
  }));
  assert.ok('result' in await snapPromise);

  frames.length = 0;
  const okInfo = daemon.catalog.execute({
    name: 'ui.act',
    arguments: { target: 'project.auto_run.info', action: 'click', base_rev: 1 },
  }, chat);
  await new Promise(r => setImmediate(r));
  const actRpc = frames.find(f => f.type === 'ui.rpc' && f.method === 'ui.act') as { rpc_id: string } | undefined;
  assert.ok(actRpc, 'project.auto_run.info 属于安全点击，不应被 project.auto_run 规则误伤');
  bridge.onMessage('conn-b4', JSON.stringify({ type: 'ui.rpc.result', rpc_id: actRpc.rpc_id, ok: true, result: { ok: true, rev: 2 } }));
  assert.ok('result' in await okInfo);
});
