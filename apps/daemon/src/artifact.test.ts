import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { CmdError, type ExecuteResult } from '@octopus/catalog';
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  getMaxUploadBytes,
  MAX_INLINE_ARTIFACT_GET_BYTES,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_BYTES_CAP,
  MIN_UPLOAD_BYTES,
  parseMaxUploadBytes,
  registerArtifactCmds,
  resolveMaxUploadBytes,
  saveStreamedUpload,
  saveUpload,
  setMaxUploadMb,
} from './artifact.ts';
import { createAuth, openPasswords } from './auth.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { enlistAgent } from './worker.ts';
import { openStore } from './store.ts';
import { callAs, failed, ok } from './testing.ts';

const saved = z.object({ ref: z.string(), project: z.string(), channel: z.string(), name: z.string(), size: z.number(), saved_by: z.string(), saved_at: z.string() });
const got = saved.extend({ encoding: z.string(), content: z.string() });
const listed = z.object({ artifacts: z.array(saved), total: z.number(), next_offset: z.number().nullable() });


// 这里只测归属和记录，desktop 换成内存里的文件；真实取文件见 desktop.test.ts、shell.test.ts。
function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-artifact-'));
  const root = join(dir, 'state', 'artifacts');
  const store = openStore(join(dir, 'octopus.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const id of ['p1', 'p2']) store.addProject({ id, name: id, kind: 'user', auto_run: false, created_at: '2026-11-02T10:00:00.000Z' });
  for (const [id, project] of [['ch1', 'p1'], ['ch2', 'p1'], ['cx', 'p2']]) store.addChannel({ id, project, name: id, created_at: '2026-11-02T10:00:00.000Z' });
  for (const address of ['w1.ch1.local', 'w2.ch2.local', 'w1.cx.local']) enlistAgent(store, address);
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox: createMailbox({ store }), assets: { store, root } });
  const files = new Map<string, Buffer<ArrayBuffer>>();
  let clock = Date.parse('2026-11-02T10:00:00.000Z');
  registerArtifactCmds(daemon.register, store, root, {
    async readFile(agent, path) {
      const data = files.get(`${agent.address}:${path}`);
      if (!data) throw new CmdError('INVALID_ARGUMENTS', `文件不存在或不是普通文件：${path}`);
      return data;
    },
  }, { now: () => new Date(clock += 1000) });
  const as = (caller: string) => callAs(daemon.catalog, caller);
  async function save(caller: string, name: string, content: string | Buffer<ArrayBuffer>) {
    files.set(`${caller}:${name}`, typeof content === 'string' ? Buffer.from(content) : content);
    return saved.parse(ok(await as(caller)('artifact.save', { name, path: name })));
  }
  return { dir, root, store, as, save, main: as('main.ch1.local'), user: as('user:admin') };
}

test('worker 保存，归属按它的可信身份记下；main 读取、列出、删除；同项目别的频道不可读取', async t => {
  const w = world(t);
  const a = await w.save('w1.ch1.local', 'summary.md', '# 结果\n');
  assert.match(a.ref, /^artifact:summary\.md\/[0-9a-f]{16}$/);
  assert.deepEqual([a.project, a.channel, a.saved_by, a.size], ['p1', 'ch1', 'w1.ch1.local', Buffer.byteLength('# 结果\n')]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]);
  const b = await w.save('w2.ch2.local', 'shot.png', png);

  assert.equal(got.parse(ok(await w.main('artifact.get', { ref: a.ref }))).content, '# 结果\n');
  assert.match(failed(await w.main('artifact.get', { ref: b.ref })).message, /artifact 不存在/);
  const chat = w.as('chat.ch2.local');
  assert.match(failed(await chat('artifact.get', { ref: b.ref })).message, /不是 UTF-8 文本/);
  assert.equal(got.parse(ok(await chat('artifact.get', { ref: b.ref, encoding: 'base64' }))).content, png.toString('base64'));

  const all = listed.parse(ok(await w.main('artifact.list', {})));
  assert.deepEqual([all.artifacts.map(x => x.ref), all.total, all.next_offset], [[b.ref, a.ref], 2, null]);
  const page = listed.parse(ok(await w.main('artifact.list', { limit: 1 })));
  assert.deepEqual([page.artifacts.map(x => x.ref), page.total, page.next_offset], [[b.ref], 2, 1]);

  assert.deepEqual(ok(await w.main('artifact.delete', { ref: a.ref })), { deleted: a.ref });
  const deleted = failed(await w.main('artifact.get', { ref: a.ref }));
  assert.deepEqual([deleted.code, deleted.message], ['INVALID_ARGUMENTS', `artifact 不存在：${a.ref}`]);
  assert.equal(listed.parse(ok(await w.main('artifact.list', {}))).total, 1);
  assert.equal(readdirSync(w.root).length, 1);
  assert.equal(statSync(w.root).mode & 0o777, 0o700);
  assert.equal(statSync(join(w.root, readdirSync(w.root)[0])).mode & 0o777, 0o600);
});

