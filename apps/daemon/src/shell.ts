import { activityChunks } from './agent-activity.ts';
// shell.exec/close：在调用者的 desktop 里执行命令。M1 只有内置目标 local，先内置在 daemon 里，独立运行等第 6 步的程序协议。
// 会话只保存工作目录，在 daemon 内存里，重启即消失；文件和后台进程属于 desktop，关闭会话不影响它们。见 docs/design.md 第 4.4、8 节。
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { agentOf, LOCAL } from './address.ts';
import { CONTAINER_GONE, DESKTOP_HOME, DESKTOP_WORKSPACE, type Desktop, type Desktops } from './desktop.ts';
import type { Register } from './index.ts';
import type { Store } from './store.ts';
import { ensureActive } from './worker.ts';

export interface ShellOptions {
  onOutput?: (address: string, line: string) => void;
  onChange?: (channel: string) => void;
  store: Store;
  desktops: Pick<Desktops, 'ensure' | 'exec' | 'list'> & Partial<Pick<Desktops, 'invalidate'>>;
  // stdout、stderr 各自最多返回的字节数
  maxOutput?: number;
  idleMs?: number;
  // 结束命令后等 docker exec 退出的时间，到了就放弃这个客户端
  forceMs?: number;
  now?: () => Date;
}

interface Running {
  kill: () => void;
  closed: Promise<boolean>;
  stopped?: boolean;
}

interface Session {
  id: string;
  desktop: Desktop;
  owner: string;
  channel_id: string;
  cwd: string;
  created_at: Date;
  last_used_at: Date;
  running?: Running;
}

// 每次运行带一个环境变量（运行标记），子进程都会继承，setsid、nohup 的也一样，结束时按它在 desktop 里找进程。清空了环境变量的进程找不到，留到 desktop 回收。
const RUN_ENV = 'OCTOPUS_RUN';
// 运行中的命令留一个标记文件：daemon 崩溃后，下次用到这个 desktop 时按它结束遗留的命令，已正常结束的命令留下的后台进程不受影响。
// 文件同时用来回传工作目录，不经 stdout，也不占用固定的 fd：用户命令可能重定向输出，也可能自己用 fd。
const MARK = '/dev/shm/octopus-run-';
const REAP = `reap() {
  for d in /proc/[0-9]*; do
    grep -qzxF -- "${RUN_ENV}=$1" "$d/environ" 2>/dev/null && kill -KILL "\${d##*/}" 2>/dev/null
  done
  rm -f "${MARK}$1"
}`;
const KILL = `${REAP}\nreap "$1"`;
const SWEEP = `${REAP}\nfor f in ${MARK}*; do [ -e "$f" ] && reap "\${f#${MARK}}"; done; true`;

// 工作目录来自容器内，不可信：只存在会话里、经 stdin 交回容器，不碰本机路径，也不拼进本机的命令行。
const containerPath = (dir: string) => dir.startsWith('/') && dir.length <= 4096 && !/[\n\0]/.test(dir);
const TRAILER_MAX = 4096 + 64;

// stdin 第一行是工作目录，其余是命令。结束时在 stdout 末尾写一行带随机标记的工作目录，目录已不存在时不执行命令，只回报 missing。
// 用户命令在子 shell 里运行，exec、trap、重定向都碰不到外层，外层总会删标记、写结尾这一行。
// 子 shell 退出时回传工作目录；exec 或清掉 trap 就等不到退出时，靠每次 cd 回传。运行结束后，留下的后台进程还可能 cd，文件不在就不写，免得留下标记。
function script(nonce: string) {
  const mark = `${MARK}${nonce}`;
  return [
    `: > ${mark}`,
    'IFS= read -r __octopus_dir',
    '__octopus_cmd=$(cat)',
    `cd -- "$__octopus_dir" 2>/dev/null || { rm -f ${mark}; printf '\\n%s\\n' '${nonce}!missing'; exit 0; }`,
    '(',
    `  __octopus_cwd() { [ ! -e ${mark} ] || command pwd >> ${mark}; } 2>/dev/null`,
    '  cd() { command cd "$@" || return; __octopus_cwd; return 0; }',
    '  trap __octopus_cwd EXIT',
    '  eval "$__octopus_cmd"',
    ')',
    '__octopus_status=$?',
    `__octopus_dir=$(tail -n 1 ${mark} 2>/dev/null)`,
    `rm -f ${mark}`,
    `printf '\\n%s%s\\n' '${nonce}!cwd:' "$__octopus_dir"`,
    'exit $__octopus_status',
  ].join('\n');
}

