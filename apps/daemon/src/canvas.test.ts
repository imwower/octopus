import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { z } from 'zod';
import { agentAddress } from './address.ts';
import { registerArtifactCmds } from './artifact.ts';
import { createAuth, openPasswords } from './auth.ts';
import {
  CANVAS_SANDBOX_CSP,
  MAX_CANVAS_HTML_BYTES,
  canonicalArgsHash,
  createCanvasDirect,
  isCanvasPermanentlyDenied,
  registerCanvasCmds,
  renderCanvasSandboxDocument,
} from './canvas.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { READ_ONLY } from './runner.ts';
import { createSchedules } from './schedules.ts';
import { openStore } from './store.ts';
import { createUiBridge, registerUiCopilotCmds } from './ui-copilot.ts';

function connectWs(port: number, cookie: string) {
  return new Promise<{
    nextJson(timeoutMs?: number): Promise<Record<string, unknown>>;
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
        'sec-websocket-key': Buffer.alloc(16, 7).toString('base64'),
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
        nextJson(timeoutMs = 3000) {
          const existing = messages.shift();
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('等待 WS 消息超时')), timeoutMs);
            waiters.push(msg => {
              clearTimeout(timer);
              res(msg);
            });
          });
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

async function setupEnv(t: import('node:test').TestContext, opts?: { denyChannelForUser?: string; extraReadOnly?: string[] }) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-canvas-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(join(dir, 'test.sqlite'));
  t.after(() => store.close());
  const now = new Date('2026-12-06T12:00:00.000Z');
  let tick = 0;
  const clock = () => new Date(now.getTime() + (tick++) * 1000);

  store.addProject({ id: 'p1', name: 'p1', kind: 'user', auto_run: false, created_at: now.toISOString() });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'general', created_at: now.toISOString() });
  store.addChannel({ id: 'ch2', project: 'p1', name: 'other', created_at: now.toISOString() });

  const extraReadOnly = new Set(opts?.extraReadOnly ?? []);
  const baseMailbox = createMailbox({
    store,
    now: clock,
    ...(extraReadOnly.size ? { readOnly: name => READ_ONLY.includes(name) || extraReadOnly.has(name) } : {}),
  });
  const mailbox = opts?.denyChannelForUser
    ? {
        ...baseMailbox,
        canRead(caller: string, channel: string) {
          if (channel === opts.denyChannelForUser && caller === 'user:admin') return false;
          return baseMailbox.canRead(caller, channel);
        },
      }
    : baseMailbox;

  const passwords = openPasswords(dir);
  await passwords.set('secret-pass-123');
  const auth = createAuth({ passwords });
  const uiBridge = createUiBridge();
  const daemon = createDaemon({ auth, mailbox, uiBridge, uiStore: store, assets: { store, root: dir } });
  registerUiCopilotCmds(daemon.register, { store, mailbox, bridge: uiBridge, now: clock });
  registerCanvasCmds(daemon.register, { store, mailbox, emitCanvas: daemon.emitCanvas, uiBridge, now: clock });

  daemon.server.listen(0, '127.0.0.1');
  await once(daemon.server, 'listening');
  t.after(() => new Promise<void>(resolve => {
    daemon.sockets.closeAll();
    daemon.server.close(() => resolve());
  }));
  const addr = daemon.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const port = addr.port;
  const loginRes = await auth.login('admin', 'secret-pass-123');
  assert.ok('session' in loginRes);
  const cookie = `octopus_session=${loginRes.session}`;
  const chatToken = daemon.agents.issue(agentAddress('main', 'ch1'));

  const httpRequest = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string; json: () => any }>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const reqHeaders: Record<string, string> = { ...headers };
      if (payload !== undefined) {
        reqHeaders['content-type'] = 'application/json';
        reqHeaders['content-length'] = String(Buffer.byteLength(payload));
      }
      const req = request({ host: '127.0.0.1', port, path, method, headers: reqHeaders }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: text,
            json: () => JSON.parse(text),
          });
        });
      });
      req.on('error', reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });

  const httpGet = (path: string, headers: Record<string, string> = {}) => httpRequest('GET', path, undefined, headers);

  return { dir, store, daemon, uiBridge, port, cookie, chatToken, httpGet, httpRequest };
}

test('canvas.create / update / list / get / rollback 全生命周期与幂等回滚', async t => {
  const env = await setupEnv(t);
  {
    const chat = agentAddress('main', 'ch1');
    const user = 'user:admin';

    // 1. Agent 创建画布：故意传入外部 project/channel，应被忽略并自动绑定自身所在 (p1, ch1)
    const created = await env.daemon.catalog.execute({
      name: 'canvas.create',
      arguments: {
        project: 'evil-project',
        channel: 'ch2',
        title: '营收看板',
        kind: 'html',
        summary: '初版仪表盘',
        html: '<main><h1>v1</h1></main>',
        data_sources: ['overview', 'projects', 'overview'],
      },
    }, chat);
    assert.ok('result' in created);
    const c1 = (created.result as { canvas: any }).canvas;
    assert.match(c1.id, /^cnv_[0-9a-f]{16}$/);
    assert.match(c1.version_id, /^cnvv_[0-9a-f]{16}$/);
    assert.equal(c1.project, 'p1');
    assert.equal(c1.channel, 'ch1');
    assert.equal(c1.current_version, 1);
    assert.equal(c1.version, 1);
    assert.deepEqual(c1.data_sources, ['overview', 'projects']);
    assert.equal(c1.versions.length, 1);
    assert.equal('html' in c1.versions[0], false);

    // 2. 更新到 v2、v3（版本号严格递增，不传 title 保留原标题，传 title 更新标题）
    const upd2 = await env.daemon.catalog.execute({
      name: 'canvas.update',
      arguments: {
        canvas_id: c1.id,
        summary: '加入筛选器',
        html: '<main><h1>v2</h1></main>',
      },
    }, chat);
    assert.ok('result' in upd2);
    const c2 = (upd2.result as { canvas: any }).canvas;
    assert.equal(c2.current_version, 2);
    assert.equal(c2.version, 2);
    assert.equal(c2.title, '营收看板');
    assert.deepEqual(c2.data_sources, ['overview', 'projects']);

    const upd3 = await env.daemon.catalog.execute({
      name: 'canvas.update',
      arguments: {
        canvas_id: c1.id,
        title: '营收看板（季度版）',
        summary: '支持季度对比',
        html: '<main><h1>v3</h1></main>',
        data_sources: ['overview'],
      },
    }, user);
    assert.ok('result' in upd3);
    const c3 = (upd3.result as { canvas: any }).canvas;
    assert.equal(c3.current_version, 3);
    assert.equal(c3.title, '营收看板（季度版）');
    assert.equal(c3.versions.length, 3);

    // 3. canvas.list 返回摘要（不含 html）
    const listed = await env.daemon.catalog.execute({ name: 'canvas.list', arguments: {} }, chat);
    assert.ok('result' in listed);
    const listRes = listed.result as { canvases: any[] };
    assert.equal(listRes.canvases.length, 1);
    assert.equal(listRes.canvases[0].id, c1.id);
    assert.equal(listRes.canvases[0].current_version, 3);
    assert.equal(listRes.canvases[0].version_count, 3);
    assert.equal('html' in listRes.canvases[0], false);

    // 4. canvas.get 支持指定历史版本与 include_html: false
    const getV1 = await env.daemon.catalog.execute({
      name: 'canvas.get',
      arguments: { canvas_id: c1.id, version: 1 },
    }, chat);
    assert.ok('result' in getV1);
    assert.equal((getV1.result as { canvas: any }).canvas.html, '<main><h1>v1</h1></main>');

    const getNoHtml = await env.daemon.catalog.execute({
      name: 'canvas.get',
      arguments: { canvas_id: c1.id, include_html: false },
    }, user);
    assert.ok('result' in getNoHtml);
    assert.equal('html' in (getNoHtml.result as { canvas: any }).canvas, false);
    assert.equal((getNoHtml.result as { canvas: any }).canvas.versions.length, 3);

    // 5. canvas.rollback 幂等与前后自由切换（不删除历史版本）
    const rbSame = await env.daemon.catalog.execute({
      name: 'canvas.rollback',
      arguments: { canvas_id: c1.id, version: 3 },
    }, user);
    assert.ok('result' in rbSame);
    assert.equal((rbSame.result as any).changed, false);

    const rbTo1 = await env.daemon.catalog.execute({
      name: 'canvas.rollback',
      arguments: { canvas_id: c1.id, version: 1 },
    }, user);
    assert.ok('result' in rbTo1);
    assert.equal((rbTo1.result as any).changed, true);
    assert.equal((rbTo1.result as any).canvas.current_version, 1);
    assert.equal((rbTo1.result as any).canvas.title, '营收看板');
    assert.equal((rbTo1.result as any).canvas.versions.length, 3);

    // 再切回 v3，确认所有历史版本均保留
    const rbBack3 = await env.daemon.catalog.execute({
      name: 'canvas.rollback',
      arguments: { canvas_id: c1.id, version: 3 },
    }, user);
    assert.ok('result' in rbBack3);
    assert.equal((rbBack3.result as any).changed, true);
    assert.equal((rbBack3.result as any).canvas.current_version, 3);
    assert.equal((rbBack3.result as any).canvas.title, '营收看板（季度版）');
  }
});

