// bootloader：按配置拉起 daemon 容器、做健康检查，失败退回上一个健康版本，见 docs/design.md 第 2.1 节。只用 Node 内置模块。
// 每次运行的结论经 say 同时写日志目录 <配置路径>.logs/（第 5.4 节）和控制台，控制台输出不变。
import { execFile } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import { bootLogFile, LEVELS, openBootLog, readBootLog, type BootLog } from './log.ts';

const LABEL = 'octopus.bootloader';
const REQUEST_MS = 2_000;
const POLL_MS = 500;
const DOCKER = process.env.OCTOPUS_BOOT_DOCKER || 'docker';
const exec = promisify(execFile);

const OK = 0;
const NOT_WANTED_VERSION = 1;
const NO_DAEMON = 2;
const NOT_DONE = 3;

type Config = {
  image: string;
  name: string;
  docker_args: string[];
  health_url: string;
  health_timeout_ms: number;
  stop_timeout_s: number;
};
type State = { healthy: string | null; previous: string | null; failed: string | null };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function isCount(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

function isVersion(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value !== '');
}

// JSON.parse 的错误信息带输入片段，配置里可能有环境变量的值。
function reasonOf(e: unknown) {
  return e instanceof SyntaxError ? '不是合法 JSON' : e instanceof Error ? e.message : String(e);
}

function readConfig(path: string): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`读不了配置 ${path}：${reasonOf(e)}`);
  }
  const invalid = (rule: string) => new Error(`配置 ${path} 无效：${rule}`);
  if (!isObject(raw)) throw invalid('须为 JSON 对象');
  const { image, name, docker_args, health_url, health_timeout_ms, stop_timeout_s } = raw;
  if (typeof image !== 'string' || !/^[^\s-]\S*$/.test(image)) throw invalid('image 须为镜像引用');
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(name)) throw invalid('name 须为合法的容器名');
  if (!isStrings(docker_args)) throw invalid('docker_args 须为字符串数组');
  if (typeof health_url !== 'string' || !/^https?:\/\//.test(health_url) || !URL.canParse(health_url)) throw invalid('health_url 须为 http 或 https 地址');
  if (!isCount(health_timeout_ms, 1)) throw invalid('health_timeout_ms 须为正整数');
  if (!isCount(stop_timeout_s, 0)) throw invalid('stop_timeout_s 须为非负整数');
  return { image, name, docker_args, health_url, health_timeout_ms, stop_timeout_s };
}

// 文件不存在才算首次运行。内容无效不能当成空状态，否则健康的容器会被停掉。
function readState(path: string): State {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return { healthy: null, previous: null, failed: null };
    throw new Error(`读不了状态文件 ${path}：${reasonOf(e)}`);
  }
  if (!isObject(raw)) throw new Error(`状态文件 ${path} 无效：须为 JSON 对象`);
  const { healthy, previous, failed } = raw;
  if (!isVersion(healthy) || !isVersion(previous) || !isVersion(failed)) throw new Error(`状态文件 ${path} 无效：healthy、previous、failed 都要有，值为 null 或非空字符串`);
  return { healthy, previous, failed };
}

// 写不进去时返回说明，写进去了返回空字符串：调用方要先恢复 daemon，再报告。
function saveState(path: string, state: State) {
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(temp, path);
    return '';
  } catch (e) {
    return `状态文件 ${path} 没写进去：${reasonOf(e)}`;
  }
}

async function docker(...args: string[]) {
  try {
    const { stdout } = await exec(DOCKER, args);
    return stdout;
  } catch (e) {
    // execFile 的 message 带完整命令行，docker_args 里可能有环境变量的值，只报子命令和 docker 自己的输出。
    const stderr = e instanceof Error && 'stderr' in e ? String(e.stderr).trim() : '';
    const code = e instanceof Error && 'code' in e ? `错误 ${e.code}` : '原因不明';
    throw new Error(`docker ${args[0]} 失败：${stderr || code}`);
  }
}

// 只有 200 算健康：不跟随跳转，连不上和超时都算没通过。
async function responds(url: string) {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(REQUEST_MS) });
    await response.body?.cancel();
    return response.status === 200;
  } catch {
    return false;
  }
}

