import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { locateAgent } from './address.ts';
import { registerArtifactCmds } from './artifact.ts';
import { createAuth, openPasswords } from './auth.ts';
import { createDesktops, DESKTOP_HOME, DESKTOP_IMAGE, workspacesVolume } from './desktop.ts';
import { registerFsCmds } from './fs.ts';
import { createDaemon, MCP_MAX_TEXT } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { registerManageCmds } from './manage.ts';
import { createShell } from './shell.ts';
import { openStore } from './store.ts';
import { enlistAgent } from './worker.ts';
import { callAs, failed, ok, removeTestWorkspaceVolume } from './testing.ts';

const listed = z.object({
  path: z.string(), total: z.number(), truncated: z.boolean(),
  entries: z.array(z.object({ name: z.string(), type: z.string(), size: z.number().nullable() })),
});
const read = z.object({ path: z.string(), size: z.number(), offset: z.number(), content: z.string(), truncated: z.boolean(), next_offset: z.number().nullable() });

// Docker 是基础设施：缺少时容器测试失败并写明原因，不跳过。
const ready = spawnSync('docker', ['image', 'inspect', DESKTOP_IMAGE], { stdio: 'ignore' }).status === 0;
const needDocker = () => assert.ok(ready, `本机没有可用的 Docker 或镜像 ${DESKTOP_IMAGE}：先启动 Docker 并运行 pnpm desktop-image`);


