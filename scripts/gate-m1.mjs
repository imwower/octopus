// M1 端到端门禁（design.md 第 8.3 节）：频道 → chat → main → worker 用 browser.screenshot 截图 → 结果经 main、chat 回到频道。
// 会真实调用模型、产生费用，不进 pnpm test；不带 --real-model 直接退出。
// 用法：node scripts/gate-m1.mjs --real-model --from claude-o|claude-d
// 需要宿主机 Claude CLI、Docker 和镜像 octopus-desktop:1、octopus-browser-chrome:2；worker 在内置浏览器 chrome 上截图。
// 用临时状态目录、新库和空闲端口另起一个 daemon，不碰别的 daemon 的库和容器；结束时只删这次实例标签下的容器、卷和临时目录。
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../apps/daemon/src/store.ts';
import { parseArgs } from 'node:util';
import { crc32, inflateSync } from 'node:zlib';
import { isolatedWorkDir, resolveHostBinary } from '../apps/daemon/src/host-cli.ts';
import { BROWSER_CHROME_IMAGE, BROWSER_LABEL } from '../apps/daemon/src/browser-container.ts';
import { DESKTOP_IMAGE, LABEL as DESKTOP_LABEL, instanceTag } from '../apps/daemon/src/desktop.ts';

const SOURCES = ['claude-o', 'claude-d'];
const BROWSER_SERVICE = 'chrome';
const REQUEST = `用浏览器服务 ${BROWSER_SERVICE} 打开 https://example.com 截一张图，把引用发给我`;
// 脚本自己的时限，不是产品限制。
const TOTAL_MS = 10 * 60_000;
const PAGE = 'https://example.com';
// 收尾的 docker 调用不受总时限和中断控制，各自有这个时限。
const DOCKER_MS = 60_000;
const REF = /artifact:[^\s/`'"，。）)]+\/[0-9a-f]+/;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const root = new URL('..', import.meta.url).pathname;
const TRACE = 'mcp-call ';

class Usage extends Error {}

function options() {
  let parsed;
  try {
    parsed = parseArgs({ options: { 'real-model': { type: 'boolean' }, from: { type: 'string' } } }).values;
  } catch (e) {
    throw new Usage(e instanceof Error ? e.message : String(e));
  }
  if (!parsed['real-model']) throw new Usage('门禁会真实调用模型、产生费用；确认后加 --real-model 运行');
  if (!parsed.from || !SOURCES.includes(parsed.from)) throw new Usage(`--from 须为 ${SOURCES.join(' 或 ')}`);
  return { from: parsed.from };
}

// 总时限到了或按了 Ctrl-C：signal 的 reason 说明是哪一种。
function interrupted(signal) {
  return new Error(signal.reason?.name === 'TimeoutError' ? `超过 ${TOTAL_MS / 60_000} 分钟总时限` : '已中止');
}

// 等一个 Promise，signal 先触发就不再等。
function until(promise, signal) {
  if (signal.aborted) return Promise.reject(interrupted(signal));
  return new Promise((resolve, reject) => {
    const aborted = () => reject(interrupted(signal));
    signal.addEventListener('abort', aborted, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

// 子进程跑完才返回：超时或 signal 触发时先结束它，等它退出再报错。
function exec(file, args, { signal, timeout, env, input, name }) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { cwd: root, env, signal, timeout, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if (signal?.aborted) return reject(interrupted(signal));
      if (error.code === 'ENOENT') return reject(Object.assign(new Error('本机没有可用的 Docker'), { code: 'ENOENT' }));
      if (error.killed) return reject(new Error(`${name} 超过 ${timeout / 1000} 秒没有返回`));
      reject(new Error(`${name} 失败：${String(stderr || error.message).trim().slice(0, 300)}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

function docker(args, signal) {
  return exec('docker', args, { signal, timeout: DOCKER_MS, name: `docker ${args[0]}` });
}

// 第 1 条：Docker 和三个镜像。
async function preflight(signal) {
  await docker(['info', '--format', '{{.ServerVersion}}'], signal).catch(e => {
    throw e.code === 'ENOENT' || signal.aborted ? e : new Error('Docker 没有运行');
  });
  for (const [image, build] of [[DESKTOP_IMAGE, 'pnpm desktop-image'], [BROWSER_CHROME_IMAGE, 'pnpm browser-image']]) {
    try {
      await docker(['image', 'inspect', '--format', '{{.Id}}', image], signal);
    } catch (e) {
      throw signal.aborted ? e : new Error(`镜像 ${image} 不存在，请先运行 ${build}`);
    }
  }
  if (!resolveHostBinary('claude')) throw new Error('宿主机未安装 Claude CLI');
}

// 本仓的命令行，状态目录、库都指向这次的临时目录。输出里没有 key，但失败时也只转出错误信息。
function cli(env, script, args, signal, input) {
  return exec(process.execPath, [join(root, 'apps/daemon/src', script), ...args], { env, signal, input, name: `${script} ${args[0]}` });
}

// 一行可能跨两个 data 事件，多字节字符也可能被切开，所以 stdout、stderr 各解各的，留着没换行的余量。
function eachLine(stream, take) {
  stream.setEncoding('utf8');
  let rest = '';
  stream.on('data', chunk => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines.filter(Boolean)) take(line);
  });
  stream.on('end', () => { if (rest) take(rest); });
}

