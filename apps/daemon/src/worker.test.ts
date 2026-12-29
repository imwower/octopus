import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createCatalog } from '@octopus/catalog';
import { openAgentModels } from './agent-models.ts';
import { openAgentConfig } from './agent-config.ts';
import { markQuotaExhausted, openProviders } from './ai-provider.ts';
import { registerArtifactCmds } from './artifact.ts';
import { createAuth, openPasswords } from './auth.ts';
import { createBrowser } from './browser.ts';
import { createBrowserContainers } from './browser-container.ts';
import { createDaemon } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { registerManageCmds } from './manage.ts';
import { createShell } from './shell.ts';
import { openStore } from './store.ts';
import { registerWorkerCmds, sanitizeCleanupReason, type WorkerOptions } from './worker.ts';
import { callAs, failed, ok } from './testing.ts';


const spawned = z.object({ address: z.string(), model: z.string(), grants: z.array(z.string()) });
const summaries = z.object({ messages: z.array(z.record(z.string(), z.unknown())), total: z.number() });
const listed = z.object({ cmds: z.array(z.object({ name: z.string() })) });
const REF = 'prov/m1';

function gate() {
  let open = () => {};
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}

// 假的 desktop：ensure 可以卡住，exec 只记脚本（用户命令经 stdin，运行包装里带 __octopus_cmd），不起容器。
function world(t: TestContext, options: Partial<WorkerOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-worker-'));
  const store = openStore(join(dir, 'octopus.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const [id, project] of [['ch1', 'p1'], ['ch2', 'p1'], ['cx', 'p2']]) store.addChannel({ id, project, name: id, created_at: '2026-11-04T10:00:00.000Z' });
  // 这里测的是执行本身，不是确认：p1 打开自动执行，shell.exec、fs.delete 不等确认（确认见 approval.test.ts）。
  store.updateProject('p1', { auto_run: true });
  const providers = openProviders(dir);
  providers.repository.save({ id: 'prov', name: '假', api: 'anthropic', base_url: 'http://127.0.0.1:1', models: ['m1', 'm2'], default_model: 'm1', status: 'unchecked', checked_at: null, error: null });
  const models = openAgentModels(dir, providers);
  models.setWorkers([REF]);
  const config = openAgentConfig(dir, models, store);
  const mailbox = createMailbox({ store });
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(dir) }), mailbox });

  const fake = {
    ensureGate: undefined as Promise<void> | undefined,
    ensureFailure: undefined as Error | undefined,
    readGate: undefined as Promise<void> | undefined,
    scripts: [] as string[],
    reads: [] as string[],
    desktops: new Set<string>(),
    removedWorkspaces: [] as string[],
    closed: [] as string[],
    removeFailure: undefined as Error | undefined,
    closeFailure: undefined as Error | undefined,
  };
  const desktop = (id: string) => ({ id, name: id, container_id: id });
  const desktops = {
    async ensure(agent: { name: string; channel: string }) {
      await fake.ensureGate;
      if (fake.ensureFailure) throw fake.ensureFailure;
      const id = `${agent.name}.${agent.channel}`;
      fake.desktops.add(id);
      return desktop(id);
    },
    exec(_desktop: unknown, script: string) {
      fake.scripts.push(script);
      return spawn('sh', ['-c', 'cat > /dev/null'], { stdio: 'pipe' });
    },
    async readFile(agent: { name: string; channel: string }, path: string, _max: number, beforeRead?: () => void) {
      await desktops.ensure(agent);
      await fake.readGate;
      beforeRead?.();
      fake.reads.push(path);
      return Buffer.from('内容');
    },
    list: async () => [...fake.desktops].map(id => {
      const [name, channel] = id.split('.');
      return { id, name: id, container_id: id, status: 'running', channel, owner: `${name}.${channel}.local`, database: 'x' };
    }),
    removeWorkspace: async (id: string) => { fake.removedWorkspaces.push(id); },
    async remove(id: string) {
      if (fake.removeFailure) throw fake.removeFailure;
      return fake.desktops.delete(id);
    },
  };
  const shell = createShell({ store, desktops });
  shell.register(daemon.register);
  t.after(() => shell.stop());
  // 这里只看授予和可见范围，浏览器命令不会真的执行到容器。
  const browser = createBrowser({ store, artifacts: join(dir, 'artifacts'), container: createBrowserContainers({ instance: dir, database: store.instanceId }) });
  browser.register(daemon.register, { apps: { browserApp: () => { throw new Error('没有浏览器服务'); }, expireBrowserEngine: () => [] } });
  registerManageCmds(daemon.register, store, desktops, config, daemon.sockets);
  registerArtifactCmds(daemon.register, store, join(dir, 'artifacts'), desktops);
  registerWorkerCmds(daemon.register, {
    store, mailbox, models, providers: providers.repository, config, desktops, shell, daemon,
    browser: {
      async closeFor(address) {
        if (fake.closeFailure) throw fake.closeFailure;
        fake.closed.push(address);
      },
    },
    ...options,
  });
  t.mock.method(console, 'error', () => {});

  const as = (caller: string, signal?: AbortSignal) => callAs(daemon.catalog, caller, signal);
  const main = as('main.ch1.local');
  const user = as('user:admin');
  const spawnWorker = async (grants: string[] = []) => spawned.parse(ok(await main('worker.spawn', { grants })));
  const reports = () => store.search({ project: 'p1' }, { kind: 'report' }, { limit: 100, offset: 0, order: 'asc' }).rows;
  const names = (caller: string) => listed.parse(daemon.catalog.discover({ limit: 100 }, caller)).cmds.map(c => c.name);
  const commands = () => fake.scripts.filter(s => s.includes('__octopus_cmd'));
  return { dir, store, mailbox, daemon, fake, models, config, providers, as, main, user, spawnWorker, reports, names, commands };
}

test('worker.spawn：地址由 daemon 生成且不复用；grants 必填；模型从可用模型里选，只有一个时不填用它', async t => {
  const w = world(t);
  assert.deepEqual(await w.spawnWorker(['shell']), { address: 'w1.ch1.local', model: REF, grants: ['shell'] });
  w.models.setWorkers([REF, 'prov/m2']);
  assert.deepEqual(spawned.parse(ok(await w.main('worker.spawn', { grants: [], model: 'prov/m2' }))), { address: 'w2.ch1.local', model: 'prov/m2', grants: [] });
  // 不同频道各自编号
  assert.equal(spawned.parse(ok(await w.as('main.ch2.local')('worker.spawn', { grants: [], model: REF }))).address, 'w1.ch2.local');

  assert.equal(failed(await w.main('worker.spawn', {})).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.main('worker.spawn', { grants: ['docker'] })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.main('worker.spawn', { grants: [], address: 'w9.ch1.local' })).code, 'INVALID_ARGUMENTS');
  const wrong = failed(await w.main('worker.spawn', { grants: [], model: 'prov/none' }));
  assert.equal(wrong.code, 'INVALID_ARGUMENTS');
  assert.match(wrong.message, /prov\/m1、prov\/m2/);
  w.models.setWorkers([REF]);

  // 停止后不复用编号，旧消息不会串到新 worker
  ok(await w.main('worker.stop', { address: 'w2.ch1.local' }));
  assert.equal((await w.spawnWorker()).address, 'w3.ch1.local');
  const agent = z.object({ address: z.string(), role: z.string(), model: z.string(), grants: z.array(z.string()), stopped_at: z.string().nullable() });
  assert.deepEqual(agent.parse(ok(await w.main('agent.get', { address: 'w1.ch1.local' }))), { address: 'w1.ch1.local', role: 'worker', model: REF, grants: ['shell'], stopped_at: null });
  const all = z.object({ agents: z.array(agent.extend({ model: z.string().nullable() })) }).parse(ok(await w.user('agent.list', { channel: 'ch1', role: 'worker' }))).agents;
  assert.deepEqual(all.map(a => [a.address, a.stopped_at === null]), [['w1.ch1.local', true], ['w2.ch1.local', false], ['w3.ch1.local', true]]);
  // main 的模型按配置读；worker 只能查本频道的 Agent
  w.models.set('main', 'prov/m2');
  assert.equal(z.object({ model: z.string() }).parse(ok(await w.as('w1.ch1.local')('agent.get', { address: 'main.ch1.local' }))).model, 'prov/m2');
  assert.equal(failed(await w.as('w1.ch1.local')('agent.get', { address: 'main.ch2.local' })).code, 'INVALID_ARGUMENTS');
});