// 按结果不明记录，同一 request_id 不重放（第 4.6 节）。
const unknownResult = () => new CmdError('EXECUTION_FAILED', '与 desktop 的连接中断，无法确认结果，命令可能仍在运行；这次调用不会重放', { uncertain: true });
class ContainerGoneError extends Error {}

function capturePrefix(limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    add(chunk: Buffer) {
      const room = limit - size;
      if (room <= 0) return;
      const kept = chunk.subarray(0, room);
      chunks.push(kept);
      size += kept.length;
    },
    bytes: () => Buffer.concat(chunks),
  };
}

function countNewlines(buf: Buffer): number {
  let count = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) count += 1;
  return count;
}

function utf8CharLen(lead: number): number {
  if ((lead & 0x80) === 0) return 1;
  if ((lead & 0xe0) === 0xc0) return 2;
  if ((lead & 0xf0) === 0xe0) return 3;
  if ((lead & 0xf8) === 0xf0) return 4;
  return 1;
}

function trimHeadUtf8(buf: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0 || buf.length === 0) return Buffer.alloc(0);
  let end = Math.min(buf.length, maxBytes);
  let i = end - 1;
  while (i > 0 && end - i < 4 && (buf[i] & 0xc0) === 0x80) i -= 1;
  if ((buf[i] & 0xc0) === 0x80) end = i;
  else if (i + utf8CharLen(buf[i]) > end) end = i;
  return buf.subarray(0, end);
}

function trimTailUtf8(buf: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0 || buf.length === 0) return Buffer.alloc(0);
  let start = Math.max(0, buf.length - maxBytes);
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return buf.subarray(start);
}

export function formatHeadTail(head: Buffer, tail: Buffer, total: number, limit: number, totalNewlines: number): { text: string; truncated: boolean } {
  if (total <= limit) return { text: head.subarray(0, total).toString('utf8'), truncated: false };
  if (limit <= 0) return { text: '', truncated: true };
  const buildMarker = (omittedBytes: number, omittedLines: number) => omittedLines > 0
    ? `\n...[已省略 ${omittedBytes} 字节，约 ${omittedLines} 行]...\n`
    : `\n...[已省略 ${omittedBytes} 字节]...\n`;
  const maxMarkerBytes = Buffer.byteLength(buildMarker(total, totalNewlines), 'utf8');
  if (maxMarkerBytes >= limit) {
    return { text: trimHeadUtf8(head, limit).toString('utf8'), truncated: true };
  }
  const contentBudget = limit - maxMarkerBytes;
  const headLimit = Math.min(4 * 1024, Math.floor(contentBudget / 5));
  const tailLimit = Math.max(0, contentBudget - headLimit);
  const headSlice = trimHeadUtf8(head, headLimit);
  const tailSlice = trimTailUtf8(tail, tailLimit);
  const omittedBytes = Math.max(0, total - headSlice.length - tailSlice.length);
  const omittedLines = Math.max(0, totalNewlines - countNewlines(headSlice) - countNewlines(tailSlice));
  const marker = buildMarker(omittedBytes, omittedLines);
  return { text: `${headSlice.toString('utf8')}${marker}${tailSlice.toString('utf8')}`, truncated: true };
}

function capture(limit: number) {
  const head = capturePrefix(limit);
  const tailLimit = Math.max(0, limit - Math.min(4 * 1024, Math.floor(limit / 5)));
  let tail = Buffer.alloc(0);
  let total = 0;
  let newlines = 0;
  return {
    add(chunk: Buffer) {
      head.add(chunk);
      total += chunk.length;
      newlines += countNewlines(chunk);
      if (tailLimit > 0) {
        tail = Buffer.concat([tail, chunk]);
        if (tail.length > tailLimit) tail = tail.subarray(tail.length - tailLimit);
      }
    },
    finish: () => formatHeadTail(head.bytes(), tail, total, limit, newlines),
  };
}