test('canvas 权限隔离、大小上限与参数校验', async t => {
  const env = await setupEnv(t);
  {
    const chatCh1 = agentAddress('main', 'ch1');
    const chatCh2 = agentAddress('main', 'ch2');
    const user = 'user:admin';

    // 超 256 KiB 返回 INVALID_ARGUMENTS
    const tooLarge = await env.daemon.catalog.execute({
      name: 'canvas.create',
      arguments: {
        title: '超大画布',
        html: 'a'.repeat(MAX_CANVAS_HTML_BYTES + 1),
      },
    }, chatCh1);
    assert.ok('error' in tooLarge);
    assert.equal(tooLarge.error.code, 'INVALID_ARGUMENTS');

    // 创建正常画布在 ch1
    const created = await env.daemon.catalog.execute({
      name: 'canvas.create',
      arguments: { title: 'Ch1 画布', html: '<div>ok</div>' },
    }, chatCh1);
    assert.ok('result' in created);
    const canvasId = (created.result as any).canvas.id as string;

    // ch2 的 Agent 不能读取或更新 ch1 的画布
    const crossGet = await env.daemon.catalog.execute({
      name: 'canvas.get',
      arguments: { canvas_id: canvasId },
    }, chatCh2);
    assert.ok('error' in crossGet);
    assert.equal(crossGet.error.code, 'FORBIDDEN');

    const crossUpdate = await env.daemon.catalog.execute({
      name: 'canvas.update',
      arguments: { canvas_id: canvasId, html: '<div>hijack</div>' },
    }, chatCh2);
    assert.ok('error' in crossUpdate);
    assert.equal(crossUpdate.error.code, 'FORBIDDEN');

    // Agent 不能执行 canvas.rollback（Catalog 对非允许角色隐藏该命令返回 NOT_FOUND）
    const agentRb = await env.daemon.catalog.execute({
      name: 'canvas.rollback',
      arguments: { canvas_id: canvasId, version: 1 },
    }, chatCh1);
    assert.ok('error' in agentRb);
    assert.ok(agentRb.error.code === 'NOT_FOUND' || agentRb.error.code === 'FORBIDDEN');

    // user 不传 project 创建画布返回 INVALID_ARGUMENTS
    const missingProj = await env.daemon.catalog.execute({
      name: 'canvas.create',
      arguments: { channel: 'ch1', title: '无项目', html: '<div>x</div>' },
    }, user);
    assert.ok('error' in missingProj);
    assert.equal(missingProj.error.code, 'INVALID_ARGUMENTS');
  }
});

