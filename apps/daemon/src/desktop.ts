// desktop：执行命令的工作环境，和 Agent 相互独立，长期存在。只有 daemon 经 docker CLI 创建和回收，这里的方法不对 Agent 开放。见 docs/design.md 第 8 节。
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import { promisify } from 'node:util';
import { CmdError } from '@octopus/catalog';
import { z } from 'zod';
import { agentAddress, type Agent } from './address.ts';

// 改镜像内容时同步改这个标签和 package.json 的 desktop-image。已有的 desktop 用旧镜像直到回收。
export const DESKTOP_IMAGE = 'octopus-desktop:1';
const WORKSPACE_CLEANUP_FALLBACK_IMAGES = [
  'octopus-connector-git:latest',
  'octopus-connector-ssh:latest',
  'octopus-browser-chrome:3',
  'octopus-browser-firefox:2',
] as const;
const WORKSPACE_REMOVE_SCRIPT = `case "$1" in ''|*[!0-9a-f]*) exit 2 ;; esac
[ ! -L /workspaces ] && [ ! -L /workspaces/.git-data ] || exit 2
rm -rf -- "/workspaces/$1" "/workspaces/.git-data/$1"`;
const SHARED_REMOVE_SCRIPT = `case "$1" in ''|*[!0-9a-f]*) exit 2 ;; esac
[ ! -L /workspaces ] && [ ! -L /workspaces/.shared ] || exit 2
rm -rf -- "/workspaces/.shared/$1"`;
export const DESKTOP_HOME = '/home/desktop';
export const DESKTOP_WORKSPACE = `${DESKTOP_HOME}/workspace`;
export const DESKTOP_SHARED = `${DESKTOP_HOME}/shared`;
const WORKSPACE_MOUNT_LABEL = 'octopus.workspace_mount';
const SHARED_MOUNT_LABEL = 'octopus.shared_mount';
export const LABEL = 'octopus.desktop';
const READ_TIMEOUT_MS = 30_000;
const HEALTH_TIMEOUT_MS = 5_000;
const FS_BRIDGE_IDLE_MS = 60_000;
export const CONTAINER_GONE = /No such container|is not running|is restarting|is paused/i;
export const FS_NOT_FOUND = 10;
export const FS_SYMLINK = 11;
export const FS_NOT_DIR = 12;
export const FS_IS_DIR = 13;
export const FS_NOT_FILE = 14;
export const FS_NOT_EMPTY = 15;
export const FS_FAILED = 16;
const workspaceMountInfo = z.tuple([
  z.string().nullable(),
  z.array(z.object({ Type: z.string(), Name: z.string().optional(), Destination: z.string(), RW: z.boolean() })).nullable(),
  z.array(z.object({ Type: z.string(), Source: z.string(), Target: z.string(), ReadOnly: z.boolean().optional(), VolumeOptions: z.object({ Subpath: z.string().optional() }).optional() })).nullable(),
  z.string().nullable().optional(),
]);

// docker CLI 自己要用的环境变量；daemon 的其他变量可能带密钥，不传。容器里不传任何 daemon 的变量。
const CLIENT_ENV = ['PATH', 'HOME', 'USER', 'TMPDIR', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY'];
const DOCKER_FALLBACK_PATHS = [
  '/opt/homebrew/bin/docker',
  '/usr/local/bin/docker',
  '/Applications/OrbStack.app/Contents/MacOS/xbin/docker',
  '/Applications/Docker.app/Contents/Resources/bin/docker',
] as const;
const run = promisify(execFile);

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM', 'ELOOP'].includes(String(error.code))) {
      return false;
    }
    throw error;
  }
}

export function resolveDockerBinary({
  envBin = process.env.DOCKER_BIN,
  path = process.env.PATH ?? '',
  fallbackPaths = DOCKER_FALLBACK_PATHS,
}: {
  envBin?: string;
  path?: string;
  fallbackPaths?: readonly string[];
} = {}): string {
  const explicit = envBin?.trim();
  if (explicit) return explicit;
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const candidate = resolve(dir, 'docker');
    if (isExecutableFile(candidate)) return candidate;
  }
  for (const candidate of fallbackPaths) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return 'docker';
}

// desktop 和 Agent 容器共用。
export const dockerClientEnv = () => Object.fromEntries(CLIENT_ENV.flatMap(k => process.env[k] === undefined ? [] : [[k, process.env[k]]]));
export const instanceTag = (instance: string) => createHash('sha256').update(resolve(instance)).digest('hex').slice(0, 16);

export const workspaceKey = (database: string, id: string) => createHash('sha256').update(JSON.stringify([database, id])).digest('hex').slice(0, 24);
export const projectSharedKey = (database: string, project: string) => createHash('sha256').update(JSON.stringify([database, 'project-shared', project])).digest('hex').slice(0, 24);
export const workspacesVolume = (instance: string, database: string) => `octopus-workspaces-${instanceTag(resolve(instance, database))}`;