// stdout 末尾是工作目录那一行：开头与结尾按上限保留，另留最后一段用来找这一行，输出被截断也不丢报错尾部。
function captureWithTrailer(limit: number, nonce: string) {
  const head = capturePrefix(limit);
  const tailLimit = Math.max(0, limit - Math.min(4 * 1024, Math.floor(limit / 5)));
  const keepTail = tailLimit + TRAILER_MAX;
  let tail = Buffer.alloc(0);
  let total = 0;
  let newlines = 0;
  return {
    add(chunk: Buffer) {
      head.add(chunk);
      total += chunk.length;
      newlines += countNewlines(chunk);
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > keepTail) tail = tail.subarray(tail.length - keepTail);
    },
    finish() {
      const marker = Buffer.from(`\n${nonce}!`);
      const at = tail.lastIndexOf(marker);
      let trailer: string | undefined;
      let size = total;
      let contentTail = tail;
      let contentNewlines = newlines;
      if (at >= 0 && tail[tail.length - 1] === 0x0a) {
        trailer = tail.subarray(at + marker.length, tail.length - 1).toString('utf8');
        size = total - (tail.length - at);
        contentTail = tail.subarray(0, at);
        contentNewlines = newlines - countNewlines(tail.subarray(at));
      }
      const formatted = formatHeadTail(head.bytes(), contentTail, size, limit, contentNewlines);
      return { stdout: formatted.text, truncated: formatted.truncated, trailer };
    },
  };
}