test('GET /canvas/sandbox 与 GET /canvas/download 鉴权、CSP、桥接注入与隔离校验', async t => {
  const env = await setupEnv(t, { denyChannelForUser: 'ch2' });
  {
    const chatCh1 = agentAddress('main', 'ch1');
    const chatCh2 = agentAddress('main', 'ch2');

    const htmlRes = await env.daemon.catalog.execute({
      name: 'canvas.create',
      arguments: {
        title: '交互原型',
        kind: 'html',
        summary: '含脚本闭合字符',
        html: '<!doctype html><html><head><title>x</title></head><body><div id="app">hi</div><script>window._x = "</script>";</script></body></html>',
      },
    }, chatCh1);
    assert.ok('result' in htmlRes);
    const htmlId = (htmlRes.result as any).canvas.id as string;

    const svgRes = await env.daemon.catalog.execute({
      name: 'canvas.create',
      arguments: {
        title: '系统架构图',
        kind: 'svg',
        summary: '矢量图',
        html: '<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><circle cx="50" cy="50" r="40"/></svg>',
      },
    }, chatCh1);
    assert.ok('result' in svgRes);
    const svgId = (svgRes.result as any).canvas.id as string;

    // 在无权访问的 ch2 创建画布
    const ch2Res = await env.daemon.catalog.execute({
      name: 'canvas.create',
      arguments: { title: '机密画布', html: '<div>secret</div>' },
    }, chatCh2);
    assert.ok('result' in ch2Res);
    const ch2Id = (ch2Res.result as any).canvas.id as string;

    // 未登录 -> 401
    assert.equal((await env.httpGet(`/canvas/sandbox?id=${htmlId}`)).status, 401);
    assert.equal((await env.httpGet(`/canvas/download?id=${htmlId}`)).status, 401);

    // Agent 令牌访问 -> 403
    assert.equal((await env.httpGet(`/canvas/sandbox?id=${htmlId}`, { authorization: `Bearer ${env.chatToken}` })).status, 403);
    assert.equal((await env.httpGet(`/canvas/download?id=${htmlId}`, { authorization: `Bearer ${env.chatToken}` })).status, 403);

    // 无频道读权限 -> 403
    assert.equal((await env.httpGet(`/canvas/sandbox?id=${ch2Id}`, { cookie: env.cookie })).status, 403);
    assert.equal((await env.httpGet(`/canvas/download?id=${ch2Id}`, { cookie: env.cookie })).status, 403);

    // 不存在的画布或版本 -> 404
    assert.equal((await env.httpGet('/canvas/sandbox?id=cnv_0000000000000000', { cookie: env.cookie })).status, 404);
    assert.equal((await env.httpGet(`/canvas/sandbox?id=${htmlId}&v=99`, { cookie: env.cookie })).status, 404);

    // 正常 HTML 沙盒响应
    const sbHtml = await env.httpGet(`/canvas/sandbox?id=${htmlId}&mode=inline`, { cookie: env.cookie });
    assert.equal(sbHtml.status, 200);
    assert.equal(sbHtml.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(sbHtml.headers['cache-control'], 'no-store');
    assert.equal(sbHtml.headers['x-content-type-options'], 'nosniff');
    assert.equal(sbHtml.headers['referrer-policy'], 'no-referrer');
    assert.equal(sbHtml.headers['content-security-policy'], CANVAS_SANDBOX_CSP);
    assert.ok(String(sbHtml.headers['content-security-policy']).includes("connect-src 'none'"));
    assert.ok(String(sbHtml.headers['content-security-policy']).includes("frame-ancestors 'self'"));
    assert.ok(String(sbHtml.headers['content-security-policy']).includes("base-uri 'none'"));
    assert.ok(sbHtml.body.includes("Object.defineProperty(window,'octopus'"));
    assert.ok(sbHtml.body.includes('octopus.canvas.send'));
    assert.ok(sbHtml.body.includes('octopus.canvas.action'));
    assert.ok(sbHtml.body.includes('octopus.canvas.resize'));
    assert.ok(sbHtml.body.includes('ResizeObserver'));
    // 桥接脚本注入在 <head> 内、位于用户 <body> 之前
    assert.ok(sbHtml.body.indexOf("Object.defineProperty(window,'octopus'") < sbHtml.body.indexOf('<div id="app">hi</div>'));

    // 正常 SVG 沙盒响应
    const sbSvg = await env.httpGet(`/canvas/sandbox?id=${svgId}&mode=full`, { cookie: env.cookie });
    assert.equal(sbSvg.status, 200);
    assert.equal(sbSvg.headers['content-security-policy'], CANVAS_SANDBOX_CSP);
    assert.ok(sbSvg.body.includes('<circle cx="50" cy="50" r="40"/>'));
    assert.ok(sbSvg.body.includes("Object.defineProperty(window,'octopus'"));

    // 下载 HTML 与 SVG 响应头
    const dlHtml = await env.httpGet(`/canvas/download?id=${htmlId}`, { cookie: env.cookie });
    assert.equal(dlHtml.status, 200);
    assert.equal(dlHtml.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(dlHtml.headers['x-content-type-options'], 'nosniff');
    assert.equal(dlHtml.headers['cache-control'], 'no-store');
    assert.match(String(dlHtml.headers['content-disposition']), /^attachment; filename=".*\.html"; filename\*=UTF-8''/);
    assert.ok(dlHtml.body.includes('<div id="app">hi</div>'));

    const dlSvg = await env.httpGet(`/canvas/download?id=${svgId}`, { cookie: env.cookie });
    assert.equal(dlSvg.status, 200);
    assert.equal(dlSvg.headers['content-type'], 'image/svg+xml; charset=utf-8');
    assert.match(String(dlSvg.headers['content-disposition']), /^attachment; filename=".*\.svg"; filename\*=UTF-8''/);
    assert.equal(dlSvg.body, '<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><circle cx="50" cy="50" r="40"/></svg>');

    // 桥接脚本对恶意 canvasId 转义安全
    const safeDoc = renderCanvasSandboxDocument({
      canvasId: '</script><img src=x>',
      version: 1,
      title: '<script>alert(1)</script>',
      kind: 'html',
      html: '<p>safe</p>',
      mode: 'full',
    });
    assert.ok(!safeDoc.includes('</script><img'));
    assert.ok(safeDoc.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  }
});

test('channel.post 画布卡片引用校验、canvas.updated WS 广播与审批卡执行 canvas.rollback', async t => {
  const env = await setupEnv(t);
  const ws = await connectWs(env.port, env.cookie);
  t.after(() => ws.close());
  {
    const chatCh1 = agentAddress('main', 'ch1');
    const chatCh2 = agentAddress('main', 'ch2');
    const user = 'user:admin';

    const nextOfType = async (type: string) => {
      for (let i = 0; i < 10; i++) {
        const msg = await ws.nextJson();
        if (msg.type === type) return msg;
      }
      throw new Error(`未收到预期类型的 WS 事件：${type}`);
    };

    // 先由 user 在 ch1 发一条消息建立会话归属（供 ui exec 绑定 _exec_user）
    const userMsg = await env.daemon.catalog.execute({
      name: 'channel.post',
      arguments: { channel: 'ch1', body: '帮我做一个数据看板' },
    }, user);
    assert.ok('result' in userMsg);
    assert.equal((await nextOfType('message')).type, 'message');

    // 创建画布 -> 收到 canvas.updated (created)
    const created = await env.daemon.catalog.execute({
      name: 'canvas.create',
      arguments: { title: '销售大盘', summary: '首版', html: '<div>v1</div>' },
    }, chatCh1);
    assert.ok('result' in created);
    const canvasId = (created.result as any).canvas.id as string;
    const evCreate = await nextOfType('canvas.updated');
    assert.equal(evCreate.type, 'canvas.updated');
    assert.equal(evCreate.action, 'created');
    assert.equal(evCreate.canvas_id, canvasId);
    assert.equal(evCreate.version, 1);

    // 更新到 v2 -> 收到 canvas.updated (updated)
    const updated = await env.daemon.catalog.execute({
      name: 'canvas.update',
      arguments: { canvas_id: canvasId, summary: '新增折线图', html: '<div>v2</div>' },
    }, chatCh1);
    assert.ok('result' in updated);
    const evUpdate = await nextOfType('canvas.updated');
    assert.equal(evUpdate.type, 'canvas.updated');
    assert.equal(evUpdate.action, 'updated');
    assert.equal(evUpdate.version, 2);

    // channel.post 附带当前频道画布引用 -> 成功落库快照并推送 WS message
    const posted = await env.daemon.catalog.execute({
      name: 'channel.post',
      arguments: {
        channel: 'ch1',
        body: '已生成 v2 画布',
        canvas: { id: canvasId },
      },
    }, chatCh1);
    assert.ok('result' in posted);
    const postMsg = posted.result as any;
    assert.deepEqual(postMsg.canvas, {
      id: canvasId,
      version: 2,
      title: '销售大盘',
      summary: '新增折线图',
      kind: 'html',
    });
    const evPost = await nextOfType('message');
    assert.equal(evPost.type, 'message');
    assert.deepEqual((evPost.message as any).canvas, postMsg.canvas);

    // channel.post 引用跨频道画布 -> INVALID_ARGUMENTS；不存在画布/版本 -> NOT_FOUND
    const ch2Canvas = await env.daemon.catalog.execute({
      name: 'canvas.create',
      arguments: { title: '别处画布', html: '<div>other</div>' },
    }, chatCh2);
    assert.ok('result' in ch2Canvas);
    const ch2CanvasId = (ch2Canvas.result as any).canvas.id as string;
    assert.equal((await nextOfType('canvas.updated')).type, 'canvas.updated');

    const crossPost = await env.daemon.catalog.execute({
      name: 'channel.post',
      arguments: { channel: 'ch1', body: '跨频道引用', canvas: { id: ch2CanvasId } },
    }, chatCh1);
    assert.ok('error' in crossPost);
    assert.equal(crossPost.error.code, 'INVALID_ARGUMENTS');

    const missingPost = await env.daemon.catalog.execute({
      name: 'channel.post',
      arguments: { channel: 'ch1', body: '不存在', canvas: { id: 'cnv_ffffffffffffffff' } },
    }, chatCh1);
    assert.ok('error' in missingPost);
    assert.equal(missingPost.error.code, 'NOT_FOUND');

    const missingVerPost = await env.daemon.catalog.execute({
      name: 'channel.post',
      arguments: { channel: 'ch1', body: '版本不存在', canvas: { id: canvasId, version: 99 } },
    }, chatCh1);
    assert.ok('error' in missingVerPost);
    assert.equal(missingVerPost.error.code, 'NOT_FOUND');

    // 审批卡绑定跨频道 canvas.rollback 应被拒绝
    const badCard = await env.daemon.catalog.execute({
      name: 'channel.post',
      arguments: {
        channel: 'ch1',
        body: '尝试跨频道回滚',
        ui: {
          version: 1,
          blocks: [
            {
              type: 'actions',
              items: [{ id: 'rb', label: '回滚', exec: { cmd: 'canvas.rollback', args: { canvas_id: ch2CanvasId, version: 1 } } }],
            },
          ],
        },
      },
    }, chatCh1);
    assert.ok('error' in badCard);
    assert.equal(badCard.error.code, 'FORBIDDEN');

    // 审批卡绑定当前频道 canvas.rollback -> user 通过 channel.ui_respond 一键回滚到 v1
    const confirmCard = await env.daemon.catalog.execute({
      name: 'channel.post',
      arguments: {
        channel: 'ch1',
        body: '是否回滚画布到 v1？',
        ui: {
          version: 1,
          title: '确认回滚画布',
          blocks: [
            { type: 'text', content: '将恢复销售大盘至 v1' },
            {
              type: 'actions',
              items: [
                { id: 'rollback_v1', label: '回滚到 v1', style: 'primary', exec: { cmd: 'canvas.rollback', args: { canvas_id: canvasId, version: 1 } } },
                { id: 'keep', label: '保持现状' },
              ],
            },
          ],
        },
      },
    }, chatCh1);
    assert.ok('result' in confirmCard);
    const cardMsgId = (confirmCard.result as any).id as number;
    assert.equal((await nextOfType('message')).type, 'message');

    const responded = await env.daemon.catalog.execute({
      name: 'channel.ui_respond',
      arguments: { channel: 'ch1', message_id: cardMsgId, action_id: 'rollback_v1' },
    }, user);
    assert.ok('result' in responded);
    const resp = responded.result as any;
    assert.equal(resp.execution.mode, 'executed');
    assert.equal(resp.execution.cmd, 'canvas.rollback');
    assert.equal(resp.execution.canvas_id, canvasId);
    assert.equal(resp.execution.version, 1);

    // afterCommit 先推 canvas.updated (rolled_back)，再推 message 与 message.update
    const rbEv = await nextOfType('canvas.updated');
    assert.equal(rbEv.action, 'rolled_back');
    assert.equal(rbEv.version, 1);
    assert.equal((await nextOfType('message')).type, 'message');
    assert.equal((await nextOfType('message.update')).type, 'message.update');

    // 验证数据库当前版本已切回 v1
    assert.equal(env.store.getCanvas(canvasId)?.current_version, 1);
  }
});

test('旧版 connector_app_v1 数据库平滑兼容：无 canvases 表与 messages.canvas 列时自动补齐且不损旧数据', () => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-canvas-legacy-'));
  const dbPath = join(dir, 'legacy.sqlite');
  try {
    // 构造一个不含 canvases / canvas_versions 表、且 messages 不含 canvas 列的旧版 connector_app_v1 库
    const store0 = openStore(dbPath);
    const ts = '2026-12-01T00:00:00.000Z';
    store0.addProject({ id: 'legacy-p', name: 'legacy-p', kind: 'user', auto_run: false, created_at: ts });
    store0.addChannel({ id: 'legacy-ch', project: 'legacy-p', name: 'main', created_at: ts });
    const oldMsg = store0.insert({
      project: 'legacy-p', channel: 'legacy-ch', from: 'user:admin', to: 'fixture-recipient@example.com',
      kind: 'message', body: '历史消息', status: 'done', request_id: null, chain_id: null, hops: 0, created_at: ts, origin: 'user',
    });
    store0.close();

    // 手动删掉 canvases / canvas_versions 并重建不含 canvas 列的 messages 表模拟旧库
    const raw = new DatabaseSync(dbPath);
    raw.exec('DROP TABLE canvases; DROP TABLE canvas_versions;');
    raw.exec('ALTER TABLE messages DROP COLUMN canvas;');
    raw.close();

    // 重新 openStore 应平滑兼容，自动补齐表和列，且保留旧数据
    const store1 = openStore(dbPath);
    try {
      assert.equal(store1.getProject('legacy-p')?.id, 'legacy-p');
      assert.equal(store1.getChannel('legacy-ch')?.id, 'legacy-ch');
      const reloaded = store1.get(oldMsg.id);
      assert.equal(reloaded?.body, '历史消息');
      assert.equal(reloaded?.canvas, null);

      const created = store1.createCanvas({
        project: 'legacy-p', channel: 'legacy-ch', title: '迁移后画布', kind: 'html',
        summary: 'ok', html: '<div>ok</div>', createdBy: 'user:admin',
      });
      assert.equal(store1.listCanvases('legacy-p', 'legacy-ch').length, 1);
      assert.equal(created.current_version, 1);
    } finally {
      store1.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/canvas/call：单源桥接、显式只读白名单、永久 403 禁止列表、范围锁死与 origin=canvas', async t => {
  const env = await setupEnv(t, {
    denyChannelForUser: 'ch2',
    extraReadOnly: ['demo.read_ok', 'demo.read_private', 'demo.host_only', 'log.read', 'system.alerts', 'credential.list'],
  });
  const chatCh1 = agentAddress('main', 'ch1');
  const chatCh2 = agentAddress('main', 'ch2');

  // 注册测试命令：只读显式放行、只读未放行、高危 interrupt、hostOnly、以及敏感只读命令
  env.daemon.register({
    name: 'demo.read_ok',
    description: '允许画布只读查询',
    schema: z.strictObject({ q: z.string().optional(), project: z.string().optional(), channel: z.string().optional() }),
    roles: ['main', 'user'],
    risk: 'read',
    canvasReadable: true,
    execute(args, { caller }) {
      return { ok: true, q: args.q ?? '', caller };
    },
  });
  env.daemon.register({
    name: 'demo.read_private',
    description: '未声明 canvasReadable 的只读命令',
    schema: z.strictObject({ q: z.string().optional() }),
    roles: ['main', 'user'],
    risk: 'read',
    execute(args) {
      return { secret: args.q ?? 'x' };
    },
  });
  env.daemon.register({
    name: 'demo.interrupt_op',
    description: 'interrupt 风险命令',
    schema: z.strictObject({}),
    roles: ['user'],
    risk: 'interrupt',
    execute() { return { ok: true }; },
  });
  env.daemon.register({
    name: 'demo.host_only',
    description: '宿主机专用命令',
    schema: z.strictObject({}),
    roles: ['user'],
    risk: 'read',
    hostOnly: true,
    canvasReadable: true,
    execute() { return { ok: true }; },
  });
  env.daemon.register({
    name: 'log.read',
    description: '系统日志读取',
    schema: z.strictObject({}),
    roles: ['user'],
    risk: 'read',
    canvasReadable: true,
    execute() { return { logs: [] }; },
  });
  env.daemon.register({
    name: 'system.alerts',
    description: '系统告警',
    schema: z.strictObject({}),
    roles: ['user'],
    risk: 'read',
    canvasReadable: true,
    execute() { return { alerts: [] }; },
  });
  env.daemon.register({
    name: 'credential.list',
    description: '凭据列表',
    schema: z.strictObject({}),
    roles: ['user'],
    risk: 'read',
    canvasReadable: true,
    execute() { return { items: [] }; },
  });

  const c1Res = await env.daemon.catalog.execute({
    name: 'canvas.create',
    arguments: { title: '直调测试画布', html: '<div>direct</div>' },
  }, chatCh1);
  assert.ok('result' in c1Res);
  const canvasId = (c1Res.result as any).canvas.id as string;

  const c2Res = await env.daemon.catalog.execute({
    name: 'canvas.create',
    arguments: { title: '无权频道画布', html: '<div>ch2</div>' },
  }, chatCh2);
  assert.ok('result' in c2Res);
  const ch2CanvasId = (c2Res.result as any).canvas.id as string;

  // 1. 单源桥接脚本校验：包含 call / callBatch，绝不暴露 requestGrants / capabilities
  const sb = await env.httpGet(`/canvas/sandbox?id=${canvasId}`, { cookie: env.cookie });
  assert.equal(sb.status, 200);
  assert.ok(sb.body.includes('octopus.canvas.call'));
  assert.ok(sb.body.includes('callBatch:'));
  assert.ok(!sb.body.includes('requestGrants'));
  assert.ok(!sb.body.includes('capabilities'));

  // 2. 鉴权边界：未登录 401、Agent token 403、无频道读权限 403
  assert.equal((await env.httpRequest('POST', '/api/canvas/call', { canvas_id: canvasId, cmd: 'canvas.list' })).status, 401);
  assert.equal((await env.httpRequest('POST', '/api/canvas/call', { canvas_id: canvasId, cmd: 'canvas.list' }, { authorization: `Bearer ${env.chatToken}` })).status, 403);
  assert.equal((await env.httpRequest('POST', '/api/canvas/call', { canvas_id: ch2CanvasId, cmd: 'canvas.list' }, { cookie: env.cookie })).status, 403);

  // 3. 内置只读白名单（canvas.list）直接执行成功，且落库审计记录 origin = 'canvas'
  const listRes = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    cmd: 'canvas.list',
    args: {},
  }, { cookie: env.cookie });
  assert.equal(listRes.status, 200);
  const listJson = listRes.json();
  assert.equal(listJson.ok, true);
  assert.equal(listJson.data.channel, 'ch1');
  assert.equal(listJson.data.canvases.length, 1);
  const callRows = env.store.search({ project: 'p1' }, { channel: 'ch1', kind: 'call' }, { limit: 50, offset: 0, order: 'desc' }).rows;
  assert.ok(callRows.some(m => m.origin === 'canvas' && m.from.startsWith(`canvas:${canvasId}@p1/ch1`)));

  // 4. 显式声明 canvasReadable: true 的只读命令直接放行
  const appReadOk = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    cmd: 'demo.read_ok',
    args: { q: 'hello' },
  }, { cookie: env.cookie });
  assert.equal(appReadOk.status, 200);
  assert.equal(appReadOk.json().data.q, 'hello');
  assert.equal(appReadOk.json().data.caller, `canvas:${canvasId}@p1/ch1`);

  // 5. 未声明 canvasReadable 的只读命令不得自动免批，须进入审批（wait_for_approval=false -> 202）
  const appReadPriv = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    cmd: 'demo.read_private',
    args: { q: 'secret' },
    wait_for_approval: false,
  }, { cookie: env.cookie });
  assert.equal(appReadPriv.status, 202);
  assert.ok(appReadPriv.json().pending_approval?.approval_id);

  // 6. 永久 403 禁止列表（含即使标记了 canvasReadable 的敏感只读命令、画布自管理命令、interrupt、hostOnly）
  for (const deniedCmd of [
    'log.read',
    'system.alerts',
    'credential.list',
    'canvas.create',
    'canvas.update',
    'canvas.rollback',
    'canvas.grant_list',
    'canvas.grant_revoke',
    'demo.interrupt_op',
    'demo.host_only',
  ]) {
    const r = await env.httpRequest('POST', '/api/canvas/call', {
      canvas_id: canvasId,
      cmd: deniedCmd,
      args: {},
    }, { cookie: env.cookie });
    assert.equal(r.status, 403, `期望 ${deniedCmd} 返回 403，实际 ${r.status}: ${r.body}`);
  }

  // 7. 尝试覆盖 project / project_id / channel / channel_id 一律 403
  for (const badArgs of [
    { project: 'other-project' },
    { project_id: 'other-project' },
    { channel: 'ch2' },
    { channel_id: 'ch2' },
  ]) {
    const r = await env.httpRequest('POST', '/api/canvas/call', {
      canvas_id: canvasId,
      cmd: 'demo.read_ok',
      args: badArgs,
    }, { cookie: env.cookie });
    assert.equal(r.status, 403, `期望覆盖参数 ${JSON.stringify(badArgs)} 返回 403，实际 ${r.status}`);
  }
});