test('归属：别的项目的 main 知道引用也读不到、删不掉，报错与不存在相同；列表不含', async t => {
  const w = world(t);
  const a = await w.save('w1.ch1.local', 'secret.txt', 'p1-secret');
  const other = w.as('main.cx.local');
  for (const [name, args] of [['artifact.get', { ref: a.ref }], ['artifact.delete', { ref: a.ref }]] as const) {
    const e = failed(await other(name, args));
    assert.deepEqual([e.code, e.message], ['INVALID_ARGUMENTS', `artifact 不存在：${a.ref}`], name);
  }
  assert.equal(listed.parse(ok(await other('artifact.list', {}))).total, 0);
  for (const args of [{ project: 'p1' }, { project: 'none' }]) {
    const e = failed(await other('artifact.list', args));
    assert.deepEqual([e.code, e.message], ['INVALID_ARGUMENTS', `项目不存在：${args.project}`]);
  }
  assert.equal(failed(await other('artifact.get', { ref: a.ref, project: 'p1' })).code, 'INVALID_ARGUMENTS');
  assert.equal(got.parse(ok(await w.main('artifact.get', { ref: a.ref }))).content, 'p1-secret');
});

test('user 按请求的项目读：必须给 project，引用不属于这个项目时报不存在；不能删除', async t => {
  const w = world(t);
  const a = await w.save('w1.ch1.local', 'a.txt', 'A');
  const b = await w.save('w1.cx.local', 'b.txt', 'B');
  assert.equal(got.parse(ok(await w.user('artifact.get', { ref: a.ref, project: 'p1' }))).content, 'A');
  assert.equal(failed(await w.user('artifact.get', { ref: a.ref, project: 'p2' })).message, `artifact 不存在：${a.ref}`);
  assert.deepEqual(listed.parse(ok(await w.user('artifact.list', { project: 'p2' }))).artifacts.map(x => x.ref), [b.ref]);
  for (const [name, args] of [['artifact.get', { ref: a.ref }], ['artifact.list', {}]] as const) assert.equal(failed(await w.user(name, args)).message, '须提供 project');
  assert.equal(failed(await w.user('artifact.list', { project: 'none' })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.user('artifact.delete', { ref: a.ref })).code, 'NOT_FOUND');
});

test('save：参数里不能指定归属；名称不合格报 400；同名各存一份；文件不存在报 400 且不留记录', async t => {
  const w = world(t);
  const worker = w.as('w1.ch1.local');
  assert.equal(failed(await worker('artifact.save', { name: 'x', path: 'x', project: 'p2' })).code, 'INVALID_ARGUMENTS');
  for (const name of ['../x', 'a/b', '.hidden', '-x', '', 'a\0b', 'x'.repeat(101)]) assert.equal(failed(await worker('artifact.save', { name, path: 'x' })).code, 'INVALID_ARGUMENTS', JSON.stringify(name));
  assert.equal(failed(await worker('artifact.save', { name: 'x', path: 'a\0b' })).code, 'INVALID_ARGUMENTS');
  const first = await w.save('w1.ch1.local', 'same.txt', 'one');
  const second = await w.save('w1.ch1.local', 'same.txt', 'two');
  assert.notEqual(first.ref, second.ref);
  assert.equal(got.parse(ok(await w.main('artifact.get', { ref: first.ref }))).content, 'one');
  const missing = failed(await worker('artifact.save', { name: 'gone', path: 'gone' }));
  assert.equal(missing.code, 'INVALID_ARGUMENTS');
  assert.equal(listed.parse(ok(await w.main('artifact.list', {}))).total, 2);
  assert.equal(readdirSync(w.root).length, 2);
  assert.equal(existsSync(join(w.dir, 'gone')), false);
});