// w1 有 fs 和 shell，w2 只有 shell，w3 只有 fs。
function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-fs-'));
  const state = join(dir, 'state');
  const store = openStore(join(dir, 'octopus.sqlite'));
  const desktops = createDesktops({ instance: state, database: store.instanceId });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'ch1', created_at: '2026-11-09T10:00:00.000Z' });
  // 这里测的是执行本身，不是确认：p1 打开自动执行，shell.exec、fs.delete 不等确认（确认见 approval.test.ts）。
  store.updateProject('p1', { auto_run: true });
  enlistAgent(store, 'w1.ch1.local', { grants: ['fs', 'shell'] });
  enlistAgent(store, 'w2.ch1.local', { grants: ['shell'] });
  enlistAgent(store, 'w3.ch1.local', { grants: ['fs'] });
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox: createMailbox({ store }) });
  registerManageCmds(daemon.register, store, desktops, { model: () => undefined, createProjectRoles: () => () => {} }, daemon.sockets);
  registerFsCmds(daemon.register, store, desktops);
  registerArtifactCmds(daemon.register, store, join(dir, 'artifacts'), desktops);
  const shell = createShell({ store, desktops });
  shell.register(daemon.register);
  // 只删本测试建的 desktop
  t.after(async () => {
    shell.stop();
    if (ready) for (const d of await desktops.list()) await desktops.remove(d.id);
    if (ready) removeTestWorkspaceVolume(state, store.instanceId);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const as = (caller: string) => callAs(daemon.catalog, caller);
  const worker = as('w1.ch1.local');
  const fs = (cmd: string, args: object, call = worker, request_id?: string) => call(`fs.${cmd}`, { host: 'local', ...args }, request_id);
  // 在 w1 的 desktop 里直接跑一段脚本，准备符号链接、二进制文件这类 fs 写不出来的东西。
  async function sh(script: string) {
    const agent = locateAgent(store, 'w1.ch1.local');
    assert.ok(agent);
    const { name } = await desktops.ensure(agent);
    return execFileSync('docker', ['exec', name, 'sh', '-c', script], { encoding: 'utf8' });
  }
  return { state, store, desktops, daemon, as, worker, fs, sh };
}

test('路径：绝对路径、..、空字符和别的目标都报 400', async t => {
  const w = world(t);
  for (const cmd of ['list', 'read', 'write', 'delete']) {
    const extra = cmd === 'write' ? { content: 'x' } : {};
    for (const path of ['/etc/passwd', `${DESKTOP_HOME}/a`, '..', '../x', 'a/../../x', 'a/..', 'a\0b', '']) {
      const e = failed(await w.fs(cmd, { path, ...extra }));
      assert.deepEqual([e.code, e.message.includes('路径') || path === ''], ['INVALID_ARGUMENTS', true], `${cmd} ${JSON.stringify(path)}`);
    }
    const other = failed(await w.fs(cmd, { host: 'web1.local', path: 'a', ...extra }));
    assert.deepEqual([other.code, other.message], ['INVALID_ARGUMENTS', '目标不存在：web1.local'], cmd);
  }
});

test('权限：只有授予了 fs 的 worker 看得到、能执行；没授予的 worker、chat、main、user 都是 404；target.list 对有 fs 的 worker 列出 local', async t => {
  const w = world(t);
  const names = (caller: string) => z.object({ cmds: z.array(z.object({ name: z.string() })) }).parse(w.daemon.catalog.discover({ query: 'fs.', limit: 100 }, caller)).cmds.map(c => c.name).filter(n => n.startsWith('fs.')).sort();
  const all = ['fs.delete', 'fs.grep', 'fs.list', 'fs.patch', 'fs.read', 'fs.write'];
  assert.deepEqual(names('w1.ch1.local'), all);
  assert.deepEqual(names('w3.ch1.local'), all);
  for (const caller of ['w2.ch1.local', 'main.ch1.local', 'chat.ch1.local', 'user:admin']) {
    assert.deepEqual(names(caller), [], caller);
    for (const name of all) {
      const hidden = w.daemon.catalog.describe(name, caller);
      assert.ok('error' in hidden);
      assert.equal(hidden.error.code, 'NOT_FOUND', `${caller} ${name}`);
      // 看不到的 cmd 直接执行也不行
      const described = w.daemon.catalog.describe(name, 'w1.ch1.local');
      assert.ok(!('error' in described));
      const r = await w.daemon.catalog.execute({ name, arguments: { host: 'local', path: 'a', content: 'x' }, request_id: `${caller}-${name}` }, caller);
      assert.equal(failed(r).code, 'NOT_FOUND', `${caller} ${name}`);
    }
  }
  // 看不到的 cmd 不写执行记录
  assert.equal(w.store.search({ project: 'p1' }, { kind: 'call' }, { limit: 100, offset: 0, order: 'asc' }).total, 0);
  const targets = async (caller: string) => z.object({ targets: z.array(z.object({ name: z.string() })) }).parse(ok(await w.as(caller)('target.list', {}))).targets.map(x => x.name);
  assert.deepEqual([await targets('w1.ch1.local'), await targets('w2.ch1.local'), await targets('w3.ch1.local')], [['local'], ['local'], ['local']]);
  enlistAgent(w.store, 'w4.ch1.local', { grants: ['browser'] });
  assert.deepEqual(await targets('w4.ch1.local'), []);
});

test('写、读、列、删：第一次调用就建 desktop；写入自动建上级目录、覆盖已有文件；列一层不递归；只删文件和空目录', async t => {
  needDocker();
  const w = world(t);
  // 只有 fs 的 worker 第一次调用 fs 时建出自己的 desktop
  assert.deepEqual(ok(await w.fs('write', { path: 'only-fs.txt', content: 'w3' }, w.as('w3.ch1.local'))), { path: 'only-fs.txt', size: 2 });
  assert.deepEqual((await w.desktops.list()).map(d => d.id), ['w3.ch1']);

  assert.deepEqual(ok(await w.fs('write', { path: 'a/b/c.txt', content: '你好\n' })), { path: 'a/b/c.txt', size: Buffer.byteLength('你好\n') });
  assert.equal(read.parse(ok(await w.fs('read', { path: 'a/b/c.txt' }))).content, '你好\n');
  ok(await w.fs('write', { path: 'a/b/c.txt', content: 'short' }));
  assert.deepEqual(read.parse(ok(await w.fs('read', { path: 'a/b/c.txt' }))), { path: 'a/b/c.txt', size: 5, offset: 0, content: 'short', truncated: false, next_offset: null });
  ok(await w.fs('write', { path: 'empty', content: '' }));
  assert.equal(read.parse(ok(await w.fs('read', { path: 'empty' }))).content, '');
  // 和 shell.exec 是同一个 desktop，文件在主目录
  const shell = z.object({ stdout: z.string() }).parse(ok(await w.worker('shell.exec', { host: 'local', command: 'cat a/b/c.txt; printf x > a/from-shell; mkdir a/sub2' })));
  assert.equal(shell.stdout, 'short');

  const top = listed.parse(ok(await w.fs('list', {})));
  assert.equal(top.path, '.');
  assert.ok(top.entries.some(e => e.name === 'a' && e.type === 'directory' && e.size === null));
  assert.deepEqual(listed.parse(ok(await w.fs('list', { path: 'a' }))), {
    path: 'a', total: 3, truncated: false,
    entries: [{ name: 'b', type: 'directory', size: null }, { name: 'from-shell', type: 'file', size: 1 }, { name: 'sub2', type: 'directory', size: null }],
  });
  assert.deepEqual(listed.parse(ok(await w.fs('list', { path: 'a/' }))).total, 3);

  const notEmpty = failed(await w.fs('delete', { path: 'a' }));
  assert.deepEqual([notEmpty.code, notEmpty.message], ['INVALID_ARGUMENTS', '目录不为空，fs.delete 只删除文件和空目录：a']);
  assert.deepEqual(ok(await w.fs('delete', { path: 'a/sub2' })), { deleted: 'a/sub2' });
  assert.deepEqual(ok(await w.fs('delete', { path: 'a/b/c.txt' })), { deleted: 'a/b/c.txt' });
  assert.deepEqual(listed.parse(ok(await w.fs('list', { path: 'a' }))).entries.map(e => e.name), ['b', 'from-shell']);
  assert.match(failed(await w.fs('read', { path: 'a/b/c.txt' })).message, /^不存在：a\/b\/c\.txt$/);
  assert.equal(failed(await w.fs('delete', { path: 'a/b/c.txt' })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.fs('list', { path: 'none' })).code, 'INVALID_ARGUMENTS');
  assert.match(failed(await w.fs('list', { path: 'a/from-shell' })).message, /不是目录/);
  assert.match(failed(await w.fs('read', { path: 'a' })).message, /是目录，请用 fs\.list/);
  assert.match(failed(await w.fs('write', { path: 'a', content: 'x' })).message, /是目录，不能写入/);
  assert.match(failed(await w.fs('write', { path: 'a/from-shell/x', content: 'x' })).message, /上级路径中有一段不是目录/);
  assert.equal(failed(await w.fs('delete', { path: '.' })).code, 'INVALID_ARGUMENTS');
  // 以 - 开头的名字不会被当成选项
  ok(await w.fs('write', { path: '-n', content: 'dash' }));
  assert.equal(read.parse(ok(await w.fs('read', { path: '-n' }))).content, 'dash');
  ok(await w.fs('delete', { path: '-n' }));
});

test('Git 卷中的仓库可用相对路径通过 fs、shell 和 artifact 访问', async t => {
  needDocker();
  const w = world(t);
  const agent = locateAgent(w.store, 'w1.ch1.local');
  assert.ok(agent);
  const key = await w.desktops.ensureWorkerWorkspace(agent);
  const volume = workspacesVolume(w.state, w.store.instanceId);
  const fromGit = (script: string) => execFileSync('docker', ['run', '--rm', '--pull', 'never', '--network', 'none', '--user', '1000:1000', '--mount',
    `type=volume,source=${volume},target=/workspaces,volume-nocopy`, DESKTOP_IMAGE, 'sh', '-ec', script], { encoding: 'utf8' });
  fromGit(`mkdir -m 700 /workspaces/${key}/myrepo; printf cloned > /workspaces/${key}/myrepo/README.md`);
  const path = 'workspace/myrepo/README.md';
  assert.equal(read.parse(ok(await w.fs('read', { path }))).content, 'cloned');
  assert.deepEqual(listed.parse(ok(await w.fs('list', { path: 'workspace/myrepo' }))).entries.map(file => file.name), ['README.md']);
  ok(await w.fs('write', { path, content: 'edited' }));
  assert.equal(fromGit(`cat /workspaces/${key}/myrepo/README.md`), 'edited');
  const shell = z.object({ stdout: z.string() }).parse(ok(await w.worker('shell.exec', { host: 'local', command: `test -f .profile && cat ${path}` })));
  assert.equal(shell.stdout, 'edited');
  const saved = z.object({ ref: z.string() }).parse(ok(await w.worker('artifact.save', { name: 'README.md', path })));
  const artifact = z.object({ content: z.string() }).parse(ok(await w.as('main.ch1.local')('artifact.get', { ref: saved.ref })));
  assert.equal(artifact.content, 'edited');
});

test('符号链接：路径上任何一段是符号链接都拒绝，链接指向的文件不受影响', async t => {
  needDocker();
  const w = world(t);
  await w.sh('mkdir -p real/d && printf secret > real/f && ln -s real dirlink && ln -s real/f filelink && ln -s /etc etclink && ln -s nope dangling && mkfifo pipe');
  const cases: [string, object][] = [];
  for (const path of ['dirlink', 'dirlink/f', 'filelink', 'etclink/passwd', 'dangling', 'dirlink/new/x']) {
    cases.push(['list', { path }], ['read', { path }], ['write', { path, content: 'x' }], ['delete', { path }]);
  }
  for (const [cmd, args] of cases) {
    const e = failed(await w.fs(cmd, args));
    assert.deepEqual([e.code, e.message.includes('符号链接')], ['INVALID_ARGUMENTS', true], `${cmd} ${JSON.stringify(args)}`);
  }
  assert.equal(await w.sh('cat real/f; ls real'), 'secretd\nf\n');
  assert.equal(await w.sh('[ -L dangling ] && [ ! -e nope ] && echo kept'), 'kept\n');
  // 列表里照实标出链接，不跟随
  const types = Object.fromEntries(listed.parse(ok(await w.fs('list', {}))).entries.map(e => [e.name, e.type]));
  assert.deepEqual([types.dirlink, types.filelink, types.real, types.pipe], ['symlink', 'symlink', 'directory', 'other']);
  // FIFO 不是普通文件：不读、不写，不会卡住
  assert.match(failed(await w.fs('read', { path: 'pipe' })).message, /不是普通文件/);
  assert.match(failed(await w.fs('write', { path: 'pipe', content: 'x' })).message, /不是普通文件/);
});

test('读：不是 UTF-8 文本的报错；大文件分段读，每段经 /mcp 不被截断，按 next_offset 读完与原文一致；offset 不在字符开头报错', async t => {
  needDocker();
  const w = world(t);
  await w.sh(`printf '\\000\\377' > bin; printf 'a\\000b' > nul; printf '\\344\\275' > cut`);
  for (const path of ['bin', 'nul', 'cut']) assert.match(failed(await w.fs('read', { path })).message, /不是 UTF-8 文本.*shell\.exec/, path);

  // 中文、换行和要转义的引号混在一起，分段处不能切开字符
  const text = Array.from({ length: 6000 }, (_, i) => `第${i}行 "quoted" \\ tab\there\n`).join('');
  assert.ok(Buffer.byteLength(text) < 512 * 1024 && Buffer.byteLength(text) > 128 * 1024);
  ok(await w.fs('write', { path: 'big.txt', content: text }));
  let offset = 0;
  let joined = '';
  let parts = 0;
  for (;;) {
    const result = ok(await w.fs('read', { path: 'big.txt', offset }));
    assert.ok(JSON.stringify(result).length <= MCP_MAX_TEXT);
    const part = read.parse(result);
    assert.equal(part.size, Buffer.byteLength(text));
    joined += part.content;
    parts++;
    if (part.next_offset === null) {
      assert.equal(part.truncated, false);
      break;
    }
    assert.equal(part.truncated, true);
    assert.equal(part.next_offset, offset + Buffer.byteLength(part.content));
    offset = part.next_offset;
  }
  assert.equal(joined, text);
  assert.ok(parts > 3, String(parts));
  assert.match(failed(await w.fs('read', { path: 'big.txt', offset: 1 })).message, /不在字符的开头/);
  assert.deepEqual(read.parse(ok(await w.fs('read', { path: 'big.txt', offset: Buffer.byteLength(text) + 10 }))).content, '');
});

test('读：带 BOM 的文件按 next_offset 读完与原文一致，BOM 原样返回；分段处正好在 BOM 前或切开 BOM 时也一样', async t => {
  needDocker();
  const w = world(t);
  const BOM = '\uFEFF';
  async function readAll(path: string) {
    let offset = 0;
    let joined = '';
    const starts: number[] = [];
    for (;;) {
      const part = read.parse(ok(await w.fs('read', { path, offset })));
      if (part.content) starts.push(offset);
      joined += part.content;
      if (part.next_offset === null) {
        assert.equal(part.truncated, false);
        return { joined, starts };
      }
      assert.equal(part.truncated, true);
      assert.ok(part.next_offset > offset, `${path} 停在 ${offset}`);
      offset = part.next_offset;
    }
  }
  const check = async (path: string, content: string) => {
    ok(await w.fs('write', { path, content }));
    const all = await readAll(path);
    assert.equal(all.joined, content, path);
    return all;
  };
  await check('bom-only', BOM);
  await check('bom-ascii', `${BOM}abc`);
  await check('bom-a', `${BOM}a`);
  await check('bom-cjk', `${BOM}你好，世界\n`);

  // 第一段按字符数截断：先量出第一段在哪里结束，把 BOM 放在下一段开头
  ok(await w.fs('write', { path: 'probe', content: 'a'.repeat(60_000) }));
  const textEnd = z.number().parse(read.parse(ok(await w.fs('read', { path: 'probe' }))).next_offset);
  const atText = await check('bom-text-cut', `${'a'.repeat(textEnd)}${BOM}tail`);
  assert.ok(atText.starts.includes(textEnd), JSON.stringify(atText.starts));
  // 第一段按字节窗口截断：窗口末尾切开 BOM，不完整的部分留到下一段
  ok(await w.fs('write', { path: 'probe', content: '中'.repeat(50_000) }));
  const windowEnd = z.number().parse(read.parse(ok(await w.fs('read', { path: 'probe' }))).next_offset);
  const atWindow = await check('bom-window-cut', `${'中'.repeat(windowEnd / 3)}${BOM}tail`);
  assert.ok(atWindow.starts.includes(windowEnd), JSON.stringify(atWindow.starts));
});

test('写：内容超过 512 KiB 报 400，不写；正好 512 KiB 能写', async t => {
  needDocker();
  const w = world(t);
  const limit = 512 * 1024;
  const over = failed(await w.fs('write', { path: 'big', content: 'a'.repeat(limit + 1) }));
  assert.deepEqual([over.code, over.message.includes('512 KiB')], ['INVALID_ARGUMENTS', true]);
  // 按字节算：多字节字符不能绕过上限
  assert.equal(failed(await w.fs('write', { path: 'big', content: '中'.repeat(limit / 3 + 1) })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.fs('read', { path: 'big' })).code, 'INVALID_ARGUMENTS');
  assert.deepEqual(ok(await w.fs('write', { path: 'big', content: 'a'.repeat(limit) })), { path: 'big', size: limit });
  assert.equal(await w.sh('stat -c %s big'), `${limit}\n`);
  // 名字里带 .. 的普通文件名不算上级目录
  ok(await w.fs('write', { path: 'a..b', content: 'x' }));
});

test('列表：条目多时按名称取前面一部分，经 /mcp 不被截断，标记 truncated 并给出总数', async t => {
  needDocker();
  const w = world(t);
  await w.sh(`mkdir many && cd many && for i in $(seq 1000 2999); do : > "file-with-a-fairly-long-name-$i.txt"; done`);
  const result = ok(await w.fs('list', { path: 'many' }));
  assert.ok(JSON.stringify(result).length <= MCP_MAX_TEXT);
  const many = listed.parse(result);
  assert.deepEqual([many.total, many.truncated], [2000, true]);
  assert.ok(many.entries.length > 100 && many.entries.length < 2000, String(many.entries.length));
  assert.equal(many.entries[0].name, 'file-with-a-fairly-long-name-1000.txt');
  assert.deepEqual(many.entries.map(e => e.name), [...many.entries.map(e => e.name)].sort());
});

test('执行记录：fs.read、fs.list 只记摘要，内容和文件名只在 replay 列；write 的内容是参数，照常记录', async t => {
  needDocker();
  const w = world(t);
  const content = 'fs-content-marker';
  const secretName = 'name-marker.txt';
  ok(await w.fs('write', { path: secretName, content }, w.worker, 'w1'));
  const first = ok(await w.fs('read', { path: secretName }, w.worker, 'r1'));
  ok(await w.fs('list', {}, w.worker, 'l1'));
  const rows = w.store.search({ project: 'p1' }, { kind: 'call' }, { limit: 100, offset: 0, order: 'asc' }).rows;
  const body = (cmd: string) => z.object({ arguments: z.unknown(), result: z.unknown() }).parse(JSON.parse(rows.find(r => r.cmd === cmd)?.body ?? '{}'));
  assert.deepEqual(body('fs.read'), { arguments: { host: 'local', path: secretName }, result: { size: content.length, offset: 0, bytes: content.length, truncated: false, next_offset: null } });
  const list = body('fs.list');
  assert.ok(!JSON.stringify(list).includes(secretName));
  assert.deepEqual(z.object({ total: z.number(), truncated: z.boolean() }).parse(list.result).truncated, false);
  assert.deepEqual(body('fs.write').arguments, { host: 'local', path: secretName, content });
  const readRow = rows.find(r => r.cmd === 'fs.read');
  assert.ok(readRow);
  assert.ok(rows.filter(r => r.cmd === 'fs.read' || r.cmd === 'fs.list').every(r => !r.body.includes(content) && r.replay === null));
  assert.ok(w.store.findCall(readRow.from, 'fs.read', 'r1')?.replay?.includes(content));
  assert.ok(w.store.findCall(readRow.from, 'fs.list', 'l1')?.replay !== null);
  // 同一 request_id 回放原结果，文件改了也一样
  ok(await w.fs('write', { path: secretName, content: 'changed' }));
  assert.deepEqual(ok(await w.fs('read', { path: secretName }, w.worker, 'r1')), first);
});

test('常驻 fs 桥复用单条 exec 且空闲关闭；桥异常或仅含 ensure/exec 的 mock 自动走 exec 回退', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-fs-bridge-'));
  const store = openStore(join(dir, 'octopus.sqlite'));
  store.addChannel({ id: 'ch1', project: 'p1', name: 'ch1', created_at: '2026-11-09T10:00:00.000Z' });
  store.updateProject('p1', { auto_run: true });
  enlistAgent(store, 'w1.ch1.local', { grants: ['fs'] });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1) 仅含 { ensure, exec } 的最小 mock desktops 无缝走 exec 路径
  const { spawn } = await import('node:child_process');
  const mockExec = (script: string, args: string[]) => {
    const isRead = script.includes('dd if=');
    const body = isRead ? `process.stdout.write('9\\nfrom-mock')` : 'process.exit(0)';
    return spawn(process.execPath, ['-e', body, ...args], { stdio: 'pipe' });
  };
  let mockExecCalls = 0;
  const mockDaemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox: createMailbox({ store }) });
  registerFsCmds(mockDaemon.register, store, {
    ensure: async () => ({ id: 'w1.ch1', name: 'mock-desktop', container_id: 'cid-mock' }),
    exec(_desktop, script, args) {
      mockExecCalls++;
      return mockExec(script, args);
    },
  });
  const mockWorker = callAs(mockDaemon.catalog, 'w1.ch1.local');
  assert.deepEqual(ok(await mockWorker('fs.write', { host: 'local', path: 'm.txt', content: 'from-mock' })), { path: 'm.txt', size: 9 });
  assert.equal(read.parse(ok(await mockWorker('fs.read', { host: 'local', path: 'm.txt' }))).content, 'from-mock');
  assert.equal(mockExecCalls, 2);

  // 2) 桥接抛出 containerGone 时自动 invalidate + 重试 ensure + 回退 exec
  const { DesktopBridgeError } = await import('./desktop.ts');
  let invalidated = 0;
  let ensured = 0;
  let fallbackExecs = 0;
  const fallbackDaemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox: createMailbox({ store }) });
  registerFsCmds(fallbackDaemon.register, store, {
    ensure: async () => {
      ensured++;
      return { id: 'w1.ch1', name: 'mock-desktop', container_id: `cid-${ensured}` };
    },
    invalidate: () => { invalidated++; },
    fsCall: async () => { throw new DesktopBridgeError('container stopped', { beforeReady: true, containerGone: true }); },
    exec(_desktop, script, args) {
      fallbackExecs++;
      return mockExec(script, args);
    },
  });
  const fbWorker = callAs(fallbackDaemon.catalog, 'w1.ch1.local');
  assert.equal(read.parse(ok(await fbWorker('fs.read', { host: 'local', path: 'm.txt' }))).content, 'from-mock');
  assert.deepEqual([invalidated, ensured, fallbackExecs], [1, 2, 1]);

  // 2b) CONTAINER_GONE 重拉起容器期间 worker 已停止：ensureActive 必须拦截，不再执行二次 exec
  let execAfterStop = 0;
  let stopEnsures = 0;
  const stopDaemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox: createMailbox({ store }) });
  registerFsCmds(stopDaemon.register, store, {
    async ensure() {
      stopEnsures += 1;
      if (stopEnsures === 2) store.updateAgent('w1.ch1.local', { stopped_at: '2026-12-06T00:05:00.000Z' });
      return { id: 'w1.ch1', name: 'fake-w1', container_id: 'cid-1' };
    },
    exec() {
      execAfterStop += 1;
      return spawn(process.execPath, ['-e', 'process.stderr.write("Error response from daemon: Container cid-1 is not running\\n"); process.exit(1);'], { stdio: ['pipe', 'pipe', 'pipe'] });
    },
    invalidate() {},
  });
  const stopWorker = callAs(stopDaemon.catalog, 'w1.ch1.local');
  const stoppedRes = failed(await stopWorker('fs.read', { host: 'local', path: 'x.txt' }));
  assert.match(stoppedRes.message, /已失效/);
  assert.equal(execAfterStop, 1);
  store.updateAgent('w1.ch1.local', { stopped_at: null });

  // 3) 真实 desktop 常驻桥：多条 fs 调用复用，空闲后自动关闭并可再次透明拉起
  if (ready) {
    const state = join(dir, 'state');
    const desktops = createDesktops({ instance: state, database: store.instanceId, fsBridgeIdleMs: 120 });
    t.after(async () => {
      for (const d of await desktops.list()) await desktops.remove(d.id);
      removeTestWorkspaceVolume(state, store.instanceId);
    });
    const realDaemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox: createMailbox({ store }) });
    registerFsCmds(realDaemon.register, store, desktops);
    const w = callAs(realDaemon.catalog, 'w1.ch1.local');
    ok(await w('fs.write', { host: 'local', path: 'idle.txt', content: 'v1' }));
    assert.equal(read.parse(ok(await w('fs.read', { host: 'local', path: 'idle.txt' }))).content, 'v1');
    await new Promise(resolve => setTimeout(resolve, 200));
    // 空闲关闭后再次调用仍正常工作
    assert.equal(read.parse(ok(await w('fs.read', { host: 'local', path: 'idle.txt' }))).content, 'v1');
  }
});

