// bootloader 的运行日志（docs/design.md 第 5.4 节）：和 daemon 的日志同结构（time/level/source/message，JSON Lines）。
// 放在专用目录 <配置路径>.logs/ 里（和 <配置路径>.state.json 一样从配置路径推出），目录里是当前文件和滚动的上一份 .1。
// 部署时把整个目录挂给 daemon：单文件挂载在首次启动时源文件还不存在，滚动后也仍指向旧文件。
// 大小超出上限滚动，只保留当前和上一份；bootloader 一次性运行，每次只写几行。
// 写文件失败只向控制台说明一次并停用：boot 的容器操作和退出码不由日志文件决定。
// 内容约束由调用点保证：不写凭证、token、连接串和 docker_args 里的环境值（index.ts 的 docker 错误处理已按此收敛）。
import { chmodSync, closeSync, existsSync, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MAX_BYTES = 512 * 1024;

export const LEVELS = ['info', 'warn', 'error'] as const;
export type Level = typeof LEVELS[number];
export type BootLog = (level: Level, message: string) => void;
export type BootLogEntry = { time: string; level: Level; message: string };

export const bootLogFile = (configPath: string) => join(`${configPath}.logs`, 'bootloader.jsonl');

// 返回前就建好目录（700）和当前文件（600）：bootloader 在启动 daemon 容器之前调用它，挂载时目录和文件都已在。
export function openBootLog(path: string, { maxBytes = MAX_BYTES }: { maxBytes?: number } = {}): BootLog {
  let fd: number | undefined;
  const fail = (e: unknown) => {
    fd = undefined;
    // 文件以后也不会自愈：只停下不再尝试，不影响 boot。
    console.error(`写日志文件 ${path} 失败，之后只输出到控制台：${e instanceof Error ? e.message : String(e)}`);
  };
  const open = () => {
    const handle = openSync(path, 'a', 0o600);
    // mode 只在建新文件时生效，对已存在的文件再保一次权限。
    fchmodSync(handle, 0o600);
    return handle;
  };
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    chmodSync(dirname(path), 0o700);
    fd = open();
  } catch (e) {
    fail(e);
  }
  return (level, message) => {
    // 控制台输出是 bootloader 的既有出口，退出码语义都靠它；文件只是多写一份。
    (level === 'info' ? console.log : console.error)(message);
    if (fd === undefined) return;
    const text = `${JSON.stringify({ time: new Date().toISOString(), level, source: 'bootloader', message })}\n`;
    try {
      const size = fstatSync(fd).size;
      if (size > 0 && size + Buffer.byteLength(text) > maxBytes) {
        closeSync(fd);
        const previous = `${path}.1`;
        if (existsSync(previous)) unlinkSync(previous);
        renameSync(path, previous);
        fd = open();
      }
      writeSync(fd, text);
    } catch (e) {
      fail(e);
    }
  };
}

// pnpm boot logs 用：读当前文件和滚动的上一份，取不低于 level 的最后 limit 条，按时间从早到晚。两份都不在时返回 undefined。
// 进程中断可能留下没写完的半行，解析不了的行跳过。
export function readBootLog(path: string, { level, limit }: { level: Level; limit: number }): BootLogEntry[] | undefined {
  const files = [`${path}.1`, path].filter(file => existsSync(file));
  if (!files.length) return undefined;
  const min = LEVELS.indexOf(level);
  const entries: (BootLogEntry & { at: number })[] = [];
  for (const file of files) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof value !== 'object' || value === null || !('time' in value) || !('level' in value) || !('message' in value)) continue;
      const { time, level: entryLevel, message } = value;
      const rank = LEVELS.findIndex(l => l === entryLevel);
      const at = typeof time === 'string' ? Date.parse(time) : NaN;
      if (rank < min || !Number.isFinite(at) || typeof message !== 'string') continue;
      entries.push({ time: String(time), level: LEVELS[rank], message, at });
    }
  }
  // 系统时钟回拨时文件里的顺序和时间对不上，按时间排；同一时间保持写入顺序。
  entries.sort((a, b) => a.at - b.at);
  return entries.slice(-limit).map(({ time, level, message }) => ({ time, level, message }));
}