test('执行记录：get、list 只记摘要，本频道 worker 读不到内容，chat 读不到执行记录；完整结果只回放给原调用者', async t => {
  const w = world(t);
  const content = 'artifact-content-marker';
  const a = await w.save('w1.ch1.local', 'notes.txt', content);
  const first = ok(await w.main('artifact.get', { ref: a.ref }, 'g1'));
  const list = ok(await w.main('artifact.list', {}, 'l1'));
  const chatRead = z.object({ messages: z.array(z.object({ kind: z.string() })) }).parse(ok(await w.as('chat.ch1.local')('channel.read', { channel: 'ch1', limit: 100 })));
  assert.ok(chatRead.messages.every(m => m.kind !== 'call'));
  const worker = w.as('w1.ch1.local');
  const calls = z.object({ messages: z.array(z.object({ id: z.number(), cmd: z.string().nullable() })) }).parse(ok(await worker('history.search', { kind: 'call', limit: 100 }))).messages;
  const record = async (cmd: string) => {
    const text = JSON.stringify(ok(await worker('history.get', { id: calls.find(c => c.cmd === cmd)?.id ?? 0 })));
    assert.ok(!text.includes(content));
    assert.ok(!text.includes('"artifacts"'));
    return z.object({ result: z.unknown() }).parse(JSON.parse(text)).result;
  };
  assert.deepEqual(await record('artifact.get'), { ref: a.ref, size: content.length });
  assert.deepEqual(await record('artifact.list'), { count: 1, total: 1, next_offset: null });
  // 库里内容只在 replay 列（列表查询不投影 replay，幂等回放经 findCall 读取）
  const rows = w.store.search({ project: 'p1' }, { kind: 'call' }, { limit: 100, offset: 0, order: 'asc' }).rows;
  assert.ok(rows.every(r => !r.body.includes(content) && r.replay === null));
  assert.ok(w.store.findCall('main.ch1.local', 'artifact.get', 'g1')?.replay?.includes(content));

  assert.deepEqual(ok(await w.main('artifact.get', { ref: a.ref }, 'g1')), first);
  assert.deepEqual(ok(await w.main('artifact.list', {}, 'l1')), list);
  assert.equal(failed(await w.main('artifact.list', { limit: 1 }, 'l1')).code, 'IDEMPOTENCY_CONFLICT');
  // 换一个调用者用同一个 request_id 是另一次调用，拿不到 main 的回放
  assert.equal(failed(await w.as('main.cx.local')('artifact.get', { ref: a.ref }, 'g1')).code, 'INVALID_ARGUMENTS');
});

test('角色：只有 worker 能保存；main 读、列、删；user 只读；worker 无读取权限，chat 可按引用读取', async t => {
  const w = world(t);
  const worker = w.as('w1.ch1.local');
  for (const name of ['artifact.get', 'artifact.list', 'artifact.delete']) {
    assert.equal(failed(await worker(name, {})).code, 'NOT_FOUND', name);
    if (name !== 'artifact.get') assert.equal(failed(await w.as('chat.ch1.local')(name, {})).code, 'NOT_FOUND', name);
  }
  for (const caller of ['main.ch1.local', 'chat.ch1.local', 'user:admin']) assert.equal(failed(await w.as(caller)('artifact.save', {})).code, 'NOT_FOUND', caller);
});