test('canvas_grants：once 规范化哈希与原子并发消费、canvas_version 复用/版本升级失效/撤销、external 禁版本授权', async t => {
  const env = await setupEnv(t);
  const chatCh1 = agentAddress('main', 'ch1');
  const user = 'user:admin';

  // canonicalArgsHash 键序无关、值敏感
  assert.equal(
    canonicalArgsHash({ b: 2, a: { y: 1, x: 0 }, list: [{ k2: 'v2', k1: 'v1' }] }),
    canonicalArgsHash({ list: [{ k1: 'v1', k2: 'v2' }], a: { x: 0, y: 1 }, b: 2 }),
  );
  assert.notEqual(canonicalArgsHash({ a: 1 }), canonicalArgsHash({ a: 2 }));

  let writeCount = 0;
  let extCount = 0;
  env.daemon.register({
    name: 'demo.write',
    description: '内部写操作',
    schema: z.strictObject({ target: z.string(), payload: z.record(z.string(), z.unknown()).optional() }),
    roles: ['main', 'user'],
    risk: 'internal',
    async execute(args) {
      // 在异步执行期间开启独立 SQLite 事务：若外层仍持有事务，此处会立即抛出 cannot start a transaction within a transaction
      await new Promise(r => setTimeout(r, 10));
      env.store.transaction(() => {
        writeCount += 1;
      });
      return { written: writeCount, target: args.target };
    },
  });
  env.daemon.register({
    name: 'demo.ext',
    description: '外联写操作',
    schema: z.strictObject({ url: z.string() }),
    roles: ['main', 'user'],
    risk: 'external',
    execute(args) {
      extCount += 1;
      return { sent: extCount, url: args.url };
    },
  });

  // 建立 user 在 ch1 的历史归属
  assert.ok('result' in await env.daemon.catalog.execute({
    name: 'channel.post',
    arguments: { channel: 'ch1', body: '开始操作' },
  }, user));

  const created = await env.daemon.catalog.execute({
    name: 'canvas.create',
    arguments: { title: '工单面板', html: '<div>v1</div>' },
  }, chatCh1);
  assert.ok('result' in created);
  const canvasId = (created.result as any).canvas.id as string;

  // 1. 首次调用 internal 写命令（wait_for_approval: false）-> 202 并推送审批卡
  const req1 = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    cmd: 'demo.write',
    args: { target: 'item-1', payload: { b: 2, a: 1 } },
    wait_for_approval: false,
  }, { cookie: env.cookie });
  assert.equal(req1.status, 202);
  const cardMsgId1 = req1.json().pending_approval?.message_id as number;
  assert.ok(cardMsgId1 > 0);
  const card1 = env.store.get(cardMsgId1);
  assert.ok(card1?.ui);
  const cardBlocks1 = ((card1.ui.blocks[0] as any)?.blocks ?? []) as any[];
  const actions1 = (cardBlocks1.find(b => b.type === 'actions') as any)?.items ?? [];
  assert.ok(actions1.some((a: any) => a.id === 'once'));
  assert.ok(actions1.some((a: any) => a.id === 'canvas_version'));

  // 用户点“本次允许”
  const appOnce = await env.daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: cardMsgId1, action_id: 'once' },
  }, user);
  assert.ok('result' in appOnce);

  // 重复点击同一审批卡 -> CONFLICT（防重放）
  const replay = await env.daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: cardMsgId1, action_id: 'once' },
  }, user);
  assert.ok('error' in replay);
  assert.equal(replay.error.code, 'CONFLICT');

  // 参数被篡改时无法命中 once 授权 -> 返回 202
  const tampered = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    cmd: 'demo.write',
    args: { target: 'item-1', payload: { b: 999, a: 1 } },
    wait_for_approval: false,
  }, { cookie: env.cookie });
  assert.equal(tampered.status, 202);

  // 并发 2 次相同规范化参数（故意调换嵌套对象键序）抢占同一枚 once 授权 -> 严格只有 1 次成功，1 次 202
  const [raceA, raceB] = await Promise.all([
    env.httpRequest('POST', '/api/canvas/call', {
      canvas_id: canvasId,
      cmd: 'demo.write',
      args: { payload: { a: 1, b: 2 }, target: 'item-1' },
      wait_for_approval: false,
    }, { cookie: env.cookie }),
    env.httpRequest('POST', '/api/canvas/call', {
      canvas_id: canvasId,
      cmd: 'demo.write',
      args: { target: 'item-1', payload: { b: 2, a: 1 } },
      wait_for_approval: false,
    }, { cookie: env.cookie }),
  ]);
  const raceStatuses = [raceA.status, raceB.status].sort((a, b) => a - b);
  assert.deepEqual(raceStatuses, [200, 202]);
  assert.equal(writeCount, 1);

  // 2. 申请并批准“此版本允许”（canvas_version）
  const reqVer = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    cmd: 'demo.write',
    args: { target: 'item-2' },
    wait_for_approval: false,
  }, { cookie: env.cookie });
  assert.equal(reqVer.status, 202);
  const verCardId = reqVer.json().pending_approval?.message_id as number;
  assert.ok('result' in await env.daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: verCardId, action_id: 'canvas_version' },
  }, user));

  // 同一版本下多次调用直接放行
  const runVer1 = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    cmd: 'demo.write',
    args: { target: 'item-2' },
    wait_for_approval: false,
  }, { cookie: env.cookie });
  assert.equal(runVer1.status, 200);
  const runVer2 = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    cmd: 'demo.write',
    args: { target: 'item-2' },
    wait_for_approval: false,
  }, { cookie: env.cookie });
  assert.equal(runVer2.status, 200);
  assert.equal(writeCount, 3);

  // GET /api/canvas/grants 可查到当前版本授权
  const grantsRes = await env.httpGet(`/api/canvas/grants?canvas_id=${canvasId}`, { cookie: env.cookie });
  assert.equal(grantsRes.status, 200);
  const grantsJson = JSON.parse(grantsRes.body);
  assert.equal(grantsJson.grants.length, 1);
  const grantId = grantsJson.grants[0].id as string;
  assert.equal(grantsJson.grants[0].scope, 'canvas_version');
  assert.equal(grantsJson.grants[0].canvas_version, 1);

  // 撤销授权后立刻失效
  const revRes = await env.httpRequest('DELETE', `/api/canvas/grants/${grantId}`, undefined, { cookie: env.cookie });
  assert.equal(revRes.status, 200);
  const afterRev = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    cmd: 'demo.write',
    args: { target: 'item-2' },
    wait_for_approval: false,
  }, { cookie: env.cookie });
  assert.equal(afterRev.status, 202);

  // 重新授予 v1 的 canvas_version，然后升级画布到 v2 -> v1 授权自动失效
  const verCardId2 = afterRev.json().pending_approval?.message_id as number;
  assert.ok('result' in await env.daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: verCardId2, action_id: 'canvas_version' },
  }, user));
  assert.ok('result' in await env.daemon.catalog.execute({
    name: 'canvas.update',
    arguments: { canvas_id: canvasId, html: '<div>v2</div>' },
  }, chatCh1));
  const grantsV2 = JSON.parse((await env.httpGet(`/api/canvas/grants?canvas_id=${canvasId}`, { cookie: env.cookie })).body);
  assert.equal(grantsV2.grants.length, 0);
  const callOnV2 = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    cmd: 'demo.write',
    args: { target: 'item-2' },
    wait_for_approval: false,
  }, { cookie: env.cookie });
  assert.equal(callOnV2.status, 202);

  // 3. external 风险命令严禁 canvas_version（审批卡不提供此版本允许按钮；直调 canvas.approve 传 canvas_version 也返回 403）
  const extReq = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    cmd: 'demo.ext',
    args: { url: 'https://example.com' },
    wait_for_approval: false,
  }, { cookie: env.cookie });
  assert.equal(extReq.status, 202);
  const extCard = env.store.get(extReq.json().pending_approval?.message_id as number);
  const extBlocks = ((extCard?.ui?.blocks[0] as any)?.blocks ?? []) as any[];
  const extActions = (extBlocks.find(b => b.type === 'actions') as any)?.items ?? [];
  assert.ok(extActions.some((a: any) => a.id === 'once'));
  assert.ok(!extActions.some((a: any) => a.id === 'canvas_version'));

  const illegalExtGrant = await env.daemon.catalog.execute({
    name: 'canvas.approve',
    arguments: {
      approval_id: extReq.json().pending_approval?.approval_id,
      decision: 'canvas_version',
    },
  }, user);
  assert.ok('error' in illegalExtGrant);
  assert.equal(illegalExtGrant.error.code, 'FORBIDDEN');
});