// daemon 打印的调用记录。不是完整的一行时（被强杀时可能只写了半行）返回 undefined，当普通输出。
function tracedCall(line) {
  if (!line.startsWith(TRACE)) return undefined;
  try {
    const call = JSON.parse(line.slice(TRACE.length));
    // 记录里没有时间：打印时已经结束了，开始时间由收到的时间减耗时得出。
    return { ...call, at: Date.now() - call.ms };
  } catch {
    return undefined;
  }
}

function startDaemon(env, log, calls) {
  // 自成进程组，强杀时连同它起的 docker run 一起结束。
  const child = spawn(process.execPath, [join(root, 'apps/daemon/src/main.ts')], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], detached: true });
  const cliGroups = new Set();
  child.on('message', ({ type, pid }) => {
    if (type === 'host-cli-start') cliGroups.add(pid);
    if (type === 'host-cli-exit') cliGroups.delete(pid);
  });
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  // exit 时管道里可能还有没读的行，close 才算读完。daemon 起的 docker 用自己的管道，不占这两个。
  const closed = new Promise(resolve => child.once('close', () => resolve()));
  const port = new Promise((resolve, reject) => {
    const take = line => {
      log.push(line);
      if (log.length > 200) log.shift();
      const match = /^Octopus daemon http:\/\/127\.0\.0\.1:(\d+)$/.exec(line);
      if (match) resolve(Number(match[1]));
    };
    // 调用记录只从 stdout 取：stderr 里有容器的错误输出。
    eachLine(child.stdout, line => {
      const call = tracedCall(line);
      if (call) calls.push(call);
      else take(line);
    });
    eachLine(child.stderr, take);
    void exited.then(code => reject(new Error(`daemon 启动失败，退出码 ${code}`)));
  });
  // 中止后没人再等端口，daemon 退出时的拒绝不算未处理。
  port.catch(() => {});
  return { child, exited, closed, port, cliGroups };
}

// detached 的宿主 CLI 各有进程组，daemon 异常退出时一并回收。
function killGroup(pid) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

async function stopDaemon(daemon) {
  let forced = daemon.child.signalCode !== null;
  if (daemon.child.exitCode === null && daemon.child.signalCode === null) {
    daemon.child.kill('SIGTERM');
    const timer = setTimeout(() => {
      forced = true;
      console.log('daemon 30 秒内没有退出，强制结束它和它起的进程');
      killGroup(daemon.child.pid);
    }, 30_000);
    await daemon.exited;
    clearTimeout(timer);
  }
  await daemon.closed;
  for (const pid of daemon.cliGroups) killGroup(pid);
  return forced;
}