test('附件消息及资源列表：绑定、去重、频道隔离、链接筛选和分页', async t => {
  const w = world(t);
  const channel = w.store.getChannel('ch1')!;
  const upload = saveUpload(w.store, w.root, channel, '用户.GIF', Buffer.from('GIF89a'), 'image/gif');
  const saved = await w.save('w1.ch1.local', 'REPORT.txt', 'agent');
  const other = await w.save('w2.ch2.local', 'other.png', 'other');
  const post = (args: unknown) => w.user('channel.post', args);
  const message = z.object({ id: z.number(), body: z.string(), attachments: z.array(z.object({ ref: z.string(), name: z.string(), mime: z.string(), size: z.number(), kind: z.string(), source: z.string() })) });
  const sent = message.parse(ok(await post({ channel: 'ch1', attachments: [upload.ref, upload.ref] })));
  const { saved_at: _at, ...metadata } = upload;
  assert.deepEqual(sent, { id: sent.id, body: '', attachments: [metadata] });
  assert.equal(w.store.getArtifact(upload.ref)?.message_id, sent.id);
  for (const ref of [other.ref, 'missing']) assert.equal(failed(await post({ channel: 'ch1', body: 'x', attachments: [ref] })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await post({ channel: 'ch1', body: '  ' })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await post({ channel: 'ch1', attachments: Array(11).fill(upload.ref) })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.as('chat.ch2.local')('artifact.get', { ref: upload.ref })).code, 'INVALID_ARGUMENTS');
  assert.equal(got.parse(ok(await w.as('chat.ch1.local')('artifact.get', { ref: upload.ref }))).content, 'GIF89a');
  ok(await post({ channel: 'ch1', body: '旧 https://example.org/a。' }));
  const latest = message.extend({ chain_id: z.string() }).parse(ok(await post({ channel: 'ch1', body: '新 https://example.org/a），另有 http://example.net/path!?', attachments: [upload.ref, saved.ref] })));
  assert.equal(w.store.getArtifact(upload.ref)?.message_id, sent.id);
  assert.equal(w.store.getArtifact(saved.ref)?.message_id, latest.id);
  const forwarded = z.object({ id: z.number() }).parse(ok(await w.as('chat.ch1.local')('outbox.send', { to: 'main.ch1.local', body: '转发', chain_id: latest.chain_id, reply_to: latest.id })));
  assert.deepEqual(w.store.get(forwarded.id)?.attachments, [upload.ref, saved.ref]);
  const timeline = z.object({ messages: z.array(z.unknown()) }).parse(ok(await w.user('channel.read', { channel: 'ch1' })));
  assert.deepEqual(timeline.messages.flatMap(row => { const parsed = message.safeParse(row); return parsed.success && parsed.data.id === latest.id ? [parsed.data] : []; }), [message.parse(latest)]);
  const page = z.object({ items: z.array(z.object({ id: z.string(), kind: z.string(), source: z.string(), name: z.string(), message_id: z.number().nullable(), created_at: z.iso.datetime() })), total: z.number(), next_offset: z.number().nullable() });
  const list = async (args: Record<string, unknown> = {}) => page.parse(ok(await w.user('asset.list', { channel: 'ch1', ...args })));
  const links = await list({ kind: 'link' });
  assert.deepEqual(links.items.map(item => [item.name, item.message_id]), [['https://example.org/a', latest.id], ['http://example.net/path', latest.id]]);
  assert.deepEqual((await list({ kind: 'file', q: 'report' })).items.map(item => item.id), [saved.ref]);
  assert.deepEqual((await list({ kind: 'image', q: upload.ref.toUpperCase() })).items.map(item => item.id), [upload.ref]);
  assert.equal((await list({ q: 'USER:ADMIN' })).total, 2);
  const first = await list({ limit: 3 });
  assert.deepEqual([first.items.length, first.total, first.next_offset], [3, 4, 3]);
  assert.deepEqual([(await list({ offset: 3 })).items.length, (await list({ offset: 3 })).next_offset], [1, null]);
  const balanced = 'https://en.wikipedia.org/wiki/Markdown_(software)';
  const plain = 'https://example.org/long';
  ok(await post({ channel: 'ch1', body: `\`${balanced}\` **${plain}** ${plain}${'.'.repeat(12000)} ${balanced})」` }));
  const extracted = await list({ kind: 'link' });
  assert.ok(extracted.items.some(item => item.name === balanced));
  assert.ok(extracted.items.some(item => item.name === plain));
  assert.equal(extracted.total, 4);

});

