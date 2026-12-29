import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Agent } from './address.ts';
import { createJsonRpc } from './jsonrpc-stdio.ts';
import type { HostRuntime } from './runtime.ts';
import { ensurePrivateDir, writePrivate } from './state.ts';

export const VERSION_TIMEOUT_MS = 5_000;
export const PROBE_TIMEOUT_MS = 8_000;
export const AGY_PROBE_TIMEOUT_MS = 20_000;
export const CODEX_MODELS_TIMEOUT_MS = 8_000;
export const CODEX_FEATURES_TIMEOUT_MS = 3_000;
const CODEX_CAPABILITIES_RPC_TIMEOUT_MS = 1_500;

export type HostProbeError = 'probe_timeout' | 'probe_failed';
export type HostProbeModelsOrigin = 'rpc' | 'cache' | 'static';

export interface DetectedHostCapabilities {
  web_search?: boolean;
  image_generation?: boolean;
}

export interface HostCliOptions {
  path?: string;
  home?: string;
  codexHome?: string;
  fallbackDirs?: readonly string[];
  run?: (bin: string, args: string[], timeout: number) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean }>;
  probeCodexModels?: (bin: string, opts: { timeout: number; codexHome?: string }) => Promise<string[] | null>;
  probeCodexCapabilities?: (bin: string, opts: { timeout: number; codexHome?: string }) => Promise<DetectedHostCapabilities | null>;
  trigger?: 'startup' | 'manual';
}

export interface HostCliProbe {
  cli_path: string | null;
  cli_version: string | null;
  status: 'unchecked' | 'not_installed' | 'login_required' | 'available' | 'unavailable';
  models?: string[];
  models_origin?: HostProbeModelsOrigin;
  capabilities?: DetectedHostCapabilities;
  error?: HostProbeError | null;
  skippedRemote?: boolean;
}

export function resolveHostBinary(name: HostRuntime, {
  path = process.env.PATH ?? '', home = homedir(), fallbackDirs = ['/opt/homebrew/bin', '/usr/local/bin', resolve(home, '.local/bin')],
}: HostCliOptions = {}) {
  for (const dir of [...path.split(delimiter), ...fallbackDirs]) {
    if (!dir) continue;
    const bin = resolve(dir, name);
    try {
      accessSync(bin, constants.X_OK);
      if (statSync(bin).isFile()) return bin;
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || !['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM', 'ELOOP'].includes(String(error.code))) throw error;
    }
  }
  return null;
}

const runCommand: NonNullable<HostCliOptions['run']> = (bin, args, timeout) => new Promise(resolve => {
  const child = execFile(bin, args, { timeout, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
    const timedOut = Boolean(error?.killed) && error?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    resolve({ code: error ? typeof error.code === 'number' ? error.code : null : 0, stdout, stderr, timedOut });
  });
  child.stdin?.end();
});

const authArgs = { claude: ['auth', 'status'], codex: ['login', 'status'], agy: ['models'] };

function agyModels(stdout: string) {
  return [...new Set(stripVTControlCharacters(stdout).split('\n').map(line => line.trim().split('\t')[0].trim())
    .filter(id => /^(?:[a-z0-9]+-)+[a-z0-9][a-z0-9._-]{0,79}$/i.test(id) && !/^(?:sk|ghp|xox[baprs]|ya29)-/i.test(id)))];
}

function isSafeModelId(id: string): boolean {
  return id.length > 0 && id.length <= 120 && !/[\x00-\x1f\x7f\s]/.test(id) && !/^(?:sk|ghp|xox[baprs]|ya29)-/i.test(id);
}

function resolveCodexHome(opts: HostCliOptions): string {
  if (opts.codexHome) return opts.codexHome;
  if (opts.home) return resolve(opts.home, '.codex');
  return process.env.CODEX_HOME || resolve(homedir(), '.codex');
}

function parseCodexModelListResult(raw: unknown): { models: string[]; nextCursor: string | null } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { models: [], nextCursor: null };
  const obj = raw as Record<string, unknown>;
  const items = Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : [];
  const models: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (entry.hidden === true || entry.visibility === 'hide') continue;
    const rawId = typeof entry.model === 'string' ? entry.model
      : typeof entry.id === 'string' ? entry.id
      : typeof entry.slug === 'string' ? entry.slug
      : '';
    const id = rawId.trim();
    if (!isSafeModelId(id) || seen.has(id)) continue;
    seen.add(id);
    models.push(id);
  }
  const nextCursor = typeof obj.nextCursor === 'string' && obj.nextCursor.trim() ? obj.nextCursor.trim() : null;
  return { models, nextCursor };
}