function client(port, signal) {
  const base = `http://127.0.0.1:${port}`;
  let cookie = '';
  async function post(path, body) {
    try {
      const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body), signal });
      return { response, body: await response.json() };
    } catch (e) {
      throw signal.aborted ? interrupted(signal) : e;
    }
  }
  return {
    base,
    get cookie() { return cookie; },
    async login(password) {
      const { response } = await post('/login', { account: 'admin', password });
      if (response.status !== 200) throw new Error(`登录失败：${response.status}`);
      cookie = response.headers.get('set-cookie').split(';')[0];
    },
    async cmd(name, args) {
      const described = await post('/describe', { name });
      if (described.response.status !== 200) throw new Error(`describe ${name} 失败：${JSON.stringify(described.body).slice(0, 300)}`);
      const { response, body } = await post('/execute', { name, arguments: args, request_id: randomUUID() });
      if (response.status !== 200) throw new Error(`${name} 失败：${JSON.stringify(body).slice(0, 300)}`);
      return body.result;
    },
  };
}

const delay = (ms, signal) => until(new Promise(resolve => setTimeout(resolve, ms)), signal);

// 第 4 条：经 /ws 等 chat 在频道里发出带 artifact 引用的结论。频道里出现暂停通知就判失败，收到结论后到核对完也一样。
// 先连上再发请求，opened 之后的推送都收得到。
function watch(api, port, signal) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: api.cookie } });
  const opened = new Promise((resolve, reject) => {
    socket.addEventListener('open', () => resolve());
    socket.addEventListener('error', () => reject(new Error('/ws 连接失败')));
  });
  let paused;
  let closing = false;
  const result = Promise.withResolvers();
  let found = false;
  const failed = new Promise((_, reject) => {
    socket.addEventListener('message', event => {
      const data = JSON.parse(String(event.data));
      if (data.type !== 'message') return;
      const { message } = data;
      if (message.from === 'daemon') console.log(`  通知：${message.body}`);
      if (message.from === 'daemon' && ['agent.paused', 'channel.stopped'].includes(message.event_type)) {
        paused ??= message.body;
        reject(new Error(`Agent 暂停了：${message.body}`));
      } else if (!found && message.from.startsWith('chat.') && message.to === 'channel' && REF.test(message.body)) {
        found = true;
        result.resolve(message);
      }
    });
    socket.addEventListener('close', () => { if (!closing) reject(new Error('/ws 连接断开')); });
  });
  // 没等到 await 就失败时（比如 opened 先报错），免得成为未处理的拒绝。
  failed.catch(() => {});
  return {
    opened,
    result: () => until(Promise.race([result.promise, failed]), signal),
    // 收到结论之后再出现的暂停通知
    get paused() { return paused; },
    close() {
      closing = true;
      socket.close();
    },
  };
}

// worker.stop 在 main 发出结论之后也可能还在做；等所有 Agent 都停下、inbox 都空了再核对。暂停的不算停下。
async function settle(api, channel, db, watcher, signal) {
  const store = new DatabaseSync(db, { readOnly: true, timeout: 2_000 });
  try {
    // agent.list 的 inbox 只统计 queued，退避期间保留的 claimed 也得等到处理完。
    const claimed = store.prepare(`SELECT 1 FROM messages WHERE "to" = ? AND kind IN ('message', 'report') AND status = 'claimed' LIMIT 1`);
    let quiet = 0;
    for (;;) {
      const { agents } = await api.cmd('agent.list', { channel });
      const paused = agents.filter(a => a.paused_report !== null);
      if (watcher.paused || paused.length) throw new Error(`Agent 暂停了：${watcher.paused ?? paused.map(a => `${a.address}：${a.pause_message}`).join('、')}`);
      quiet = agents.every(a => a.running_since === null && a.inbox === 0 && (a.stopped_at !== null || !claimed.get(a.address))) ? quiet + 1 : 0;
      if (quiet >= 2) return;
      await delay(2_000, signal);
    }
  } finally {
    store.close();
  }
}

