// 官方托管连接器（docs/design.md 第 6.2、6.3 节）：
// 预置 git / ssh 连接器目录，通过受控 Unix Domain Socket（<stateDir>/connectors/<name>.sock）与 daemon 通信，
// 宿主机零端口暴露，工作区访问令牌仅经 stdin 传入，启停与 daemon 退出时自动清理容器与 socket。
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CmdError } from '@octopus/catalog';
import type { Apps } from './apps.ts';
import { publicConnectorCmd, syncConnector, validateAppSchema, type AppSchema } from './connector.ts';
import { dockerClientEnv, instanceTag, resolveDockerBinary } from './desktop.ts';
import type { HttpConnector } from './http-connector.ts';
import { redactLogMessage, type Log } from './log.ts';
import type { Mailbox } from './mailbox.ts';
import { ensurePrivateDir } from './state.ts';
import type { Store } from './store.ts';

export { resolveDockerBinary };

export interface ManagedConnectorBuildSpec {
  readonly dockerfile: string;
  readonly context: string;
  readonly sourceFiles: readonly string[];
}

export interface ManagedConnectorSpec {
  readonly name: string;
  readonly description: string;
  readonly defaultImage: string;
  readonly imageEnv: string;
  readonly capabilities: readonly string[];
  readonly needsWorkspace: boolean;
  readonly build?: ManagedConnectorBuildSpec;
}

export const MANAGED_CONNECTOR_SPECS: readonly ManagedConnectorSpec[] = [
  {
    name: 'git',
    description: '在工作区操作 Git 仓库',
    defaultImage: 'octopus-connector-git:latest',
    imageEnv: 'OCTOPUS_GIT_IMAGE',
    capabilities: ['status', 'diff', 'log', 'branches', 'show', 'clone', 'fetch', 'pull', 'checkout', 'commit', 'push'],
    needsWorkspace: true,
    build: {
      dockerfile: 'connectors/git/Dockerfile',
      context: 'connectors/git',
      sourceFiles: ['connectors/git/Dockerfile', 'connectors/git/server.mjs', 'connectors/git/askpass'],
    },
  },
  {
    name: 'ssh',
    description: '直连 SSH，执行命令和通过 SFTP 交换文件',
    defaultImage: 'octopus-connector-ssh:latest',
    imageEnv: 'OCTOPUS_SSH_IMAGE',
    capabilities: ['exec', 'list', 'read', 'write'],
    needsWorkspace: true,
    build: {
      dockerfile: 'connectors/ssh/Dockerfile',
      context: '.',
      sourceFiles: [
        'connectors/ssh/Dockerfile',
        'connectors/ssh/package.json',
        'connectors/ssh/server.mjs',
        'connectors/ssh/workspace.mjs',
        'package.json',
        'pnpm-workspace.yaml',
        'pnpm-lock.yaml',
      ],
    },
  },
];

const SPECS = new Map(MANAGED_CONNECTOR_SPECS.map(spec => [spec.name, spec]));

export const isManagedConnectorName = (name: string): boolean => SPECS.has(name);
export const managedConnectorSpec = (name: string): ManagedConnectorSpec | undefined => SPECS.get(name);

class ManagedConnectorError extends CmdError {
  readonly logged: boolean;
  constructor(message: string, { logged = false }: { logged?: boolean } = {}) {
    super('EXECUTION_FAILED', message);
    this.logged = logged;
  }
}

export interface ManagedConnectorStartInput {
  name: string;
  spec: ManagedConnectorSpec;
  image: string;
  customImage?: boolean;
  socketDir: string;
  socketPath: string;
  containerSocketPath: string;
  workspaceVolume?: string;
  workspaceToken: string;
  containerName: string;
  signal?: AbortSignal;
}

export interface ManagedConnectorRuntime {
  start(input: ManagedConnectorStartInput): Promise<{ exited?: Promise<number | null>; stderr?: () => string } | void>;
  stop(input: { name: string; containerName: string; socketPath: string }): Promise<void>;
}

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SOURCE_HASH_LABEL = 'octopus.source_hash';
const MANAGED_CONNECTORS_DESIRED_KEY = 'managed_connectors.desired';
const DOCKER_TIMEOUT_MS = 30_000;
const INSPECT_TIMEOUT_MS = 15_000;
const BUILD_TIMEOUT_MS = 5 * 60_000;
const MAX_STDERR_BYTES = 4096;
const MAX_LAST_ERROR_LENGTH = 240;
const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 150;
const DEFAULT_RESTORE_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000];
const CONTAINER_SOCKET_DIR = '/run/octopus';

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function computeConnectorSourceHash(repoRoot: string, sourceFiles: readonly string[]): string | undefined {
  const hash = createHash('sha256');
  for (const rel of sourceFiles) {
    const full = resolve(repoRoot, rel);
    if (!existsSync(full)) return undefined;
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(full));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function sanitizeStderr(raw: string, secrets: readonly string[] = []): string {
  let text = raw;
  for (const secret of secrets) {
    if (secret) text = text.replaceAll(secret, '[REDACTED]');
  }
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]');
  text = redactLogMessage(text);
  const trimmed = text.trim();
  if (!trimmed) return '';
  const bytes = Buffer.from(trimmed, 'utf8');
  if (bytes.length <= MAX_STDERR_BYTES) return trimmed;
  return bytes.subarray(bytes.length - MAX_STDERR_BYTES).toString('utf8').trim();
}

function appendBoundedTail(current: string, chunk: string): string {
  const next = current + chunk;
  const limit = MAX_STDERR_BYTES * 2;
  return next.length > limit ? next.slice(-limit) : next;
}