test('Batch 3A：asset.list 独立 canvas 分类、all 混合排序、file 排除画布与关键词搜索', async t => {
  const w = world(t);
  const saved = await w.save('w1.ch1.local', 'notes.txt', 'hello');
  const cv1 = w.store.createCanvas({
    project: 'p1', channel: 'ch1', title: '发布状态看板', kind: 'html',
    summary: '跟踪灰度节点与错误率', html: '<div>v1</div>', createdBy: 'chat.ch1.local',
    now: '2026-12-06T10:00:00.000Z',
  });
  const cv2 = w.store.createCanvas({
    project: 'p1', channel: 'ch1', title: '拓扑结构图', kind: 'svg',
    summary: '服务依赖链路', html: '<svg></svg>', createdBy: 'main.ch1.local',
    now: '2026-12-06T11:00:00.000Z',
  });
  const pinned1 = w.store.pinCanvas({ canvasId: cv1.id, project: 'p1', channel: 'ch1', pinned: true, now: '2026-12-06T12:00:00.000Z' });
  assert.ok(pinned1?.canvas.pinned);
  // 其他频道的画布不应混入 ch1
  w.store.createCanvas({
    project: 'p1', channel: 'ch2', title: '别处画布', kind: 'html',
    summary: 'other', html: '<div>other</div>', createdBy: 'chat.ch2.local',
    now: '2026-12-06T13:00:00.000Z',
  });

  const itemSchema = z.object({
    id: z.string(),
    kind: z.string(),
    name: z.string(),
    snippet: z.string().optional(),
    canvas_id: z.string().optional(),
    canvas_kind: z.string().optional(),
    version: z.number().optional(),
    pinned: z.boolean().optional(),
    created_at: z.iso.datetime(),
  });
  const pageSchema = z.object({ items: z.array(itemSchema), total: z.number(), next_offset: z.number().nullable() });
  const list = async (args: Record<string, unknown> = {}) => pageSchema.parse(ok(await w.user('asset.list', { channel: 'ch1', ...args })));

  // kind=canvas 仅返回本频道画布，按 updated_at 倒序（cv1 因 pin 更新了 updated_at 排在前面）
  const canvasesOnly = await list({ kind: 'canvas' });
  assert.equal(canvasesOnly.total, 2);
  assert.deepEqual(canvasesOnly.items.map(i => [i.id, i.canvas_id, i.canvas_kind, i.version, i.pinned]), [
    [`canvas:${cv1.id}`, cv1.id, 'html', 1, true],
    [`canvas:${cv2.id}`, cv2.id, 'svg', 1, false],
  ]);

  // kind=file 不包含画布
  const filesOnly = await list({ kind: 'file' });
  assert.deepEqual(filesOnly.items.map(i => i.id), [saved.ref]);

  // kind=all 混合画布与静态文件
  const all = await list({ kind: 'all' });
  assert.equal(all.total, 3);
  assert.ok(all.items.some(i => i.kind === 'canvas' && i.canvas_id === cv1.id));
  assert.ok(all.items.some(i => i.kind === 'file' && i.id === saved.ref));

  // q 搜索匹配标题与摘要
  const qTitle = await list({ kind: 'canvas', q: '拓扑' });
  assert.deepEqual(qTitle.items.map(i => i.canvas_id), [cv2.id]);
  const qSummary = await list({ kind: 'canvas', q: '灰度节点' });
  assert.deepEqual(qSummary.items.map(i => i.canvas_id), [cv1.id]);
});