// 每种颜色类型允许的位深和每像素的通道数
const COLORS = { 0: [[1, 2, 4, 8, 16], 1], 2: [[8, 16], 3], 3: [[1, 2, 4, 8], 1], 4: [[8, 16], 2], 6: [[8, 16], 4] };
// Adam7 七遍各自的起点和步长：x0、y0、dx、dy
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

// 只认解得开的 PNG：签名、块长度不越界、CRC 对、IHDR 在最前、至少一个 IDAT、以 IEND 结尾；
// IDAT 解压后逐行（隔行图按 Adam7 逐遍）核对过滤字节和行长，总长要正好对上。
function pngProblem(data) {
  if (data.length < 8 || !data.subarray(0, 8).equals(PNG)) return '没有 PNG 签名';
  const chunks = [];
  for (let at = 8; at < data.length;) {
    if (at + 12 > data.length) return '块头不完整';
    const length = data.readUInt32BE(at);
    if (at + 12 + length > data.length) return '块长度越界';
    const type = data.toString('latin1', at + 4, at + 8);
    const body = data.subarray(at + 8, at + 8 + length);
    if (crc32(data.subarray(at + 4, at + 8 + length)) !== data.readUInt32BE(at + 8 + length)) return `${type} 块的 CRC 不对`;
    chunks.push({ type, body });
    at += 12 + length;
  }
  if (chunks[0]?.type !== 'IHDR' || chunks[0].body.length !== 13) return '第一个块不是 IHDR';
  if (chunks.at(-1).type !== 'IEND') return '没有以 IEND 结尾';
  if (chunks.slice(0, -1).some(c => c.type === 'IEND')) return 'IEND 后面还有块';
  const idat = chunks.filter(c => c.type === 'IDAT');
  if (!idat.length) return '没有 IDAT';
  const header = chunks[0].body;
  const [width, height, depth, color, interlace] = [header.readUInt32BE(0), header.readUInt32BE(4), header[8], header[9], header[12]];
  const [depths, channels] = COLORS[color] ?? [[], 0];
  if (!width || !height || !depths.includes(depth) || interlace > 1) return 'IHDR 不合法';
  let pixels;
  try {
    pixels = inflateSync(Buffer.concat(idat.map(c => c.body)));
  } catch {
    return 'IDAT 解压失败';
  }
  const passes = interlace === 0 ? [[width, height]] : ADAM7.map(([x0, y0, dx, dy]) => [Math.ceil((width - x0) / dx), Math.ceil((height - y0) / dy)]);
  let at = 0;
  for (const [w, h] of passes.filter(([w, h]) => w > 0 && h > 0)) {
    for (let y = 0; y < h; y += 1) {
      if (at >= pixels.length) return 'IDAT 解压后的长度和图像尺寸不符';
      if (pixels[at] > 4) return `扫描行的过滤字节 ${pixels[at]} 不合法`;
      at += 1 + Math.ceil(w * channels * depth / 8);
    }
  }
  if (at !== pixels.length) return 'IDAT 解压后的长度和图像尺寸不符';
  return undefined;
}