const isDockerMissingImageStderr = (stderr: string): boolean => /no such (?:object|image)/i.test(stderr);
const isDockerMissingContainerStderr = (stderr: string): boolean =>
  /no such container|removal of container \S+ is already in progress/i.test(stderr);
const isDockerUnavailableStderr = (stderr: string): boolean =>
  /cannot connect to the docker daemon|is the docker daemon running|error during connect|permission denied|connect: no such file or directory|\benoent\b/i.test(stderr);

const CONTAINER_UDS_BRIDGE = [
  "const net = require('node:net');",
  'const s = net.connect(process.argv[1]);',
  'let ended = false;',
  "const finish = (code = 0) => { if (ended) return; ended = true; process.stdout.write('', () => process.exit(code)); };",
  "s.on('error', () => { s.destroy(); process.exit(1); });",
  "process.stdin.on('error', () => s.destroy());",
  "process.stdout.on('error', () => { s.destroy(); process.exit(0); });",
  'process.stdin.pipe(s);',
  's.pipe(process.stdout, { end: false });',
  "s.on('end', () => finish(0));",
  "s.on('close', hadError => { if (hadError) process.exit(1); else finish(0); });",
].join('');

export function unlinkSocketSafe(socketPath: string, expectedDir?: string) {
  if (expectedDir) {
    const dir = resolve(expectedDir);
    const target = resolve(socketPath);
    if (!target.startsWith(`${dir}${sep}`)) {
      throw new Error('拒绝清理受控目录外的 socket 路径');
    }
  }
  let stat;
  try {
    stat = lstatSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isSocket()) {
    throw new Error(`拒绝清理非 socket 文件：${basename(socketPath)}`);
  }
  unlinkSync(socketPath);
}

function runDocker(
  docker: string,
  env: NodeJS.ProcessEnv,
  args: string[],
  timeoutMs = DOCKER_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string; aborted: boolean }> {
  if (signal?.aborted) {
    return Promise.resolve({ code: null, stdout: '', stderr: '', aborted: true });
  }
  return new Promise((resolvePromise, reject) => {
    execFile(docker, args, { env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, signal }, (error, stdout, stderr) => {
      if (signal?.aborted || (error as NodeJS.ErrnoException | null)?.code === 'ABORT_ERR') {
        resolvePromise({ code: null, stdout, stderr, aborted: true });
        return;
      }
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        reject(new Error('本机没有可用的 Docker，无法启动官方连接器'));
        return;
      }
      resolvePromise({ code: error ? (typeof error.code === 'number' ? error.code : null) : 0, stdout, stderr, aborted: false });
    });
  });
}

function runDockerBuild(
  docker: string,
  env: NodeJS.ProcessEnv,
  args: string[],
  timeoutMs = BUILD_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<{ code: number | null; stderr: string; timedOut: boolean; aborted: boolean; spawnError?: NodeJS.ErrnoException }> {
  if (signal?.aborted) {
    return Promise.resolve({ code: null, stderr: '', timedOut: false, aborted: true });
  }
  return new Promise(resolveBuild => {
    const child = spawn(docker, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const terminateChild = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill('SIGTERM'); } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL'); } catch {}
          }
        }, 3_000);
      }
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      terminateChild();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (result: { code: number | null; stderr: string; timedOut: boolean; aborted: boolean; spawnError?: NodeJS.ErrnoException }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      resolveBuild(result);
    };

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = appendBoundedTail(stderr, chunk);
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      finish({ code: null, stderr, timedOut, aborted, spawnError: error });
    });
    child.once('close', code => {
      finish({ code, stderr, timedOut, aborted });
    });
    if (signal?.aborted) onAbort();
  });
}

