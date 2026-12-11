import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Agent } from './address.ts';
import type { HostRuntime } from './runtime.ts';
import { ensurePrivateDir, writePrivate } from './state.ts';

export const VERSION_TIMEOUT_MS = 5_000;
export const PROBE_TIMEOUT_MS = 8_000;
export const AGY_PROBE_TIMEOUT_MS = 20_000;

export type HostProbeError = 'probe_timeout' | 'probe_failed';

export interface HostCliOptions {
  path?: string;
  home?: string;
  fallbackDirs?: readonly string[];
  run?: (bin: string, args: string[], timeout: number) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean }>;
  trigger?: 'startup' | 'manual';
}

export interface HostCliProbe {
  cli_path: string | null;
  cli_version: string | null;
  status: 'unchecked' | 'not_installed' | 'login_required' | 'available' | 'unavailable';
  models?: string[];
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
        return { ...info, status: auth.loggedIn ? 'available' : 'login_required' };
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  if (result.code === 0) {
    return runtime === 'agy' ? { ...info, status: 'available', models: agyModels(result.stdout) } : { ...info, status: 'available' };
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