export function readCodexModelsCache(codexHome: string): string[] | null {
  let text: string;
  try {
    text = readFileSync(resolve(codexHome, 'models_cache.json'), 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rawModels = (parsed as Record<string, unknown>).models;
  if (!Array.isArray(rawModels)) return null;
  const entries: Array<{ id: string; priority: number; index: number }> = [];
  for (let index = 0; index < rawModels.length; index++) {
    const item = rawModels[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (entry.hidden === true || entry.visibility === 'hide') continue;
    if (typeof entry.visibility === 'string' && entry.visibility !== 'list') continue;
    const rawId = typeof entry.slug === 'string' ? entry.slug
      : typeof entry.model === 'string' ? entry.model
      : typeof entry.id === 'string' ? entry.id
      : '';
    const id = rawId.trim();
    if (!isSafeModelId(id)) continue;
    const priority = typeof entry.priority === 'number' && Number.isFinite(entry.priority)
      ? entry.priority
      : Number.POSITIVE_INFINITY;
    entries.push({ id, priority, index });
  }
  entries.sort((a, b) => a.priority - b.priority || a.index - b.index);
  const seen = new Set<string>();
  const models: string[] = [];
  for (const { id } of entries) {
    if (seen.has(id)) continue;
    seen.add(id);
    models.push(id);
  }
  return models.length ? models : null;
}

export function parseCodexFeaturesCapabilities(stdout: string): DetectedHostCapabilities | null {
  const out: DetectedHostCapabilities = {};
  for (const rawLine of stripVTControlCharacters(stdout).split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([a-z0-9_]+)\s+.*\b(true|false)\s*$/i);
    if (!match) continue;
    const name = match[1].toLowerCase();
    const enabled = match[2].toLowerCase() === 'true';
    if (name === 'image_generation') out.image_generation = enabled;
    else if (name === 'web_search') out.web_search = enabled;
  }
  return Object.keys(out).length ? out : null;
}

function parseCodexProviderCapabilities(raw: unknown): DetectedHostCapabilities | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: DetectedHostCapabilities = {};
  const webSearch = typeof obj.webSearch === 'boolean' ? obj.webSearch
    : typeof obj.web_search === 'boolean' ? obj.web_search : undefined;
  const imageGen = typeof obj.imageGeneration === 'boolean' ? obj.imageGeneration
    : typeof obj.image_generation === 'boolean' ? obj.image_generation : undefined;
  if (webSearch !== undefined) out.web_search = webSearch;
  if (imageGen !== undefined) out.image_generation = imageGen;
  return Object.keys(out).length ? out : null;
}

async function probeCodexViaAppServer(
  bin: string,
  { timeout = CODEX_MODELS_TIMEOUT_MS, codexHome, includeCapabilities = false }: { timeout?: number; codexHome?: string; includeCapabilities?: boolean } = {},
): Promise<{ models: string[] | null; capabilities: DetectedHostCapabilities | null }> {
  const env = codexHome ? { ...process.env, CODEX_HOME: codexHome } : process.env;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(bin, ['app-server', '--listen', 'stdio://'], { stdio: ['pipe', 'pipe', 'ignore'], env });
  } catch {
    return { models: null, capabilities: null };
  }
  const stdin = child.stdin;
  const stdout = child.stdout;
  if (!stdin || !stdout) {
    try { child.kill('SIGKILL'); } catch {}
    return { models: null, capabilities: null };
  }
  const rpc = createJsonRpc({ stdin, stdout }, { jsonrpcField: false });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout).unref();
  child.on('error', () => {
    ac.abort();
    rpc.close();
  });
  try {
    await rpc.request('initialize', { clientInfo: { name: 'octopus', version: '0.1.0' }, capabilities: { experimentalApi: true } }, ac.signal);
    rpc.notify('initialized', {});
    const seen = new Set<string>();
    const models: string[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const params = cursor ? { limit: 100, cursor } : { limit: 100 };
      const result = await rpc.request<unknown>('model/list', params, ac.signal);
      const parsed = parseCodexModelListResult(result);
      for (const id of parsed.models) {
        if (seen.has(id)) continue;
        seen.add(id);
        models.push(id);
      }
      if (!parsed.nextCursor || seenCursors.has(parsed.nextCursor)) break;
      seenCursors.add(parsed.nextCursor);
      cursor = parsed.nextCursor;
    }
    let capabilities: DetectedHostCapabilities | null = null;
    if (includeCapabilities) {
      const capSignal = AbortSignal.any([ac.signal, AbortSignal.timeout(Math.min(timeout, CODEX_CAPABILITIES_RPC_TIMEOUT_MS))]);
      capabilities = await rpc.request<unknown>('modelProvider/capabilities/read', {}, capSignal)
        .then(parseCodexProviderCapabilities, () => null);
    }
    return { models: models.length ? models : null, capabilities };
  } catch {
    return { models: null, capabilities: null };
  } finally {
    clearTimeout(timer);
    rpc.close();
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGTERM'); } catch {}
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, 200).unref();
      child.once('exit', () => clearTimeout(killTimer));
    }
  }
}

