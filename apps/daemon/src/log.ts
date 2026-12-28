// 结构化运行日志（docs/design.md 第 5.4 节）：JSON Lines 写进状态目录，超过大小上限滚动，只保留当前和上一份。
// 目录和文件权限沿用私有状态文件的做法（state.ts）。
// 内容约束由调用点保证：不得写凭证、token、连接串和消息正文，涉及凭证和节点时只记记录 ID（第 6.8、7 节）；本模块对常见凭证格式兜底脱敏。
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fchmodSync, fstatSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ensurePrivateDir } from './state.ts';

export type LogLevel = 'info' | 'warn' | 'error';
export type LogEntry = { time: string; level: LogLevel; source: string; message: string; project?: string; channel?: string };

const LEVELS: Record<LogLevel, number> = { info: 0, warn: 1, error: 2 };
const MAX_BYTES = 1024 * 1024;
const ALERT_WINDOW_MS = 5 * 60_000;
const MAX_ALERT_KEYS = 200;
const entrySchema = z.object({ time: z.string(), level: z.enum(['info', 'warn', 'error']), source: z.string(), message: z.string(), project: z.string().optional(), channel: z.string().optional() });

export function redactLogMessage(message: string) {
  return message
    .replace(/(\b(?:password|token|secret|api_key|authorization)\b["']?\s*[:=]\s*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|(?:Bearer|Basic)[ \t]+[\w.~+/-]+=*|\[REDACTED\]|[^\s,;\]}]+)/gi,
      (_match, key: string, value: string) => value.startsWith('"') && value.endsWith('"') ? `${key}"[REDACTED]"`
        : value.startsWith("'") && value.endsWith("'") ? `${key}'[REDACTED]'` : `${key}[REDACTED]`)
    .replace(/\b(Bearer|Basic)([ \t]+)[\w.~+/-]+=*/gi, '$1$2[REDACTED]')
    .replace(/\b(?:oct_|ocn_|sk-|ghp_)[\w-]+/gi, '[REDACTED]');
}

export type LogReadInput = {
  level?: LogLevel; source?: string; since?: string; until?: string; keyword?: string; limit?: number; offset?: number; project?: string; channels?: ReadonlySet<string>;
};
export type LogReadResult = {
  logs: LogEntry[]; total: number; next_offset: number | null; bootloader_unavailable: string | null;
  // daemon 这次运行以来最近一次写日志失败；没有失败过为 null。恢复后仍保留，提示中间有日志缺失。
  write_failure: { at: string; error: string } | null;
};

// bootloader 的日志路径由调用点传入：bootloader 日志目录挂进容器后，目录里当前文件的路径；同一结构，滚动文件是在路径后加 `.1`。
export function openLog(dir: string, { maxBytes = MAX_BYTES, bootloader, now = () => new Date(), onError }: { maxBytes?: number; bootloader?: string; now?: () => Date; onError?: (entry: LogEntry) => void } = {}) {
  ensurePrivateDir(dir);
  const file = join(dir, 'daemon-log.jsonl');
  const previous = `${file}.1`;
  let fd: number | undefined;
  let failure: { at: string; error: string } | null = null;
  // 连续失败只在标准错误说明第一次，写成功后再失败时重新说明。
  let failing = false;

  const alerted = new Map<string, number>();
  let notifying = false;

  function notify(entry: LogEntry, epoch: number) {
    if (!onError || notifying) return;
    const summary = entry.message.toLowerCase().trim().replace(/\s+/g, ' ')
      .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, '<id>')
      .replace(/(消息 )\d+\b/g, '$1<id>');
    const key = createHash('sha256').update(JSON.stringify([entry.source, summary])).digest('hex');
    const last = alerted.get(key);
    if (last !== undefined && epoch - last < ALERT_WINDOW_MS) return;
    alerted.delete(key);
    alerted.set(key, epoch);
    if (alerted.size > MAX_ALERT_KEYS) {
      const oldest = alerted.keys().next().value;
      if (oldest !== undefined) alerted.delete(oldest);
    }
    // 调度失败可能记在事务内。通知等当前事务结束，不随业务回滚。
    queueMicrotask(() => {
      notifying = true;
      try { onError(entry); } catch { /* 通知失败不能再次写异常日志 */ }
      finally { notifying = false; }
    });
  }

  // 日志写不进去不影响业务请求（第 5.4 节）：本次调用照常返回，下次写入重新打开文件再试。
  function write(level: LogLevel, source: string, message: string, project?: string, channel?: string) {
    const at = now();
    const time = at.toISOString();
    const entry: LogEntry = {
      time, level, source, message: redactLogMessage(message),
      ...(project !== undefined ? { project } : {}),
      ...(channel !== undefined ? { channel } : {}),
    };
    try {
      append(`${JSON.stringify(entry)}\n`);
      failing = false;
    } catch (e) {
      const error = redactLogMessage(e instanceof Error ? e.message : String(e));
      failure = { at: time, error };
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* 句柄已经坏了，下次重新打开 */ }
        fd = undefined;
      }
      if (!failing) console.error(`写系统日志失败，之后的写入会继续尝试：${error}`);
      failing = true;
    }
    if (level === 'error') notify(entry, at.getTime());
  }

  function append(text: string) {
    let handle = fd;
    if (handle === undefined) {
      handle = openSync(file, 'a', 0o600);
      fd = handle;
      // mode 只在建新文件时生效，对已存在的文件再保一次权限。
      fchmodSync(handle, 0o600);
    }
    const size = fstatSync(handle).size;
    if (size > 0 && size + Buffer.byteLength(text) > maxBytes) {
      fd = undefined;
      closeSync(handle);
      if (existsSync(previous)) unlinkSync(previous);
      renameSync(file, previous);
      handle = openSync(file, 'a', 0o600);
      fd = handle;
      fchmodSync(handle, 0o600);
    }
    writeSync(handle, text);
  }

  // 进程中断可能留下没写完的半行，跳过解析不了的行；时间无效的行不参与时间过滤，也跳过。
  function load(path: string): { entries: { entry: LogEntry; epoch: number }[]; error: string | undefined } {
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (e) {
      if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return { entries: [], error: undefined };
      return { entries: [], error: e instanceof Error ? e.message : String(e) };
    }
    const entries: { entry: LogEntry; epoch: number }[] = [];
    for (const text of raw.split('\n')) {
      if (!text) continue;
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        continue;
      }
      const parsed = entrySchema.safeParse(value);
      const epoch = parsed.success ? Date.parse(parsed.data.time) : NaN;
      if (!parsed.success || !Number.isFinite(epoch)) continue;
      entries.push({ entry: { ...parsed.data, message: redactLogMessage(parsed.data.message) }, epoch });
    }
    return { entries, error: undefined };
  }

  // 合并 bootloader 的日志（第 5.4 节），再按来源精确过滤；来源是 daemon 自己的模块时不读 bootloader 的文件。bootloader 查不到时不动结果，bootloader_unavailable 说明原因。
  function read(input: LogReadInput = {}): LogReadResult {
    const { level, source, since, until, keyword, limit = 20, offset = 0, project, channels } = input;
    let order = 0;
    const all: { entry: LogEntry; epoch: number; order: number }[] = [];
    // daemon 自己的日志读不了就报错，不当成没有日志；bootloader 的读不了只在结果里标明（下面）。
    const push = (path: string) => {
      const loaded = load(path);
      if (loaded.error !== undefined) throw new Error(`读不到系统日志 ${path}：${loaded.error}`);
      for (const { entry, epoch } of loaded.entries) all.push({ entry, epoch, order: order++ });
    };
    // .1 是滚动前的上一份，先读。
    const wantBootloader = project === undefined && channels === undefined && (source === undefined || source === 'bootloader');
    let unavailable: string | null = null;
    if (wantBootloader) {
      if (bootloader === undefined) {
        unavailable = 'bootloader 日志路径未配置，只返回 daemon 自己的日志';
      } else if (!existsSync(bootloader) && !existsSync(`${bootloader}.1`)) {
        unavailable = 'bootloader 日志文件不存在，bootloader 可能还没在这里写过日志';
      } else {
        let reason: string | undefined;
        for (const path of [`${bootloader}.1`, bootloader]) {
          const loaded = load(path);
          if (loaded.error !== undefined && reason === undefined) reason = loaded.error;
          for (const { entry, epoch } of loaded.entries) all.push({ entry, epoch, order: order++ });
        }
        if (reason !== undefined) unavailable = `读不到 bootloader 日志：${reason}`;
      }
    }
    push(previous);
    push(file);

    const min = level === undefined ? undefined : LEVELS[level];
    const sinceMs = since === undefined ? undefined : Date.parse(since);
    const untilMs = until === undefined ? undefined : Date.parse(until);
    const hits = all.filter(({ entry, epoch }) =>
      (min === undefined || LEVELS[entry.level] >= min) &&
      // 来源按名称精确匹配，和界面上每条日志显示的来源一致。
      (source === undefined || entry.source === source) &&
      (project === undefined || entry.project === project) &&
      (channels === undefined || (entry.channel !== undefined && channels.has(entry.channel))) &&
      (sinceMs === undefined || epoch >= sinceMs) &&
      (untilMs === undefined || epoch <= untilMs) &&
      (keyword === undefined || entry.message.includes(keyword)));
    // 同一毫秒的分不出先后，按写入顺序新的在前。
    hits.sort((a, b) => b.epoch - a.epoch || b.order - a.order);
    return {
      logs: hits.slice(offset, offset + limit).map(hit => hit.entry),
      total: hits.length,
      next_offset: offset + limit < hits.length ? offset + limit : null,
      bootloader_unavailable: unavailable,
      write_failure: failure,
    };
  }

  return { write, read };
}
export type Log = ReturnType<typeof openLog>;