test('worker.spawn 可授予程序名前缀和目标：目标按 main 可见的目标名解析，存记录 ID', async t => {
  const visible = [{ id: 'cred-dev', name: 'shop-dev', type: 'http' }, { id: 'cred-prod', name: 'shop-prod', type: 'http' }];
  const w = world(t, {
    apps: {
      grantable: () => ['shop'],
      targetIds: (_caller, names) => names.map(name => {
        const found = visible.find(v => v.name === name);
        if (!found) throw new Error(`目标不存在：${name}`);
        return found.id;
      }),
    },
  });
  const result = spawned.extend({ targets: z.array(z.string()) }).parse(ok(await w.main('worker.spawn', { grants: ['shop', 'fs'], targets: ['shop-prod'] })));
  assert.deepEqual([result.grants, result.targets], [['shop', 'fs'], ['shop-prod']]);
  assert.deepEqual(w.store.getAgent(result.address)?.targets, ['cred-prod']);
  const refused = failed(await w.main('worker.spawn', { grants: ['crm'] }));
  assert.equal(refused.code, 'INVALID_ARGUMENTS');
  assert.match(refused.message, /shell、browser、fs、node、fetch、shop/);
  // 不传 apps 时不能授予目标
  const plain = world(t);
  assert.equal(failed(await plain.main('worker.spawn', { grants: [], targets: ['shop-dev'] })).code, 'INVALID_ARGUMENTS');
});

test('worker.spawn 的 grants、targets 可填 *：原样存，不展开成名字；* 不能和名字混写', async t => {
  const w = world(t, { apps: { grantable: () => ['shop'], targetIds: () => { throw new Error('* 不该解析成记录 ID'); } } });
  const result = spawned.extend({ targets: z.array(z.string()) }).parse(ok(await w.main('worker.spawn', { grants: ['*'], targets: ['*'] })));
  assert.deepEqual([result.grants, result.targets], [['*'], ['*']]);
  assert.deepEqual([w.store.getAgent(result.address)?.grants, w.store.getAgent(result.address)?.targets], [['*'], ['*']]);
  for (const args of [{ grants: ['*', 'shell'] }, { grants: ['*'], targets: ['*', 'shop-dev'] }]) {
    const mixed = failed(await w.main('worker.spawn', args));
    assert.equal(mixed.code, 'INVALID_ARGUMENTS');
    assert.match(mixed.message, /用 \* 时不能再列具体名字/);
  }
  assert.equal(w.store.listAgents('ch1').filter(a => a.role === 'worker').length, 1);
  // 授予 * 的 worker 能用全部可授予的前缀，target.list 也给它 local
  const names = w.names(result.address);
  assert.ok(names.some(n => n.startsWith('shell.')) && names.some(n => n.startsWith('browser.')));
  const conns = z.object({ targets: z.array(z.object({ name: z.string() })) }).parse(ok(await w.as(result.address)('target.list', {})));
  assert.deepEqual(conns.targets.map(c => c.name), ['local']);
});

test('授予：没授予的 worker 看不到也调不了；没登记和已停止的 worker 什么都不能用', async t => {
  const w = world(t);
  await w.spawnWorker(['shell']);
  await w.spawnWorker(['browser']);
  await w.spawnWorker([]);
  const granted = (name: string) => w.names(`${name}.ch1.local`).filter(n => n.startsWith('shell.') || n.startsWith('browser.')).sort();
  assert.deepEqual(granted('w1'), ['shell.close', 'shell.exec']);
  assert.deepEqual(granted('w2'), [
    'browser.click', 'browser.close', 'browser.navigate', 'browser.new_page', 'browser.press',
    'browser.renew', 'browser.screenshot', 'browser.scroll', 'browser.snapshot', 'browser.type', 'browser.wait_for',
  ]);
  assert.deepEqual(granted('w3'), []);
  // 不用授予的 cmd 都有
  for (const n of ['w1', 'w3']) for (const name of ['artifact.save', 'outbox.send', 'history.search']) assert.ok(w.names(`${n}.ch1.local`).includes(name), `${n} ${name}`);

  const w2 = w.as('w2.ch1.local');
  assert.equal(failed(await w2('shell.exec', { host: 'local', command: 'true' })).code, 'NOT_FOUND');
  const describedShell = w.daemon.catalog.describe('shell.exec', 'w1.ch1.local');
  assert.ok(!('error' in describedShell));
  assert.equal(failed(await w.daemon.catalog.execute({ name: 'shell.exec', arguments: { host: 'local', command: 'true' } }, 'w2.ch1.local')).code, 'NOT_FOUND');
  assert.equal(failed(await w.as('w1.ch1.local')('browser.close', {})).code, 'NOT_FOUND');
  assert.equal(w.commands().length, 0);

  // shell 隐含目标 local，没有 shell 的 worker 看不到
  const targets = async (caller: string) => z.object({ targets: z.array(z.object({ name: z.string() })) }).parse(ok(await w.as(caller)('target.list', {}))).targets.map(x => x.name);
  assert.deepEqual([await targets('w1.ch1.local'), await targets('w2.ch1.local'), await targets('main.ch1.local')], [['local'], [], ['local']]);

  assert.deepEqual(w.names('w9.ch1.local'), []);
  assert.equal(failed(await w.as('w9.ch1.local')('history.search', {})).code, 'NOT_FOUND');
  ok(await w.main('worker.stop', { address: 'w1.ch1.local' }));
  assert.deepEqual(w.names('w1.ch1.local'), []);
  assert.equal(failed(await w.as('w1.ch1.local')('outbox.send', { to: 'main.ch1.local', body: 'x' })).code, 'NOT_FOUND');
});

test('上限：同一频道运行中的 worker 超过 5 个时派生报错，停一个就能再派生且同链路仅统计活跃 worker', async t => {
  const w = world(t);
  for (let i = 0; i < 5; i++) await w.spawnWorker();
  const over = failed(await w.main('worker.spawn', { grants: [] }));
  assert.equal(over.code, 'FORBIDDEN');
  assert.match(over.message, /上限 5/);
  // 别的频道不受影响
  ok(await w.as('main.ch2.local')('worker.spawn', { grants: [] }));
  const { chain_id } = z.object({ chain_id: z.string() }).parse(ok(await w.main('outbox.send', { to: 'w1.ch1.local', body: '分头做' })));
  for (let i = 2; i <= 5; i++) ok(await w.main('outbox.send', { to: `w${i}.ch1.local`, body: 'x', chain_id }));
  ok(await w.main('worker.stop', { address: 'w5.ch1.local' }));
  assert.equal((await w.spawnWorker()).address, 'w6.ch1.local');
  // 停掉 w5 后活跃 worker 数降为 4，同链路允许继续向新派生的 w6 发信
  ok(await w.main('outbox.send', { to: 'w6.ch1.local', body: 'x', chain_id }));
  ok(await w.main('outbox.send', { to: 'w6.ch1.local', body: '新链路' }));
  assert.equal(w.reports().length, 0);
});