test('fs.patch：精确替换、多处替换、replace_all、不匹配/歧义/符号链接/二进制拒绝', async t => {
  needDocker();
  const w = world(t);
  ok(await w.fs('write', { path: 'app.ts', content: 'const a = 1;\nconst b = 1;\nconsole.log(a + b);\n' }));

  // 单处精确替换
  const r1 = z.object({ path: z.string(), size: z.number(), replacements: z.number() })
    .parse(ok(await w.fs('patch', { path: 'app.ts', edits: [{ old_text: 'const a = 1;', new_text: 'const a = 42;' }] })));
  assert.equal(r1.replacements, 1);
  assert.equal(read.parse(ok(await w.fs('read', { path: 'app.ts' }))).content, 'const a = 42;\nconst b = 1;\nconsole.log(a + b);\n');

  // 歧义（多处命中且未传 replace_all）报错且文件不被修改
  ok(await w.fs('write', { path: 'dup.txt', content: 'foo\nbar\nfoo\n' }));
  const ambig = failed(await w.fs('patch', { path: 'dup.txt', edits: [{ old_text: 'foo', new_text: 'baz' }] }));
  assert.equal(ambig.code, 'INVALID_ARGUMENTS');
  assert.match(ambig.message, /匹配到 2 处/);
  assert.equal(read.parse(ok(await w.fs('read', { path: 'dup.txt' }))).content, 'foo\nbar\nfoo\n');

  // replace_all 替换全部命中
  const rAll = z.object({ replacements: z.number() })
    .parse(ok(await w.fs('patch', { path: 'dup.txt', edits: [{ old_text: 'foo', new_text: 'baz', replace_all: true }] })));
  assert.equal(rAll.replacements, 2);
  assert.equal(read.parse(ok(await w.fs('read', { path: 'dup.txt' }))).content, 'baz\nbar\nbaz\n');

  // 找不到原文本报错
  const missing = failed(await w.fs('patch', { path: 'dup.txt', edits: [{ old_text: 'nope', new_text: 'x' }] }));
  assert.equal(missing.code, 'INVALID_ARGUMENTS');
  assert.match(missing.message, /未在文件中找到/);

  // 路径穿越、符号链接与二进制文件被拒绝
  assert.equal(failed(await w.fs('patch', { path: '../etc/passwd', edits: [{ old_text: 'a', new_text: 'b' }] })).code, 'INVALID_ARGUMENTS');
  await w.sh('ln -s dup.txt duplink && printf "\\000\\377" > bin.dat');
  assert.match(failed(await w.fs('patch', { path: 'duplink', edits: [{ old_text: 'baz', new_text: 'x' }] })).message, /符号链接/);
  assert.match(failed(await w.fs('patch', { path: 'bin.dat', edits: [{ old_text: 'a', new_text: 'b' }] })).message, /UTF-8/);
});