// 在 desktop 里以普通用户读文件，不用 docker cp：链接换成别的文件也只能读到这个用户本来就读得到的内容。
// realpath 两种结果不同，说明路径上有符号链接，含中间的目录。
const NOT_FOUND = FS_NOT_FOUND;
const SYMLINK = FS_SYMLINK;
const TOO_LARGE = 12;
const READ_FILE = `f=$1
[ -e "$f" ] || [ -L "$f" ] || exit ${NOT_FOUND}
[ "$(realpath -s -- "$f" 2>/dev/null)" = "$(realpath -- "$f" 2>/dev/null)" ] || exit ${SYMLINK}
[ -f "$f" ] || exit ${NOT_FOUND}
[ "$(stat -c %s -- "$f")" -le "$2" ] || exit ${TOO_LARGE}
exec cat -- "$f"`;

export interface Desktop { id: string; name: string; container_id: string }

export type DesktopFsRequest =
  | { op: 'list'; path: string; maxOutput?: number }
  | { op: 'read'; path: string; offset: number; limit: number }
  | { op: 'write'; path: string; data: string }
  | { op: 'delete'; path: string }
  | { op: 'grep'; path: string; pattern: string; regex: boolean; caseSensitive: boolean; maxResults: number; maxDepth: number; maxFileBytes: number; maxFiles: number };

export interface DesktopFsResult {
  code: number;
  stdout: Buffer;
  overflow: boolean;
}

export class DesktopBridgeError extends Error {
  readonly beforeReady: boolean;
  readonly containerGone: boolean;
  constructor(message: string, { beforeReady = false, containerGone = false } = {}) {
    super(message);
    this.beforeReady = beforeReady;
    this.containerGone = containerGone;
  }
}

// 单源共享的 grep 扫描函数（不带单引号，同时嵌入常驻 fsBridge 与一次性 node -e 回退脚本）。
export const FS_GREP_FN = `
function runGrep(req) {
  const p = req.path;
  const parts = p.split("/").filter(Boolean);
  let cur = ".";
  for (const seg of parts) {
    if (seg === ".") continue;
    cur = cur === "." ? seg : cur + "/" + seg;
    let st;
    try { st = fs.lstatSync(cur); } catch (e) {
      if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) break;
      return { code: ${FS_FAILED} };
    }
    if (st.isSymbolicLink()) return { code: ${FS_SYMLINK} };
  }
  let st;
  try { st = fs.lstatSync(p); } catch (e) { return { code: e && (e.code === "ENOENT" || e.code === "ENOTDIR") ? ${FS_NOT_FOUND} : ${FS_FAILED} }; }
  if (st.isSymbolicLink()) return { code: ${FS_SYMLINK} };
  const maxResults = req.maxResults || 50;
  const maxDepth = req.maxDepth || 8;
  const maxFileBytes = req.maxFileBytes || 524288;
  const maxFiles = req.maxFiles || 2000;
  let re = null;
  const needle = req.caseSensitive ? req.pattern : req.pattern.toLowerCase();
  if (req.regex) {
    try { re = new RegExp(req.pattern, req.caseSensitive ? "u" : "iu"); } catch { return { code: ${FS_FAILED} }; }
  }
  const matches = [];
  let truncated = false, skipped_binary = 0, files_scanned = 0;
  function scanFile(filePath, displayPath) {
    if (files_scanned >= maxFiles) { truncated = true; return; }
    let fst;
    try { fst = fs.lstatSync(filePath); } catch { return; }
    if (!fst.isFile() || fst.size > maxFileBytes) return;
    files_scanned++;
    let buf;
    try { buf = fs.readFileSync(filePath); } catch { return; }
    if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) { skipped_binary++; return; }
    const lines = buf.toString("utf8").split(/\\r?\\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const scanLine = line.length > 4096 ? line.slice(0, 4096) : line;
      const hit = re ? re.test(scanLine) : (req.caseSensitive ? line.includes(needle) : line.toLowerCase().includes(needle));
      if (hit) {
        if (matches.length >= maxResults) { truncated = true; return; }
        matches.push({ path: displayPath, line: i + 1, text: line.length > 500 ? line.slice(0, 500) + "…" : line });
      }
    }
  }
  function walk(dirPath, relBase, depth) {
    if (truncated || depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dirPath).sort(); } catch { return; }
    for (const name of entries) {
      if (truncated) return;
      if (name === ".git" && depth > 0) continue;
      const full = path.join(dirPath, name);
      const rel = relBase ? relBase + "/" + name : name;
      let est;
      try { est = fs.lstatSync(full); } catch { continue; }
      if (est.isSymbolicLink()) continue;
      if (est.isDirectory()) {
        if (depth + 1 < maxDepth) walk(full, rel, depth + 1);
      } else if (est.isFile()) {
        scanFile(full, rel);
      }
    }
  }
  const baseDisplay = p.replace(/^\\.\\//, "") === "." ? "" : p.replace(/^\\.\\//, "");
  if (st.isDirectory()) walk(p, baseDisplay, 0);
  else if (st.isFile()) scanFile(p, baseDisplay || p);
  else return { code: ${FS_NOT_FILE} };
  return { code: 0, json: JSON.stringify({ matches, truncated, skipped_binary, files_scanned }) };
}
`.trim();