test('worker 与 main 的历史可见范围：worker 只看自己收发的消息且执行记录去掉 outbox 正文；user/main 读全部', async t => {
  const w = world(t);
  await w.spawnWorker();
  await w.spawnWorker();
  const worker = w.as('w1.ch1.local');
  const worker2 = w.as('w2.ch1.local');
  const sent = z.object({ id: z.number() });
  const asked = sent.parse(ok(await w.user('channel.post', { channel: 'ch1', body: '截一张图' })));
  const ack = sent.parse(ok(await w.main('channel.post', { channel: 'ch1', body: '收到' })));
  const dispatched = sent.parse(ok(await w.main('outbox.send', { to: 'w1.ch1.local', body: 'MAIN派活' }, 'r-main')));
  const result = sent.parse(ok(await worker('outbox.send', { to: 'main.ch1.local', body: 'WORKER原始结果' }, 'r-worker')));
  const other = sent.parse(ok(await w.user('channel.post', { channel: 'ch2', body: '别的频道' })));
  const record = (caller: string, request_id: string) => {
    const row = w.store.findCall(caller, 'outbox.send', request_id);
    assert.ok(row);
    return row.id;
  };

  // w2 读不到发给 w1 的消息、w1 发出的消息以及别的频道（时间线消息 asked/ack 同频道可读）
  for (const id of [dispatched.id, result.id, other.id]) {
    assert.equal(failed(await worker2('history.get', { id })).code, 'INVALID_ARGUMENTS', String(id));
  }
  assert.equal(z.object({ id: z.number() }).parse(ok(await worker2('history.get', { id: asked.id }))).id, asked.id);
  assert.equal(z.object({ id: z.number() }).parse(ok(await worker2('history.get', { id: ack.id }))).id, ack.id);
  const w2Search = JSON.stringify(ok(await worker2('history.search', { limit: 100 })));
  for (const body of ['MAIN派活', 'WORKER原始结果']) assert.ok(!w2Search.includes(body), body);

  // user 和 main 读得到全部；worker 读本频道的执行记录，outbox.send 的正文去掉
  assert.match(JSON.stringify(ok(await w.main('history.get', { id: record('w1.ch1.local', 'r-worker') }))), /WORKER原始结果/);
  assert.match(JSON.stringify(ok(await w.user('channel.read', { channel: 'ch1', limit: 100 }))), /WORKER原始结果/);
  const hidden = z.object({ arguments: z.unknown().optional() });
  assert.equal(hidden.parse(ok(await worker('history.get', { id: record('main.ch1.local', 'r-main') }))).arguments, undefined);
  const workerSearch = summaries.parse(ok(await worker('history.search', { cmd: 'outbox.send' }))).messages;
  assert.ok(workerSearch.length > 0);
  assert.ok(workerSearch.every(m => !('preview' in m)));
  // 同一 request_id 换参数仍返回 409：这一列还在
  assert.equal(failed(await worker('outbox.send', { to: 'main.ch1.local', body: '换了' }, 'r-worker')).code, 'IDEMPOTENCY_CONFLICT');

  // 系统通知在时间线上，main 读得到
  ok(await w.user('worker.stop', { address: 'w1.ch1.local' }));
  assert.deepEqual(summaries.parse(ok(await w.main('history.search', { kind: 'report' }))).messages.map(m => m.body ?? m.preview), ['已停止']);
});

test('worker.stop：拒绝新调用、等卡在 desktops.ensure 的调用结束后才删 desktop，命令没有执行，desktop 不会被重新建出来', async t => {
  const w = world(t);
  await w.spawnWorker(['shell']);
  w.fake.desktops.add('w1.ch1');
  const stuck = gate();
  w.fake.ensureGate = stuck.opened;
  const running = w.as('w1.ch1.local')('shell.exec', { host: 'local', command: 'echo 不该执行' });
  const token = w.daemon.agents.issue('w1.ch1.local');
  const stopping = w.user('worker.stop', { address: 'w1.ch1.local' });

  // 等到第 1 步提交：新调用被拒，令牌作废，desktop 还在
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(w.store.getAgent('w1.ch1.local')?.stopped_at);
  assert.equal(w.daemon.agents.caller(token), undefined);
  assert.equal(failed(await w.as('w1.ch1.local')('history.search', {})).code, 'NOT_FOUND');
  assert.ok(w.fake.desktops.has('w1.ch1'));
  assert.deepEqual(w.fake.closed, []);

  stuck.open();
  assert.match(failed(await running).message, /已失效/);
  assert.deepEqual(ok(await stopping), { address: 'w1.ch1.local', stopped: true });
  assert.equal(w.commands().length, 0);
  assert.deepEqual([...w.fake.desktops], []);
  assert.deepEqual(w.fake.closed, ['w1.ch1.local']);
});

test('在途调用的资格：令牌作废后不执行命令；artifact.save 不读文件', async t => {
  const w = world(t);
  await w.spawnWorker(['shell']);
  const revoked = new AbortController();
  const stuck = gate();
  w.fake.ensureGate = stuck.opened;
  const running = w.as('w1.ch1.local', revoked.signal)('shell.exec', { host: 'local', command: 'echo 不该执行' });
  revoked.abort();
  stuck.open();
  assert.match(failed(await running).message, /已失效/);
  assert.equal(w.commands().length, 0);
  w.fake.ensureGate = undefined;

  const reading = gate();
  w.fake.readGate = reading.opened;
  const saving = w.as('w1.ch1.local')('artifact.save', { name: 'a', path: 'a' });
  await new Promise(resolve => setTimeout(resolve, 20));
  const stopping = w.main('worker.stop', { address: 'w1.ch1.local' });
  reading.open();
  assert.match(failed(await saving).message, /已失效/);
  ok(await stopping);
  assert.deepEqual(w.fake.reads, []);
});

test('worker.stop：user 调用写一条通知，进时间线及 main 事件队列；main 调用不写；发给它的消息标记 done；再调用成功且不再通知', async t => {
  const w = world(t);
  await w.spawnWorker();
  await w.spawnWorker();
  const published: string[] = [];
  w.mailbox.subscribe(m => { if (m.kind === 'report' && 'body' in m) published.push(m.body); });
  const toW1 = z.object({ id: z.number() }).parse(ok(await w.main('outbox.send', { to: 'w1.ch1.local', body: '排队中' })));
  const toW2 = z.object({ id: z.number() }).parse(ok(await w.main('outbox.send', { to: 'w2.ch1.local', body: '已领取' })));
  ok(await w.as('w2.ch1.local')('inbox.claim', {}));

  ok(await w.main('worker.stop', { address: 'w2.ch1.local' }));
  assert.equal(w.store.get(toW2.id)?.status, 'done');
  assert.equal(w.reports().length, 0);
  assert.equal(w.store.inbox('main.ch1.local').length, 0);

  ok(await w.user('worker.stop', { address: 'w1.ch1.local' }));
  assert.equal(w.store.get(toW1.id)?.status, 'done');
  const [report] = w.reports();
  assert.deepEqual([report.from, report.to, report.kind, report.status, report.chain_id, report.body, report.channel], ['daemon', 'main.ch1.local', 'report', 'done', null, '已停止', 'ch1']);
  assert.deepEqual(w.store.inbox('main.ch1.local'), []);
  assert.deepEqual(w.store.events.pending('main.ch1.local', 10).map(r => r.type), ['worker.stopped']);
  assert.deepEqual(published, ['已停止']);
  // 新通知不带 Agent 名称（2026-11-09 用户决定）
  assert.doesNotMatch(report.body, /w1|worker|main|chat/);

  // 已经停止且都清理完的：成功，不再通知
  ok(await w.user('worker.stop', { address: 'w1.ch1.local' }));
  assert.equal(w.reports().length, 1);
  // 已停止的 worker 收不到
  assert.equal(failed(await w.main('outbox.send', { to: 'w1.ch1.local', body: 'x' })).code, 'FORBIDDEN');
  // user 的调用记到 worker 所在的频道
  assert.equal(w.store.search({ project: 'p1' }, { kind: 'call', cmd: 'worker.stop', agent: 'user:admin' }, { limit: 10, offset: 0, order: 'asc' }).rows[0].channel, 'ch1');
});