test('callBatch 上限 5 条、批量合并审批卡等待回传与单画布并发上限 6', async t => {
  const env = await setupEnv(t, { extraReadOnly: ['demo.slow_read'] });
  const chatCh1 = agentAddress('main', 'ch1');
  const user = 'user:admin';

  let slowRelease: (() => void)[] = [];
  env.daemon.register({
    name: 'demo.slow_read',
    description: '慢查询',
    schema: z.strictObject({ idx: z.number() }),
    roles: ['main', 'user'],
    risk: 'read',
    canvasReadable: true,
    async execute(args) {
      await new Promise<void>(resolve => { slowRelease.push(resolve); });
      return { idx: args.idx };
    },
  });
  env.daemon.register({
    name: 'demo.batch_write',
    description: '批量写操作',
    schema: z.strictObject({ n: z.number() }),
    roles: ['main', 'user'],
    risk: 'internal',
    execute(args) {
      return { done: args.n * 10 };
    },
  });

  const created = await env.daemon.catalog.execute({
    name: 'canvas.create',
    arguments: { title: '批量与并发测试', html: '<div>batch</div>' },
  }, chatCh1);
  assert.ok('result' in created);
  const canvasId = (created.result as any).canvas.id as string;

  // 1. 超过 5 条批量调用 -> 400 INVALID_ARGUMENTS
  const tooMany = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    items: [1, 2, 3, 4, 5, 6].map(n => ({ id: `i${n}`, cmd: 'demo.batch_write', args: { n } })),
  }, { cookie: env.cookie });
  assert.equal(tooMany.status, 400);

  // 2. 批量合并审批卡（wait_for_approval 默认 true）：一次确认同时执行多条并返回完整 results
  const batchPromise = env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    items: [
      { id: 'a', cmd: 'demo.batch_write', args: { n: 2 } },
      { id: 'b', cmd: 'demo.batch_write', args: { n: 3 } },
    ],
  }, { cookie: env.cookie });

  // 等待审批卡落库
  let approvalCardId: number | null = null;
  for (let i = 0; i < 40; i++) {
    const msgs = env.store.search({ project: 'p1' }, { channel: 'ch1' }, { limit: 20, offset: 0, order: 'desc' }).rows;
    const card = msgs.find(m => m.ui && (m.ui.blocks[0] as any)?.title === '画布授权确认');
    if (card) { approvalCardId = card.id; break; }
    await new Promise(r => setTimeout(r, 15));
  }
  assert.ok(approvalCardId !== null, '应生成批量审批卡');

  assert.ok('result' in await env.daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: approvalCardId!, action_id: 'once' },
  }, user));

  const batchRes = await batchPromise;
  assert.equal(batchRes.status, 200);
  const batchJson = batchRes.json();
  assert.equal(batchJson.ok, true);
  assert.deepEqual(batchJson.results, [
    { id: 'a', cmd: 'demo.batch_write', ok: true, data: { done: 20 } },
    { id: 'b', cmd: 'demo.batch_write', ok: true, data: { done: 30 } },
  ]);

  // 3. 单画布并发上限 6：前 6 个占满槽位，第 7 个立即返回 429 CONCURRENCY_LIMIT
  const six = [1, 2, 3, 4, 5, 6].map(idx =>
    env.httpRequest('POST', '/api/canvas/call', {
      canvas_id: canvasId,
      cmd: 'demo.slow_read',
      args: { idx },
    }, { cookie: env.cookie }),
  );
  for (let i = 0; i < 40 && slowRelease.length < 6; i++) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(slowRelease.length, 6);

  const seventh = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    cmd: 'demo.slow_read',
    args: { idx: 7 },
  }, { cookie: env.cookie });
  assert.equal(seventh.status, 429);
  assert.equal(seventh.json().error?.code, 'CONCURRENCY_LIMIT');

  // 释放前 6 个请求
  for (const fn of slowRelease) fn();
  const sixResults = await Promise.all(six);
  for (const r of sixResults) assert.equal(r.status, 200);
});