test('asset.list({ project }) 跨频道汇总画布、图片、文件与链接并附带频道元数据', async t => {
  const w = world(t);
  w.store.addChannel({ id: 'ch_arch', project: 'p1', name: 'archived-ch', created_at: '2026-11-02T10:00:00.000Z', archived_at: 1700000000000 });
  enlistAgent(w.store, 'w1.ch_arch.local');

  // ch1：画布 + 链接
  const cv = w.store.createCanvas({
    project: 'p1', channel: 'ch1', title: '项目总览画布', kind: 'html', summary: '汇总视图',
    html: '<div>overview</div>', createdBy: 'main.ch1.local', now: '2026-11-05T10:00:00.000Z',
  });
  ok(await w.user('channel.post', { channel: 'ch1', body: '参考 https://example.com/project-doc' }));

  // ch2（同项目另一频道）：文件产物
  const fileInCh2 = await w.save('w2.ch2.local', 'report.txt', 'hello');

  // ch_arch（已归档频道）：图片产物（归档频道资源仍可在项目级资源汇总中查看）
  const imgInArch = await w.save('w1.ch_arch.local', 'shot.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  // p2（其他项目）：不应出现在 p1 汇总中
  await w.save('w1.cx.local', 'other.txt', 'other');

  const itemSchema = z.object({
    id: z.string(),
    kind: z.string(),
    name: z.string(),
    channel: z.string(),
    channel_name: z.string(),
  });
  const pageSchema = z.object({ items: z.array(itemSchema), total: z.number(), next_offset: z.number().nullable() });

  const all = pageSchema.parse(ok(await w.user('asset.list', { project: 'p1' })));
  assert.equal(all.total, 4);
  assert.ok(all.items.some(i => i.id === `canvas:${cv.id}` && i.channel === 'ch1' && i.channel_name === 'ch1'));
  assert.ok(all.items.some(i => i.kind === 'link' && i.channel === 'ch1' && i.channel_name === 'ch1'));
  assert.ok(all.items.some(i => i.id === fileInCh2.ref && i.channel === 'ch2' && i.channel_name === 'ch2'));
  assert.ok(all.items.some(i => i.id === imgInArch.ref && i.channel === 'ch_arch' && i.channel_name === 'archived-ch'));

  const onlyImages = pageSchema.parse(ok(await w.user('asset.list', { project: 'p1', kind: 'image' })));
  assert.deepEqual(onlyImages.items.map(i => [i.id, i.channel]), [[imgInArch.ref, 'ch_arch']]);

  const byChannelName = pageSchema.parse(ok(await w.user('asset.list', { project: 'p1', q: 'archived-ch' })));
  assert.deepEqual(byChannelName.items.map(i => i.id), [imgInArch.ref]);

  // 缺参或项目不存在时报错
  assert.equal(failed(await w.user('asset.list', {})).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.user('asset.list', { project: 'nonexistent' })).code, 'INVALID_ARGUMENTS');
});

test('上传上限解析与持久化：默认 100 MiB、环境变量钳制与 SQLite 运行时覆盖优先', async t => {
  const w = world(t);
  assert.equal(MAX_UPLOAD_BYTES, 100 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_UPLOAD_BYTES, 100 * 1024 * 1024);
  assert.equal(MIN_UPLOAD_BYTES, 1 * 1024 * 1024);
  assert.equal(MAX_UPLOAD_BYTES_CAP, 1024 * 1024 * 1024);

  assert.equal(parseMaxUploadBytes(undefined), undefined);
  assert.equal(parseMaxUploadBytes('0', 'mb'), undefined);
  assert.equal(parseMaxUploadBytes('-5', 'mb'), undefined);
  assert.equal(parseMaxUploadBytes('0.2', 'mb'), MIN_UPLOAD_BYTES);
  assert.equal(parseMaxUploadBytes('2048', 'mb'), MAX_UPLOAD_BYTES_CAP);
  assert.equal(resolveMaxUploadBytes({}), DEFAULT_MAX_UPLOAD_BYTES);
  assert.equal(resolveMaxUploadBytes({ OCTOPUS_MAX_UPLOAD_MB: '256' }), 256 * 1024 * 1024);
  assert.equal(resolveMaxUploadBytes({ OCTOPUS_MAX_UPLOAD_BYTES: String(32 * 1024 * 1024) }), 32 * 1024 * 1024);
  assert.equal(resolveMaxUploadBytes({ OCTOPUS_MAX_UPLOAD_MB: '256' }, String(64 * 1024 * 1024)), 64 * 1024 * 1024);

  // SQLite 覆盖优先于环境变量，且越界拒绝
  assert.throws(() => setMaxUploadMb(w.store, 0), CmdError);
  assert.throws(() => setMaxUploadMb(w.store, 1025), CmdError);
  assert.equal(setMaxUploadMb(w.store, 42), 42 * 1024 * 1024);
  assert.equal(getMaxUploadBytes(w.store, { OCTOPUS_MAX_UPLOAD_MB: '512' }), 42 * 1024 * 1024);
});