const FS_BRIDGE_SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');
const rl = require('node:readline').createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = o => process.stdout.write(JSON.stringify(o) + '\\n');
${FS_GREP_FN}
function noSymlink(p) {
  const parts = p.split('/').filter(Boolean);
  let cur = '.';
  for (const seg of parts) {
    if (seg === '.') continue;
    cur = cur === '.' ? seg : cur + '/' + seg;
    let st;
    try { st = fs.lstatSync(cur); } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return 0;
      return ${FS_FAILED};
    }
    if (st.isSymbolicLink()) return ${FS_SYMLINK};
  }
  return 0;
}
function handle(req) {
  const p = req.path;
  const sym = noSymlink(p);
  if (sym) return { code: sym };
  if (req.op === 'list') {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return { code: e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? ${FS_NOT_FOUND} : ${FS_FAILED} }; }
    if (!st.isDirectory()) return { code: ${FS_NOT_DIR} };
    let names;
    try { names = fs.readdirSync(p); } catch { return { code: ${FS_FAILED} }; }
    const chunks = [];
    let total = 0;
    const max = req.maxOutput || ${8 * 1024 * 1024};
    for (const name of names) {
      let s;
      try { s = fs.lstatSync(path.join(p, name)); } catch { return { code: ${FS_FAILED} }; }
      const t = s.isFile() ? 'f' : s.isDirectory() ? 'd' : s.isSymbolicLink() ? 'l' : 'o';
      const buf = Buffer.from(t + '/' + s.size + '/' + name + '\\0');
      total += buf.length;
      if (total > max) return { code: 0, overflow: true };
      chunks.push(buf);
    }
    return { code: 0, stdout: Buffer.concat(chunks).toString('base64') };
  }
  if (req.op === 'read') {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return { code: e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? ${FS_NOT_FOUND} : ${FS_FAILED} }; }
    if (st.isDirectory()) return { code: ${FS_IS_DIR} };
    if (!st.isFile()) return { code: ${FS_NOT_FILE} };
    const size = st.size;
    const off = req.offset || 0;
    const lim = req.limit || 0;
    const want = off < size ? Math.min(lim, size - off) : 0;
    const data = Buffer.alloc(want);
    if (want > 0) {
      let fd;
      try {
        fd = fs.openSync(p, 'r');
        let got = 0;
        while (got < want) {
          const n = fs.readSync(fd, data, got, want - got, off + got);
          if (n <= 0) break;
          got += n;
        }
        const slice = got < want ? data.subarray(0, got) : data;
        return { code: 0, stdout: Buffer.concat([Buffer.from(size + '\\n'), slice]).toString('base64') };
      } catch { return { code: ${FS_FAILED} }; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
    }
    return { code: 0, stdout: Buffer.from(size + '\\n').toString('base64') };
  }
  if (req.op === 'write') {
    let st;
    try { st = fs.lstatSync(p); } catch (e) {
      if (e && e.code === 'ENOTDIR') return { code: ${FS_NOT_DIR} };
      if (e && e.code !== 'ENOENT') return { code: ${FS_FAILED} };
    }
    if (st) {
      if (st.isDirectory()) return { code: ${FS_IS_DIR} };
      if (!st.isFile()) return { code: ${FS_NOT_FILE} };
    }
    const dir = path.dirname(p);
    let dst;
    try { dst = fs.lstatSync(dir); } catch {}
    if (!dst || !dst.isDirectory()) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch { return { code: ${FS_NOT_DIR} }; }
    }
    try { fs.writeFileSync(p, Buffer.from(req.data || '', 'base64')); } catch { return { code: ${FS_FAILED} }; }
    return { code: 0 };
  }
  if (req.op === 'delete') {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return { code: e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? ${FS_NOT_FOUND} : ${FS_FAILED} }; }
    if (st.isDirectory()) {
      let items;
      try { items = fs.readdirSync(p); } catch { return { code: ${FS_FAILED} }; }
      if (items.length > 0) return { code: ${FS_NOT_EMPTY} };
      try { fs.rmdirSync(p); } catch { return { code: ${FS_FAILED} }; }
      return { code: 0 };
    }
    try { fs.unlinkSync(p); } catch { return { code: ${FS_FAILED} }; }
    return { code: 0 };
  }
  if (req.op === 'grep') {
    const res = runGrep(req);
    return res.code === 0 ? { code: 0, stdout: Buffer.from(res.json).toString('base64') } : { code: res.code };
  }
  return { code: ${FS_FAILED} };
}
send({ ready: true });
rl.on('line', line => {
  if (!line) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  send({ id: req.id, ...handle(req) });
});
`.trim();

const bridgeReplySchema = z.object({
  id: z.number().optional(),
  ready: z.literal(true).optional(),
  code: z.number().optional(),
  stdout: z.string().optional(),
  overflow: z.boolean().optional(),
});

// 只有 worker 有 desktop，每个一个，id 为 <名称>.<频道 id>。
export function desktopId(agent: Agent) {
  return `${agent.name}.${agent.channel}`;
}

function isMissingImageError(e: unknown): boolean {
  const stderr = e instanceof Error && 'stderr' in e ? String(e.stderr) : '';
  const msg = e instanceof Error ? e.message : '';
  return /No such image|Unable to find image/i.test(stderr) || /desktop 镜像 .* 未准备/.test(msg);
}

function dockerError(e: unknown) {
  if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return new Error('本机没有可用的 Docker，desktop 无法使用');
  const stderr = e instanceof Error && 'stderr' in e ? String(e.stderr) : '';
  // 原始错误可能带本机路径，只进日志。
  console.error(`docker 调用失败：${stderr.trim().slice(0, 500) || (e instanceof Error ? e.message : typeof e)}`);
  if (/No such image|Unable to find image/.test(stderr)) return new Error(`desktop 镜像 ${DESKTOP_IMAGE} 未准备，请管理员运行 pnpm desktop-image`);
  return new Error('Docker 无法管理 desktop，请确认 Docker 已运行');
}

// instance 区分 daemon 实例（main.ts 传状态目录）：只认带本实例标签的容器。
function containers({ instance, docker = resolveDockerBinary() }: { instance: string; docker?: string }) {
  const env = dockerClientEnv();
  const tag = instanceTag(instance);
  const nameOf = (id: string) => `octopus-desktop-${tag}-${id}`;

  async function probe(args: string[], options?: { signal?: AbortSignal; timeout?: number }): Promise<{ ok: true; stdout: string } | { ok: false; error: unknown }> {
    if (options?.signal?.aborted) {
      throw Object.assign(new Error('操作已取消'), { code: 'ABORT_ERR' });
    }
    try {
      const { stdout } = await run(docker, args, {
        env,
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.timeout !== undefined ? { timeout: options.timeout, killSignal: 'SIGKILL' as const } : {}),
      });
      return { ok: true, stdout };
    } catch (e) {
      if (options?.signal?.aborted || (e instanceof Error && 'code' in e && e.code === 'ABORT_ERR')) {
        throw Object.assign(new Error('操作已取消'), { code: 'ABORT_ERR' });
      }
      return { ok: false, error: e };
    }
  }

  async function cli(args: string[], options?: { signal?: AbortSignal; timeout?: number }) {
    const result = await probe(args, options);
    if (!result.ok) throw dockerError(result.error);
    return result.stdout;
  }

  async function list() {
    const out = await cli(['ps', '-a', '--no-trunc', '--filter', `label=${LABEL}=${tag}`, '--format', `{{.Label "${LABEL}.id"}}\t{{.ID}}\t{{.State}}\t{{.Label "${LABEL}.database"}}`]);
    return out.split('\n').filter(Boolean).map(line => {
      const [id, container_id, status, database] = line.split('\t');
      const [name, channel] = id.includes('.') ? id.split('.') : [undefined, id];
      return { id, name: nameOf(id), container_id, status, channel, owner: name === undefined ? null : agentAddress(name, channel), database };
    });
  }

  return { docker, env, tag, nameOf, cli, probe, list };
}

function workspaces(
  instance: string,
  database: string,
  cli: ReturnType<typeof containers>['cli'],
  probe: ReturnType<typeof containers>['probe'],
) {
  const volume = workspacesVolume(instance, database);
  const labels = ['octopus.managed=true', 'octopus.kind=workspaces', `octopus.instance=${database}`];
  let volumeOwned = false;
  const prepared = new Set<string>();
  const preparedShared = new Set<string>();
  async function owned(options?: { signal?: AbortSignal; timeout?: number }) {
    if (volumeOwned) return true;
    const names = (await cli(['volume', 'ls', '--filter', `name=${volume}`, '--format', '{{.Name}}'], options)).split('\n');
    if (!names.includes(volume)) return false;
    const owned = (await cli(['volume', 'ls', ...labels.flatMap(label => ['--filter', `label=${label}`]), '--format', '{{.Name}}'], options)).split('\n');
    if (!owned.includes(volume)) throw new Error('工作区卷不属于当前数据库');
    volumeOwned = true;
    return true;
  }
  async function ensureVolume(options?: { signal?: AbortSignal; timeout?: number }) {
    const callOptions = { signal: options?.signal, timeout: options?.timeout ?? 30_000 };
    if (!await owned(callOptions)) {
      await cli(['volume', 'create', ...labels.flatMap(label => ['--label', label]), volume], callOptions);
      if (!await owned(callOptions)) throw new Error('工作区卷创建失败');
    }
  }
  const rootMount = `type=volume,source=${volume},target=/workspaces,volume-nocopy`;
  function modify(script: string, ...args: string[]) {
    return cli(['run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--user', '0:0',
      '--cap-drop', 'ALL', '--cap-add', 'CHOWN', '--cap-add', 'DAC_OVERRIDE', '--security-opt', 'no-new-privileges',
      '--mount', rootMount, DESKTOP_IMAGE, 'sh', '-ec', script, 'sh', ...args]);
  }
  function cleanupArgs(image: string, script: string, key: string) {
    return ['run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--user', '0:0',
      '--cap-drop', 'ALL', '--cap-add', 'DAC_OVERRIDE', '--security-opt', 'no-new-privileges',
      '--mount', rootMount, '--entrypoint', 'sh', image, '-ec', script, 'sh', key];
  }
  async function removeVolumePaths(script: string, key: string) {
    if (!await owned()) return;
    const primary = await probe(cleanupArgs(DESKTOP_IMAGE, script, key));
    if (primary.ok) return;
    if (!isMissingImageError(primary.error)) throw dockerError(primary.error);

    for (const image of WORKSPACE_CLEANUP_FALLBACK_IMAGES) {
      const hasImage = await probe(['image', 'inspect', image], { timeout: 5_000 });
      if (!hasImage.ok) continue;
      const fallback = await probe(cleanupArgs(image, script, key));
      if (fallback.ok) return;
      if (!isMissingImageError(fallback.error)) throw dockerError(fallback.error);
    }
    throw dockerError(primary.error);
  }
  return {
    ensureVolume,
    async matches(containerId: string, id: string, project?: string) {
      const format = `{{json (index .Config.Labels "${WORKSPACE_MOUNT_LABEL}")}}\t{{json .Mounts}}\t{{json .HostConfig.Mounts}}\t{{json (index .Config.Labels "${SHARED_MOUNT_LABEL}")}}`;
      const out = await cli(['container', 'inspect', '--format', format, containerId]);
      const [label, mounted, configured, sharedLabel] = workspaceMountInfo.parse(out.trimEnd().split('\t').map(value => JSON.parse(value)));
      const wsOk = label === DESKTOP_WORKSPACE
        && Boolean(mounted?.some(m => m.Type === 'volume' && m.Name === volume && m.Destination === DESKTOP_WORKSPACE && m.RW))
        && Boolean(configured?.some(m => m.Type === 'volume' && m.Source === volume && m.Target === DESKTOP_WORKSPACE
          && m.VolumeOptions?.Subpath === workspaceKey(database, id)));
      if (!wsOk) return false;
      if (project !== undefined) {
        const expectedSubpath = `.shared/${projectSharedKey(database, project)}`;
        const sharedOk = sharedLabel === DESKTOP_SHARED
          && Boolean(mounted?.some(m => m.Type === 'volume' && m.Name === volume && m.Destination === DESKTOP_SHARED && !m.RW))
          && Boolean(configured?.some(m => m.Type === 'volume' && m.Source === volume && m.Target === DESKTOP_SHARED
            && m.ReadOnly === true && m.VolumeOptions?.Subpath === expectedSubpath));
        if (!sharedOk) return false;
      }
      return true;
    },
    async ensure(id: string, project?: string) {
      const key = workspaceKey(database, id);
      const sharedKey = project ? projectSharedKey(database, project) : undefined;
      const needWs = !prepared.has(id);
      const needShared = Boolean(project && !preparedShared.has(project));
      if (!needWs && !needShared) return { key, sharedKey };
      await ensureVolume();
      await modify(`ensure_dirs() {
  mode=$1; shift
  for dir in "$@"; do
    if mkdir -m "$mode" -- "$dir" 2>/dev/null; then chown 1000:1000 -- "$dir"; fi
    [ ! -L "$dir" ] && [ "$(stat -c '%u:%g:%a' -- "$dir")" = "1000:1000:$mode" ]
  done
}
[ -z "$1" ] || ensure_dirs 700 /workspaces/.git-data "/workspaces/.git-data/$1" "/workspaces/$1"
[ -z "$2" ] || ensure_dirs 755 /workspaces/.shared "/workspaces/.shared/$2"`, needWs ? key : '', needShared && sharedKey ? sharedKey : '');
      if (needWs) prepared.add(id);
      if (needShared && project) preparedShared.add(project);
      return { key, sharedKey };
    },
    mount(key: string) {
      return `type=volume,source=${volume},target=${DESKTOP_WORKSPACE},volume-nocopy,volume-subpath=${key}`;
    },
    sharedMount(key: string) {
      return `type=volume,source=${volume},target=${DESKTOP_SHARED},readonly,volume-nocopy,volume-subpath=.shared/${key}`;
    },
    forget(id: string) {
      prepared.delete(id);
    },
    async remove(id: string) {
      prepared.delete(id);
      await removeVolumePaths(WORKSPACE_REMOVE_SCRIPT, workspaceKey(database, id));
    },
    async removeShared(project: string) {
      preparedShared.delete(project);
      await removeVolumePaths(SHARED_REMOVE_SCRIPT, projectSharedKey(database, project));
    },
  };
}

async function removeDesktopAndWorkspace(docker: ReturnType<typeof containers>, instance: string, id: string, database?: string) {
  const found = (await docker.list()).find(d => d.id === id);
  const owned = found && (database === undefined || found.database === database) ? found : undefined;
  if (owned?.status === 'running') await docker.cli(['stop', owned.name]);
  const owner = database ?? owned?.database;
  if (owner) await workspaces(instance, owner, docker.cli, docker.probe).remove(id);
  if (owned) await docker.cli(['rm', '-f', owned.name]);
  return owned !== undefined;
}

// pnpm admin desktop-rm 用：不打开库，别的库留下的 desktop 也能删。
export function removeDesktop(options: { instance: string; docker?: string }, id: string) {
  return removeDesktopAndWorkspace(containers(options), options.instance, id);
}

// database 是当前库的实例 id：一个 desktop 只属于创建它的库。
export function createDesktops({ instance, database, docker: dockerPath, fsBridgeIdleMs = FS_BRIDGE_IDLE_MS }: {
  instance: string; database: string; docker?: string; fsBridgeIdleMs?: number;
}) {
  const dockerOps = containers({ instance, docker: dockerPath });
  const { docker, env, tag, nameOf, cli, list: listAll } = dockerOps;
  const workspace = workspaces(instance, database, cli, dockerOps.probe);
  const preparing = new Map<string, Promise<{ key: string; sharedKey?: string }>>();
  let prepareQueue: Promise<unknown> = Promise.resolve();
  function ensureWorkspace(id: string, project?: string) {
    const cacheKey = project ? `${id}\0${project}` : id;
    const pending = preparing.get(cacheKey);
    if (pending) return pending;
    const task = prepareQueue.then(() => workspace.ensure(id, project)).finally(() => preparing.delete(cacheKey));
    prepareQueue = task.catch(() => {});
    preparing.set(cacheKey, task);
    return task;
  }
  const ensuring = new Map<string, Promise<Desktop>>();
  const runningCache = new Map<string, Desktop>();

  interface PendingFs { resolve(value: DesktopFsResult): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }
  interface FsBridge {
    readonly dead: boolean;
    call(req: DesktopFsRequest, timeoutMs: number): Promise<DesktopFsResult>;
    close(): void;
  }
  const fsBridges = new Map<string, FsBridge>();

  function invalidate(id: string) {
    runningCache.delete(id);
    fsBridges.get(id)?.close();
    fsBridges.delete(id);
  }

  function createFsBridge(desktop: Desktop): FsBridge {
    const child = spawn(docker, ['exec', '-i', desktop.name, 'node', '-e', FS_BRIDGE_SCRIPT], { env, stdio: 'pipe' });
    const pending = new Map<number, PendingFs>();
    let next = 1;
    let ready = false;
    let dead = false;
    let buffer = '';
    let stderr = '';
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const clearIdle = () => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };
    const armIdle = () => {
      clearIdle();
      if (dead || pending.size > 0 || fsBridgeIdleMs <= 0) return;
      idleTimer = setTimeout(() => drop('desktop fs 桥空闲关闭'), fsBridgeIdleMs);
      idleTimer.unref();
    };
    const drop = (reason: string) => {
      const containerGone = CONTAINER_GONE.test(stderr);
      const beforeReady = !ready;
      if (!dead) {
        dead = true;
        clearIdle();
        if (fsBridges.get(desktop.id) === bridge) fsBridges.delete(desktop.id);
        if (containerGone) runningCache.delete(desktop.id);
        child.stdin.destroy();
        child.kill('SIGKILL');
      }
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.reject(new DesktopBridgeError(reason, { beforeReady, containerGone }));
      }
      pending.clear();
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let parsed: z.output<typeof bridgeReplySchema> | undefined;
        try {
          parsed = bridgeReplySchema.safeParse(JSON.parse(line)).data;
        } catch {
          continue;
        }
        if (!parsed) continue;
        if (parsed.ready) {
          ready = true;
          armIdle();
          continue;
        }
        const id = parsed.id;
        const item = id === undefined ? undefined : pending.get(id);
        if (!item || id === undefined || parsed.code === undefined) continue;
        pending.delete(id);
        clearTimeout(item.timer);
        item.resolve({
          code: parsed.code,
          stdout: parsed.stdout ? Buffer.from(parsed.stdout, 'base64') : Buffer.alloc(0),
          overflow: Boolean(parsed.overflow),
        });
        armIdle();
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 2048) stderr += chunk;
    });
    child.stdin.on('error', () => drop('desktop fs 桥连接中断'));
    child.once('error', () => drop('desktop fs 桥启动失败'));
    child.once('close', () => drop('desktop fs 桥已退出'));

    const bridge: FsBridge = {
      get dead() { return dead; },
      call(req: DesktopFsRequest, timeoutMs: number) {
        if (dead) return Promise.reject(new DesktopBridgeError('desktop fs 桥已关闭', { beforeReady: !ready, containerGone: CONTAINER_GONE.test(stderr) }));
        clearIdle();
        const id = next++;
        return new Promise<DesktopFsResult>((resolvePromise, reject) => {
          const timer = setTimeout(() => drop('desktop fs 桥调用超时'), timeoutMs);
          pending.set(id, { resolve: resolvePromise, reject, timer });
          child.stdin.write(`${JSON.stringify({ id, ...req })}\n`);
        });
      },
      close: () => drop('desktop fs 桥已关闭'),
    };
    return bridge;
  }

  async function existing(id: string, project?: string) {
    const found = (await listAll()).find(d => d.id === id);
    if (found) {
      // 换库或删库重建后频道 id 可能复用，旧 desktop 里是别的项目的文件。谁也不能替管理员决定删掉它。
      if (found.database !== database) throw new Error(`desktop ${id} 属于另一个数据库，不能复用，请管理员确认后运行 pnpm admin desktop-rm ${id}`);
      if (!await workspace.matches(found.container_id, id, project)) {
        throw new CmdError('EXECUTION_FAILED', `desktop ${id} 的工作区挂载不符，请管理员先导出所需文件，再回收并重建`);
      }
    }
    return found;
  }

  async function bring(id: string, project: string): Promise<Desktop> {
    const name = nameOf(id);
    const found = await existing(id, project);
    if (found) {
      if (found.status !== 'running') await cli(['start', name]);
      const desktop = { id, name, container_id: found.container_id };
      runningCache.set(id, desktop);
      return desktop;
    }
    const { key, sharedKey } = await ensureWorkspace(id, project);
    // --init 回收后台进程退出后留下的僵尸进程。没有 --rm：Docker 或机器重启后容器和文件都还在，下次用到时再启动。
    const out = await cli([
      'run', '-d', '--init', '--pull', 'never', '--name', name, '--label', `${LABEL}=${tag}`, '--label', `${LABEL}.id=${id}`, '--label', `${LABEL}.database=${database}`,
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '512', '--memory', '2g', '--cpus', '2',
      // 和 Agent 容器一样经这个名字访问宿主（第 8.2 节“地址”），Linux 上没有它就解析不到。
      '--add-host', 'host.docker.internal:host-gateway',
      '--label', `${WORKSPACE_MOUNT_LABEL}=${DESKTOP_WORKSPACE}`, '--mount', workspace.mount(key),
      ...(sharedKey ? ['--label', `${SHARED_MOUNT_LABEL}=${DESKTOP_SHARED}`, '--mount', workspace.sharedMount(sharedKey)] : []),
      DESKTOP_IMAGE, 'sleep', 'infinity',
    ]);
    const desktop = { id, name, container_id: out.trim() };
    runningCache.set(id, desktop);
    return desktop;
  }

  // 调用者的 desktop：命中运行中缓存时直接返回，没有就创建，停了就启动。并发的调用共用同一次创建。
  function ensure(agent: Agent) {
    const id = desktopId(agent);
    const cached = runningCache.get(id);
    if (cached) return Promise.resolve(cached);
    const pending = ensuring.get(id);
    if (pending) return pending;
    const task = bring(id, agent.project).finally(() => ensuring.delete(id));
    ensuring.set(id, task);
    return task;
  }

  function execIn(desktop: Desktop, script: string, args: string[], runEnv?: string): ChildProcessWithoutNullStreams {
    const child = spawn(docker, ['exec', '-i', ...(runEnv ? ['-e', runEnv] : []), desktop.name, 'sh', '-c', script, 'sh', ...args], { env, stdio: 'pipe' });
    let errHead = '';
    child.stderr.on('data', (chunk: Buffer) => {
      if (errHead.length < 512) errHead += chunk.toString('utf8');
    });
    child.once('close', code => {
      if (code !== 0 && CONTAINER_GONE.test(errHead)) invalidate(desktop.id);
    });
    return child;
  }

  return {
    ensure,
    invalidate,
    async ensureWorkerWorkspace(agent: Agent) {
      if (agent.role !== 'worker') throw new CmdError('FORBIDDEN', '此连接器需要 worker 工作区');
      const id = desktopId(agent);
      if (!runningCache.has(id)) await existing(id, agent.project);
      return (await ensureWorkspace(id, agent.project)).key;
    },
    async remove(id: string) {
      invalidate(id);
      await ensuring.get(id)?.catch(() => undefined);
      for (const [k, p] of preparing) if (k === id || k.startsWith(`${id}\0`)) await p.catch(() => undefined);
      invalidate(id);
      workspace.forget(id);
      const removed = await removeDesktopAndWorkspace(dockerOps, instance, id, database);
      invalidate(id);
      workspace.forget(id);
      return removed;
    },
    async removeWorkspace(id: string) {
      invalidate(id);
      await ensuring.get(id)?.catch(() => undefined);
      for (const [k, p] of preparing) if (k === id || k.startsWith(`${id}\0`)) await p.catch(() => undefined);
      invalidate(id);
      await workspace.remove(id);
    },
    async removeProjectShared(project: string) {
      for (const [k, p] of preparing) if (k.endsWith(`\0${project}`)) await p.catch(() => undefined);
      await workspace.removeShared(project);
    },
    async restart(id: string): Promise<Desktop> {
      invalidate(id);
      await ensuring.get(id)?.catch(() => undefined);
      invalidate(id);
      const found = (await listAll()).find(d => d.id === id && d.database === database);
      if (!found) throw new CmdError('INVALID_ARGUMENTS', `工作台不存在：${id}`);
      await cli(['restart', found.name]);
      return { id, name: found.name, container_id: found.container_id };
    },
    async health(id: string): Promise<{ id: string; status: string; healthy: boolean }> {
      const found = (await listAll()).find(d => d.id === id && d.database === database);
      if (!found) {
        invalidate(id);
        return { id, status: 'missing', healthy: false };
      }
      if (found.status !== 'running') {
        invalidate(id);
        return { id, status: found.status, healthy: false };
      }
      try {
        await run(docker, ['exec', found.name, 'true'], { env, timeout: HEALTH_TIMEOUT_MS, killSignal: 'SIGKILL' });
        return { id, status: 'running', healthy: true };
      } catch {
        invalidate(id);
        return { id, status: 'unhealthy', healthy: false };
      }
    },
    close() {
      for (const bridge of [...fsBridges.values()]) bridge.close();
      fsBridges.clear();
    },
    ensureWorkspacesVolume: (options?: { signal?: AbortSignal; timeout?: number }) => workspace.ensureVolume(options),
    // 只列本库的 desktop：别的库留下的不归当前的项目。顺便校正运行中缓存。
    async list() {
      const own = (await listAll()).filter(d => d.database === database);
      const live = new Map(own.map(d => [d.id, d]));
      for (const [id, cached] of [...runningCache]) {
        const current = live.get(id);
        if (!current || current.status !== 'running' || current.container_id !== cached.container_id) invalidate(id);
      }
      return own;
    },

    // 在 desktop 里运行一段 sh 脚本。要执行的命令由调用方经 stdin 传，不出现在本机的进程参数里；runEnv 形如 名称=值。
    exec: execIn,

    // 常驻 stdio NDJSON 桥：为运行中的 desktop 复用单条 docker exec -i 处理 fs 请求，空闲自动关闭。
    fsCall(desktop: Desktop, req: DesktopFsRequest, timeoutMs = READ_TIMEOUT_MS) {
      let bridge = fsBridges.get(desktop.id);
      if (!bridge || bridge.dead) {
        bridge = createFsBridge(desktop);
        fsBridges.set(desktop.id, bridge);
      }
      return bridge.call(req, timeoutMs);
    },

    // 从调用者的 desktop 取文件：只接受普通文件，路径上不能有符号链接。相对路径从 desktop 的主目录算起。
    // beforeRead 在 desktop 就绪之后、读文件之前运行，抛错就不读。
    async readFile(agent: Agent, path: string, maxBytes: number, beforeRead?: () => void) {
      const id = desktopId(agent);
      for (let attempt = 0; attempt < 2; attempt++) {
        const fromCache = runningCache.has(id);
        const { name } = await ensure(agent);
        beforeRead?.();
        try {
          // maxBuffer 兜住 stat 之后文件变大和 /proc 这类大小不准的文件。
          const { stdout } = await run(docker, ['exec', name, 'sh', '-c', READ_FILE, 'sh', path, String(maxBytes)], { env, encoding: 'buffer', maxBuffer: maxBytes, timeout: READ_TIMEOUT_MS, killSignal: 'SIGKILL' });
          return stdout;
        } catch (e) {
          const code = e instanceof Error && 'code' in e ? e.code : undefined;
          if (code === NOT_FOUND) throw new CmdError('INVALID_ARGUMENTS', `文件不存在或不是普通文件：${path}`);
          if (code === SYMLINK) throw new CmdError('INVALID_ARGUMENTS', `路径上有符号链接，不能保存：${path}`);
          if (code === TOO_LARGE || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new CmdError('INVALID_ARGUMENTS', `文件不能超过 ${maxBytes / 1024} KiB：${path}`);
          const stderr = e instanceof Error && 'stderr' in e ? String(e.stderr) : '';
          if (CONTAINER_GONE.test(stderr)) {
            invalidate(id);
            if (fromCache && attempt === 0) continue;
          }
          throw dockerError(e);
        }
      }
      throw new Error('Docker 无法管理 desktop，请确认 Docker 已运行');
    },
  };
}

export type Desktops = ReturnType<typeof createDesktops>;