test('worker.stop 的范围：main 只能停本频道的，别的频道 403，别的项目和不存在的报不存在', async t => {
  const w = world(t);
  ok(await w.as('main.ch2.local')('worker.spawn', { grants: [] }));
  ok(await w.as('main.cx.local')('worker.spawn', { grants: [] }));
  assert.equal(failed(await w.main('worker.stop', { address: 'w1.ch2.local' })).code, 'FORBIDDEN');
  for (const address of ['w1.cx.local', 'w9.ch1.local', 'main.ch1.local', 'nope']) {
    const error = failed(await w.main('worker.stop', { address }));
    assert.equal(error.code, 'INVALID_ARGUMENTS', address);
    assert.match(error.message, /worker 不存在/);
  }
  assert.equal(failed(await w.user('worker.stop', { address: 'w9.ch1.local' })).code, 'INVALID_ARGUMENTS');
  assert.equal(w.store.getAgent('w1.ch2.local')?.stopped_at, null);
});

test('worker.stop：等在途调用到时返回错误，desktop 留着；结束后再调用一次能做完', async t => {
  const w = world(t, { settleMs: 30 });
  await w.spawnWorker();
  w.fake.desktops.add('w1.ch1');
  const stuck = gate();
  w.fake.readGate = stuck.opened;
  const saving = w.as('w1.ch1.local')('artifact.save', { name: 'a', path: 'a' });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(failed(await w.user('worker.stop', { address: 'w1.ch1.local' })).message, /还有调用没有结束，desktop 还在/);
  assert.ok(w.fake.desktops.has('w1.ch1'));
  assert.deepEqual(w.fake.closed, []);
  stuck.open();
  assert.match(failed(await saving).message, /已失效/);
  ok(await w.user('worker.stop', { address: 'w1.ch1.local' }));
  assert.deepEqual([...w.fake.desktops], []);
  assert.deepEqual(w.reports().map(r => r.body), ['已停止']);
});

test('worker.stop：部分失败时写明哪一项没有完成，再调用一次只做剩下的', async t => {
  const w = world(t);
  await w.spawnWorker();
  w.fake.desktops.add('w1.ch1');
  w.fake.closeFailure = new Error('服务不在');
  assert.match(failed(await w.main('worker.stop', { address: 'w1.ch1.local' })).message, /关闭浏览器会话没有完成/);
  assert.ok(w.store.getAgent('w1.ch1.local')?.stopped_at);
  assert.ok(w.store.getAgent('w1.ch1.local')?.sweep_failed_at, '部分清理失败时应记录 sweep_failed_at');
  assert.ok(w.fake.desktops.has('w1.ch1'));
  w.fake.closeFailure = undefined;
  w.fake.removeFailure = new Error('Docker 不在');
  assert.match(failed(await w.main('worker.stop', { address: 'w1.ch1.local' })).message, /删除 desktop没有完成/);
  assert.ok(w.store.getAgent('w1.ch1.local')?.sweep_failed_at);
  w.fake.removeFailure = undefined;
  ok(await w.main('worker.stop', { address: 'w1.ch1.local' }));
  assert.equal(w.store.getAgent('w1.ch1.local')?.sweep_failed_at, null, '重试清理全部成功后应清空 sweep_failed_at');
  assert.deepEqual([...w.fake.desktops], []);
});

test('worker.stop：无本库 desktop 时仍回收本库工作区，保留其他库的 desktop', async t => {
  const remove = t.mock.fn(async () => true);
  const removeWorkspace = t.mock.fn(async (_id: string) => {});
  const w = world(t, { desktops: { list: async () => [], remove, removeWorkspace } });
  await w.spawnWorker();
  ok(await w.main('worker.stop', { address: 'w1.ch1.local' }));
  assert.equal(remove.mock.callCount(), 0);
  assert.deepEqual(removeWorkspace.mock.calls.map(call => call.arguments), [['w1.ch1']]);
});

test('agent-models：引用须存在，文件 600，改了立即生效', async t => {
  const w = world(t);
  assert.throws(() => w.models.set('main', 'prov/none'), /模型引用不存在：prov\/none；可选：prov\/m1、prov\/m2/);
  assert.throws(() => w.models.set('main', 'noslash'), /模型引用不存在/);
  assert.equal(w.models.get('main'), undefined);
  w.models.set('main', 'prov/m2');
  assert.equal(w.models.get('main'), 'prov/m2');
  assert.equal(w.models.resolve('prov/m2')?.model, 'm2');
  assert.equal(w.models.resolve('none/m2'), undefined);
  assert.equal(statSync(join(w.dir, 'agent-models.json')).mode & 0o777, 0o600);
});

test('项目 worker 模型按显式、项目、系统解析；旧 worker 固定且管理视图按项目展示', async t => {
  const w = world(t);
  w.config.update({ role: 'main', model: REF });
  w.config.update({ project: 'p1', role: 'main', model: 'prov/m2' });
  w.config.update({ project: 'p1', role: 'worker', models: ['prov/m2'] });
  const old = await w.spawnWorker();
  assert.equal(old.model, 'prov/m2');
  // 项目整组覆盖了可用模型：系统里的模型在这个项目里不能选
  assert.equal(failed(await w.main('worker.spawn', { grants: [], model: REF })).code, 'INVALID_ARGUMENTS');
  assert.equal(spawned.parse(ok(await w.as('main.ch2.local')('worker.spawn', { grants: [] }))).model, 'prov/m2');
  assert.equal(spawned.parse(ok(await w.as('main.cx.local')('worker.spawn', { grants: [] }))).model, REF);
  w.config.update({ project: 'p1', role: 'worker', models: null });
  assert.equal((await w.spawnWorker()).model, REF);
  assert.equal(w.store.getAgent(old.address)?.model, 'prov/m2');
  const view = z.object({ model: z.string().nullable() });
  assert.equal(view.parse(ok(await w.user('agent.get', { address: 'main.ch1.local' }))).model, 'prov/m2');
  assert.equal(view.parse(ok(await w.user('agent.get', { address: 'main.ch2.local' }))).model, 'prov/m2');
  assert.equal(view.parse(ok(await w.user('agent.get', { address: 'main.cx.local' }))).model, REF);
  assert.equal(view.parse(ok(await w.user('agent.get', { address: old.address }))).model, 'prov/m2');
  w.config.update({ project: 'p1', role: 'worker', models: ['prov/m2'] });
  const provider = w.providers.repository.get('prov');
  assert.ok(provider);
  w.providers.repository.save({ ...provider, model_capabilities: { m2: { agent: false } } });
  const count = w.store.listAgents('ch1').length;
  assert.equal(failed(await w.main('worker.spawn', { grants: [] })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.main('worker.spawn', { grants: [], model: 'prov/missing' })).code, 'INVALID_ARGUMENTS');
  assert.equal(w.store.listAgents('ch1').length, count);
  w.config.update({ project: 'p1', role: 'worker', models: [REF] });
  assert.equal(spawned.parse(ok(await w.main('worker.spawn', { grants: [], model: REF }))).model, REF);
});