export async function probeCodexModelsViaAppServer(
  bin: string,
  { timeout = CODEX_MODELS_TIMEOUT_MS, codexHome }: { timeout?: number; codexHome?: string } = {},
): Promise<string[] | null> {
  const result = await probeCodexViaAppServer(bin, { timeout, codexHome, includeCapabilities: false });
  return result.models;
}

export async function probeHostCli(runtime: HostRuntime, opts: HostCliOptions = {}): Promise<HostCliProbe> {
  const cli_path = resolveHostBinary(runtime, opts);
  if (!cli_path) return { cli_path, cli_version: null, status: 'not_installed' };
  const run = opts.run ?? runCommand;
  const invoke = (args: string[], timeout: number) => run(cli_path, args, timeout).catch(() => ({ code: null, stdout: '', stderr: '', timedOut: false }));
  const version = await invoke(['--version'], VERSION_TIMEOUT_MS);
  const cli_version = version.code === 0
    ? `${version.stdout}\n${version.stderr}`.match(/(?:^|\s)v?(\d{1,6}\.\d{1,6}\.\d{1,6})(?=\s|$|[-+])/m)?.[1] ?? null
    : null;
  const info = { cli_path, cli_version };
  if (runtime === 'agy' && opts.trigger === 'startup') {
    return { ...info, status: 'unchecked', skippedRemote: true };
  }
  const result = await invoke(authArgs[runtime], runtime === 'agy' ? AGY_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS);
  if (result.code === null) {
    return { ...info, status: 'unavailable', error: result.timedOut ? 'probe_timeout' : 'probe_failed' };
  }
  if (runtime === 'claude') {
    try {
      const auth: unknown = JSON.parse(result.stdout);
      if (auth && typeof auth === 'object' && 'loggedIn' in auth && typeof auth.loggedIn === 'boolean') {
        return auth.loggedIn
          ? { ...info, status: 'available', capabilities: { web_search: true } }
          : { ...info, status: 'login_required' };
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  if (result.code === 0) {
    if (runtime === 'agy') {
      const models = agyModels(result.stdout);
      return { ...info, status: 'available', models, ...(models.length ? { models_origin: 'rpc' } : {}) };
    }
    if (runtime === 'codex') {
      const codexHome = resolveCodexHome(opts);
      const explicitCodexHome = opts.codexHome ?? (opts.home ? codexHome : process.env.CODEX_HOME || undefined);
      let rpcModels: string[] | null = null;
      let capabilities: DetectedHostCapabilities | null = null;
      if (opts.trigger !== 'startup') {
        if (opts.probeCodexModels) {
          rpcModels = await opts.probeCodexModels(cli_path, { timeout: CODEX_MODELS_TIMEOUT_MS, codexHome: explicitCodexHome }).catch(() => null);
          if (opts.probeCodexCapabilities) {
            capabilities = await opts.probeCodexCapabilities(cli_path, { timeout: CODEX_MODELS_TIMEOUT_MS, codexHome: explicitCodexHome }).catch(() => null);
          }
        } else if (opts.probeCodexCapabilities) {
          capabilities = await opts.probeCodexCapabilities(cli_path, { timeout: CODEX_MODELS_TIMEOUT_MS, codexHome: explicitCodexHome }).catch(() => null);
        } else if (!opts.run) {
          const probed = await probeCodexViaAppServer(cli_path, { timeout: CODEX_MODELS_TIMEOUT_MS, codexHome: explicitCodexHome, includeCapabilities: true });
          rpcModels = probed.models;
          capabilities = probed.capabilities;
        }
      }
      if (capabilities?.image_generation === undefined) {
        const featuresResult = await invoke(['features', 'list'], CODEX_FEATURES_TIMEOUT_MS);
        if (featuresResult.code === 0) {
          const featureCaps = parseCodexFeaturesCapabilities(featuresResult.stdout);
          if (featureCaps) {
            capabilities = { ...featureCaps, ...(capabilities ?? {}) };
          }
        }
      }
      const capsField = capabilities && Object.keys(capabilities).length ? { capabilities } : {};
      if (rpcModels?.length) {
        return { ...info, status: 'available', models: rpcModels, models_origin: 'rpc', ...capsField };
      }
      const cached = readCodexModelsCache(codexHome);
      if (cached?.length) {
        return { ...info, status: 'available', models: cached, models_origin: 'cache', ...capsField };
      }
      return { ...info, status: 'available', models_origin: 'static', ...capsField };
    }
    return runtime === 'claude'
      ? { ...info, status: 'available', capabilities: { web_search: true } }
      : { ...info, status: 'available' };
  }
  const needsLogin = /not logged in|not authenticated|unauthenticated|login required|authentication required|(?:please|must|need to) (?:log[ -]?in|sign[ -]?in|authenticate)|(?:^|\D)401(?:\D|$)/i;
  const status = runtime !== 'agy' || needsLogin.test(`${result.stdout}\n${result.stderr}`) ? 'login_required' : 'unavailable';
  return status === 'unavailable' ? { ...info, status, error: 'probe_failed' } : { ...info, status };
}

export const isolatedWorkDir = (stateDir: string, key: string) =>
  resolve(stateDir, 'host-cli-work', createHash('sha256').update(key).digest('hex'));

export function ensureIsolatedWorkDir(stateDir: string, key: string) {
  const dir = isolatedWorkDir(stateDir, key);
  ensurePrivateDir(dir);
  return dir;
}

export const agentId = ({ name, channel }: Pick<Agent, 'name' | 'channel'>) => `${name}.${channel}`;


async function processIdentity(pid: number) {
  const result = await new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile('/bin/ps', ['-ww', '-o', 'pgid=,stat=,lstart=,command=', '-p', String(pid)], {
      env: { LC_ALL: 'C', TZ: 'UTC' },
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') reject(error);
      else resolve({ status: error && typeof error.code === 'number' ? error.code : 0, stdout, stderr });
    });
  });
  if (result.status === 1 && !result.stdout.trim() && !result.stderr.trim()) return undefined;
  const row = result.stdout.trim().match(/^(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+)$/s);
  if (result.status !== 0 || !row) throw new Error('无法读取宿主机 CLI 进程身份');
  return { pgid: Number(row[1]), zombie: row[2].startsWith('Z'), startedAt: row[3], commandHint: createHash('sha256').update(row[4]).digest('hex') };
}

export function signalGroup(pid: number | undefined, signal: NodeJS.Signals) {
  if (!pid) return false;
  try {
    return process.kill(-pid, signal);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

export function hostTurnRegistry(stateDir: string, runtime: HostRuntime, tempRoot?: string) {
  const root = resolve(stateDir, 'host-turns');
  ensurePrivateDir(root);
  const prefix = `${runtime}-`;
  const owned = new Set<string>();
  return {
    async register(pid: number | undefined, tempDir?: string) {
      const identity = pid === undefined ? undefined : await processIdentity(pid);
      if (!identity || identity.pgid !== pid) return () => {};
      const file = resolve(root, `${prefix}${randomUUID()}.json`);
      writePrivate(`${file}.tmp`, JSON.stringify({ pid, pgid: identity.pgid, startedAt: identity.startedAt, commandHint: identity.commandHint, tempDir }));
      renameSync(`${file}.tmp`, file);
      owned.add(file);
      return () => {
        rmSync(file, { force: true });
        owned.delete(file);
      };
    },
    async sweep() {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
        const file = resolve(root, entry.name);
        if (owned.has(file)) continue;
        if (entry.name.endsWith('.json')) {
          const record = JSON.parse(readFileSync(file, 'utf8'));
          if (Number.isSafeInteger(record.pid) && record.pid > 1 && record.pgid === record.pid) {
            const identity = await processIdentity(record.pid);
            if (!owned.has(file) && identity && identity.pgid === record.pgid && identity.startedAt === record.startedAt && identity.commandHint === record.commandHint
              && signalGroup(record.pgid, 'SIGTERM')) {
              await new Promise(resolve => setTimeout(resolve, 100));
              const remaining = await processIdentity(record.pid);
              if (!remaining || (remaining.pgid === identity.pgid && remaining.startedAt === identity.startedAt
                && (remaining.zombie || remaining.commandHint === identity.commandHint))) {
                signalGroup(record.pgid, 'SIGKILL');
              }
            }
          }
          if (typeof record.tempDir === 'string' && [stateDir, tempRoot].some(dir => dir && dirname(record.tempDir) === resolve(dir))
            && basename(record.tempDir).startsWith('turn-')) {
            rmSync(record.tempDir, { recursive: true, force: true });
          }
        } else if (!entry.name.endsWith('.json.tmp')) continue;
        rmSync(file, { force: true });
      }
      for (const dir of tempRoot ? [stateDir, tempRoot] : []) {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory() && entry.name.startsWith('turn-')) rmSync(resolve(dir, entry.name), { recursive: true, force: true });
        }
      }
    },
  };
}