test('fs.grep：字面/正则搜索、结果上限、深度上限、跳过二进制与符号链接、拒绝 ReDoS', async t => {
  needDocker();
  const w = world(t);
  ok(await w.fs('write', { path: 'src/a.ts', content: 'export const Alpha = 1;\nexport const Beta = 2;\n' }));
  ok(await w.fs('write', { path: 'src/deep/b.ts', content: 'const alpha = "hello";\nconst gamma = 3;\n' }));
  await w.sh('printf "Alpha\\000binary" > src/bin.dat && ln -s a.ts src/link.ts');

  const grepRes = z.object({
    matches: z.array(z.object({ path: z.string(), line: z.number(), text: z.string() })),
    truncated: z.boolean(),
    files_scanned: z.number(),
  });

  // 字面搜索（忽略大小写），跳过二进制与符号链接
  const lit = grepRes.parse(ok(await w.fs('grep', { path: 'src', pattern: 'alpha', case_sensitive: false })));
  assert.deepEqual(lit.matches.map(m => [m.path, m.line]), [['src/a.ts', 1], ['src/deep/b.ts', 1]]);
  assert.equal(lit.truncated, false);

  // 正则搜索 + max_results 截断
  const reg = grepRes.parse(ok(await w.fs('grep', { path: 'src', pattern: 'const [A-Za-z]+', regex: true, max_results: 2 })));
  assert.equal(reg.matches.length, 2);
  assert.equal(reg.truncated, true);

  // max_depth=1 只搜 src/ 下一层，不进入 src/deep/
  const shallow = grepRes.parse(ok(await w.fs('grep', { path: 'src', pattern: 'alpha', case_sensitive: false, max_depth: 1 })));
  assert.deepEqual(shallow.matches.map(m => m.path), ['src/a.ts']);

  // ReDoS 拒绝（嵌套量词与反向引用）
  for (const evil of ['(a+)+$', '(a|aa)+b', '(foo)\\1']) {
    const e = failed(await w.fs('grep', { path: 'src', pattern: evil, regex: true }));
    assert.equal(e.code, 'INVALID_ARGUMENTS', evil);
  }
});