test('P0-1 回归：混合批次 once_candidate 批准后原子消费防双花、并发消费冲突 409 回滚、同批重复单次项绑定不同 once', async t => {
  const env = await setupEnv(t);
  const chatCh1 = agentAddress('main', 'ch1');
  const user = 'user:admin';
  const executed: string[] = [];

  env.daemon.register({
    name: 'demo.op_a',
    description: '单次操作 A',
    schema: z.strictObject({ k: z.number() }),
    roles: ['main', 'user'],
    risk: 'external',
    execute(args) {
      executed.push(`a:${args.k}`);
      return { op: 'a', k: args.k };
    },
  });
  env.daemon.register({
    name: 'demo.op_b',
    description: '单次操作 B',
    schema: z.strictObject({ k: z.number() }),
    roles: ['main', 'user'],
    risk: 'external',
    execute(args) {
      executed.push(`b:${args.k}`);
      return { op: 'b', k: args.k };
    },
  });

  const created = await env.daemon.catalog.execute({
    name: 'canvas.create',
    arguments: { title: '混合批次防双花测试', html: '<div>mix</div>' },
  }, chatCh1);
  assert.ok('result' in created);
  const canvasId = (created.result as any).canvas.id as string;

  // 1. 预置一条 demo.op_a({ k: 1 }) 的 once 授权，发起混合批次（a 命中 once_candidate，b 需审批）
  const onceA = env.store.createCanvasGrant({
    userId: user,
    project: 'p1',
    channel: 'ch1',
    canvasId,
    canvasVersion: 1,
    cmd: 'demo.op_a',
    target: '',
    scope: 'once',
    argsHash: canonicalArgsHash({ k: 1 }),
  });

  const waitBatch = env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    items: [
      { id: 'i1', cmd: 'demo.op_a', args: { k: 1 } },
      { id: 'i2', cmd: 'demo.op_b', args: { k: 2 } },
    ],
  }, { cookie: env.cookie });

  let cardId: number | null = null;
  for (let i = 0; i < 40; i++) {
    const msgs = env.store.search({ project: 'p1' }, { channel: 'ch1' }, { limit: 20, offset: 0, order: 'desc' }).rows;
    const card = msgs.find(m => m.ui && m.ui_answer === null && (m.ui.blocks[0] as any)?.title === '画布授权确认');
    if (card) { cardId = card.id; break; }
    await new Promise(r => setTimeout(r, 15));
  }
  assert.ok(cardId !== null);
  // 审批前 once_candidate 尚未被消费
  assert.equal(env.store.getCanvasGrant(onceA.id)?.used_at, null);

  assert.ok('result' in await env.daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: cardId!, action_id: 'once' },
  }, user));
  const mixedRes = await waitBatch;
  assert.equal(mixedRes.status, 200);
  assert.deepEqual(executed, ['a:1', 'b:2']);
  // 批准执行后，onceA 必须已被原子消费，不可重放
  assert.notEqual(env.store.getCanvasGrant(onceA.id)?.used_at, null);
  const replay = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    cmd: 'demo.op_a',
    args: { k: 1 },
    wait_for_approval: false,
  }, { cookie: env.cookie });
  assert.equal(replay.status, 202);
  const replayCardId = replay.json().pending_approval?.message_id as number;

  // 2. 审批等待期间 once_candidate 被抢先消费 -> 批准恢复后返回 409 CONFLICT 且不进入阶段 2
  executed.length = 0;
  const onceRace = env.store.createCanvasGrant({
    userId: user,
    project: 'p1',
    channel: 'ch1',
    canvasId,
    canvasVersion: 1,
    cmd: 'demo.op_a',
    target: '',
    scope: 'once',
    argsHash: canonicalArgsHash({ k: 3 }),
  });
  const raceBatch = env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    items: [
      { id: 'r1', cmd: 'demo.op_a', args: { k: 3 } },
      { id: 'r2', cmd: 'demo.op_b', args: { k: 4 } },
    ],
  }, { cookie: env.cookie });
  let raceCardId: number | null = null;
  for (let i = 0; i < 40; i++) {
    const msgs = env.store.search({ project: 'p1' }, { channel: 'ch1' }, { limit: 20, offset: 0, order: 'desc' }).rows;
    const card = msgs.find(m => m.ui && m.ui_answer === null && m.id > replayCardId && (m.ui.blocks[0] as any)?.title === '画布授权确认');
    if (card) { raceCardId = card.id; break; }
    await new Promise(r => setTimeout(r, 15));
  }
  assert.ok(raceCardId !== null);
  assert.equal(env.store.consumeOnceCanvasGrantById(onceRace.id), true);
  assert.ok('result' in await env.daemon.catalog.execute({
    name: 'channel.ui_respond',
    arguments: { channel: 'ch1', message_id: raceCardId!, action_id: 'once' },
  }, user));
  const raceRes = await raceBatch;
  assert.equal(raceRes.status, 409);
  assert.equal(raceRes.json().error?.code, 'CONFLICT');
  assert.deepEqual(executed, []);

  // 3. 同批两条完全相同的单次项，存在 2 条未使用 once 授权 -> 分别绑定不同 grant，全部成功消费而非恒 409
  executed.length = 0;
  const g1 = env.store.createCanvasGrant({
    userId: user,
    project: 'p1',
    channel: 'ch1',
    canvasId,
    canvasVersion: 1,
    cmd: 'demo.op_a',
    target: '',
    scope: 'once',
    argsHash: canonicalArgsHash({ k: 9 }),
  });
  const g2 = env.store.createCanvasGrant({
    userId: user,
    project: 'p1',
    channel: 'ch1',
    canvasId,
    canvasVersion: 1,
    cmd: 'demo.op_a',
    target: '',
    scope: 'once',
    argsHash: canonicalArgsHash({ k: 9 }),
  });
  const dupRes = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    items: [
      { id: 'd1', cmd: 'demo.op_a', args: { k: 9 } },
      { id: 'd2', cmd: 'demo.op_a', args: { k: 9 } },
    ],
  }, { cookie: env.cookie });
  assert.equal(dupRes.status, 200);
  assert.deepEqual(executed, ['a:9', 'a:9']);
  assert.notEqual(env.store.getCanvasGrant(g1.id)?.used_at, null);
  assert.notEqual(env.store.getCanvasGrant(g2.id)?.used_at, null);
});

test('P0-2 回归：高危跨项目与写删命令硬 403 拒绝（browsers.* / browser.* / artifact.save / artifact.delete / asset.* / fs.* / shell.* / target.*）', async t => {
  const env = await setupEnv(t);
  const chatCh1 = agentAddress('main', 'ch1');
  const created = await env.daemon.catalog.execute({
    name: 'canvas.create',
    arguments: { title: '黑名单校验', html: '<div>deny</div>' },
  }, chatCh1);
  assert.ok('result' in created);
  const canvasId = (created.result as any).canvas.id as string;

  for (const cmd of [
    'browsers.list',
    'browser.open',
    'artifact.save',
    'artifact.delete',
    'asset.list',
    'fs.read',
    'shell.exec',
    'target.list',
    'channel.delete',
    'project.delete',
    'desktop.restart',
    'desktop.recycle',
    'desktop.health',
    'fs.patch',
    'fs.grep',
    'browser.snapshot',
    'browser.scroll',
    'browser.wait_for',
    'browser.press',
    'browser.navigate',
    'history.chain_stats',
  ]) {
    assert.equal(isCanvasPermanentlyDenied(cmd), true, `${cmd} 应命中永久禁止名单`);
    const res = await env.httpRequest('POST', '/api/canvas/call', {
      canvas_id: canvasId,
      cmd,
      args: {},
    }, { cookie: env.cookie });
    assert.equal(res.status, 403, `${cmd} 应返回 403`);
    assert.equal(res.json().error?.code, 'FORBIDDEN');
  }
});