export function dockerManagedConnectorRuntime({
  docker = resolveDockerBinary(),
  instanceTagValue,
  repoRoot = REPO_ROOT,
  log,
  inspectTimeoutMs = INSPECT_TIMEOUT_MS,
  buildTimeoutMs = BUILD_TIMEOUT_MS,
}: {
  docker?: string;
  instanceTagValue: string;
  repoRoot?: string;
  log?: Pick<Log, 'write'>;
  inspectTimeoutMs?: number;
  buildTimeoutMs?: number;
}): ManagedConnectorRuntime {
  const env = dockerClientEnv();
  const children = new Map<string, ChildProcess>();
  interface ActiveBridge {
    server: Server;
    socketPath: string;
    socketDir: string;
    sockets: Set<Socket>;
    proxies: Set<ChildProcess>;
  }
  const bridges = new Map<string, ActiveBridge>();

  async function ensureBuiltInImage(input: ManagedConnectorStartInput): Promise<string> {
    if (input.signal?.aborted) {
      throw new ManagedConnectorError(`官方连接器 ${input.name} 启动已取消`, { logged: true });
    }
    if (input.customImage || !input.spec.build) return input.image;
    const sourceHash = computeConnectorSourceHash(repoRoot, input.spec.build.sourceFiles);
    if (!sourceHash) return input.image;

    let inspect: { code: number | null; stdout: string; stderr: string; aborted: boolean };
    try {
      inspect = await runDocker(
        docker,
        env,
        ['image', 'inspect', '--format', `{{.Id}}\n{{index .Config.Labels "${SOURCE_HASH_LABEL}"}}`, input.image],
        inspectTimeoutMs,
        input.signal,
      );
    } catch (error) {
      const detail = sanitizeStderr(error instanceof Error ? error.message : String(error), [input.workspaceToken]);
      log?.write('error', 'managed-connectors', `官方连接器 ${input.name} 检查镜像失败（容器运行环境不可用）${detail ? `：${detail}` : ''}`);
      throw new ManagedConnectorError('容器运行环境不可用：Docker 未安装或未运行', { logged: true });
    }
    if (inspect.aborted || input.signal?.aborted) {
      throw new ManagedConnectorError(`官方连接器 ${input.name} 启动已取消`, { logged: true });
    }

    if (inspect.code === 0) {
      const [imageId = '', labelHash = ''] = inspect.stdout.trim().split(/\r?\n/);
      if (imageId.trim() && labelHash.trim() === sourceHash) return imageId.trim();
    } else if (!isDockerMissingImageStderr(inspect.stderr)) {
      const detail = sanitizeStderr(inspect.stderr, [input.workspaceToken]);
      log?.write('error', 'managed-connectors', `官方连接器 ${input.name} 检查镜像失败（容器运行环境不可用）${detail ? `：${detail}` : ''}`);
      throw new ManagedConnectorError('容器运行环境不可用：Docker 未安装或未运行', { logged: true });
    }

    log?.write('info', 'managed-connectors', `正在构建官方连接器 ${input.name} 镜像`);
    const dockerfilePath = resolve(repoRoot, input.spec.build.dockerfile);
    const contextPath = resolve(repoRoot, input.spec.build.context);
    const iidDir = mkdtempSync(join(tmpdir(), 'octopus-iid-'));
    const iidFile = join(iidDir, 'image.iid');
    try {
      const built = await runDockerBuild(
        docker,
        env,
        ['build', '--iidfile', iidFile, '--label', `${SOURCE_HASH_LABEL}=${sourceHash}`, '-f', dockerfilePath, '-t', input.image, contextPath],
        buildTimeoutMs,
        input.signal,
      );
      if (built.aborted || input.signal?.aborted) {
        throw new ManagedConnectorError(`官方连接器 ${input.name} 启动已取消`, { logged: true });
      }
      if (built.spawnError?.code === 'ENOENT') {
        log?.write('error', 'managed-connectors', `官方连接器 ${input.name} 镜像构建失败（容器运行环境不可用）`);
        throw new ManagedConnectorError('容器运行环境不可用：Docker 未安装或未运行', { logged: true });
      }
      if (built.code !== 0) {
        const rawDetail = built.timedOut
          ? `镜像构建超时${built.stderr ? `：${built.stderr}` : ''}`
          : (built.stderr || built.spawnError?.message || '');
        const detail = sanitizeStderr(rawDetail, [input.workspaceToken]);
        if (!built.timedOut && isDockerUnavailableStderr(detail)) {
          log?.write('error', 'managed-connectors', `官方连接器 ${input.name} 镜像构建失败（容器运行环境不可用）${detail ? `：${detail}` : ''}`);
          throw new ManagedConnectorError('容器运行环境不可用：Docker 未安装或未运行', { logged: true });
        }
        log?.write('error', 'managed-connectors', `官方连接器 ${input.name} 镜像构建失败${detail ? `：${detail}` : ''}`);
        throw new ManagedConnectorError(`官方连接器 ${input.name} 镜像构建失败`, { logged: true });
      }
      const builtImageId = existsSync(iidFile) ? readFileSync(iidFile, 'utf8').trim() : '';
      return builtImageId || input.image;
    } finally {
      try { rmSync(iidDir, { recursive: true, force: true }); } catch {}
    }
  }

  async function closeBridge(name: string, expected?: ActiveBridge) {
    const bridge = bridges.get(name);
    if (!bridge || (expected && bridge !== expected)) return;
    bridges.delete(name);
    for (const proxy of [...bridge.proxies]) {
      if (proxy.exitCode === null && proxy.signalCode === null) {
        try { proxy.kill('SIGKILL'); } catch {}
      }
    }
    bridge.proxies.clear();
    for (const socket of [...bridge.sockets]) {
      if (!socket.destroyed) socket.destroy();
    }
    bridge.sockets.clear();
    await new Promise<void>(resolveClose => {
      bridge.server.close(() => resolveClose());
    }).catch(() => {});
    try { unlinkSocketSafe(bridge.socketPath, bridge.socketDir); } catch {}
  }

  return {
    async start(input) {
      const launchImage = await ensureBuiltInImage(input);
      if (input.signal?.aborted) {
        throw new ManagedConnectorError(`官方连接器 ${input.name} 启动已取消`, { logged: true });
      }
      await closeBridge(input.name);
      // 清理可能残留的同名容器，不触碰其他容器。
      await runDocker(docker, env, ['rm', '-f', input.containerName], DOCKER_TIMEOUT_MS, input.signal).catch(() => {});
      if (input.signal?.aborted) {
        throw new ManagedConnectorError(`官方连接器 ${input.name} 启动已取消`, { logged: true });
      }
      ensurePrivateDir(input.socketDir);
      unlinkSocketSafe(input.socketPath, input.socketDir);

      // 容器内 /run/octopus 使用私有 tmpfs，宿主机由 daemon 监听受控 UDS 并通过 docker exec stdio 桥接，
      // 兼容 macOS VirtioFS 与 Linux 非 1000 UID，同时保持宿主机零端口暴露。
      const sockets = new Set<Socket>();
      const proxies = new Set<ChildProcess>();
      const server = createServer({ allowHalfOpen: true }, socket => {
        sockets.add(socket);
        const proxy = spawn(docker, [
          'exec', '-i', '-u', '1000', input.containerName,
          'node', '-e', CONTAINER_UDS_BRIDGE, input.containerSocketPath,
        ], { env, stdio: ['pipe', 'pipe', 'ignore'] });
        proxies.add(proxy);

        let done = false;
        const teardown = (destroySocket: boolean) => {
          if (done) return;
          done = true;
          sockets.delete(socket);
          proxies.delete(proxy);
          socket.unpipe(proxy.stdin);
          proxy.stdout.unpipe(socket);
          proxy.stdin.destroy();
          proxy.stdout.destroy();
          if (proxy.exitCode === null && proxy.signalCode === null) {
            try { proxy.kill('SIGKILL'); } catch {}
          }
          if (destroySocket && !socket.destroyed) socket.destroy();
        };

        socket.pipe(proxy.stdin);
        proxy.stdout.pipe(socket);
        proxy.stdin.on('error', () => {});
        proxy.stdout.on('error', () => teardown(true));
        socket.on('error', () => teardown(true));
        socket.on('close', () => teardown(false));
        proxy.once('error', () => teardown(true));
        proxy.once('close', code => {
          proxies.delete(proxy);
          if (code !== 0) {
            teardown(true);
          } else if (!socket.destroyed && !socket.writableEnded) {
            socket.end();
          }
        });
      });

      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(input.socketPath, () => {
          server.off('error', rejectListen);
          resolveListen();
        });
      });
      chmodSync(input.socketPath, 0o600);
      const bridge: ActiveBridge = { server, socketPath: input.socketPath, socketDir: input.socketDir, sockets, proxies };
      bridges.set(input.name, bridge);

      const args = [
        'run', '--rm', '-i',
        '--name', input.containerName,
        '--read-only',
        '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges',
        '--ulimit', 'core=0',
        '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
        '--tmpfs', `${CONTAINER_SOCKET_DIR}:rw,noexec,nosuid,size=16m,mode=0700,uid=1000`,
        '--label', `octopus.managed-connector=${input.name}`,
        '--label', `octopus.managed-connector.instance=${instanceTagValue}`,
        '-e', `SOCKET_PATH=${input.containerSocketPath}`,
      ];
      if (input.spec.needsWorkspace && input.workspaceVolume) {
        args.push('--mount', `type=volume,source=${input.workspaceVolume},target=/workspaces,volume-nocopy`);
      }
      // 严禁传入 -p / --publish 暴露宿主机端口。
      args.push(launchImage);
      if (input.signal?.aborted) {
        await closeBridge(input.name, bridge);
        throw new ManagedConnectorError(`官方连接器 ${input.name} 启动已取消`, { logged: true });
      }
      let child: ChildProcess;
      try {
        child = spawn(docker, args, { env, stdio: ['pipe', 'ignore', 'pipe'] });
      } catch (error) {
        await closeBridge(input.name, bridge);
        throw error;
      }
      children.set(input.name, child);
      let stderrBuf = '';
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderrBuf = appendBoundedTail(stderrBuf, chunk);
      });
      const exited = new Promise<number | null>(resolveExit => {
        let settled = false;
        const finish = (code: number | null) => {
          if (settled) return;
          settled = true;
          children.delete(input.name);
          void closeBridge(input.name, bridge);
          resolveExit(code);
        };
        child.once('error', error => {
          if (!stderrBuf) stderrBuf = appendBoundedTail(stderrBuf, error.message);
          finish(1);
        });
        child.once('close', code => {
          finish(code);
        });
      });
      child.stdin?.on('error', () => {});
      child.stdin?.end(`${input.workspaceToken}\n`);
      return { exited, stderr: () => stderrBuf };
    },
    async stop({ name, containerName, socketPath }) {
      await closeBridge(name);
      try { unlinkSocketSafe(socketPath, dirname(socketPath)); } catch {}
      const child = children.get(name);
      children.delete(name);
      let rmError: string | undefined;
      try {
        const rm = await runDocker(docker, env, ['rm', '-f', containerName]);
        if (rm.code !== 0 && !isDockerMissingContainerStderr(rm.stderr)) {
          rmError = sanitizeStderr(rm.stderr) || (rm.code === null ? 'docker rm 超时' : `docker rm 退出码 ${rm.code}`);
        }
      } catch (error) {
        rmError = redactLogMessage(error instanceof Error ? error.message : String(error));
      }
      if (child && child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGTERM'); } catch {}
      }
      if (rmError) {
        log?.write('error', 'managed-connectors', `官方连接器 ${name} 清理容器 ${containerName} 失败：${rmError}`);
        throw new ManagedConnectorError(`官方连接器 ${name} 清理容器失败`, { logged: true });
      }
    },
  };
}