test('main describe worker.spawn 只看到 worker 的可用模型及提供商；只有一个时它是 default_model；能力为 false 的不列', async t => {
  const w = world(t);
  const provider = w.providers.repository.get('prov');
  assert.ok(provider);
  w.config.update({ project: 'p1', role: 'worker', models: ['prov/m1', 'prov/m2'] });
  const details = z.object({
    models: z.array(z.object({ ref: z.string(), provider: z.object({ id: z.string(), name: z.string() }) })),
    default_model: z.string().nullable(),
  });
  const seen = (caller: string) => details.parse(w.daemon.catalog.describe('worker.spawn', caller));
  const prov = { id: 'prov', name: '假' };
  assert.deepEqual(seen('main.ch1.local'), {
    models: [{ ref: 'prov/m1', provider: prov }, { ref: 'prov/m2', provider: prov }],
    default_model: null,
  });
  assert.deepEqual(seen('main.cx.local'), { models: [{ ref: REF, provider: prov }], default_model: REF });
  w.providers.repository.save({ ...provider, model_capabilities: { m1: { agent: false } } });
  assert.deepEqual(seen('main.ch1.local').models.map(m => m.ref), ['prov/m2']);
});

test('没配 worker 的可用模型时派生报错，提示角色配置', async t => {
  const w = world(t, { config: { workerModels: () => [] } });
  assert.match(failed(await w.main('worker.spawn', { grants: [] })).message, /角色配置/);
  assert.match(failed(await w.main('worker.spawn', { grants: [], model: REF })).message, /角色配置/);
});

test('worker.spawn 从可用模型里选：只有一个时可以不填；多个时必须填；填了不在里面的拒绝', async t => {
  const w = world(t);
  assert.equal(spawned.parse(ok(await w.main('worker.spawn', { grants: [] }))).model, REF);
  w.config.update({ project: 'p1', role: 'worker', models: ['prov/m1', 'prov/m2'] });
  const missing = failed(await w.main('worker.spawn', { grants: [] }));
  assert.deepEqual([missing.code, /请指定模型/.test(missing.message)], ['INVALID_ARGUMENTS', true]);
  assert.equal(spawned.parse(ok(await w.main('worker.spawn', { grants: [], model: 'prov/m2' }))).model, 'prov/m2');
  w.config.update({ project: 'p1', role: 'worker', models: ['prov/m2'] });
  const outside = failed(await w.main('worker.spawn', { grants: [], model: 'prov/m1' }));
  assert.deepEqual([outside.code, /不在 worker 的可用模型里/.test(outside.message)], ['INVALID_ARGUMENTS', true]);
});

test('worker.stop：daemon 重启前留下的确认请求和停止一起提交作废，作废失败时停止也不提交；重启时发起者已停止的等待记录记失效', async t => {
  const w = world(t);
  const { address } = await w.spawnWorker();
  const approval = { risk: 'external', reason: '会在目标上运行命令', cause_id: null };
  // 原调用随旧进程消失、留在库里的等待记录（approval.test.ts 的重启用例走同样的路径）
  const waiting = (request_id: string) => w.store.insert({ project: 'p1', channel: 'ch1', from: address, to: 'daemon', kind: 'call', status: 'done', chain_id: null, hops: 0,
    created_at: '2026-11-04T10:00:00.000Z', body: JSON.stringify({ arguments: { host: 'local', command: 'rm x' }, approval }), request_id, cmd: 'shell.exec', state: 'waiting' }).id;
  const first = waiting('q1');
  const pending = async (daemon = w.daemon) => z.object({ approvals: z.array(z.object({ id: z.number() })) }).parse(ok(await daemon.catalog.execute(
    { name: 'approval.list', arguments: {} }, 'user:admin'))).approvals;
  assert.deepEqual((await pending()).map(a => a.id), [first]);

  // 作废写到一半失败（如 daemon 在这里崩溃）：停止没有单独提交，worker 照常可用，请求还在等
  const finishCall = w.store.finishCall;
  const crash = t.mock.method(w.store, 'finishCall', (id: number, change: Parameters<typeof finishCall>[1]) => {
    if (id === first) throw new Error('daemon 崩溃');
    finishCall(id, change);
  });
  assert.equal(failed(await w.user('worker.stop', { address })).code, 'EXECUTION_FAILED');
  crash.mock.restore();
  assert.equal(w.store.getAgent(address)?.stopped_at, null);
  assert.equal(w.reports().length, 0);
  assert.deepEqual((await pending()).map(a => a.id), [first]);

  ok(await w.user('worker.stop', { address }));
  assert.ok(w.store.getAgent(address)?.stopped_at);
  assert.equal(w.store.get(first)?.outcome, 'expired');
  assert.deepEqual(await pending(), []);
  assert.deepEqual(w.reports().map(r => r.event_type), ['worker.stopped', 'approval.resolved']);

  // 之前的版本停止后、作废前崩溃留下的：发起的 worker 已停止，重启时记失效，不再列出
  const legacy = waiting('q2');
  const mailbox = createMailbox({ store: w.store });
  const daemon = createDaemon({ auth: createAuth({ passwords: openPasswords(w.dir) }), mailbox });
  assert.equal(w.store.get(legacy)?.outcome, 'expired');
  assert.deepEqual(await pending(daemon), []);
});


test('worker.spawn 的目录和派生跳过已禁用的候选', async t => {
  const w = world(t);
  const provider = w.providers.repository.get('prov');
  assert.ok(provider);
  w.config.update({ project: 'p1', role: 'worker', models: ['prov/m1', 'prov/m2'] });
  w.providers.repository.save({ ...provider, disabled_models: ['m1'] });
  const details = z.object({ models: z.array(z.object({ ref: z.string() })), default_model: z.string().nullable() });
  const describe = () => details.parse(w.daemon.catalog.describe('worker.spawn', 'main.ch1.local'));
  assert.deepEqual(describe(), { models: [{ ref: 'prov/m2' }], default_model: 'prov/m2' });
  assert.equal(failed(await w.main('worker.spawn', { grants: [], model: 'prov/m1' })).code, 'INVALID_ARGUMENTS');
  assert.equal(spawned.parse(ok(await w.main('worker.spawn', { grants: [] }))).model, 'prov/m2');
  w.providers.repository.save({ ...provider, disabled_models: ['m1', 'm2'] });
  assert.deepEqual(describe(), { models: [], default_model: null });
  assert.match(failed(await w.main('worker.spawn', { grants: [] })).message, /角色配置/);
});


test('worker.spawn 与 describe 跳过额度冷却模型，报错给出可选项和最早恢复时间', async t => {
  let now = Date.parse('2026-12-02T10:00:00Z');
  const w = world(t, { now: () => new Date(now) });
  const { repository } = w.providers;
  const provider = repository.get('prov');
  assert.ok(provider);
  repository.save({ ...provider, id: 'other' });
  w.models.setWorkers([REF, 'prov/m2', 'other/m1']);
  markQuotaExhausted(repository, 'prov', undefined, now);
  const describe = () => w.daemon.catalog.describe('worker.spawn', 'main.ch1.local');
  assert.equal(z.object({ default_model: z.string() }).parse(describe()).default_model, 'other/m1');
  assert.equal((await w.spawnWorker()).model, 'other/m1');
  const explicit = failed(await w.main('worker.spawn', { grants: [], model: REF }));
  assert.equal(explicit.code, 'INVALID_ARGUMENTS');
  assert.match(explicit.message, /额度受限.*10:30:00.000Z.*当前可选：other\/m1/);
  assert.deepEqual(w.config.workerModels('p1', 'ch1'), [REF, 'prov/m2', 'other/m1']);
  markQuotaExhausted(repository, 'other', undefined, now + 60_000);
  const all = failed(await w.main('worker.spawn', { grants: [] }));
  assert.match(all.message, /所有候选模型均处于额度冷却期.*10:30:00.000Z/);
  now += 30 * 60_000;
  const multiple = failed(await w.main('worker.spawn', { grants: [] }));
  assert.match(multiple.message, /请指定模型.*prov\/m1、prov\/m2$/);
  assert.equal(z.object({ model: z.string() }).parse(ok(await w.main('worker.spawn', { grants: [], model: REF }))).model, REF);
});