test('Batch 3A：canvas.pin 权限、项目级 pinned_only 列表与 origin=canvas 永久禁止', async t => {
  const env = await setupEnv(t, { denyChannelForUser: 'ch2' });
  const chatCh1 = agentAddress('main', 'ch1');
  const chatCh2 = agentAddress('main', 'ch2');
  const user = 'user:admin';

  const c1Res = await env.daemon.catalog.execute({
    name: 'canvas.create',
    arguments: { title: '发布看板', html: '<div>ch1</div>' },
  }, chatCh1);
  assert.ok('result' in c1Res);
  const c1Id = (c1Res.result as any).canvas.id as string;
  assert.equal((c1Res.result as any).canvas.pinned, false);

  const c2Res = await env.daemon.catalog.execute({
    name: 'canvas.create',
    arguments: { title: '受限频道看板', html: '<div>ch2</div>' },
  }, chatCh2);
  assert.ok('result' in c2Res);
  const c2Id = (c2Res.result as any).canvas.id as string;

  for (const kind of ['canvas', 'all']) {
    const denied = await env.daemon.catalog.execute({
      name: 'asset.list',
      arguments: { channel: 'ch2', kind },
    }, user);
    assert.ok('error' in denied);
    assert.equal(denied.error.code, 'FORBIDDEN');
  }

  // user 固定 ch1 画布
  const pin1 = await env.daemon.catalog.execute({
    name: 'canvas.pin',
    arguments: { canvas_id: c1Id, pinned: true },
  }, user);
  assert.ok('result' in pin1);
  assert.equal((pin1.result as any).canvas.pinned, true);

  // canvas.get 返回 pinned: true
  const got1 = await env.daemon.catalog.execute({
    name: 'canvas.get',
    arguments: { canvas_id: c1Id },
  }, user);
  assert.ok('result' in got1);
  assert.equal((got1.result as any).canvas.pinned, true);

  // ch2 的 chat 可以固定 ch2 画布，但 user 无权访问 ch2 时调用 canvas.pin 被拒绝
  const pin2ByChat = await env.daemon.catalog.execute({
    name: 'canvas.pin',
    arguments: { canvas_id: c2Id, pinned: true },
  }, chatCh2);
  assert.ok('result' in pin2ByChat);
  assert.equal((pin2ByChat.result as any).canvas.pinned, true);

  const pin2ByUser = await env.daemon.catalog.execute({
    name: 'canvas.pin',
    arguments: { canvas_id: c2Id, pinned: false },
  }, user);
  assert.ok('error' in pin2ByUser);
  assert.equal(pin2ByUser.error.code, 'FORBIDDEN');

  // 项目级 pinned_only 查询按可读频道过滤：user 只看到 ch1 的已固定画布
  const pinnedList = await env.daemon.catalog.execute({
    name: 'canvas.list',
    arguments: { project: 'p1', pinned_only: true },
  }, user);
  assert.ok('result' in pinnedList);
  const items = (pinnedList.result as any).canvases as Array<{ id: string; pinned: boolean }>;
  assert.deepEqual(items.map(i => [i.id, i.pinned]), [[c1Id, true]]);

  // origin: 'canvas' 永久禁止调用 canvas.pin
  assert.equal(isCanvasPermanentlyDenied('canvas.pin'), true);
  const deniedCall = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: c1Id,
    cmd: 'canvas.pin',
    args: { canvas_id: c1Id, pinned: false },
  }, { cookie: env.cookie });
  assert.equal(deniedCall.status, 403);
  assert.equal(deniedCall.json().error?.code, 'FORBIDDEN');

  // user 取消固定后，项目级 pinned_only 列表为空
  const unpin1 = await env.daemon.catalog.execute({
    name: 'canvas.pin',
    arguments: { canvas_id: c1Id, pinned: false },
  }, user);
  assert.ok('result' in unpin1);
  assert.equal((unpin1.result as any).canvas.pinned, false);

  const pinnedAfter = await env.daemon.catalog.execute({
    name: 'canvas.list',
    arguments: { project: 'p1', pinned_only: true },
  }, user);
  assert.ok('result' in pinnedAfter);
  assert.deepEqual((pinnedAfter.result as any).canvases, []);
});