export type ManagedConnectorState = 'running' | 'starting' | 'stopped';

export interface ManagedConnectorView {
  name: string;
  builtin: true;
  managed: true;
  state: ManagedConnectorState;
  protocol: 'http';
  version?: string;
  description: string;
  capabilities: string[];
  options_schema?: AppSchema;
  cmds: ReturnType<typeof publicConnectorCmd>[];
  used_by: string[];
  read_at?: string;
  last_error?: string;
}

export function createManagedConnectors({
  stateDir,
  store,
  http,
  apps,
  mailbox,
  log,
  runtime,
  workspaceVolume,
  ensureWorkspaceVolume,
  onChange,
  restoreRetryDelaysMs = DEFAULT_RESTORE_RETRY_DELAYS_MS,
  readyTimeoutMs = READY_TIMEOUT_MS,
  readyPollMs = READY_POLL_MS,
  now = () => new Date(),
}: {
  stateDir: string;
  store: Store;
  http: () => Pick<HttpConnector, 'read_managed' | 'manifest'>;
  apps?: () => Pick<Apps, 'snapshotConnector' | 'reconcileConnector'>;
  mailbox?: () => Pick<Mailbox, 'retireApprovals' | 'connectorUpdated'>;
  log?: Pick<Log, 'write'>;
  runtime?: ManagedConnectorRuntime;
  workspaceVolume?: string;
  ensureWorkspaceVolume?: (options?: { signal?: AbortSignal; timeout?: number }) => Promise<void>;
  onChange?: (view: ManagedConnectorView) => void;
  restoreRetryDelaysMs?: readonly number[];
  readyTimeoutMs?: number;
  readyPollMs?: number;
  now?: () => Date;
}) {
  const tag = instanceTag(stateDir);
  const socketsDir = resolve(stateDir, 'connectors');
  const driver = runtime ?? dockerManagedConnectorRuntime({ instanceTagValue: tag, log });
  const running = new Set<string>();
  const probing = new Set<string>();
  const restoring = new Set<string>();
  const pendingCleanup = new Set<string>();
  const tokens = new Map<string, string>();
  const locks = new Map<string, Promise<unknown>>();
  const starting = new Map<string, AbortController>();
  const restoreAborts = new Map<string, AbortController>();
  const manualStartPending = new Map<string, number>();
  const lastErrors = new Map<string, string>();
  const lastEmitted = new Map<string, string>(MANAGED_CONNECTOR_SPECS.map(spec => [spec.name, 'stopped:']));
  const resolvedStateDir = resolve(stateDir);
  const hostPathMatchers = [...new Set([socketsDir, resolvedStateDir, stateDir].filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map(prefix => new RegExp(`${escapeRegExp(prefix)}[^\\s"'\`),;\\]<>：，。]*`, 'g'));
  let shuttingDown = false;
  let restoreController: AbortController | undefined;
  let restorePromise: Promise<{ restored: string[]; failed: string[] }> | undefined;

  const isDesired = (name: string) => store.listDesiredManagedConnectors().includes(name);
  const isDesiredSafe = (name: string) => {
    try {
      return isDesired(name);
    } catch {
      return true;
    }
  };

  function scrubHostPaths(text: string): string {
    let out = text;
    for (const matcher of hostPathMatchers) {
      out = out.replace(matcher, '[path]');
    }
    out = out.replace(/file:\/\/[^\s"'<>]+/gi, '[path]');
    out = out.replace(/(?:^|(?<=[\s"'`(:=,\[：，]))(?:\/(?:Users|home|var|private|tmp|opt|etc|Library|Applications|Volumes|root|srv|usr|mnt|media)\/[^\s"'`),;\]<>：，。]+|[A-Za-z]:\\[^\s"'`),;\]<>：，。]+)/g, '[path]');
    return out;
  }

  function sanitizeErrorMessage(error: unknown, secrets: readonly string[] = []): string {
    const raw = error instanceof Error ? error.message : String(error ?? '');
    const cleaned = scrubHostPaths(sanitizeStderr(raw, secrets)).replace(/\s+/g, ' ').trim();
    if (!cleaned) return '启动失败';
    if (cleaned.length <= MAX_LAST_ERROR_LENGTH) return cleaned;
    return `${cleaned.slice(0, MAX_LAST_ERROR_LENGTH - 1).trimEnd()}…`;
  }

  function resolveDesiredManagedConnectors(): string[] {
    const current = store.listDesiredManagedConnectors().filter(isManagedConnectorName);
    if (store.getMeta(MANAGED_CONNECTORS_DESIRED_KEY) !== undefined) {
      return current;
    }
    const inferredSet = new Set<string>();
    for (const connector of store.listConnectors()) {
      if (isManagedConnectorName(connector.name)) inferredSet.add(connector.name);
      if (connector.spec.startsWith('unix:')) {
        const specName = connector.spec.slice('unix:'.length);
        if (isManagedConnectorName(specName)) inferredSet.add(specName);
      }
    }
    for (const app of store.listApps()) {
      if (app.connector && isManagedConnectorName(app.connector)) {
        inferredSet.add(app.connector);
      }
    }
    const inferred = [...inferredSet].sort();
    store.setMeta(MANAGED_CONNECTORS_DESIRED_KEY, JSON.stringify(inferred));
    return inferred;
  }

  function beginShutdown() {
    shuttingDown = true;
    restoreController?.abort();
    for (const controller of restoreAborts.values()) controller.abort();
    for (const controller of starting.values()) controller.abort();
  }

  const containerNameFor = (name: string) => `octopus-managed-connector-${tag}-${name}`;

  function safeSocketPath(name: string): string {
    if (!isManagedConnectorName(name)) {
      throw new CmdError('NOT_FOUND', `官方连接器不存在：${name}`);
    }
    const candidate = resolve(socketsDir, `${name}.sock`);
    if (!candidate.startsWith(`${socketsDir}${sep}`) || basename(candidate) !== `${name}.sock`) {
      throw new CmdError('INVALID_ARGUMENTS', '连接器 socket 路径无效');
    }
    return candidate;
  }

  function resolveSocket(name: string): string | undefined {
    if (!isManagedConnectorName(name)) return undefined;
    if (!running.has(name) && !probing.has(name)) return undefined;
    return safeSocketPath(name);
  }

  function workspaceToken(name: string): string | undefined {
    if (!running.has(name)) return undefined;
    return tokens.get(name);
  }

  async function serialized<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(name) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const tail = previous.then(() => gate);
    locks.set(name, tail);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(name) === tail) locks.delete(name);
    }
  }

  const usedBy = (name: string) => store.listApps().filter(app => app.connector === name).map(app => app.name);

  function getState(name: string): ManagedConnectorState {
    if (running.has(name)) return 'running';
    if (probing.has(name) || starting.has(name) || restoring.has(name) || (manualStartPending.get(name) ?? 0) > 0) return 'starting';
    return 'stopped';
  }

  function viewOf(spec: ManagedConnectorSpec): ManagedConnectorView {
    const stored = store.getConnector(spec.name);
    const state = getState(spec.name);
    if (state === 'running' && stored) {
      return {
        name: spec.name,
        builtin: true,
        managed: true,
        state: 'running',
        protocol: 'http',
        version: stored.version,
        description: stored.description || spec.description,
        capabilities: [...spec.capabilities],
        options_schema: stored.options_schema,
        cmds: store.listConnectorCmds(spec.name).map(publicConnectorCmd),
        used_by: usedBy(spec.name),
        read_at: stored.read_at,
      };
    }
    const lastError = state === 'stopped' ? lastErrors.get(spec.name) : undefined;
    return {
      name: spec.name,
      builtin: true,
      managed: true,
      state: state === 'starting' ? 'starting' : 'stopped',
      protocol: 'http',
      description: spec.description,
      capabilities: [...spec.capabilities],
      cmds: [],
      used_by: usedBy(spec.name),
      ...(lastError ? { last_error: lastError } : {}),
    };
  }

  function emitChange(spec: ManagedConnectorSpec) {
    const view = viewOf(spec);
    const key = `${view.state}:${view.last_error ?? ''}`;
    if (lastEmitted.get(spec.name) === key) return;
    lastEmitted.set(spec.name, key);
    if (!onChange) return;
    try {
      onChange(view);
    } catch (error) {
      const detail = redactLogMessage(error instanceof Error ? error.message : String(error));
      log?.write('error', 'managed-connectors', `通知官方连接器 ${spec.name} 状态变更失败：${detail}`);
    }
  }

  async function waitForOpenApi(name: string, exited?: Promise<number | null>, getStderr?: () => string, signal?: AbortSignal) {
    const deadline = Date.now() + readyTimeoutMs;
    let processExited = false;
    exited?.then(() => { processExited = true; });
    let lastError: unknown;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new ManagedConnectorError(`官方连接器 ${name} 启动已取消`, { logged: true });
      }
      if (processExited) {
        const stderrDetail = getStderr?.() ?? '';
        if (isDockerUnavailableStderr(stderrDetail)) {
          throw new ManagedConnectorError('容器运行环境不可用：Docker 未安装或未运行');
        }
        throw new ManagedConnectorError(`官方连接器 ${name} 启动后意外退出`);
      }
      try {
        return await http().read_managed(name, { quiet: true });
      } catch (error) {
        lastError = error;
        await sleep(readyPollMs, undefined, { signal }).catch(() => {});
      }
    }
    if (signal?.aborted) {
      throw new ManagedConnectorError(`官方连接器 ${name} 启动已取消`, { logged: true });
    }
    throw lastError instanceof CmdError
      ? lastError
      : new ManagedConnectorError(`官方连接器 ${name} 启动超时`);
  }

  async function startInternal(
    name: string,
    options?: {
      meta?: { caller?: string; request_id?: string | null };
      restoreSignal?: AbortSignal;
      suppressErrorState?: boolean;
      onLockAcquired?: () => void;
    },
  ): Promise<ManagedConnectorView | undefined> {
    const spec = managedConnectorSpec(name);
    if (!spec) throw new CmdError('NOT_FOUND', `官方连接器不存在：${name}`);
    const { meta, restoreSignal, suppressErrorState = false, onLockAcquired } = options ?? {};
    if (shuttingDown) {
      onLockAcquired?.();
      if (restoreSignal) return undefined;
      throw new ManagedConnectorError(`官方连接器 ${name} 启动已取消`, { logged: true });
    }
    return serialized(name, async () => {
      if (shuttingDown) {
        onLockAcquired?.();
        if (restoreSignal) return undefined;
        throw new ManagedConnectorError(`官方连接器 ${name} 启动已取消`, { logged: true });
      }
      if (restoreSignal && (restoreSignal.aborted || !isDesired(name))) return undefined;
      const socketPath = safeSocketPath(name);
      const containerName = containerNameFor(name);
      if (running.has(name)) {
        let healthy = false;
        try {
          await http().read_managed(name);
          healthy = true;
        } catch {
          // 进程已失效，重新拉起。
          running.delete(name);
          tokens.delete(name);
        }
        if (healthy) {
          onLockAcquired?.();
          if (!restoreSignal) store.setManagedConnectorDesired(name, true);
          return viewOf(spec);
        }
      }
      ensurePrivateDir(socketsDir);
      unlinkSocketSafe(socketPath, socketsDir);
      const token = randomBytes(32).toString('hex');
      const envImage = process.env[spec.imageEnv]?.trim();
      const customImage = Boolean(envImage);
      const image = envImage || spec.defaultImage;
      const controller = new AbortController();
      const onRestoreAbort = () => controller.abort();
      if (restoreSignal) {
        if (restoreSignal.aborted) controller.abort();
        else restoreSignal.addEventListener('abort', onRestoreAbort, { once: true });
      }
      starting.set(name, controller);
      probing.add(name);
      onLockAcquired?.();
      lastErrors.delete(name);
      emitChange(spec);
      let started: { exited?: Promise<number | null>; stderr?: () => string } | void = undefined;
      try {
        if (shuttingDown || controller.signal.aborted) {
          throw new ManagedConnectorError(`官方连接器 ${name} 启动已取消`, { logged: true });
        }
        if (spec.needsWorkspace) {
          try {
            await ensureWorkspaceVolume?.({ signal: controller.signal, timeout: DOCKER_TIMEOUT_MS });
          } catch (error) {
            if (shuttingDown || controller.signal.aborted || (error instanceof Error && 'code' in error && error.code === 'ABORT_ERR')) {
              throw new ManagedConnectorError(`官方连接器 ${name} 启动已取消`, { logged: true });
            }
            throw error;
          }
        }
        if (shuttingDown || controller.signal.aborted) {
          throw new ManagedConnectorError(`官方连接器 ${name} 启动已取消`, { logged: true });
        }
        started = await driver.start({
          name,
          spec,
          image,
          customImage,
          socketDir: socketsDir,
          socketPath,
          containerSocketPath: `${CONTAINER_SOCKET_DIR}/${name}.sock`,
          workspaceVolume: spec.needsWorkspace ? workspaceVolume : undefined,
          workspaceToken: token,
          containerName,
          signal: controller.signal,
        });
        const snapshot = await waitForOpenApi(name, started?.exited, started?.stderr, controller.signal);
        if (shuttingDown || controller.signal.aborted) {
          throw new ManagedConnectorError(`官方连接器 ${name} 启动已取消`, { logged: true });
        }
        const driverManifest = http().manifest();
        const rawSchema = validateAppSchema(snapshot.options_schema ?? { auth: { mode: 'none' } }, driverManifest.credential_types);
        // 官方托管连接器走受控 UDS，应用配置无需手填 base_url。
        const strippedFields = rawSchema.fields?.filter(field => field.name !== 'base_url');
        const options_schema: AppSchema = {
          ...rawSchema,
          ...(strippedFields ? (strippedFields.length ? { fields: strippedFields } : { fields: [] }) : {}),
        };
        syncConnector({
          store,
          apps: apps?.(),
          mailbox: mailbox?.(),
          name,
          spec: `unix:${name}`,
          protocol: 'http',
          version: snapshot.version ?? '',
          description: snapshot.description ?? spec.description,
          options_schema,
          rawCmds: snapshot.cmds,
          at: now().toISOString(),
          caller: meta?.caller,
          request_id: meta?.request_id,
        });
        if (shuttingDown || controller.signal.aborted) {
          throw new ManagedConnectorError(`官方连接器 ${name} 启动已取消`, { logged: true });
        }
        tokens.set(name, token);
        running.add(name);
        lastErrors.delete(name);
        pendingCleanup.delete(name);
        if (!restoreSignal) store.setManagedConnectorDesired(name, true);
        if (starting.get(name) === controller) starting.delete(name);
        probing.delete(name);
        log?.write('info', 'managed-connectors', `官方连接器 ${name} 已启动`);
        emitChange(spec);
        return viewOf(spec);
      } catch (error) {
        running.delete(name);
        tokens.delete(name);
        if (starting.get(name) === controller) starting.delete(name);
        probing.delete(name);
        try {
          await driver.stop({ name, containerName, socketPath });
          pendingCleanup.delete(name);
        } catch (stopError) {
          pendingCleanup.add(name);
          if (!(stopError instanceof ManagedConnectorError && stopError.logged)) {
            const detail = redactLogMessage(stopError instanceof Error ? stopError.message : String(stopError));
            log?.write('error', 'managed-connectors', `官方连接器 ${name} 回滚清理失败：${detail}`);
          }
        }
        try { unlinkSocketSafe(socketPath, socketsDir); } catch {}
        if (!(error instanceof ManagedConnectorError && error.logged)) {
          const stderrDetail = started?.stderr ? sanitizeStderr(started.stderr(), [token]) : '';
          log?.write('error', 'managed-connectors', `官方连接器 ${name} 启动失败${stderrDetail ? `：${stderrDetail}` : ''}`);
        }
        const sanitized = sanitizeErrorMessage(error, [token]);
        const cancelled = shuttingDown || controller.signal.aborted;
        if (!suppressErrorState && !cancelled) {
          lastErrors.set(name, sanitized);
        }
        emitChange(spec);
        if (error instanceof CmdError) {
          if (error.message.includes(token)) {
            throw new ManagedConnectorError(sanitized, { logged: error instanceof ManagedConnectorError ? error.logged : false });
          }
          throw error;
        }
        throw new ManagedConnectorError(sanitized);
      } finally {
        restoreSignal?.removeEventListener('abort', onRestoreAbort);
        if (starting.get(name) === controller) starting.delete(name);
        probing.delete(name);
      }
    });
  }

  async function start(name: string, meta?: { caller?: string; request_id?: string | null }): Promise<ManagedConnectorView> {
    const spec = managedConnectorSpec(name);
    if (!spec) throw new CmdError('NOT_FOUND', `官方连接器不存在：${name}`);
    let pendingHeld = false;
    const releasePending = () => {
      if (!pendingHeld) return;
      pendingHeld = false;
      const count = (manualStartPending.get(name) ?? 0) - 1;
      if (count > 0) manualStartPending.set(name, count);
      else manualStartPending.delete(name);
    };
    if (!shuttingDown) {
      manualStartPending.set(name, (manualStartPending.get(name) ?? 0) + 1);
      pendingHeld = true;
      restoring.delete(name);
      restoreAborts.get(name)?.abort();
    }
    try {
      const view = await startInternal(name, { meta, onLockAcquired: releasePending });
      if (!view) throw new ManagedConnectorError(`官方连接器 ${name} 启动已取消`, { logged: true });
      return view;
    } finally {
      releasePending();
    }
  }

  async function stopRuntime(name: string, { clearDesired }: { clearDesired: boolean }): Promise<ManagedConnectorView> {
    const spec = managedConnectorSpec(name);
    if (!spec) throw new CmdError('NOT_FOUND', `官方连接器不存在：${name}`);
    if (clearDesired) store.setManagedConnectorDesired(name, false);
    restoring.delete(name);
    restoreAborts.get(name)?.abort();
    starting.get(name)?.abort();
    return serialized(name, async () => {
      if (clearDesired) store.setManagedConnectorDesired(name, false);
      const socketPath = safeSocketPath(name);
      const containerName = containerNameFor(name);
      running.delete(name);
      probing.delete(name);
      restoring.delete(name);
      tokens.delete(name);
      lastErrors.delete(name);
      try {
        await driver.stop({ name, containerName, socketPath });
        pendingCleanup.delete(name);
      } catch (error) {
        pendingCleanup.add(name);
        if (!(error instanceof ManagedConnectorError && error.logged)) {
          const detail = redactLogMessage(error instanceof Error ? error.message : String(error));
          log?.write('error', 'managed-connectors', `官方连接器 ${name} 停止清理失败：${detail}`);
        }
        emitChange(spec);
        throw error;
      } finally {
        try { unlinkSocketSafe(socketPath, socketsDir); } catch {}
      }
      log?.write('info', 'managed-connectors', `官方连接器 ${name} 已停止`);
      emitChange(spec);
      return viewOf(spec);
    });
  }

  async function stop(name: string): Promise<ManagedConnectorView> {
    return stopRuntime(name, { clearDesired: true });
  }

  async function restoreRunning(): Promise<{ restored: string[]; failed: string[] }> {
    if (shuttingDown) return { restored: [], failed: [] };
    if (restorePromise) return restorePromise;
    let desired: string[];
    try {
      desired = resolveDesiredManagedConnectors();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log?.write('error', 'managed-connectors', `读取官方连接器期望运行态失败：${redactLogMessage(reason)}`);
      return { restored: [], failed: [] };
    }
    if (desired.length === 0) return { restored: [], failed: [] };
    const controller = new AbortController();
    restoreController = controller;
    const restored: string[] = [];
    const failed: string[] = [];
    for (const name of desired) {
      if (!running.has(name)) {
        restoring.add(name);
        lastErrors.delete(name);
        const spec = managedConnectorSpec(name);
        if (spec) emitChange(spec);
      }
    }
    const run = (async () => {
      await Promise.all(desired.map(async name => {
        const spec = managedConnectorSpec(name)!;
        const itemController = new AbortController();
        const onGlobalAbort = () => itemController.abort();
        if (controller.signal.aborted) itemController.abort();
        else controller.signal.addEventListener('abort', onGlobalAbort, { once: true });
        restoreAborts.set(name, itemController);
        let lastError: unknown;
        let succeeded = false;
        try {
          for (let attempt = 0; attempt <= restoreRetryDelaysMs.length; attempt++) {
            if (shuttingDown || itemController.signal.aborted || !isDesiredSafe(name)) return;
            try {
              const view = await startInternal(name, { restoreSignal: itemController.signal, suppressErrorState: true });
              if (view?.state === 'running') {
                succeeded = true;
                restored.push(name);
              }
              return;
            } catch (error) {
              lastError = error;
              if (shuttingDown || itemController.signal.aborted || !isDesiredSafe(name)) return;
              const delayMs = restoreRetryDelaysMs[attempt];
              if (delayMs === undefined) break;
              const reason = sanitizeErrorMessage(error);
              log?.write('warn', 'managed-connectors', `启动自动恢复官方连接器 ${name} 失败，${delayMs}ms 后重试（第 ${attempt + 1}/${restoreRetryDelaysMs.length} 次）：${reason}`);
              try {
                await sleep(delayMs, undefined, { signal: itemController.signal });
              } catch {
                return;
              }
            }
          }
          if (
            shuttingDown
            || itemController.signal.aborted
            || !isDesiredSafe(name)
            || starting.has(name)
            || running.has(name)
            || (manualStartPending.get(name) ?? 0) > 0
          ) return;
          failed.push(name);
          const reason = sanitizeErrorMessage(lastError);
          lastErrors.set(name, reason);
          log?.write('error', 'managed-connectors', `启动自动恢复官方连接器 ${name} 失败：${reason}`);
        } finally {
          controller.signal.removeEventListener('abort', onGlobalAbort);
          if (restoreAborts.get(name) === itemController) restoreAborts.delete(name);
          restoring.delete(name);
          if (!succeeded && !starting.has(name) && !running.has(name) && (manualStartPending.get(name) ?? 0) === 0) {
            emitChange(spec);
          }
        }
      }));
      return { restored, failed };
    })().finally(() => {
      if (restoreController === controller) {
        restoreController = undefined;
        restorePromise = undefined;
      }
    });
    restorePromise = run;
    return run;
  }

  async function stopAll() {
    restoreController?.abort();
    for (const controller of restoreAborts.values()) controller.abort();
    for (const name of starting.keys()) starting.get(name)?.abort();
    await restorePromise?.catch(() => {});
    const active = [...new Set([...running, ...probing, ...restoring, ...starting.keys(), ...manualStartPending.keys(), ...pendingCleanup])];
    for (const name of active) starting.get(name)?.abort();
    await Promise.all(active.map(name => stopRuntime(name, { clearDesired: false }).catch(() => {})));
  }

  return {
    specs: MANAGED_CONNECTOR_SPECS,
    socketsDir,
    isManaged: isManagedConnectorName,
    isRunning: (name: string) => running.has(name),
    getState,
    resolveSocket,
    workspaceToken,
    listViews: () => MANAGED_CONNECTOR_SPECS.map(viewOf),
    start,
    stop,
    beginShutdown,
    restoreRunning,
    stopAll,
  };
}

export type ManagedConnectors = ReturnType<typeof createManagedConnectors>;