async function boot(configPath: string, say: BootLog) {
  const config = readConfig(configPath);
  const statePath = `${configPath}.state.json`;
  const state = readState(statePath);
  const { image: wanted, name } = config;

  // 同名容器没有标签就报错，所有操作都先经过这里，不会碰到别人的容器。标签值是这个容器的镜像引用。
  async function inspect() {
    const output = await docker('ps', '-a', '--filter', `name=^/${name}$`, '--format', `{{.Names}}\t{{.State}}\t{{.Label "${LABEL}"}}`);
    const found = output.split('\n').map(line => line.split('\t')).find(fields => fields[0] === name);
    if (!found) return undefined;
    if (!found[2]) throw new Error(`已有同名容器 ${name}，不是 bootloader 创建的，没有动它`);
    return { state: found[1], image: found[2] };
  }

  async function remove() {
    if (!await inspect()) return;
    await docker('stop', '-t', String(config.stop_timeout_s), name);
    await docker('rm', name);
  }

  // 返回没通过的原因，健康时返回 undefined。
  async function waitHealthy() {
    const deadline = Date.now() + config.health_timeout_ms;
    do {
      const container = await inspect();
      if (container?.state !== 'running') return '容器已退出';
      if (await responds(config.health_url)) return undefined;
      await sleep(POLL_MS);
    } while (Date.now() < deadline);
    return `${config.health_timeout_ms} 毫秒内健康检查没有通过`;
  }

  // docker run 前 health_url 就回 200，应答的不是将要启动的容器。这是环境问题，不记 failed，退回版本也会遇到，所以不退回。
  const answeredByOther = (image: string) => `${config.health_url} 已被别的服务应答，没有启动 ${image}。当前没有 daemon 在跑`;

  async function launch(image: string) {
    try {
      await docker('run', '-d', '--name', name, '--label', `${LABEL}=${image}`, '-e', `OCTOPUS_VERSION=${image}`, ...config.docker_args, image);
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    return waitHealthy();
  }

  // 只有状态确认过的版本才算在跑：中途崩溃留下的容器（和 healthy 不一致）走下面的完整流程。
  const current = await inspect();
  if (current?.state === 'running' && current.image === state.healthy && (wanted === state.healthy || wanted === state.failed) && await waitHealthy() === undefined) {
    if (wanted === state.healthy) {
      say('info', `daemon ${wanted} 已在运行，健康检查通过`);
      return OK;
    }
    say('error', `${wanted} 上次健康检查没有通过，继续运行 ${current.image}。换一个镜像引用才会再试`);
    return NOT_WANTED_VERSION;
  }

  // 动容器之前确认状态写得进去，写不进去时什么都还没动。
  const unwritable = saveState(statePath, state);
  if (unwritable) {
    say('error', `${unwritable}。没有动容器`);
    return NOT_DONE;
  }

  // daemon 独占端口和 SQLite，必须先停旧的。
  await remove();
  if (await responds(config.health_url)) {
    say('error', answeredByOther(wanted));
    return NO_DAEMON;
  }
  const reason = await launch(wanted);
  if (reason === undefined) {
    const unsaved = saveState(statePath, { healthy: wanted, previous: wanted === state.healthy ? state.previous : state.healthy, failed: null });
    if (unsaved) {
      say('error', `daemon ${wanted} 已启动，健康检查通过。${unsaved}`);
      return NOT_DONE;
    }
    say('info', `daemon ${wanted} 已启动，健康检查通过`);
    return OK;
  }

  const unsaved = saveState(statePath, { ...state, failed: wanted });
  const note = unsaved && `。${unsaved}`;
  await remove();
  const fallback = wanted === state.healthy ? state.previous : state.healthy;
  if (fallback === null) {
    say('error', `${wanted} 启动失败：${reason}。没有可退回的版本，当前没有 daemon 在跑${note}`);
    return NO_DAEMON;
  }
  if (await responds(config.health_url)) {
    say('error', `${wanted} 启动失败：${reason}。${answeredByOther(fallback)}${note}`);
    return NO_DAEMON;
  }
  const fallbackReason = await launch(fallback);
  if (fallbackReason !== undefined) {
    await remove();
    say('error', `${wanted} 启动失败：${reason}。退回 ${fallback} 也失败：${fallbackReason}。当前没有 daemon 在跑${note}`);
    return NO_DAEMON;
  }
  // 退回 previous 时原来的 healthy 刚被证明是坏的，不再留作退路。
  const rolledBack = saveState(statePath, { healthy: fallback, previous: fallback === state.healthy ? state.previous : null, failed: wanted });
  say('error', `${wanted} 启动失败：${reason}。已退回 ${fallback}，当前运行的是 ${fallback}${rolledBack && `。${rolledBack}，下次运行可能再试 ${wanted}`}`);
  return NOT_WANTED_VERSION;
}

// pnpm boot logs [配置路径] [--level info|warn|error] [--limit 条数]：daemon 起不来时直接查 bootloader 自己的日志（第 5.4 节）。
function showLogs(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { level: { type: 'string', default: 'info' }, limit: { type: 'string', default: '50' } } });
  const level = LEVELS.find(l => l === values.level);
  const limit = Number(values.limit);
  if (positionals.length > 1 || level === undefined || !Number.isInteger(limit) || limit < 1) {
    console.error('用法：pnpm boot logs [配置路径] [--level info|warn|error] [--limit 条数]');
    return NOT_DONE;
  }
  const path = bootLogFile(positionals[0] ?? 'bootloader.json');
  const entries = readBootLog(path, { level, limit });
  if (entries === undefined) {
    console.error(`没有日志文件：${path}。bootloader 还没在这里运行过，或配置路径不对`);
    return NOT_DONE;
  }
  for (const { time, level, message } of entries) console.log(`${time} ${level.padEnd(5)} ${message}`);
  return OK;
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'logs') {
  try {
    process.exit(showLogs(rest));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(NOT_DONE);
  }
}
const configPath = command ?? 'bootloader.json';
const say = openBootLog(bootLogFile(configPath));
try {
  process.exit(await boot(configPath, say));
} catch (e) {
  say('error', e instanceof Error ? e.message : String(e));
  process.exit(NOT_DONE);
}