test('artifact.get 10 MiB 内联护栏：超过 10 MiB 的产物直接拒绝且不读入内存', async t => {
  const w = world(t);
  assert.equal(MAX_INLINE_ARTIFACT_GET_BYTES, 10 * 1024 * 1024);
  const sha = createHash('sha256').update('sparse-big').digest('hex');
  const temp1 = join(w.dir, 'temp-sparse-1');
  writeFileSync(temp1, '');
  truncateSync(temp1, MAX_INLINE_ARTIFACT_GET_BYTES + 1);
  const uploaded = saveStreamedUpload(w.store, w.root, { id: 'ch1', project: 'p1' }, 'big.bin', temp1, sha, MAX_INLINE_ARTIFACT_GET_BYTES + 1, 'application/octet-stream');
  const blocked = failed(await w.main('artifact.get', { ref: uploaded.ref, encoding: 'base64' }));
  assert.equal(blocked.code, 'INVALID_ARGUMENTS');
  assert.match(blocked.message, /10 MiB/);
  assert.match(blocked.message, /\/assets\//);

  // 即使数据库 size 被伪造为很小的值，磁盘实际体积超过 10 MiB 也会在 fstat 阶段被拦截
  const sha2 = createHash('sha256').update('sparse-big-2').digest('hex');
  const temp2 = join(w.dir, 'temp-sparse-2');
  writeFileSync(temp2, '');
  truncateSync(temp2, MAX_INLINE_ARTIFACT_GET_BYTES + 4096);
  const forged = saveStreamedUpload(w.store, w.root, { id: 'ch1', project: 'p1' }, 'forged.bin', temp2, sha2, 16, 'application/octet-stream');
  const blockedDisk = failed(await w.user('artifact.get', { ref: forged.ref, project: 'p1', encoding: 'base64' }));
  assert.equal(blockedDisk.code, 'INVALID_ARGUMENTS');
  assert.match(blockedDisk.message, /10 MiB/);
});

test('内容寻址去重与引用计数删除：相同 SHA-256 的两份上传删一份不误删底层文件', async t => {
  const w = world(t);
  const payload = Buffer.from('same-binary-content');
  const sha = createHash('sha256').update(payload).digest('hex');
  const t1 = join(w.dir, 'u1');
  const t2 = join(w.dir, 'u2');
  writeFileSync(t1, payload, { mode: 0o600 });
  writeFileSync(t2, payload, { mode: 0o600 });
  const a = saveStreamedUpload(w.store, w.root, { id: 'ch1', project: 'p1' }, 'a.bin', t1, sha, payload.length);
  const b = saveStreamedUpload(w.store, w.root, { id: 'ch1', project: 'p1' }, 'b.bin', t2, sha, payload.length);
  assert.notEqual(a.ref, b.ref);
  assert.equal(existsSync(t1), false);
  assert.equal(existsSync(t2), false);
  assert.equal(existsSync(join(w.root, sha)), true);
  assert.equal(w.store.countArtifactsByFile(sha), 2);

  ok(await w.main('artifact.delete', { ref: a.ref }));
  assert.equal(w.store.countArtifactsByFile(sha), 1);
  assert.equal(existsSync(join(w.root, sha)), true);
  assert.equal(got.parse(ok(await w.main('artifact.get', { ref: b.ref }))).content, 'same-binary-content');

  ok(await w.main('artifact.delete', { ref: b.ref }));
  assert.equal(w.store.countArtifactsByFile(sha), 0);
  assert.equal(existsSync(join(w.root, sha)), false);
});