export function createShell({ store, desktops, onOutput, onChange, maxOutput = 20 * 1024, idleMs = 12 * 60 * 60_000, forceMs = 10_000, now = () => new Date() }: ShellOptions) {
  const sessions = new Map<string, Session>();
  const swept = new Map<string, Promise<void>>();

  const expiresAt = (s: Session) => new Date(s.last_used_at.getTime() + idleMs);

  // 空闲回收只结束会话；正在执行的会话由它自己的超时结束。
  function sweepIdle() {
    const changed = new Set<string>();
    for (const s of sessions.values()) {
      if (!s.running && expiresAt(s) <= now()) {
        sessions.delete(s.id);
        changed.add(s.channel_id);
      }
    }
    for (const channel of changed) onChange?.(channel);
  }
  const sweeper = setInterval(sweepIdle, Math.min(idleMs, 60_000));
  sweeper.unref();

  // 本进程第一次用到一个 desktop 时清掉上次运行遗留的命令；并发的调用等同一次清理，这次清理不会碰到本进程起的命令。
  function sweepOrphans(desktop: Desktop) {
    let task = swept.get(desktop.container_id);
    if (!task) {
      task = new Promise<void>((resolve, reject) => {
        const child = desktops.exec(desktop, SWEEP, []);
        const err: Buffer[] = [];
        child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
        child.once('error', reject);
        child.once('close', code => {
          if (code === 0) return resolve();
          const stderr = Buffer.concat(err).toString('utf8');
          if (CONTAINER_GONE.test(stderr)) return reject(new ContainerGoneError(stderr));
          reject(new Error('无法进入 desktop，请确认 Docker 已运行'));
        });
        child.stdin.end();
      });
      task.catch(() => swept.delete(desktop.container_id));
      swept.set(desktop.container_id, task);
    }
    return task;
  }

  function find(id: string, caller: string) {
    sweepIdle();
    const session = sessions.get(id);
    // 别人的会话和不存在的一样处理。
    if (!session || session.owner !== caller) throw new CmdError('INVALID_ARGUMENTS', `会话不存在或已过期：${id}，不带 session_id 调用会开一个新会话`);
    return session;
  }

  function exec(session: Session, command: string, timeoutMs: number, signal?: AbortSignal) {
    const nonce = randomUUID();
    session.last_used_at = now();
    return new Promise<{ exit_code: number | null; signal: string | null; timed_out: boolean; stdout: string; stderr: string; truncated: boolean }>((resolve, reject) => {
      const child = desktops.exec(session.desktop, script(nonce), [], `${RUN_ENV}=${nonce}`);
      let retry: NodeJS.Timeout | undefined;
      let forced: NodeJS.Timeout | undefined;
      let abandoned = false;
      let settle = (_confirmed: boolean) => {};
      const running: Running = {
        closed: new Promise<boolean>(done => { settle = done; }),
        // 断开 docker exec 客户端结束不了容器里的进程，所以再进一次容器结束它们。进程可能还没起来，每 500 毫秒重试到 docker exec 退出；Docker 卡住时放弃这个客户端。
        kill() {
          if (running.stopped) return;
          running.stopped = true;
          const reap = () => {
            const killer = desktops.exec(session.desktop, KILL, [nonce]);
            // 这次失败由下一次重试，重试的上限是 forced。
            killer.once('error', () => {});
            killer.stdin.end();
          };
          reap();
          retry = setInterval(reap, 500);
          forced = setTimeout(() => {
            abandoned = true;
            child.kill('SIGKILL');
          }, forceMs);
        },
      };
      // docker exec 退出不代表容器里的命令结束了，客户端也可能是被杀或连接断了才退出。最后再结束一次，容器里确认了结果才确定；Docker 卡住时到期放弃。
      const confirmReaped = () => new Promise<boolean>(confirmed => {
        const killer = desktops.exec(session.desktop, KILL, [nonce]);
        const limit = setTimeout(() => killer.kill('SIGKILL'), forceMs);
        const finish = (reaped: boolean) => {
          clearTimeout(limit);
          confirmed(reaped);
        };
        killer.once('error', () => finish(false));
        killer.once('close', code => finish(code === 0));
        killer.stdin.end();
      });
      session.running = running;
      onChange?.(session.channel_id);
      const stdout = captureWithTrailer(maxOutput, nonce);
      const stderr = capture(maxOutput);
      child.stdout.on('data', stdout.add);
      child.stderr.on('data', stderr.add);
      if (onOutput) {
        const output = (line: string) => {
          if (!signal?.aborted && !line.includes(nonce)) onOutput(session.owner, line);
        };
        child.stdout.on('data', activityChunks(output));
        child.stderr.on('data', activityChunks(output));
      }
      // docker 起不来时可能不读 stdin 就退出，写入报 EPIPE；结果按退出码处理。
      child.stdin.on('error', () => {});
      child.stdin.end(`${session.cwd}\n${command}`);
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; running.kill(); }, timeoutMs);
      const stopTimers = () => {
        clearTimeout(timer);
        clearInterval(retry);
        clearTimeout(forced);
      };
      const done = (confirmed: boolean) => {
        stopTimers();
        session.running = undefined;
        session.last_used_at = now();
        settle(confirmed);
        onChange?.(session.channel_id);
      };
      child.once('error', e => {
        done(true);
        reject(e);
      });
      child.once('close', code => {
        const out = stdout.finish();
        const err = stderr.finish();
        if (running.stopped && !abandoned) {
          // 确认完才算这次运行结束：shell.close 和 conn.close 要等到这里。
          stopTimers();
          confirmReaped().then(reaped => {
            done(reaped);
            if (reaped) resolve({ exit_code: null, signal: 'SIGKILL', timed_out: timedOut, stdout: out.stdout, stderr: err.text, truncated: out.truncated || err.truncated });
            else reject(unknownResult());
          });
          return;
        }
        if (abandoned) {
          done(false);
          reject(unknownResult());
          return;
        }
        // 外层包装总会写结尾这一行。没有这一行又不是我们结束的，说明客户端或连接断了，也可能是命令杀了外层。stderr 里混着用户命令的输出，不能用来判断命令有没有执行。
        if (out.trailer === undefined) {
          if (!out.stdout && CONTAINER_GONE.test(err.text)) {
            done(true);
            reject(new ContainerGoneError(err.text));
            return;
          }
          done(false);
          reject(unknownResult());
          return;
        }
        done(true);
        if (out.trailer === 'missing') {
          const lost = session.cwd;
          session.cwd = DESKTOP_HOME;
          reject(new Error(`工作目录 ${lost} 已不存在，已回到 ${DESKTOP_HOME}，命令没有执行`));
          return;
        }
        const dir = out.trailer?.startsWith('cwd:') ? out.trailer.slice(4) : undefined;
        if (dir !== undefined && containerPath(dir)) session.cwd = dir;
        resolve({ exit_code: code, signal: null, timed_out: false, stdout: out.stdout, stderr: err.text, truncated: out.truncated || err.truncated });
      });
    });
  }

  async function killRunning(caller: string): Promise<boolean> {
    const own = [...sessions.values()].filter(s => s.owner === caller);
    const results = await Promise.all(own.map(s => {
      if (!s.running) return true;
      s.running.kill();
      return s.running.closed;
    }));
    return results.every(Boolean);
  }

  async function closeSession(session: Session) {
    if (sessions.delete(session.id)) onChange?.(session.channel_id);
    if (session.running) {
      session.running.kill();
      await session.running.closed;
    }
  }

  return {
    register(add: Register) {
      add({
        name: 'shell.exec',
        description: `在目标上执行一条 shell 命令，返回退出码和输出。\n目标 local 是你自己的 desktop：长期存在，可以联网，看不到本机文件，没有 AI key 和凭证。不带 session_id 会开一个新会话（从 ${DESKTOP_HOME} 开始，共享工作区挂载在 ${DESKTOP_WORKSPACE}），带上返回的 session_id 则保留 cd 后的目录，变量不保留。文件和后台进程留在 desktop 里，关闭会话不影响；desktop 回收时一起消失，要留下的用 artifact.save 保存。stdout、stderr 各自上限 ${maxOutput / 1024} KiB，超出时保留开头与结尾并标注省略字节/行数及 truncated。\n超时（默认 60 秒）只结束本次命令及继承了运行标记的子进程，signal 为 SIGKILL 不代表所有进程都已结束：清空环境变量的子进程（如 env -i）会继续运行，到 desktop 回收才结束。连接中断或无法确认命令已结束时返回错误，命令可能仍在运行。`,
        schema: z.strictObject({
          host: z.string().min(1), command: z.string().min(1).max(64 * 1024), session_id: z.string().min(1).optional(),
          timeout_ms: z.int().min(1).max(600_000).optional(),
        }),
        roles: ['worker'], risk: 'external', reason: '会在目标上运行命令，可能改动文件或访问外部服务',
        grantable: true,
        async execute({ host, command, session_id, timeout_ms = 60_000 }, { caller, signal }) {
          const agent = agentOf(store, caller);
          if (host !== LOCAL) throw new CmdError('INVALID_ARGUMENTS', `目标不存在：${host}`);
          if (session_id !== undefined) find(session_id, caller);
          for (let attempt = 0; attempt < 2; attempt++) {
            const desktop = await desktops.ensure(agent);
            try {
              await sweepOrphans(desktop);
            } catch (e) {
              if (attempt === 0 && e instanceof ContainerGoneError) {
                desktops.invalidate?.(desktop.id);
                swept.delete(desktop.container_id);
                continue;
              }
              throw e instanceof ContainerGoneError ? new Error('无法进入 desktop，请确认 Docker 已运行') : e;
            }
            ensureActive(store, caller, signal);
            // 上面有 await：会话这里再取一次，判断和占用之间不能再有 await。
            const startedAt = now();
            const session: Session = session_id === undefined
              ? { id: randomUUID(), desktop, owner: caller, channel_id: agent.channel, cwd: DESKTOP_HOME, created_at: startedAt, last_used_at: startedAt }
              : find(session_id, caller);
            if (session.desktop.container_id !== desktop.container_id) {
              if (sessions.delete(session.id)) onChange?.(session.channel_id);
              throw new CmdError('INVALID_ARGUMENTS', `会话 ${session.id} 的 desktop 已回收，里面的文件已不在；不带 session_id 调用会开一个新会话`);
            }
            if (session.running) throw new Error(`会话 ${session.id} 正在执行上一条命令`);
            sessions.set(session.id, session);
            try {
              const result = await exec(session, command, timeout_ms, signal);
              return { session_id: session.id, expires_at: expiresAt(session).toISOString(), cwd: session.cwd, ...result };
            } catch (e) {
              if (attempt === 0 && e instanceof ContainerGoneError) {
                // 命令本身可能伪造 stderr 并杀掉外层 shell：核对容器真实状态，仅在容器确实未运行或已变更时才安全重试，否则按结果不明处理。
                const live = (await desktops.list()).find(d => d.id === desktop.id);
                if (!live || live.status !== 'running' || live.container_id !== desktop.container_id) {
                  if (session_id === undefined && sessions.delete(session.id)) onChange?.(session.channel_id);
                  desktops.invalidate?.(desktop.id);
                  swept.delete(desktop.container_id);
                  continue;
                }
              }
              throw e instanceof ContainerGoneError ? unknownResult() : e;
            }
          }
          throw unknownResult();
        },
      });

      add({
        name: 'shell.close',
        description: '关闭一个 shell 会话，还在执行的命令及继承了运行标记的子进程一并结束。desktop 和里面的文件、之前的命令留下的后台进程不受影响。',
        schema: z.strictObject({ session_id: z.string().min(1) }),
        roles: ['worker'], risk: 'recoverable',
        grantable: true,
        async execute({ session_id }, { caller }) {
          const session = find(session_id, caller);
          await closeSession(session);
          return { closed: session_id };
        },
      });

      add({
        name: 'conn.list',
        description: '列出指定频道当前活跃的 shell 运行连接，按最近活跃时间倒序。只供界面使用。',
        schema: z.strictObject({ channel_id: z.string().trim().min(1) }),
        roles: ['user'], risk: 'read',
        execute({ channel_id }, { caller }) {
          if (!store.getChannel(channel_id) || !store.canUserReadChannel(caller, channel_id)) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${channel_id}`);
          sweepIdle();
          const connections = [...sessions.values()]
            .filter(s => s.channel_id === channel_id)
            .sort((a, b) => b.last_used_at.getTime() - a.last_used_at.getTime() || b.created_at.getTime() - a.created_at.getTime() || a.id.localeCompare(b.id))
            .map(s => ({
              id: s.id,
              kind: 'shell' as const,
              channel_id: s.channel_id,
              agent_id: s.owner,
              cwd: s.cwd,
              busy: s.running !== undefined,
              created_at: s.created_at.toISOString(),
              last_active_at: s.last_used_at.toISOString(),
            }));
          return { connections };
        },
      });

      add({
        name: 'conn.close',
        description: '关闭一条活跃的 shell 运行连接，并结束该连接正在执行的命令。只供界面使用。',
        schema: z.strictObject({ id: z.string().trim().min(1), channel_id: z.string().trim().min(1).optional() }),
        roles: ['user'], risk: 'internal',
        async execute({ id, channel_id }, { caller }) {
          sweepIdle();
          const session = sessions.get(id);
          if (!session || (channel_id !== undefined && session.channel_id !== channel_id) || !store.canUserReadChannel(caller, session.channel_id)) {
            throw new CmdError('INVALID_ARGUMENTS', `连接不存在或已关闭：${id}`);
          }
          if (session.running) {
            session.running.kill();
            const confirmed = await session.running.closed;
            if (!confirmed) {
              throw new CmdError('EXECUTION_FAILED', '无法确认运行中的命令已结束，连接可能仍在运行，请稍后重试关闭', { uncertain: true });
            }
          }
          if (sessions.delete(session.id)) onChange?.(session.channel_id);
          return { ok: true, id: session.id, channel_id: session.channel_id };
        },
      });
    },

    channelOf(id: string) {
      sweepIdle();
      return sessions.get(id)?.channel_id;
    },

    // 一轮被中断时调用：结束这个调用者在跑的命令，会话留着，续跑时还能用。
    killRunning,

    // daemon 启动、续跑之前调用：killRunning 只认本进程起的命令，上次运行遗留的按运行标记清掉。desktop 不在或没在运行时里面没有进程。
    async sweep(caller: string) {
      const found = (await desktops.list()).find(d => d.owner === caller && d.status === 'running');
      if (found) await sweepOrphans({ id: found.id, name: found.name, container_id: found.container_id });
    },

    // worker 停止时调用：再结束它的全部会话。
    async end(caller: string) {
      await killRunning(caller);
      const changed = new Set<string>();
      for (const s of sessions.values()) {
        if (s.owner === caller) {
          sessions.delete(s.id);
          changed.add(s.channel_id);
        }
      }
      for (const channel of changed) onChange?.(channel);
    },

    // daemon 退出时调用：结束正在执行的命令，好让进行中的请求返回；desktop 留着，重启后复用。
    stop() {
      clearInterval(sweeper);
      for (const s of sessions.values()) s.running?.kill();
    },
  };
}

export type Shell = ReturnType<typeof createShell>;