test('Slice A：worker.spawn 复合 task + sleep_minutes 原子派发、错误回滚与 desktop 按需后台预热', async t => {
  const settled: Array<[string, number]> = [];
  const sleeps: Array<[string, number]> = [];
  const w = world(t, {
    turns: {
      kill: async () => {},
      removeVolume: async () => {},
      settleOutbox: (caller, id) => settled.push([caller, id]),
      sleep: (caller, minutes) => {
        sleeps.push([caller, minutes]);
        return { until: '2026-12-06T01:00:00.000Z' };
      },
    },
  });
  const wakes: string[] = [];
  w.mailbox.onQueued(addr => wakes.push(addr));

  // 1) 无运行中轮次时传 sleep_minutes 拒绝且不残留 worker
  assert.equal(failed(await w.main('worker.spawn', { grants: ['*'], sleep_minutes: 3 })).code, 'FORBIDDEN');
  assert.equal(w.store.listAgents('ch1').filter(a => a.role === 'worker').length, 0);

  // 2) task 参数非法（reply_to 不存在）时整笔事务回滚，不残留 worker
  assert.equal(failed(await w.main('worker.spawn', { grants: ['*'], task: { body: '首条任务', reply_to: 999_999 } })).code, 'INVALID_ARGUMENTS');
  assert.equal(w.store.listAgents('ch1').filter(a => a.role === 'worker').length, 0);

  // 3) 纯 browser worker 不触发 desktop 后台预热
  const browserOnly = z.object({ address: z.string(), message_id: z.number(), chain_id: z.string() }).parse(ok(await w.main('worker.spawn', {
    grants: ['browser'],
    task: { body: '仅抓取网页' },
  })));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.fake.desktops.size, 0, '纯 browser 授予不应预热 desktop');
  assert.deepEqual(wakes, [browserOnly.address]);
  assert.deepEqual(settled, [['main.ch1.local', browserOnly.message_id]]);

  // 4) shell 授予 + openTurn + sleep_minutes：不阻塞返回，后台异步预热 desktop，且触发 sleep
  const ensureHold = gate();
  w.fake.ensureGate = ensureHold.opened;
  w.store.addTurn({ address: 'main.ch1.local', message_ids: [], started_at: '2026-12-06T00:00:00.000Z' });
  const shellWorker = z.object({ address: z.string(), message_id: z.number(), sleep_until: z.string() }).parse(ok(await w.main('worker.spawn', {
    grants: ['shell'],
    task: { body: '跑单测' },
    sleep_minutes: 5,
  })));
  assert.equal(shellWorker.sleep_until, '2026-12-06T01:00:00.000Z');
  assert.deepEqual(sleeps, [['main.ch1.local', 5]]);
  assert.equal(w.fake.desktops.size, 0, '预热应异步进行不阻塞返回');
  ensureHold.open();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(w.fake.desktops.has('w2.ch1'), 'shell 授予应在后台完成 desktop 预热');

  // 5) 预热在途时 worker.stop 等待在途预热结束再删除 desktop，避免预热晚到重建容器
  const leakHold = gate();
  w.fake.ensureGate = leakHold.opened;
  const ephemeral = spawned.parse(ok(await w.main('worker.spawn', { grants: ['fs'] })));
  let stopDone = false;
  const stopping = w.user('worker.stop', { address: ephemeral.address }).then(res => { stopDone = true; return res; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(stopDone, false, 'worker.stop 应等待在途预热完成再继续删除 desktop');
  leakHold.open();
  ok(await stopping);
  assert.ok(!w.fake.desktops.has('w3.ch1'), '已停止 worker 的后台预热容器应自动清理');

  // 6) 预热失败且 worker 已停止时，同样回收工作区
  const failHold = gate();
  w.fake.ensureGate = failHold.opened;
  w.fake.ensureFailure = new Error('docker run failed');
  const failing = spawned.parse(ok(await w.main('worker.spawn', { grants: ['fs'] })));
  w.store.updateAgent(failing.address, { stopped_at: '2026-12-06T00:02:00.000Z' });
  failHold.open();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  w.fake.ensureFailure = undefined;
  assert.ok(w.fake.removedWorkspaces.includes('w4.ch1'), '预热失败且 worker 已停止时应清理工作区');
});

test('worker.update：修改 model/grants/targets、describe 返回可选模型、重置 session_id、按需预热 desktop 及各类拒绝', async t => {
  const changed: string[] = [];
  const woke: string[] = [];
  const w = world(t, {
    turns: {
      async kill() {},
      async removeVolume() {},
      changed(address) { changed.push(address); },
      wake(address) { woke.push(address); },
    },
  });
  w.models.setWorkers(['prov/m1', 'prov/m2']);

  // describe 返回当前频道可选模型列表
  const desc = z.object({ models: z.array(z.object({ ref: z.string() })), default_model: z.string().nullable() })
    .parse(w.daemon.catalog.describe('worker.update', 'main.ch1.local'));
  assert.deepEqual(desc.models.map(m => m.ref), ['prov/m1', 'prov/m2']);
  assert.equal(desc.default_model, null);

  // 派生一个纯 browser worker
  const created = spawned.parse(ok(await w.main('worker.spawn', { grants: ['browser'], model: 'prov/m1' })));
  const initialSession = w.store.getAgent(created.address)?.session_id;
  assert.ok(initialSession);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.fake.desktops.size, 0);

  // 空更新拒绝
  assert.equal(failed(await w.main('worker.update', { address: created.address })).code, 'INVALID_ARGUMENTS');

  // 非 worker 拒绝
  assert.equal(failed(await w.main('worker.update', { address: 'main.ch1.local', model: 'prov/m2' })).code, 'INVALID_ARGUMENTS');

  // 跨频道 main 拒绝（FORBIDDEN），跨项目 main 返回不存在（INVALID_ARGUMENTS）
  assert.equal(failed(await w.as('main.ch2.local')('worker.update', { address: created.address, model: 'prov/m2' })).code, 'FORBIDDEN');
  assert.equal(failed(await w.as('main.cx.local')('worker.update', { address: created.address, model: 'prov/m2' })).code, 'INVALID_ARGUMENTS');

  // 不可用/禁用/冷却中模型拒绝
  assert.equal(failed(await w.main('worker.update', { address: created.address, model: 'prov/unknown' })).code, 'INVALID_ARGUMENTS');
  const provider = w.providers.repository.get('prov')!;
  w.providers.repository.save({ ...provider, disabled_models: ['m2'] });
  assert.equal(failed(await w.main('worker.update', { address: created.address, model: 'prov/m2' })).code, 'INVALID_ARGUMENTS');
  w.providers.repository.save({ ...provider, disabled_models: [] });
  markQuotaExhausted(w.providers.repository, 'prov', undefined, Date.now());
  assert.equal(failed(await w.main('worker.update', { address: created.address, model: 'prov/m2' })).code, 'INVALID_ARGUMENTS');
  w.providers.repository.save({ ...provider, disabled_models: [], quota_reset_at: undefined });

  // 非法 grants / targets 拒绝
  assert.equal(failed(await w.main('worker.update', { address: created.address, grants: ['*', 'shell'] })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.main('worker.update', { address: created.address, grants: ['no_such_cmd'] })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.main('worker.update', { address: created.address, targets: ['*', 'foo'] })).code, 'INVALID_ARGUMENTS');
  assert.equal(failed(await w.main('worker.update', { address: created.address, targets: ['missing_target'] })).code, 'INVALID_ARGUMENTS');

  // 成功更换 model：重置 session_id，未暂停时 resumed 为 false
  const updatedModel = z.object({ address: z.string(), model: z.string(), grants: z.array(z.string()), targets: z.array(z.string()), resumed: z.boolean() })
    .parse(ok(await w.main('worker.update', { address: created.address, model: 'prov/m2' })));
  assert.equal(updatedModel.model, 'prov/m2');
  assert.equal(updatedModel.resumed, false);
  const nextSession = w.store.getAgent(created.address)?.session_id;
  assert.ok(nextSession && nextSession !== initialSession, '更换模型应重置 session_id');
  assert.deepEqual(changed, [created.address]);
  assert.deepEqual(woke, []);

  // 同模型更新不重置 session_id
  ok(await w.main('worker.update', { address: created.address, model: 'prov/m2' }));
  assert.equal(w.store.getAgent(created.address)?.session_id, nextSession);

  // 成功更新 grants 和 targets（含通配 *），新增 shell 时按需预热 desktop
  const updatedGrants = z.object({ grants: z.array(z.string()), targets: z.array(z.string()) })
    .parse(ok(await w.main('worker.update', { address: created.address, grants: ['browser', 'shell'], targets: ['*'] })));
  assert.deepEqual(updatedGrants.grants, ['browser', 'shell']);
  assert.deepEqual(updatedGrants.targets, ['*']);
  assert.ok(w.names(created.address).includes('shell.exec'), '新增 shell 授予后立即可见 shell.exec');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(w.fake.desktops.has('w1.ch1'), '新增 shell 授予后应后台预热 desktop');

  // user 也可修改并归属到目标 worker 所在频道
  ok(await w.user('worker.update', { address: created.address, grants: ['*'] }));
  assert.deepEqual(w.store.getAgent(created.address)?.grants, ['*']);

  // 已停止的 worker 拒绝修改
  ok(await w.main('worker.stop', { address: created.address }));
  assert.equal(failed(await w.main('worker.update', { address: created.address, model: 'prov/m1' })).code, 'INVALID_ARGUMENTS');
});