// 第 5 条的断言。频道消息经 cmd 读；链路、执行记录和 agent_turns 读这次的临时库（只读）。
async function verify({ api, channel, project, db, dir, tag, signal }) {
  const problems = [];
  const check = (ok, text) => { if (!ok) problems.push(text); };

  const messages = [];
  for (let after = 0; after !== null;) {
    const page = await api.cmd('channel.read', { channel, after, limit: 100 });
    messages.push(...page.messages);
    after = page.next_after;
  }
  const asked = messages.find(m => m.from.startsWith('user:') && m.kind === 'message' && m.body === REQUEST);
  const posts = messages.filter(m => m.from.startsWith('chat.') && m.to === 'channel' && m.kind === 'message' && m.id > (asked?.id ?? Infinity));
  const result = posts.find(m => REF.test(m.body));
  const confirm = posts[0];
  check(asked, '频道里没有这次发出的请求');
  check(confirm && result && confirm.id < result.id, 'chat 没有先确认、再回复带 artifact 引用的结果');
  for (const m of posts) console.log(`  chat #${m.id}：${m.body.replace(/\s+/g, ' ').slice(0, 200)}`);

  const ref = result && REF.exec(result.body)[0];
  if (ref) {
    let got;
    try {
      got = await api.cmd('artifact.get', { ref, project, encoding: 'base64' });
    } catch (e) {
      if (signal.aborted) throw e;
      problems.push(`取不到 ${ref}：${e.message}`);
    }
    const bad = got && pngProblem(Buffer.from(got.content, 'base64'));
    check(!bad, `${ref} 不是完整的 PNG：${bad}`);
  }

  const store = new DatabaseSync(db, { readOnly: true, timeout: 2_000 });
  try {
    const chain = store.prepare('SELECT chain_id FROM messages WHERE id = ?').get(asked?.id ?? -1)?.chain_id;
    const sent = store.prepare(`SELECT id, "from", chain_id FROM messages WHERE kind = 'message' AND "to" != 'channel' AND "from" NOT LIKE 'user:%' AND "from" != 'daemon' ORDER BY id`).all();
    const role = from => from.split('.')[0];
    check(sent.every(m => m.chain_id === chain), `Agent 之间的消息不全在同一条链路上：${sent.filter(m => m.chain_id !== chain).map(m => `#${m.id}`).join('、')}`);
    for (const who of ['chat', 'main', 'worker']) {
      check(sent.some(m => m.chain_id === chain && (who === 'worker' ? /^w\d+$/.test(role(m.from)) : role(m.from) === who)), `链路上没有 ${who} 发出的消息`);
    }

    // 引用须是 worker 这次成功的 browser.screenshot 返回的，截的那一页须由同一 worker 成功的 browser.new_page 在内置浏览器上打开 https://example.com。
    const calls = cmd => store.prepare(`SELECT "from", body FROM messages WHERE kind = 'call' AND cmd = ? AND outcome = 'succeeded' AND "from" LIKE 'w%' ORDER BY id`).all(cmd)
      .map(c => ({ from: c.from, ...JSON.parse(c.body) }));
    const shot = calls('browser.screenshot').find(c => c.result.ref === ref);
    check(shot, `${ref ?? '结果里的引用'} 不是 worker 成功的 browser.screenshot 返回的产物`);
    if (shot) {
      check(shot.arguments.host === BROWSER_SERVICE, `引用的截图不是在浏览器服务 ${BROWSER_SERVICE} 上截的：${shot.arguments.host}`);
      const page = calls('browser.new_page').find(c => c.from === shot.from && c.arguments.host === shot.arguments.host && c.result.page_id === shot.arguments.page_id);
      const url = page && URL.canParse(page.arguments.url) ? new URL(page.arguments.url).href : undefined;
      check(url === new URL(PAGE).href, page ? `引用的截图打开的是 ${page.arguments.url}，不是 ${PAGE}` : `找不到在 ${shot.arguments.host} 上打开页面 ${shot.arguments.page_id} 的 browser.new_page`);
    }

    const pausedAgents = store.prepare('SELECT address FROM agents WHERE paused_report IS NOT NULL').all();
    check(!pausedAgents.length, `有 Agent 处于暂停：${pausedAgents.map(a => a.address).join('、')}`);

    // 执行记录不带 chain_id：按处理过这条链路消息的那几轮，取各轮时间内的调用。
    const ids = new Set(store.prepare('SELECT id FROM messages WHERE chain_id = ?').all(chain ?? '').map(r => r.id));
    const turns = store.prepare('SELECT address, message_ids, started_at, finished_at FROM agent_turns').all()
      .filter(t => JSON.parse(t.message_ids).some(id => ids.has(id)));
    const uncertain = turns.flatMap(t => store.prepare(`SELECT id, cmd FROM messages WHERE kind = 'call' AND "from" = ? AND outcome = 'uncertain' AND created_at >= ? AND created_at <= ?`)
      .all(t.address, t.started_at, t.finished_at ?? '9999'));
    check(!uncertain.length, `链路上有结果不明的调用：${uncertain.map(c => `#${c.id} ${c.cmd}`).join('、')}`);

    const stopped = store.prepare(`SELECT address FROM agents WHERE role = 'worker' AND stopped_at IS NOT NULL`).all();
    for (const { address } of stopped) {
      const id = address.split('.').slice(0, 2).join('.');
      const desktops = await docker(['ps', '-a', '--filter', `label=${DESKTOP_LABEL}=${tag}`, '--filter', `label=${DESKTOP_LABEL}.id=${id}`, '--format', '{{.Names}}'], signal);
      check(!desktops.trim(), `已停止的 ${address} 的 desktop 还在`);
      check(!existsSync(isolatedWorkDir(join(dir, 'host-claude'), id)), `已停止的 ${address} 的工作目录还在`);
    }
    console.log(`  链路 ${chain}，已停止的 worker：${stopped.map(s => s.address).join('、') || '无'}`);
  } finally {
    store.close();
  }
  return problems;
}

// 第 6 条：按 Agent 汇总 agent_turns 的回合数和 token 数。被中断的一轮没有结果，usage 为空，不计入。
function summary(db) {
  const store = new DatabaseSync(db, { readOnly: true, timeout: 2_000 });
  const rows = store.prepare('SELECT address, outcome, usage FROM agent_turns ORDER BY id').all();
  store.close();
  const fields = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
  const byAgent = new Map();
  const add = (key, row) => {
    const sum = byAgent.get(key) ?? { turns: 0, unrecorded: 0, num_turns: 0, ...Object.fromEntries(fields.map(f => [f, 0])) };
    sum.turns += 1;
    const usage = row.usage === null ? null : JSON.parse(row.usage);
    if (!usage) sum.unrecorded += 1;
    sum.num_turns += usage?.num_turns ?? 0;
    for (const f of fields) sum[f] += Number(usage?.usage?.[f] ?? 0);
    byAgent.set(key, sum);
  };
  for (const row of rows) add(row.address, row);
  for (const row of rows) add('合计', row);
  console.log('agent_turns 汇总（回合数来自 CLI 的 num_turns）：');
  for (const [address, s] of byAgent) {
    console.log(`  ${address}：${s.turns} 轮${s.unrecorded ? `（${s.unrecorded} 轮没有 usage）` : ''}，回合 ${s.num_turns}，输入 ${s.input_tokens}，输出 ${s.output_tokens}，缓存写入 ${s.cache_creation_input_tokens}，缓存读取 ${s.cache_read_input_tokens}`);
  }
}

// 第 6 条：/mcp 的调用，按 Agent 分组、按到达顺序。门禁结束时只有这里还看得到 discover、describe 和没写进库的失败调用。
function callList(calls) {
  console.log('模型调用清单（按到达顺序，不含参数和结果；回合数见上面的汇总）：');
  if (!calls.length) console.log('  没有收到调用');
  for (const [caller, list] of Map.groupBy(calls, c => c.caller)) {
    const first = Math.min(...list.map(c => c.at));
    const seen = new Map();
    let repeats = 0;
    const lines = list.map((c, i) => {
      const key = JSON.stringify([c.tool, c.cmd, c.args]);
      const same = seen.get(key);
      if (same) repeats += 1;
      else seen.set(key, i + 1);
      // daemon 只记已注册的 cmd 名；工具名不合规时 tool 是 invalid。
      const what = c.tool === 'invalid' ? '不合规的工具调用' : c.tool === 'discover' ? 'discover' : `${c.tool} ${c.cmd ?? '未知 cmd'}`;
      return `    ${i + 1}. +${((c.at - first) / 1000).toFixed(1)}s ${what}${c.ok ? '' : ` 失败 ${c.code}`} ${c.ms}ms${same ? ` 同第 ${same} 次` : ''}`;
    });
    console.log(`  ${caller}：${list.length} 次调用，失败 ${list.filter(c => !c.ok).length} 次，重复 ${repeats} 次`);
    for (const line of lines) console.log(line);
  }
}

// 第 6 条：模型写给 worker 的任务，门禁的请求是固定的，正文里没有凭证。
function workerTasks(db) {
  const store = new DatabaseSync(db, { readOnly: true, timeout: 2_000 });
  try {
    const rows = store.prepare(`SELECT id, "to", body FROM messages WHERE kind = 'message' AND "from" LIKE 'main.%' AND "to" LIKE 'w%' ORDER BY id`).all();
    console.log('main 发给 worker 的任务：');
    if (!rows.length) console.log('  没有');
    for (const m of rows) console.log(`  #${m.id} ${m.to}：${m.body.replace(/\s+/g, ' ').slice(0, 200)}`);
  } finally {
    store.close();
  }
}

// 第 7 条：只删本实例标签下的容器、卷（desktop 是容器；浏览器服务容器 daemon 退出时留着，在这里删），再删临时目录（含复制过去的 key）。
// 不受总时限和中断控制，每个 docker 调用各有时限；哪一步失败都接着做后面的。
async function cleanup(tag, dir, forced) {
  const problems = [];
  for (const label of [DESKTOP_LABEL, BROWSER_LABEL]) {
    try {
      const names = (await docker(['ps', '-a', '--filter', `label=${label}=${tag}`, '--format', '{{.Names}}'])).split('\n').filter(Boolean);
      if (names.length) await docker(['rm', '-f', ...names]);
    } catch (e) {
      problems.push(`删除 ${label} 容器失败：${e.message}`);
    }
  }
  for (const label of [BROWSER_LABEL]) {
    try {
      const volumes = (await docker(['volume', 'ls', '--filter', `label=${label}=${tag}`, '--format', '{{.Name}}'])).split('\n').filter(Boolean);
      if (volumes.length) await docker(['volume', 'rm', ...volumes]);
    } catch (e) {
      problems.push(`删除 ${label} 卷失败：${e.message}`);
    }
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    problems.push(`删除临时目录 ${dir} 失败：${e.message}`);
  }
  // 已交给 Docker 服务端的创建不受强杀控制，扫多久都证明不了之后不会再冒出来，只能交给人复查。
  if (forced) {
    const commands = [DESKTOP_LABEL, BROWSER_LABEL].flatMap(label => [
      `docker ps -aq --filter label=${label}=${tag} | xargs -r docker rm -f`,
      `docker volume ls -q --filter label=${label}=${tag} | xargs -r docker volume rm`,
    ]);
    problems.push(`清理未确认：daemon 被强杀，它已提交的容器创建可能之后才出现。实例标签 ${tag}，稍后用下面的命令检查并删除：\n${commands.map(c => `    ${c}`).join('\n')}`);
  }
  return problems;
}

async function gate({ from }, abort) {
  const signal = AbortSignal.any([abort, AbortSignal.timeout(TOTAL_MS)]);
  await preflight(signal);

  // 第 2 条
  const dir = mkdtempSync(join(tmpdir(), 'octopus-gate-'));
  const tag = instanceTag(dir);
  const db = join(dir, 'octopus.sqlite');
  // OCTOPUS_AGENT_URL 不继承：Agent 只能连这次的 daemon。
  const { OCTOPUS_AGENT_URL: _, ...inherited } = process.env;
  const env = { ...inherited, OCTOPUS_STATE_DIR: dir, OCTOPUS_DB: db, OCTOPUS_HOST: '127.0.0.1', PORT: '0', OCTOPUS_MCP_TRACE: '1' };
  const log = [];
  const calls = [];
  let daemon;
  let watcher;
  let failed = [];
  console.log(`临时状态目录 ${dir}，实例标签 ${tag}`);
  try {
    const password = randomBytes(24).toString('base64url');
    await cli(env, 'admin-cli.ts', ['set-password'], signal, password);
    const provider = JSON.parse(await cli(env, 'ai-provider-cli.ts', ['import', '--from', from], signal));
    const model = `${provider.id}/${provider.default_model}`;
    for (const role of ['chat', 'main', 'worker']) await cli(env, 'ai-provider-cli.ts', ['agent-model', role, model], signal);
    await cli(env, 'admin-cli.ts', ['project-create', 'gate'], signal);
    // 本次临时库只授权截图任务所需的 Chrome 开页操作。
    const store = openStore(db);
    try {
      store.addRule({ scope: 'project', project: 'gate', cmd: 'browser.new_page', target_id: `browser:${BROWSER_SERVICE}`, created_from: null, created_at: new Date().toISOString() });
    } finally {
      store.close();
    }
    console.log(`模型 ${model}`);
    daemon = startDaemon(env, log, calls);
    const port = await until(daemon.port, signal);
    console.log(`daemon 127.0.0.1:${port}`);

    // 第 3 条
    const api = client(port, signal);
    await api.login(password);
    // daemon 启动时异步检查镜像，这里先刷新安装状态再核对内置浏览器。
    const chrome = (await api.cmd('browsers.engines', {})).engines.find(e => e.id === 'container:chrome');
    if (!chrome || !['ready', 'disabled'].includes(chrome.status)) throw new Error(`浏览器 container:chrome 不可用：${chrome?.status ?? '没有这种浏览器'}`);
    if (!chrome.enabled) await api.cmd('browsers.engine_update', { id: chrome.id, enabled: true });
    const catalog = await api.cmd('app.list', {});
    if (!catalog.apps.some(app => app.name === 'browser' && app.builtin)) throw new Error('找不到内置浏览器应用');
    const { apps } = await api.cmd('browsers.list', {});
    if (!apps.some(s => s.name === BROWSER_SERVICE && s.engine === chrome.id)) {
      throw new Error(`找不到内置浏览器 ${BROWSER_SERVICE}`);
    }
    await api.cmd('project.update', { id: 'gate', auto_run: true });
    const found = (await api.cmd('channel.list', {})).channels.find(c => c.project === 'gate' && c.name === 'default');
    watcher = watch(api, port, signal);
    await until(watcher.opened, signal);
    const started = Date.now();
    await api.cmd('channel.post', { channel: found.id, body: REQUEST });
    console.log(`已发出：${REQUEST}`);

    // 第 4、5 条
    const result = await watcher.result();
    console.log(`${Math.round((Date.now() - started) / 1000)} 秒后 chat 回复了结果 #${result.id}`);
    await settle(api, found.id, db, watcher, signal);
    failed = await verify({ api, channel: found.id, project: found.project, db, dir, tag, signal });
    if (watcher.paused) failed.push(`Agent 暂停了：${watcher.paused}`);
  } catch (e) {
    failed = [e.message];
  } finally {
    // 第 6、7 条：不管成败
    watcher?.close();
    try {
      summary(db);
    } catch (e) {
      console.log(`agent_turns 汇总失败：${e.message}`);
    }
    const forced = daemon ? await stopDaemon(daemon) : false;
    callList(calls);
    try {
      workerTasks(db);
    } catch (e) {
      console.log(`读不到 main 发给 worker 的任务：${e.message}`);
    }
    if (failed.length && log.length) console.log(`daemon 输出（最后 30 行）：\n${log.slice(-30).join('\n')}`);
    const left = await cleanup(tag, dir, forced);
    if (left.length) failed.push(...left);
    else console.log('已删除这次的容器、卷和临时目录');
  }
  return failed;
}

let parsed;
try {
  parsed = options();
} catch (e) {
  if (!(e instanceof Usage)) throw e;
  console.error(`${e.message}\n用法：node scripts/gate-m1.mjs --real-model --from ${SOURCES.join('|')}`);
  process.exit(2);
}
const abort = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => abort.abort());
let failed;
try {
  failed = await gate(parsed, abort.signal);
} catch (e) {
  failed = [e.message];
}
if (failed.length) {
  console.error(`门禁未通过：\n${failed.map(f => `- ${f}`).join('\n')}`);
  process.exitCode = 1;
} else {
  console.log('门禁通过');
}
