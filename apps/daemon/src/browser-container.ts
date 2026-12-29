// 浏览器容器（第 8.5 节）：内置浏览器各有一个服务容器，个人浏览器另有命名卷。
// 只有 daemon 经 docker CLI 管理；RPC 和 VNC 都经 docker exec -i 的 stdio 接到容器里 bridge.mjs 的 Unix socket，容器不开任何端口。
import { execFile, spawn as spawnChild, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { dockerClientEnv, instanceTag } from './desktop.ts';
import type { BinarySocket } from './ws.ts';

// 改镜像内容时同步改这个标签和 package.json 对应的浏览器镜像脚本。
export const BROWSER_CHROME_IMAGE = 'octopus-browser-chrome:3';
export const BROWSER_FIREFOX_IMAGE = 'octopus-browser-firefox:2';
export type ContainerEngine = 'container:chrome' | 'container:firefox';
export const BROWSER_DOCKERFILE_DIR = resolve(import.meta.dirname, '../../../images/browser-chrome');
const containerImages = {
  'container:chrome': { image: BROWSER_CHROME_IMAGE, dir: BROWSER_DOCKERFILE_DIR },
  'container:firefox': { image: BROWSER_FIREFOX_IMAGE, dir: resolve(import.meta.dirname, '../../../images/browser-firefox') },
};

export interface BuildProgress { step: number; total: number; percent: number; message: string }

export const BROWSER_LABEL = 'octopus.browser';
const BRIDGE = '/opt/octopus/bridge.mjs';
// 比桥自己每个操作的 60 秒时限长一点：桥先超时时能收到它明确的超时回复，不按结果不明处理。
const RPC_TIMEOUT_MS = 65_000;
// browsers.list 挨个容器查标签页时要快：没有常驻连接可复用时，一次性调用只等这么久，失败按没有标签页处理。
const LIST_TIMEOUT_MS = 5_000;
const DOCKER_TIMEOUT_MS = 30_000;
// 拉起 Xvfb、x11vnc、Chromium 到桥能应答 ping 的时限。
const READY_TIMEOUT_MS = 30_000;
const READY_POLL_MS = 300;
const READY_POLL_STEPS_MS = [50, 100, 200, 300];
// 用户往画面里粘贴大段内容时 docker exec 的 stdin 会积压；超过这里就断开，不在 daemon 里无限缓存。
const MAX_VNC_STDIN = 8 * 1024 * 1024;
const MAX_OUTPUT = 16 * 1024 * 1024;

export interface DockerResult { code: number | null; stdout: string; stderr: string }
export interface BrowserPageInfo { page_id: string; title: string; url: string; active: boolean }
// docker CLI 的两个入口，测试里换成假的。run 跑完一条命令；spawn 起一个长连接（docker exec -i）。
export interface DockerSeam {
  run(args: string[], o?: { timeoutMs?: number }): Promise<DockerResult>;
  spawn(args: string[]): ChildProcessWithoutNullStreams;
}

// 桥明确回复的错误：操作没有做成，结果是确定的。
export class BrowserRpcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
// 连接中断或超时：操作可能已经做了，结果不明。
export class BrowserRpcLost extends Error {}

const unavailable = () => new Error('Docker 无法管理浏览器容器，请确认 Docker 已运行');

export function dockerSeam(docker = 'docker'): DockerSeam {
  const env = dockerClientEnv();
  return {
    run(args, { timeoutMs = DOCKER_TIMEOUT_MS } = {}) {
      return new Promise((resolvePromise, reject) => {
        // 构建镜像可能要很久，不设时限。
        const timeout = args[0] === 'build' ? 0 : timeoutMs;
        execFile(docker, args, { env, maxBuffer: MAX_OUTPUT, timeout, killSignal: 'SIGKILL' }, (e, stdout, stderr) => {
          if (e?.code === 'ENOENT') return reject(new Error('本机没有可用的 Docker，浏览器无法使用'));
          resolvePromise({ code: e ? typeof e.code === 'number' ? e.code : null : 0, stdout, stderr });
        });
      });
    },
    spawn: args => spawnChild(docker, args, { env, stdio: 'pipe' }),
  };
}

const labelsSchema = z.record(z.string(), z.string()).nullable();
const rpcReply = z.object({
  id: z.unknown(),
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});
const pagesReply = z.object({
  pages: z.array(z.object({ page_id: z.string(), title: z.string(), url: z.string(), active: z.boolean() })),
});

function parseReply(line: string) {
  try {
    return rpcReply.safeParse(JSON.parse(line)).data;
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    return undefined;
  }
}

// 一条 NDJSON 请求的回复：有 error 时抛桥的错误，回复不完整时按连接中断处理。
function settle(reply: z.output<typeof rpcReply> | undefined) {
  if (!reply) throw new BrowserRpcLost('浏览器的回复不完整');
  if (reply.error) throw new BrowserRpcError(reply.error.code, reply.error.message);
  return reply.result;
}

interface Pending { resolve(value: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }

// instance 区分 daemon 实例（main.ts 传状态目录），database 是当前库的实例 id：只认带这两个标签的容器和卷。
export function createBrowserContainers({ instance, database, docker = dockerSeam(), rpcTimeoutMs = RPC_TIMEOUT_MS, readyTimeoutMs = READY_TIMEOUT_MS, readyPollMs = READY_POLL_MS }: {
  instance: string; database: string; docker?: DockerSeam; rpcTimeoutMs?: number; readyTimeoutMs?: number; readyPollMs?: number;
}) {
  const tag = instanceTag(instance);
  const serviceName = (name: string) => `octopus-browser-${tag}-svc-${name}`;
  const volumeName = (name: string) => `octopus-browser-${tag}-${name}`;
  const ensuring = new Map<string, Promise<{ name: string; started: boolean }>>();
  const clients = new Map<string, ReturnType<typeof rpcClient>>();
  const verifiedApps = new Map<string, ContainerEngine>();

  async function cli(args: string[], timeoutMs?: number, missing?: RegExp) {
    const r = await docker.run(args, timeoutMs === undefined ? undefined : { timeoutMs });
    if (r.code === 0 || missing?.test(r.stderr)) return r.stdout;
    // 原始错误可能带本机路径，只进日志。
    console.error(`docker ${args[0]} 失败：${r.stderr.trim().slice(0, 500)}`);
    if (/No such image|Unable to find image/.test(r.stderr)) throw new Error('浏览器镜像还没安装，请先在浏览器页安装');
    throw unavailable();
  }

  // 按名字精确查：不存在返回 undefined。
  async function inspect(args: string[]) {
    const r = await docker.run(args);
    if (r.code === 0) return r.stdout.trim();
    if (/no such (object|container|volume)/i.test(r.stderr)) return undefined;
    console.error(`docker inspect 失败：${r.stderr.trim().slice(0, 500)}`);
    throw unavailable();
  }

  // 标签里本实例、本库和资源标识都对得上才算自己的；格式不对的也不算。
  function ours(labels: z.infer<typeof labelsSchema>, key: 'service' | 'window', value: string) {
    return labels?.[BROWSER_LABEL] === tag && labels[`${BROWSER_LABEL}.database`] === database && labels[`${BROWSER_LABEL}.${key}`] === value;
  }

  async function inspectContainer(name: string) {
    const found = await inspect(['container', 'inspect', '-f', '{{json .State.Running}}\t{{.Config.Image}}\t{{json .Config.Labels}}', name]);
    if (found === undefined) return;
    const [running, image, labels] = found.split('\t');
    return { running: running === 'true', image, labels: labelsSchema.safeParse(JSON.parse(labels)) };
  }

  // 容器的状态：不存在为 missing；存在但不归本实例本库时抛错，不复用也不删。
  async function state(name: string, key: 'service' | 'window', value: string, expected?: { labels: Record<string, string>; image: string }): Promise<'running' | 'stopped' | 'missing' | 'mismatched'> {
    const found = await inspectContainer(name);
    if (!found) return 'missing';
    const { labels, image, running } = found;
    if (!labels.success || !ours(labels.data, key, value)) throw new Error(`浏览器容器 ${name} 不属于当前数据库，不能使用，请管理员确认后删除`);
    if (expected && (expected.image !== image || Object.entries(expected.labels).some(([k, v]) => labels.data?.[k] !== v))) return 'mismatched';
    return running ? 'running' : 'stopped';
  }

  // 卷存在时返回 true；存在但不归本实例本库本服务时抛错。
  async function volumeOwned(name: string) {
    const found = await inspect(['volume', 'inspect', '-f', '{{json .Labels}}', volumeName(name)]);
    if (found === undefined) return false;
    const parsed = labelsSchema.safeParse(JSON.parse(found));
    if (!parsed.success || !ours(parsed.data, 'service', name)) throw new Error(`浏览器卷 ${volumeName(name)} 不属于当前数据库，不能使用，请管理员确认后删除`);
    return true;
  }

  const labels = (key: 'service' | 'window', value: string) => [
    '--label', `${BROWSER_LABEL}=${tag}`, '--label', `${BROWSER_LABEL}.database=${database}`, '--label', `${BROWSER_LABEL}.${key}=${value}`,
  ];

  async function ensureVolume(name: string) {
    if (await volumeOwned(name)) return;
    await cli(['volume', 'create', ...labels('service', name), volumeName(name)]);
    // volume create 遇到同名卷不报错也不改标签：建完再按名字查一次，确认是自己的。
    if (!(await volumeOwned(name))) throw unavailable();
  }

  const hardened = [
    '--init', '--read-only', '--pull', 'never', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--tmpfs', '/tmp', '--tmpfs', '/run/octopus:mode=0700,uid=1000', '--shm-size', '1g', '--memory', '2g', '--pids-limit', '512',
  ];
  const hostGateway = ['--add-host', 'host.docker.internal:host-gateway'];

  // 一次性的 RPC：用于 ping 等短调用。参数只经 stdin 传，不进宿主上看得到的进程参数。
  function oneShot(container: string, method: string, params: Record<string, unknown> = {}, timeoutMs = rpcTimeoutMs) {
    return new Promise<unknown>((resolvePromise, reject) => {
      const child = docker.spawn(['exec', '-i', '-u', '1000', container, 'node', BRIDGE, 'rpc']);
      let out = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => { out += chunk; });
      child.stderr.resume();
      child.stdin.on('error', () => {});
      child.once('error', () => { clearTimeout(timer); reject(new BrowserRpcLost('连不上浏览器')); });
      child.once('close', () => {
        clearTimeout(timer);
        try {
          resolvePromise(settle(parseReply(out.split('\n')[0] ?? '')));
        } catch (e) {
          reject(e);
        }
      });
      child.stdin.end(`${JSON.stringify({ id: 1, method, params })}\n`);
    });
  }

  // 有连得上的常驻连接就复用，连接尚未建立时走一次性 RPC。
  function callOnce(container: string, method: string, params: Record<string, unknown> = {}, timeoutMs = rpcTimeoutMs) {
    const client = clients.get(container);
    if (client && !client.dead) return client.call(method, params);
    return oneShot(container, method, params, timeoutMs);
  }

  // 桥能应答 ping 才算就绪；容器刚起时 socket 还没建好，exec 会失败，按 50 -> 100 -> 200 -> 300ms 渐进退避重试。
  async function waitReady(container: string) {
    const deadline = Date.now() + readyTimeoutMs;
    let attempt = 0;
    for (;;) {
      try {
        await oneShot(container, 'ping', {}, Math.max(1, Math.min(rpcTimeoutMs, deadline - Date.now())));
        return;
      } catch (e) {
        if (!(e instanceof BrowserRpcLost || e instanceof BrowserRpcError)) throw e;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('浏览器没能启动，请稍后再试');
      const step = READY_POLL_STEPS_MS[Math.min(attempt, READY_POLL_STEPS_MS.length - 1)];
      attempt++;
      await sleep(Math.min(step, readyPollMs, remaining));
    }
  }

  // 一个运行中的服务容器的常驻 RPC 连接：按 id 复用多路请求；超时或断开时整条连接作废，进行中的请求都按结果不明结束。
  function rpcClient(container: string) {
    const child = docker.spawn(['exec', '-i', '-u', '1000', container, 'node', BRIDGE, 'rpc']);
    const pending = new Map<number, Pending>();
    let next = 1;
    let dead = false;
    let buffer = '';
    const drop = (reason: string) => {
      if (!dead) {
        dead = true;
        if (clients.get(container) === client) clients.delete(container);
        verifiedApps.delete(container);
        child.stdin.destroy();
        child.kill('SIGKILL');
      }
      for (const call of pending.values()) {
        clearTimeout(call.timer);
        call.reject(new BrowserRpcLost(reason));
      }
      pending.clear();
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const reply = parseReply(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        const id = typeof reply?.id === 'number' ? reply.id : undefined;
        const call = id === undefined ? undefined : pending.get(id);
        if (!call || id === undefined) continue;
        pending.delete(id);
        clearTimeout(call.timer);
        try {
          call.resolve(settle(reply));
        } catch (e) {
          call.reject(e instanceof Error ? e : new Error(String(e)));
        }
      }
    });
    child.stderr.resume();
    child.stdin.on('error', () => drop('与浏览器的连接中断'));
    child.once('error', () => drop('连不上浏览器'));
    child.once('close', () => drop('与浏览器的连接中断'));
    const client = {
      get dead() { return dead; },
      call(method: string, params: Record<string, unknown>) {
        if (dead) return Promise.reject(new BrowserRpcLost('与浏览器的连接中断'));
        const id = next++;
        return new Promise<unknown>((resolvePromise, reject) => {
          const timer = setTimeout(() => drop('浏览器操作超时'), rpcTimeoutMs);
          pending.set(id, { resolve: resolvePromise, reject, timer });
          child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
        });
      },
      close: () => drop('连接已关闭'),
    };
    return client;
  }

  function closeRpc(container: string) {
    verifiedApps.delete(container);
    clients.get(container)?.close();
  }

  async function bringApp(name: string, engine: ContainerEngine, onStarted?: () => void): Promise<{ name: string; started: boolean }> {
    const container = serviceName(name);
    const expected = { [`${BROWSER_LABEL}.persist`]: 'true', [`${BROWSER_LABEL}.engine`]: engine };
    const { image } = containerImages[engine];
    let current = await state(container, 'service', name, { labels: expected, image });
    if (current === 'mismatched') {
      await removeContainer(container, 'service', name);
      current = 'missing';
    }
    if (current === 'running') {
      // 已有连得上的 RPC 连接就不再 ping。
      if (clients.get(container)?.dead === false) {
        verifiedApps.set(container, engine);
        return { name: container, started: false };
      }
      await waitReady(container);
      verifiedApps.set(container, engine);
      return { name: container, started: false };
    }
    // 停着的容器重新启动：浏览器里的页面都不在了，旧的 RPC 连接也作废。
    closeRpc(container);
    if (current === 'stopped') {
      await cli(['start', container]);
    } else {
      await ensureVolume(name);
      await cli([
        'run', '-d', ...hardened, '--name', container, ...labels('service', name), ...hostGateway,
        '--label', `${BROWSER_LABEL}.builtin=1`, ...Object.entries(expected).flatMap(([k, v]) => ['--label', `${k}=${v}`]),
        '-v', `${volumeName(name)}:/home/browser`,
        image, 'node', BRIDGE, 'serve', '--service',
      ]);
    }
    // 桥就绪超时也会保留运行中的容器，先交给空闲计时器管理。
    onStarted?.();
    await waitReady(container);
    verifiedApps.set(container, engine);
    return { name: container, started: true };
  }

  // 只删自己的容器；不存在时什么也不做。
  async function removeContainer(container: string, key: 'service' | 'window', value: string) {
    closeRpc(container);
    if (await state(container, key, value) === 'missing') return;
    await cli(['rm', '-f', container], undefined, /no such container:/i);
  }

  async function listOwned() {
    const format = ['{{.Names}}', '{{.State}}', ...['database', 'service', 'window', 'persist'].map(k => `{{.Label "${BROWSER_LABEL}.${k}"}}`), '{{.Image}}'].join('\t');
    const out = await cli(['ps', '-a', '--no-trunc', '--filter', `label=${BROWSER_LABEL}=${tag}`, '--format', format]);
    return out.split('\n').filter(Boolean).flatMap(line => {
      const [name, status, owner, service, window, persist, image] = line.split('\t');
      return owner === database ? [{ name, running: status === 'running', service: service || null, window: window || null, persistent: persist === 'true', image }] : [];
    });
  }

  function buildImage(engine: ContainerEngine, onProgress: (progress: BuildProgress) => void, signal?: AbortSignal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const { image, dir } = containerImages[engine];
    const child = docker.spawn(['build', '--progress=plain', '-t', image, dir]);
    child.stdin.end();
    return new Promise<void>((resolveBuild, rejectBuild) => {
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const abort = () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), 3_000);
      };
      signal?.addEventListener('abort', abort, { once: true });
      let progress: BuildProgress = { step: 0, total: 0, percent: 0, message: '准备构建环境' };
      let stderr = '';
      const vertices = new Map<string, BuildProgress>();
      const update = (next: BuildProgress) => {
        if (signal?.aborted) return;
        next.percent = Math.max(progress.percent, next.percent);
        if (next.step === progress.step && next.total === progress.total && next.percent === progress.percent && next.message === progress.message) return;
        progress = next;
        onProgress(next);
      };
      function parse(line: string) {
        const match = /^(#\d+) (.*)$/.exec(line);
        if (!match) return;
        const [, vertex, text] = match;
        const completed = vertices.get(vertex);
        if (completed && /^(DONE|CACHED)\b/.test(text)) {
          if (completed.step >= progress.step) update({ ...completed, percent: Math.min(99, Math.floor(completed.step / completed.total * 95)) });
          return;
        }
        if (/exporting to image|exporting layers/.test(text)) {
          update({ ...progress, percent: 99, message: '完成镜像封装' });
          return;
        }
        const stage = /\[(?:[^\]]* )?(\d+)\/(\d+)\] (.*)/.exec(text);
        if (!stage) {
          if (progress.step === 0 && /resolve|load base image/.test(text)) update({ ...progress, message: '拉取基础镜像' });
          return;
        }
        const [, current, count, instruction] = stage;
        const step = Number(current);
        const total = Number(count);
        const message = instruction.startsWith('COPY') ? '复制桥接脚本'
          : /apt-get|firefox-esr|chromium/.test(instruction) ? '安装浏览器'
          : instruction.startsWith('RUN') ? '安装运行依赖' : '准备构建环境';
        const next = { step, total, percent: Math.min(99, Math.floor((step - 1) / total * 95)), message };
        vertices.set(vertex, next);
        if (step >= progress.step) update({ ...next });
      }
      for (const stream of [child.stdout, child.stderr]) {
        let pending = '';
        stream.setEncoding('utf8');
        stream.on('data', (chunk: string) => {
          if (stream === child.stderr) stderr = (stderr + chunk).slice(-MAX_OUTPUT);
          const lines = (pending + chunk).split(/\r?\n/);
          pending = lines.pop() ?? '';
          for (const line of lines) parse(line);
        });
        stream.on('end', () => parse(pending));
      }
      child.once('error', e => {
        console.error('docker build 失败', e);
      });
      child.once('close', code => {
        clearTimeout(killTimer);
        signal?.removeEventListener('abort', abort);
        if (signal?.aborted) rejectBuild(signal.reason);
        else if (code === 0) {
          update({ ...progress, step: progress.total, percent: 99, message: '完成镜像封装' });
          resolveBuild();
        } else {
          console.error('docker build 失败', stderr);
          rejectBuild(unavailable());
        }
      });
    });
  }

  return {
    serviceName,

    async dockerAvailable() {
      return docker.run(['info', '--format', '{{.ServerVersion}}']).then(result => result.code === 0, () => false);
    },

    buildImage,

    async imageInstalled(image = BROWSER_CHROME_IMAGE) {
      const r = await docker.run(['image', 'inspect', image]);
      if (r.code === 0) return true;
      if (/no such (object|image)/i.test(r.stderr)) return false;
      console.error(`docker image inspect 失败：${r.stderr.trim().slice(0, 500)}`);
      throw unavailable();
    },

    // 服务容器：创建或复用匹配的容器，等桥就绪。started 表示这次是新起的（之前的页面都不在了）。并发的调用共用同一次。
    // 常驻 RPC 连接已建立且引擎匹配时直接走快路径，跳过重复的 docker container inspect。
    ensureApp(name: string, engine: ContainerEngine = 'container:chrome', onStarted?: () => void) {
      const found = ensuring.get(name);
      if (found) return found;
      const container = serviceName(name);
      const client = clients.get(container);
      if (client && !client.dead && verifiedApps.get(container) === engine) {
        return Promise.resolve({ name: container, started: false });
      }
      const task = bringApp(name, engine, onStarted).finally(() => ensuring.delete(name));
      ensuring.set(name, task);
      return task;
    },

    // 停止并删掉服务容器，卷留着。
    async stopApp(name: string, ownedName = serviceName(name)) {
      await ensuring.get(name)?.catch(() => undefined);
      await removeContainer(ownedName, 'service', name);
    },

    // 清空登录态：先删容器并确认已经没了，再用无网络的临时容器挂卷删掉 /home/browser 下的全部内容，删完确认是空的。
    async clearAppState(name: string, engine: ContainerEngine = 'container:chrome') {
      await ensuring.get(name)?.catch(() => undefined);
      const container = serviceName(name);
      await removeContainer(container, 'service', name);
      if (await state(container, 'service', name) !== 'missing') throw new Error(`浏览器容器 ${container} 没能删掉，登录态未清空`);
      if (!(await volumeOwned(name))) return;
      const r = await docker.run([
        'run', '--rm', '--network', 'none', ...hardened, '-u', '1000', '-v', `${volumeName(name)}:/home/browser`, '--entrypoint', 'sh',
        containerImages[engine].image, '-c', 'find /home/browser -mindepth 1 -delete && [ -z "$(ls -A /home/browser)" ]',
      ]);
      if (r.code !== 0) {
        console.error(`清空浏览器卷失败：${r.stderr.trim().slice(0, 500)}`);
        throw new Error('登录态没能清空，请稍后再试');
      }
    },

    // 只认自己的容器：不存在、不在运行或不归本实例本库时为 false。
    async isRunning(container: string, image?: string) {
      const found = await inspectContainer(container);
      if (!found?.running || (image !== undefined && found.image !== image)) return false;
      const { labels } = found;
      return labels.success && labels.data?.[BROWSER_LABEL] === tag && labels.data[`${BROWSER_LABEL}.database`] === database;
    },

    listOwned,

    // daemon 启动时：上次留下的临时窗口都删掉（登录早已结束），服务容器留着。
    async cleanupStaleWindows(owned?: Awaited<ReturnType<typeof listOwned>>) {
      for (const c of owned ?? await listOwned()) if (c.window !== null) await cli(['rm', '-f', c.name]);
    },

    // 服务容器的 RPC：每个容器一条常驻连接，断了下次调用再连。
    rpc(container: string, method: string, params: Record<string, unknown>) {
      let client = clients.get(container);
      if (!client || client.dead) {
        client = rpcClient(container);
        clients.set(container, client);
      }
      return client.call(method, params);
    },

    // 标签页列表：尽力而为，容器停着、桥没就绪、回复不对都按没有标签页处理，browsers.list 才不会卡。
    async listPages(container: string): Promise<BrowserPageInfo[]> {
      try {
        const parsed = pagesReply.safeParse(await callOnce(container, 'list_pages', {}, LIST_TIMEOUT_MS));
        return parsed.success ? parsed.data.pages : [];
      } catch {
        return [];
      }
    },


    closeAllRpc() {
      for (const client of [...clients.values()]) client.close();
    },

    // VNC 画面：docker exec 的 stdout 原样发给 WebSocket，积压时暂停读取；WebSocket 收到的写进 stdin。任一端结束就一起收尾。
    attachVnc(container: string, ws: BinarySocket) {
      const child = docker.spawn(['exec', '-i', '-u', '1000', container, 'node', BRIDGE, 'vnc']);
      let done = false;
      const teardown = () => {
        if (done) return;
        done = true;
        child.stdin.destroy();
        child.kill('SIGKILL');
        ws.close();
      };
      child.stdout.on('data', (chunk: Buffer) => {
        if (!ws.sendBinary(chunk)) child.stdout.pause();
      });
      ws.onDrain(() => child.stdout.resume());
      ws.onData(data => {
        if (!child.stdin.write(data) && child.stdin.writableLength > MAX_VNC_STDIN) teardown();
      });
      ws.onClose(teardown);
      child.stderr.resume();
      child.stdin.on('error', teardown);
      child.once('error', teardown);
      child.once('close', teardown);
    },
  };
}

export type BrowserContainers = ReturnType<typeof createBrowserContainers>;