test('P0 回归：worker.update 换模型重置 session_id 时同步清理 providerSessions 映射，同模型更新保留映射', async t => {
  const w = world(t);
  w.models.setWorkers(['prov/m1', 'prov/m2']);
  const { address } = spawned.parse(ok(await w.main('worker.spawn', { grants: ['shell'], model: 'prov/m1' })));
  const before = w.store.getAgent(address)!.session_id;

  // 写入一条模拟 Codex/Agy 的 providerSessions 映射
  w.store.providerSessions.set('w1.ch1', 'prov', before, 'thread-old');
  assert.deepEqual(w.store.providerSessions.get('w1.ch1', 'prov'), { session_id: before, external_id: 'thread-old' });

  // 同模型更新不重置 session_id，也不清理映射
  ok(await w.main('worker.update', { address, model: 'prov/m1' }));
  assert.equal(w.store.getAgent(address)?.session_id, before);
  assert.deepEqual(w.store.providerSessions.get('w1.ch1', 'prov'), { session_id: before, external_id: 'thread-old' });

  // 换模型重置 session_id，同步删除 providerSessions 映射
  ok(await w.main('worker.update', { address, model: 'prov/m2' }));
  assert.notEqual(w.store.getAgent(address)?.session_id, before);
  assert.equal(w.store.providerSessions.get('w1.ch1', 'prov'), null);
});

test('P1 回归：运行中轮次拦截 worker.update 返回 CONFLICT；收窄 grants/targets 失效待审批；catalog.execute 放行后复检权限', async t => {
  const w = world(t, {
    apps: {
      grantable: () => ['shop'],
      targetIds: (_caller, names) => names.map(n => `app:${n}`),
    },
  });
  w.models.setWorkers(['prov/m1', 'prov/m2']);
  // 关闭自动执行，使 shell.exec 进入待审批态
  w.store.updateProject('p1', { auto_run: false });

  const { address } = spawned.parse(ok(await w.main('worker.spawn', { grants: ['shell', 'browser'], targets: ['*'], model: 'prov/m1' })));

  // 1) 活跃轮次运行中拒绝修改并返回 CONFLICT
  const activeTurn = w.store.addTurn({ address, message_ids: [], started_at: '2026-12-06T00:00:00.000Z' });
  const conflict = failed(await w.main('worker.update', { address, model: 'prov/m2' }));
  assert.equal(conflict.code, 'CONFLICT');
  assert.equal(w.store.getAgent(address)?.model, 'prov/m1');
  w.store.finishTurn(activeTurn.id, { finished_at: '2026-12-06T00:01:00.000Z', outcome: 'completed', usage: null, error: null });

  // 2) 收窄 grants 失效关联待审批
  const waitingExec = w.daemon.catalog.execute(
    { name: 'shell.exec', arguments: { host: 'local', command: 'echo hi' }, request_id: 'req-grant-narrow' },
    address,
  );
  const waitingRow = w.store.waitingCalls().find(r => r.from === address && r.cmd === 'shell.exec');
  assert.ok(waitingRow, 'shell.exec 应进入待确认态');
  ok(await w.main('worker.update', { address, grants: ['browser'] }));
  const execRes = await waitingExec;
  assert.equal(failed(execRes).code, 'FORBIDDEN');
  assert.equal(w.store.get(waitingRow.id)?.outcome, 'expired');
  assert.equal(w.commands().length, 0, '失效的待审批命令不应被执行');

  // 3) 收窄 targets 失效不在新 targets 内的待审批，保留仍在 targets 内的待审批
  const insertWaiting = (reqId: string, credentialId: string) => w.store.insert({
    project: 'p1', channel: 'ch1', kind: 'call', from: address, to: 'daemon', status: 'done',
    body: JSON.stringify({ arguments: { host: credentialId }, approval: { risk: 'external', reason: '操作目标', cause_id: null } }),
    chain_id: null, hops: 0, request_id: reqId, cmd: 'browser.open', target: credentialId,
    credential_id: credentialId, credential_version: null, state: 'waiting',
    created_at: '2026-12-06T00:02:00.000Z',
  }).id;
  const targetA = insertWaiting('req-target-a', 'app:alpha');
  const targetB = insertWaiting('req-target-b', 'app:beta');
  ok(await w.main('worker.update', { address, targets: ['beta'] }));
  assert.equal(w.store.get(targetA)?.outcome, 'expired', '被移除目标上的待审批应失效');
  assert.equal(w.store.get(targetB)?.state, 'waiting', '仍在授权目标上的待审批应保留');

  // 4) catalog.execute 在 gate 放行后复检 get(name, caller, scope)，撤销权限时拒绝执行
  let allowed = true;
  let executed = 0;
  let releaseGate: (denied: undefined) => void = () => {};
  const gatedCatalog = createCatalog({
    allows: () => allowed,
    journal: {
      find: () => undefined,
      begin: () => ({
        finish: () => {},
        gate: new Promise(resolve => { releaseGate = resolve; }),
      }),
    },
  });
  gatedCatalog.register({
    name: 'shell.exec',
    description: '测试命令',
    schema: z.strictObject({}),
    execute: () => { executed += 1; return { ok: true }; },
  });
  const pending = gatedCatalog.execute({ name: 'shell.exec', arguments: {} }, address);
  allowed = false;
  releaseGate(undefined);
  const afterGate = await pending;
  assert.equal(failed(afterGate).code, 'FORBIDDEN');
  assert.equal(executed, 0, 'gate 放行后权限已撤销不应执行命令');
});