test('Batch 3A：旧库缺少 canvases.pinned 列时幂等补齐且保留已有画布数据', () => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-canvas-pinned-mig-'));
  const dbPath = join(dir, 'legacy-pinned.sqlite');
  try {
    const store0 = openStore(dbPath);
    const ts = '2026-12-01T00:00:00.000Z';
    store0.addProject({ id: 'p-mig', name: 'p-mig', kind: 'user', auto_run: false, created_at: ts });
    store0.addChannel({ id: 'ch-mig', project: 'p-mig', name: 'main', created_at: ts });
    const created = store0.createCanvas({
      project: 'p-mig', channel: 'ch-mig', title: '旧画布', kind: 'html',
      summary: 'existing', html: '<div>old</div>', createdBy: 'user:admin',
    });
    store0.close();

    // 删除 pinned 列及索引模拟升级前数据库
    const raw = new DatabaseSync(dbPath);
    raw.exec('DROP INDEX IF EXISTS canvases_project_pinned_updated;');
    raw.exec('ALTER TABLE canvases DROP COLUMN pinned;');
    raw.close();

    // 重新打开应自动补齐 pinned 列并保留旧记录
    const store1 = openStore(dbPath);
    try {
      const got = store1.getCanvas(created.id);
      assert.ok(got);
      assert.equal(got.title, '旧画布');
      assert.equal(got.pinned, false);
      const updated = store1.pinCanvas({ canvasId: created.id, project: 'p-mig', channel: 'ch-mig', pinned: true });
      assert.equal(updated?.canvas.pinned, true);
      assert.deepEqual(store1.listPinnedCanvases('p-mig').map(c => c.id), [created.id]);
    } finally {
      store1.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('P0-3 回归：服务端审批等待有界超时与 AbortSignal 取消立即释放配额', async t => {
  const env = await setupEnv(t);
  const chatCh1 = agentAddress('main', 'ch1');
  const user = 'user:admin';
  const created = await env.daemon.catalog.execute({
    name: 'canvas.create',
    arguments: { title: '超时释放测试', html: '<div>timeout</div>' },
  }, chatCh1);
  assert.ok('result' in created);
  const canvasId = (created.result as any).canvas.id as string;

  const direct = createCanvasDirect({
    store: env.store,
    mailbox: { canRead: () => true, publishMessage: () => {} },
    policyOf: () => ({ exists: true, risk: 'internal', enabled: () => true }),
    executeCmd: async () => ({ result: { ok: true } }),
    approvalTimeoutMs: 35,
  });

  // 1. 等待审批超时 -> 408 TIMEOUT 并释放并发配额
  const timedOut = await direct.call({
    userId: user,
    canvasId,
    mode: 'single',
    cmd: 'demo.need_approve',
    args: {},
    waitForApproval: true,
  });
  assert.equal(timedOut.status, 408);
  assert.equal((timedOut.body.error as any)?.code, 'TIMEOUT');

  // 2. AbortSignal 取消 -> 403 并释放并发配额
  const ac = new AbortController();
  const abortPromise = direct.call({
    userId: user,
    canvasId,
    mode: 'single',
    cmd: 'demo.need_approve',
    args: {},
    waitForApproval: true,
    signal: ac.signal,
  });
  ac.abort();
  const aborted = await abortPromise;
  assert.equal(aborted.status, 403);
});

test('P1-4 回归：禁止 chat 经 bindUi 伪造 canvas.approve 卡片且直调 /execute 拒 canvas.approve', async t => {
  const env = await setupEnv(t);
  const chatCh1 = agentAddress('main', 'ch1');
  const user = 'user:admin';

  // 先建立用户发言，确保 lastChannelUser 存在
  assert.ok('result' in await env.daemon.catalog.execute({
    name: 'channel.post',
    arguments: { channel: 'ch1', body: 'hi' },
  }, user));

  // 1. chat 尝试通过 channel.post(ui) 绑定 canvas.approve -> FORBIDDEN
  const forged = await env.daemon.catalog.execute({
    name: 'channel.post',
    arguments: {
      channel: 'ch1',
      body: '伪造审批卡',
      ui: {
        version: 1,
        blocks: [{
          type: 'actions',
          items: [{
            id: 'fake',
            label: '允许',
            exec: { cmd: 'canvas.approve', args: { approval_id: 'cvap_fake', decision: 'once' } },
          }],
        }],
      },
    },
  }, chatCh1);
  assert.ok('error' in forged);
  assert.equal(forged.error.code, 'FORBIDDEN');

  // 2. 生成真实审批请求后，用户直接调用 canvas.approve（非 channel.ui_respond）-> FORBIDDEN
  env.daemon.register({
    name: 'demo.guarded',
    description: '需审批命令',
    schema: z.strictObject({}),
    roles: ['main', 'user'],
    risk: 'internal',
    execute: () => ({ ok: true }),
  });
  const created = await env.daemon.catalog.execute({
    name: 'canvas.create',
    arguments: { title: '直调拒绝测试', html: '<div>guard</div>' },
  }, chatCh1);
  assert.ok('result' in created);
  const canvasId = (created.result as any).canvas.id as string;

  const pendingReq = await env.httpRequest('POST', '/api/canvas/call', {
    canvas_id: canvasId,
    cmd: 'demo.guarded',
    args: {},
    wait_for_approval: false,
  }, { cookie: env.cookie });
  assert.equal(pendingReq.status, 202);
  const approvalId = pendingReq.json().pending_approval?.approval_id as string;

  const directApprove = await env.daemon.catalog.execute({
    name: 'canvas.approve',
    arguments: { approval_id: approvalId, decision: 'once' },
  }, user);
  assert.ok('error' in directApprove);
  assert.equal(directApprove.error.code, 'FORBIDDEN');
});

test('P1-5 回归：画布调用 artifact.get/list 与 schedule.get/list 严格隔离在所属频道内', async t => {
  const env = await setupEnv(t);
  const chatCh1 = agentAddress('main', 'ch1');
  const user = 'user:admin';

  // 注册真实 artifact 与 schedule 命令
  const artifactRoot = mkdtempSync(join(tmpdir(), 'octopus-canvas-art-'));
  t.after(() => rmSync(artifactRoot, { recursive: true, force: true }));
  registerArtifactCmds(env.daemon.register, env.store, artifactRoot, {
    readFile: async () => Buffer.from('unused'),
  });
  const schedules = createSchedules(env.store, () => 0, () => new Date());
  schedules.register(env.daemon.register);

  // 在同项目 p1 下的 ch1 与 ch2 各写入一条 artifact
  writeFileSync(join(artifactRoot, '0000000000000001'), 'secret-ch1', 'utf8');
  writeFileSync(join(artifactRoot, '0000000000000002'), 'secret-ch2', 'utf8');
  env.store.addArtifact({ ref: 'art_ch1', project: 'p1', channel: 'ch1', name: 'a1.txt', file: '0000000000000001', size: 10, saved_by: chatCh1, saved_at: '2026-12-06T10:00:00Z' });
  env.store.addArtifact({ ref: 'art_ch2', project: 'p1', channel: 'ch2', name: 'a2.txt', file: '0000000000000002', size: 10, saved_by: agentAddress('main', 'ch2'), saved_at: '2026-12-06T10:01:00Z' });

  // 在同项目 p1 下的 ch1 与 ch2 各创建一条 schedule
  const sch1Res = await env.daemon.catalog.execute({
    name: 'schedule.create',
    arguments: { project_id: 'p1', channel_id: 'ch1', name: 's1', prompt: 'p1', trigger_kind: 'cron', cron_expr: '0 9 * * *' },
  }, user);
  assert.ok('result' in sch1Res);
  const sch1Id = (sch1Res.result as any).schedule.id as string;
  const sch2Res = await env.daemon.catalog.execute({
    name: 'schedule.create',
    arguments: { project_id: 'p1', channel_id: 'ch2', name: 's2', prompt: 'p2', trigger_kind: 'cron', cron_expr: '0 10 * * *' },
  }, user);
  assert.ok('result' in sch2Res);
  const sch2Id = (sch2Res.result as any).schedule.id as string;

  const created = await env.daemon.catalog.execute({
    name: 'canvas.create',
    arguments: { title: '跨频道隔离测试', html: '<div>iso</div>' },
  }, chatCh1);
  assert.ok('result' in created);
  const canvasId = (created.result as any).canvas.id as string;

  // artifact.get：本频道允许，跨频道 403
  const ownArt = await env.httpRequest('POST', '/api/canvas/call', { canvas_id: canvasId, cmd: 'artifact.get', args: { ref: 'art_ch1' } }, { cookie: env.cookie });
  assert.equal(ownArt.status, 200);
  assert.equal(ownArt.json().data?.content, 'secret-ch1');
  const otherArt = await env.httpRequest('POST', '/api/canvas/call', { canvas_id: canvasId, cmd: 'artifact.get', args: { ref: 'art_ch2' } }, { cookie: env.cookie });
  assert.equal(otherArt.status, 403);
  assert.equal(otherArt.json().error?.code, 'FORBIDDEN');

  // artifact.list：仅返回 ch1 产物
  const listArt = await env.httpRequest('POST', '/api/canvas/call', { canvas_id: canvasId, cmd: 'artifact.list', args: {} }, { cookie: env.cookie });
  assert.equal(listArt.status, 200);
  assert.deepEqual((listArt.json().data?.artifacts ?? []).map((a: any) => a.ref), ['art_ch1']);

  // schedule.get：本频道允许，跨频道 403
  const ownSch = await env.httpRequest('POST', '/api/canvas/call', { canvas_id: canvasId, cmd: 'schedule.get', args: { id: sch1Id } }, { cookie: env.cookie });
  assert.equal(ownSch.status, 200);
  assert.equal(ownSch.json().data?.schedule?.id, sch1Id);
  const otherSch = await env.httpRequest('POST', '/api/canvas/call', { canvas_id: canvasId, cmd: 'schedule.get', args: { id: sch2Id } }, { cookie: env.cookie });
  assert.equal(otherSch.status, 403);
  assert.equal(otherSch.json().error?.code, 'FORBIDDEN');

  // schedule.list：仅返回 ch1 计划
  const listSch = await env.httpRequest('POST', '/api/canvas/call', { canvas_id: canvasId, cmd: 'schedule.list', args: {} }, { cookie: env.cookie });
  assert.equal(listSch.status, 200);
  assert.deepEqual((listSch.json().data?.schedules ?? []).map((s: any) => s.id), [sch1Id]);
});

test('P1 #4：已归档频道的画布拒绝创建、更新、回滚与固定，保留列表与读取只读能力', async t => {
  const env = await setupEnv(t);
  const user = 'user:admin';
  const created = await env.daemon.catalog.execute({
    name: 'canvas.create',
    arguments: { project: 'p1', channel: 'ch1', title: '归档测试画布', kind: 'html', summary: 'v1', html: '<p>v1</p>' },
  }, user);
  assert.ok('result' in created);
  const canvasId = (created.result as { canvas: { id: string } }).canvas.id;
  const updated = await env.daemon.catalog.execute({
    name: 'canvas.update',
    arguments: { canvas_id: canvasId, summary: 'v2', html: '<p>v2</p>' },
  }, user);
  assert.ok('result' in updated);

  // 归档 ch1
  env.store.updateChannel('ch1', { archived_at: Date.now() });

  // 全部写入口返回 CONFLICT
  for (const call of [
    { name: 'canvas.create', arguments: { project: 'p1', channel: 'ch1', title: '新画布', kind: 'html', html: '<p>x</p>' } },
    { name: 'canvas.update', arguments: { canvas_id: canvasId, html: '<p>v3</p>' } },
    { name: 'canvas.rollback', arguments: { canvas_id: canvasId, version: 1 } },
    { name: 'canvas.pin', arguments: { canvas_id: canvasId, pinned: true } },
  ]) {
    const res = await env.daemon.catalog.execute(call, user);
    assert.ok('error' in res, `${call.name} 应拒绝已归档频道`);
    assert.equal(res.error.code, 'CONFLICT', call.name);
  }

  // 只读入口（list / get）保持可用
  const listed = await env.daemon.catalog.execute({ name: 'canvas.list', arguments: { channel: 'ch1' } }, user);
  assert.ok('result' in listed);
  const got = await env.daemon.catalog.execute({ name: 'canvas.get', arguments: { canvas_id: canvasId, version: 1 } }, user);
  assert.ok('result' in got);
});

test('Live Control：canvas.create 与 canvas.update 实时广播 ui.presence 遥测且不被宿主接管阻塞', async t => {
  const env = await setupEnv(t, { denyChannelForUser: 'ch2' });
  const chatCh1 = agentAddress('main', 'ch1');
  const chatCh2 = agentAddress('main', 'ch2');
  const adminFrames: Record<string, unknown>[] = [];
  env.uiBridge.onConnect('conn-admin', 'user:admin', text => { adminFrames.push(JSON.parse(text)); return true; });
  env.uiBridge.onMessage('conn-admin', JSON.stringify({ type: 'ui.hello', session_id: 'sess-canvas', route: '#channel/ch1', rev: 1, focused: true }));

  // 用户接管宿主界面后，画布生成仍应放行并照常推送 live presence 遥测
  env.uiBridge.onMessage('conn-admin', JSON.stringify({ type: 'ui.control', session_id: 'sess-canvas', owner: 'user', channel_id: 'ch1' }));
  assert.equal(env.uiBridge.isUserTakenOver('user:admin'), true);
  adminFrames.length = 0;

  const created = await env.daemon.catalog.execute({
    name: 'canvas.create',
    arguments: { title: '销售大盘', summary: '初始版本', kind: 'html', html: '<div>v1</div>' },
  }, chatCh1);
  assert.ok('result' in created);
  const canvasId = (created.result as { canvas: { id: string } }).canvas.id;
  const createPresence = adminFrames.find(f => f.type === 'ui.presence');
  assert.ok(createPresence, 'canvas.create 应向可读在线用户推送 ui.presence');
  assert.equal(createPresence.state, 'generating');
  assert.equal(createPresence.phase, 'generating');
  assert.equal(createPresence.action, 'canvas_create');
  assert.equal(createPresence.target, 'canvas');
  assert.equal(createPresence.canvas_id, canvasId);
  assert.equal(createPresence.rev, 1);
  assert.equal(createPresence.label, '销售大盘');
  assert.equal(createPresence.channel_id, 'ch1');
  assert.equal(createPresence.agent, chatCh1);
  assert.equal(createPresence.role, 'main');
  assert.equal(typeof createPresence.at, 'string');
  adminFrames.length = 0;

  const updated = await env.daemon.catalog.execute({
    name: 'canvas.update',
    arguments: { canvas_id: canvasId, title: '销售大盘 v2', summary: '补齐同比曲线', html: '<div>v2</div>' },
  }, chatCh1);
  assert.ok('result' in updated);
  const updatePresence = adminFrames.find(f => f.type === 'ui.presence');
  assert.ok(updatePresence, 'canvas.update 应向可读在线用户推送 ui.presence');
  assert.equal(updatePresence.state, 'generating');
  assert.equal(updatePresence.phase, 'generating');
  assert.equal(updatePresence.action, 'canvas_update');
  assert.equal(updatePresence.target, 'canvas');
  assert.equal(updatePresence.canvas_id, canvasId);
  assert.equal(updatePresence.rev, 2);
  assert.equal(updatePresence.label, '销售大盘 v2');
  assert.equal(updatePresence.channel_id, 'ch1');
  assert.equal(typeof updatePresence.at, 'string');
  adminFrames.length = 0;

  // 权限隔离：用户无权读取 ch2 时，ch2 的画布生成不向该用户推送 ui.presence
  const ch2Created = await env.daemon.catalog.execute({
    name: 'canvas.create',
    arguments: { title: '私有频道画布', html: '<div>secret</div>' },
  }, chatCh2);
  assert.ok('result' in ch2Created);
  assert.equal(adminFrames.filter(f => f.type === 'ui.presence').length, 0, '无权读频道时不得泄漏画布 presence');
});