test('P1 回归：emergency_locked 与 sweep_failed_at 态下 worker.update 仅更新模型与 session_id，不绕过解锁、不自动唤醒', async t => {
  const woke: string[] = [];
  const w = world(t, {
    turns: {
      async kill() {},
      async removeVolume() {},
      wake(address) { woke.push(address); },
    },
  });
  w.models.setWorkers(['prov/m1', 'prov/m2']);

  // 1) 急停锁定态（emergency_locked = true）
  const locked = spawned.parse(ok(await w.main('worker.spawn', { grants: ['shell'], model: 'prov/m1' })));
  const lockedSession = w.store.getAgent(locked.address)!.session_id;
  w.store.updateAgent(locked.address, {
    paused_report: 101, pause_code: 'no_model', pause_message: '模型不可用', emergency_locked: true,
  });
  const resLocked = z.object({ model: z.string(), resumed: z.boolean() })
    .parse(ok(await w.main('worker.update', { address: locked.address, model: 'prov/m2' })));
  assert.equal(resLocked.model, 'prov/m2');
  assert.equal(resLocked.resumed, false);
  const afterLocked = w.store.getAgent(locked.address)!;
  assert.notEqual(afterLocked.session_id, lockedSession, '应重置 session_id');
  assert.equal(afterLocked.paused_report, 101, '应保留 paused_report');
  assert.equal(afterLocked.emergency_locked, true, '应保留 emergency_locked');
  assert.deepEqual(woke, [], '急停锁定态不应自动唤醒');

  // 2) 清理失败态（sweep_failed_at !== null）
  const dirty = spawned.parse(ok(await w.main('worker.spawn', { grants: ['shell'], model: 'prov/m1' })));
  const dirtySession = w.store.getAgent(dirty.address)!.session_id;
  w.store.updateAgent(dirty.address, {
    paused_report: 102, pause_code: 'no_model', pause_message: '模型不可用', sweep_failed_at: '2026-12-06T00:00:00.000Z',
  });
  const resDirty = z.object({ model: z.string(), resumed: z.boolean() })
    .parse(ok(await w.main('worker.update', { address: dirty.address, model: 'prov/m2' })));
  assert.equal(resDirty.model, 'prov/m2');
  assert.equal(resDirty.resumed, false);
  const afterDirty = w.store.getAgent(dirty.address)!;
  assert.notEqual(afterDirty.session_id, dirtySession, '应重置 session_id');
  assert.equal(afterDirty.paused_report, 102, '应保留 paused_report');
  assert.equal(afterDirty.sweep_failed_at, '2026-12-06T00:00:00.000Z', '应保留 sweep_failed_at');
  assert.deepEqual(woke, [], 'sweep_failed_at 态不应自动唤醒');

  // 3) 正常 no_model 暂停态（未锁定、无清理失败）可自动恢复并唤醒
  const normal = spawned.parse(ok(await w.main('worker.spawn', { grants: ['shell'], model: 'prov/m1' })));
  w.store.updateAgent(normal.address, {
    paused_report: 103, pause_code: 'no_model', pause_message: '模型不可用', emergency_locked: false, sweep_failed_at: null,
  });
  const resNormal = z.object({ model: z.string(), resumed: z.boolean() })
    .parse(ok(await w.main('worker.update', { address: normal.address, model: 'prov/m2' })));
  assert.equal(resNormal.resumed, true);
  assert.equal(w.store.getAgent(normal.address)?.paused_report, null);
  assert.deepEqual(woke, [normal.address]);
});

test('提供商禁用后从 worker 候选和 describe 排除，重新启用后恢复', async t => {
  const w = world(t);
  w.providers.repository.save({
    id: 'alt', name: 'Alt', runtime: 'claude', api: 'anthropic', auth: 'api_key',
    base_url: 'https://alt.example', models: ['a1'], default_model: 'a1', status: 'available', checked_at: null, error: null,
  });
  w.models.setWorkers(['prov/m1', 'alt/a1']);
  w.providers.repository.save({ ...w.providers.repository.get('prov')!, enabled: false });

  const { models: listed, default_model } = z.object({
    models: z.array(z.object({ ref: z.string() })),
    default_model: z.string().nullable(),
  }).parse(w.daemon.catalog.describe('worker.spawn', 'main.ch1.local'));
  assert.deepEqual(listed.map(m => m.ref), ['alt/a1']);
  assert.equal(default_model, 'alt/a1');
  assert.equal(failed(await w.main('worker.spawn', { grants: ['shell'], model: 'prov/m1' })).code, 'INVALID_ARGUMENTS');
  const created = spawned.parse(ok(await w.main('worker.spawn', { grants: ['shell'] })));
  assert.equal(created.model, 'alt/a1');

  w.providers.repository.save({ ...w.providers.repository.get('prov')!, enabled: true });
  const createdProv = spawned.parse(ok(await w.main('worker.spawn', { grants: ['shell'], model: 'prov/m1' })));
  assert.equal(createdProv.model, 'prov/m1');
});

test('worker.stop：清理失败持久化脱敏原因且不泄露路径或凭据，重试成功后清空', async t => {
  const w = world(t);
  await w.spawnWorker();
  w.fake.desktops.add('w1.ch1');
  w.fake.removeFailure = new Error('desktop 镜像 octopus-desktop:1 未准备，请管理员运行 pnpm desktop-image');

  const err = failed(await w.user('worker.stop', { address: 'w1.ch1.local' }));
  assert.match(err.message, /缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理/);
  const failedAgent = w.store.getAgent('w1.ch1.local');
  assert.ok(failedAgent?.sweep_failed_at);
  assert.equal(failedAgent?.sweep_failed_reason, '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理');

  const listed = z.object({
    agents: z.array(z.object({ address: z.string(), sweep_failed_reason: z.string().nullable() })),
  }).parse(ok(await w.user('agent.list', { channel: 'ch1' })));
  assert.equal(
    listed.agents.find(a => a.address === 'w1.ch1.local')?.sweep_failed_reason,
    '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理',
  );

  // 重试成功后清空 sweep_failed_at 与 sweep_failed_reason
  w.fake.removeFailure = undefined;
  ok(await w.user('worker.stop', { address: 'w1.ch1.local' }));
  assert.equal(w.store.getAgent('w1.ch1.local')?.sweep_failed_at, null);
  assert.equal(w.store.getAgent('w1.ch1.local')?.sweep_failed_reason, null);

  // sanitizeCleanupReason 白名单兜底：绝不透出宿主机路径、token 或原始堆栈
  const leaky = new Error('boom at /Users/alice/.octopus/secret token=sk-abc123456\n    at remove (/app/desktop.ts:42:1)');
  const sanitized = sanitizeCleanupReason(leaky, '删除 desktop');
  assert.equal(sanitized, '清理工作区容器或目录失败，请检查 Docker 后重试清理');
  assert.doesNotMatch(sanitized, /\/Users\/|sk-abc|desktop\.ts/);
});

test('worker.spawn 与 worker.update 的 describe 动态暴露候选模型 capabilities', async t => {
  const w = world(t);
  const prov = w.providers.repository.get('prov')!;
  w.providers.repository.save({
    ...prov,
    models: ['m1', 'm2'],
    model_capabilities: {
      m1: { web_search: true },
      m2: { web_search: true, image_generation: true },
    },
  });
  w.models.setWorkers(['prov/m1', 'prov/m2']);
  for (const name of ['worker.spawn', 'worker.update']) {
    const described = w.daemon.catalog.describe(name, 'main.ch1.local');
    assert.ok(!('error' in described));
    const parsed = z.object({ models: z.array(z.object({ ref: z.string(), capabilities: z.array(z.string()) })) }).parse(described);
    assert.deepEqual(
      parsed.models,
      [
        { ref: 'prov/m1', capabilities: ['web_search'] },
        { ref: 'prov/m2', capabilities: ['web_search', 'image_generation'] },
      ],
    );
  }
});
